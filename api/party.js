// Party API: a single Vercel Node serverless function.
//
//   GET  /api/party?code=XXXX[&playerId=ID]   -> PartyState (see CONTRACT.md)
//   POST /api/party { action, ... }           -> create | join | settings | start | score | leave
//
// Redis layout (all keys prefixed with zm:, TTL refreshed on writes):
//   zm:p:{code}:meta            string  JSON { hostId, status, round, seed, startAt, endsAt, settings, createdAt }
//   zm:p:{code}:players         hash    playerId -> JSON { name, token, joinedAt }
//   zm:p:{code}:seen            hash    playerId -> lastSeen epoch ms (separate so heartbeats never clobber player records)
//   zm:p:{code}:scores:{round}  hash    playerId -> score
//   zm:p:{code}:start:{round}   string  NX lock so a double-clicked Start can't run two rounds

import { randomUUID, randomInt } from 'node:crypto';
import { pipeline, toHash, KEY_PREFIX } from '../lib/store.js';

export const TTL_SECONDS = 2 * 60 * 60;
export const MAX_PLAYERS = 8;
export const START_DELAY_MS = 3500;
export const SCORE_GRACE_MS = 2000;
export const LOBBY_AFTER_END_MS = 1500;
export const CONNECTED_WINDOW_MS = 10000;
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // no I, L, O
const NAME_MAX = 20;
const SCORE_MAX = 100000;

// ---- Settings (server-side copy of game.js normalizeSettings rules) ----

export const DURATIONS = [30, 60, 120, 300, 600];
export const DEFAULT_SETTINGS = {
  add: true, add_left_min: 2, add_left_max: 100, add_right_min: 2, add_right_max: 100,
  sub: true,
  mul: true, mul_left_min: 2, mul_left_max: 12, mul_right_min: 2, mul_right_max: 100,
  div: true,
  duration: 120,
};
const OPS = ['add', 'sub', 'mul', 'div'];
const RANGE_PAIRS = [
  ['add_left_min', 'add_left_max'],
  ['add_right_min', 'add_right_max'],
  ['mul_left_min', 'mul_left_max'],
  ['mul_right_min', 'mul_right_max'],
];

function toBool(v, dflt) {
  if (v === true || v === false) return v;
  if (v === 1 || v === 'true' || v === 'on' || v === '1') return true;
  if (v === 0 || v === 'false' || v === 'off' || v === '0' || v === '') return false;
  return dflt;
}

function toInt(v, dflt) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return dflt;
  return Math.min(100000, Math.max(0, Math.trunc(n)));
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const s = {};
  for (const op of OPS) s[op] = toBool(src[op], DEFAULT_SETTINGS[op]);
  for (const [lo, hi] of RANGE_PAIRS) {
    let a = toInt(src[lo], DEFAULT_SETTINGS[lo]);
    let b = toInt(src[hi], DEFAULT_SETTINGS[hi]);
    if (a > b) [a, b] = [b, a];
    s[lo] = a;
    s[hi] = b;
  }
  const d = toInt(src.duration, DEFAULT_SETTINGS.duration);
  s.duration = DURATIONS.includes(d) ? d : DEFAULT_SETTINGS.duration;
  if (!OPS.some((op) => s[op])) for (const op of OPS) s[op] = DEFAULT_SETTINGS[op];
  // Stable key order matching DEFAULT_SETTINGS.
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) out[k] = s[k];
  return out;
}

// ---- Helpers ----

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const keys = (code) => ({
  meta: `${KEY_PREFIX}p:${code}:meta`,
  players: `${KEY_PREFIX}p:${code}:players`,
  seen: `${KEY_PREFIX}p:${code}:seen`,
  scores: (round) => `${KEY_PREFIX}p:${code}:scores:${round}`,
  startLock: (round) => `${KEY_PREFIX}p:${code}:start:${round}`,
});

function expireAll(k, round) {
  const cmds = [
    ['EXPIRE', k.meta, TTL_SECONDS],
    ['EXPIRE', k.players, TTL_SECONDS],
    ['EXPIRE', k.seen, TTL_SECONDS],
  ];
  if (round > 0) cmds.push(['EXPIRE', k.scores(round), TTL_SECONDS]);
  return cmds;
}

function generateCode() {
  let code = '';
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

function parseCode(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'Missing party code');
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(code)) throw new HttpError(404, 'Party not found');
  return code;
}

function cleanName(raw) {
  const name = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(name).slice(0, NAME_MAX).join('') || 'Player';
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function isPlaying(meta, now) {
  return meta.endsAt != null && now <= meta.endsAt + LOBBY_AFTER_END_MS;
}

/** Load meta + players (+ seen). Throws 404 if the party doesn't exist. */
async function loadParty(code) {
  const k = keys(code);
  const [metaRaw, playersRaw, seenRaw] = await pipeline([
    ['GET', k.meta],
    ['HGETALL', k.players],
    ['HGETALL', k.seen],
  ]);
  const meta = metaRaw ? safeJson(metaRaw) : null;
  if (!meta) throw new HttpError(404, 'Party not found');
  const players = {};
  for (const [id, json] of Object.entries(toHash(playersRaw))) {
    const p = safeJson(json);
    if (p) players[id] = p;
  }
  const seen = toHash(seenRaw);
  return { k, meta, players, seen };
}

async function authenticate(body) {
  const code = parseCode(body.code);
  const party = await loadParty(code);
  const { playerId, token } = body;
  const player = typeof playerId === 'string' ? party.players[playerId] : null;
  if (!player || typeof token !== 'string' || player.token !== token) {
    throw new HttpError(403, 'Invalid player token');
  }
  return { code, ...party, playerId, player };
}

function requireHost(ctx) {
  if (ctx.meta.hostId !== ctx.playerId) throw new HttpError(403, 'Only the host can do that');
}

async function buildState(code, party, now) {
  const { k, meta, players, seen } = party;
  const scores = meta.round > 0 ? toHash((await pipeline([['HGETALL', k.scores(meta.round)]]))[0]) : {};
  const list = Object.entries(players)
    .sort(([ia, a], [ib, b]) => a.joinedAt - b.joinedAt || (ia < ib ? -1 : 1))
    .map(([id, p]) => {
      const lastSeen = Number(seen[id] ?? p.joinedAt ?? 0);
      return {
        id,
        name: p.name,
        score: Number(scores[id] ?? 0) || 0,
        isHost: id === meta.hostId,
        connected: now - lastSeen <= CONNECTED_WINDOW_MS,
      };
    });
  return {
    code,
    hostId: meta.hostId,
    status: isPlaying(meta, now) ? 'playing' : 'lobby',
    round: meta.round,
    seed: meta.seed,
    startAt: meta.startAt,
    endsAt: meta.endsAt,
    serverNow: Date.now(),
    settings: meta.settings,
    players: list,
  };
}

// ---- Actions ----

async function actionCreate(body) {
  const name = cleanName(body.name);
  const now = Date.now();
  const playerId = randomUUID();
  const token = randomUUID();
  const meta = {
    hostId: playerId,
    status: 'lobby',
    round: 0,
    seed: 0,
    startAt: null,
    endsAt: null,
    settings: normalizeSettings(body.settings),
    createdAt: now,
  };
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = generateCode();
    const k = keys(code);
    const [ok] = await pipeline([['SET', k.meta, JSON.stringify(meta), 'EX', TTL_SECONDS, 'NX']]);
    if (ok !== 'OK') continue;
    // Clear any leftovers from an older party that used this code, then add the host.
    await pipeline([
      ['DEL', k.players, k.seen],
      ['HSET', k.players, playerId, JSON.stringify({ name, token, joinedAt: now })],
      ['HSET', k.seen, playerId, now],
      ...expireAll(k, 0),
    ]);
    return { code, playerId, token };
  }
  throw new HttpError(503, 'Could not allocate a party code, try again');
}

async function actionJoin(body) {
  const code = parseCode(body.code);
  const { k, players } = await loadParty(code);
  if (Object.keys(players).length >= MAX_PLAYERS) throw new HttpError(409, 'Party is full');
  const name = cleanName(body.name);
  const now = Date.now();
  // Join order must be strict even when two requests land in the same ms.
  const latest = Math.max(0, ...Object.values(players).map((p) => Number(p.joinedAt) || 0));
  const joinedAt = Math.max(now, latest + 1);
  const playerId = randomUUID();
  const token = randomUUID();
  const [, , count] = await pipeline([
    ['HSET', k.players, playerId, JSON.stringify({ name, token, joinedAt })],
    ['HSET', k.seen, playerId, now],
    ['HLEN', k.players],
    ...expireAll(k, 0),
  ]);
  if (Number(count) > MAX_PLAYERS) {
    // Lost a race with concurrent joins: back out.
    await pipeline([['HDEL', k.players, playerId], ['HDEL', k.seen, playerId]]);
    throw new HttpError(409, 'Party is full');
  }
  return { code, playerId, token };
}

async function actionSettings(body) {
  const ctx = await authenticate(body);
  requireHost(ctx);
  const now = Date.now();
  if (isPlaying(ctx.meta, now)) throw new HttpError(409, 'Cannot change settings during a round');
  if (!body.settings || typeof body.settings !== 'object') throw new HttpError(400, 'Missing settings');
  ctx.meta.settings = normalizeSettings(body.settings);
  await pipeline([
    ['SET', ctx.k.meta, JSON.stringify(ctx.meta), 'EX', TTL_SECONDS],
    ...expireAll(ctx.k, ctx.meta.round),
  ]);
  return buildState(ctx.code, ctx, now);
}

async function actionStart(body) {
  const ctx = await authenticate(body);
  requireHost(ctx);
  const now = Date.now();
  const { meta, k } = ctx;
  if (isPlaying(meta, now)) throw new HttpError(409, 'A round is already in progress');
  const round = (Number(meta.round) || 0) + 1;
  const [locked] = await pipeline([['SET', k.startLock(round), '1', 'EX', 60, 'NX']]);
  if (locked !== 'OK') throw new HttpError(409, 'A round is already in progress');
  const settings = normalizeSettings(meta.settings);
  const startAt = now + START_DELAY_MS;
  Object.assign(meta, {
    status: 'playing',
    round,
    seed: randomInt(0, 2 ** 32 - 1) >>> 0,
    startAt,
    endsAt: startAt + settings.duration * 1000,
    settings,
  });
  await pipeline([
    ['SET', k.meta, JSON.stringify(meta), 'EX', TTL_SECONDS],
    ...expireAll(k, 0),
  ]);
  return buildState(ctx.code, ctx, now);
}

async function actionScore(body) {
  const ctx = await authenticate(body);
  const now = Date.now();
  const { meta, k, playerId } = ctx;
  const round = Number(body.round);
  const score = typeof body.score === 'string' && body.score.trim() !== '' ? Number(body.score) : body.score;
  if (!Number.isInteger(score) || score < 0 || score > SCORE_MAX) throw new HttpError(400, 'Invalid score');
  if (!Number.isInteger(round) || round !== meta.round || meta.round < 1) {
    throw new HttpError(409, 'Not the current round');
  }
  if (meta.endsAt == null || now > meta.endsAt + SCORE_GRACE_MS) throw new HttpError(409, 'Round is over');
  // Scores only increase, so read-then-write is safe enough: each player only writes their own field.
  const [existingRaw] = await pipeline([['HGET', k.scores(round), playerId]]);
  const existing = Number(existingRaw) || 0;
  const best = Math.max(existing, score);
  const cmds = [['HSET', k.seen, playerId, now], ...expireAll(k, round)];
  if (best !== existing || existingRaw == null) cmds.unshift(['HSET', k.scores(round), playerId, best]);
  await pipeline(cmds);
  return { ok: true, round, score: best };
}

async function actionLeave(body) {
  const ctx = await authenticate(body);
  const { meta, k, players, playerId } = ctx;
  delete players[playerId];
  const remaining = Object.entries(players).sort(([ia, a], [ib, b]) => a.joinedAt - b.joinedAt || (ia < ib ? -1 : 1));
  if (remaining.length === 0) {
    const del = [k.meta, k.players, k.seen];
    if (meta.round > 0) del.push(k.scores(meta.round));
    await pipeline([['DEL', ...del]]);
    return { ok: true };
  }
  const cmds = [['HDEL', k.players, playerId], ['HDEL', k.seen, playerId]];
  if (meta.hostId === playerId) {
    meta.hostId = remaining[0][0];
    cmds.push(['SET', k.meta, JSON.stringify(meta), 'EX', TTL_SECONDS]);
  }
  cmds.push(...expireAll(k, meta.round));
  await pipeline(cmds);
  return { ok: true, hostId: meta.hostId };
}

async function getState(query) {
  const code = parseCode(query.code);
  const party = await loadParty(code);
  const now = Date.now();
  const playerId = typeof query.playerId === 'string' ? query.playerId : null;
  if (playerId && party.players[playerId]) {
    party.seen[playerId] = String(now);
    await pipeline([['HSET', party.k.seen, playerId, now], ...expireAll(party.k, party.meta.round)]);
  }
  return buildState(code, party, now);
}

const ACTIONS = {
  create: actionCreate,
  join: actionJoin,
  settings: actionSettings,
  start: actionStart,
  score: actionScore,
  leave: actionLeave,
};

// ---- Request plumbing ----

async function readBody(req) {
  let body;
  try {
    body = req.body; // Vercel's lazy getter throws on malformed JSON
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  if (body === undefined || body === null) {
    if (typeof req.on !== 'function' || req.readableEnded || req.complete) return {};
    const chunks = [];
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    body = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (!body.trim()) return {};
    try {
      body = JSON.parse(body);
    } catch {
      throw new HttpError(400, 'Invalid JSON body');
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid JSON body');
  return body;
}

function readQuery(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  const url = new URL(req.url || '/', 'http://localhost');
  return Object.fromEntries(url.searchParams);
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(obj));
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const query = readQuery(req);
      const first = (v) => (Array.isArray(v) ? v[0] : v);
      return send(res, 200, await getState({ code: first(query.code), playerId: first(query.playerId) }));
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const fn = Object.hasOwn(ACTIONS, body.action) ? ACTIONS[body.action] : null;
      if (!fn) throw new HttpError(400, 'Unknown action');
      return send(res, 200, await fn(body));
    }
    res.setHeader('Allow', 'GET, POST');
    throw new HttpError(405, 'Method not allowed');
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error('[party] error', err);
    return send(res, 500, { error: 'Server error' });
  }
}
