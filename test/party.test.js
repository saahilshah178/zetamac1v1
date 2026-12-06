import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

// Force the in-memory store regardless of the developer's environment.
for (const k of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) {
  delete process.env[k];
}

const { default: handler, normalizeSettings, DEFAULT_SETTINGS, MAX_PLAYERS } = await import('../api/party.js');
const { setStore, createMemoryStore, createRestStore, toHash } = await import('../lib/store.js');

// Controllable clock.
const realNow = Date.now;
let offset = 0;
beforeEach(() => {
  offset = 0;
  Date.now = () => realNow() + offset;
  setStore(createMemoryStore());
});
afterEach(() => {
  Date.now = realNow;
});

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return this.headers[k.toLowerCase()];
    },
    end(data) {
      this.raw = data;
      this.body = data ? JSON.parse(data) : undefined;
    },
  };
  return res;
}

async function call({ method = 'POST', body, query, url, rawReq } = {}) {
  const req = rawReq || { method, body, query, url };
  const res = mockRes();
  await handler(req, res);
  return { status: res.statusCode, body: res.body, headers: res.headers };
}

const post = (body) => call({ method: 'POST', body });
const getState = (code, playerId) => call({ method: 'GET', query: playerId ? { code, playerId } : { code } });
const sess = (r) => ({ code: r.code, playerId: r.playerId, token: r.token });

test('create -> join -> settings -> start -> score -> state', async () => {
  const c = await post({ action: 'create', name: '  Alice  ' });
  assert.equal(c.status, 200);
  assert.match(c.body.code, /^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
  assert.ok(c.body.playerId && c.body.token);
  const host = sess(c.body);

  const j = await post({ action: 'join', code: host.code.toLowerCase(), name: 'Bob' });
  assert.equal(j.status, 200);
  assert.equal(j.body.code, host.code);
  const bob = sess(j.body);

  let s = await getState(host.code);
  assert.equal(s.status, 200);
  assert.equal(s.headers['cache-control'], 'no-store');
  assert.equal(s.body.status, 'lobby');
  assert.equal(s.body.round, 0);
  assert.equal(s.body.hostId, host.playerId);
  assert.deepEqual(s.body.settings, DEFAULT_SETTINGS);
  assert.deepEqual(s.body.players.map((p) => [p.name, p.isHost, p.score, p.connected]), [
    ['Alice', true, 0, true],
    ['Bob', false, 0, true],
  ]);
  assert.equal(typeof s.body.serverNow, 'number');

  // Settings: host only, normalized server-side.
  const bad = await post({ action: 'settings', ...bob, settings: { duration: 30 } });
  assert.equal(bad.status, 403);
  const set = await post({
    action: 'settings',
    ...host,
    settings: { ...DEFAULT_SETTINGS, duration: '30', add_left_min: 50, add_left_max: 10, mul_right_max: 1e9, sub: false },
  });
  assert.equal(set.status, 200);
  assert.equal(set.body.settings.duration, 30);
  assert.equal(set.body.settings.add_left_min, 10);
  assert.equal(set.body.settings.add_left_max, 50);
  assert.equal(set.body.settings.mul_right_max, 100000);
  assert.equal(set.body.settings.sub, false);

  // Start: host only.
  assert.equal((await post({ action: 'start', ...bob })).status, 403);
  const t0 = Date.now();
  const st = await post({ action: 'start', ...host });
  assert.equal(st.status, 200);
  assert.equal(st.body.status, 'playing');
  assert.equal(st.body.round, 1);
  assert.ok(Number.isInteger(st.body.seed) && st.body.seed >= 0 && st.body.seed < 2 ** 32);
  assert.ok(Math.abs(st.body.startAt - (t0 + 3500)) < 100);
  assert.equal(st.body.endsAt, st.body.startAt + 30000);
  assert.equal((await post({ action: 'start', ...host })).status, 409, 'cannot start while playing');
  assert.equal((await post({ action: 'settings', ...host, settings: DEFAULT_SETTINGS })).status, 409);

  // Scores.
  offset += 5000;
  assert.equal((await post({ action: 'score', ...bob, round: 2, score: 3 })).status, 409, 'wrong round');
  assert.equal((await post({ action: 'score', ...bob, round: 1, score: -1 })).status, 400);
  assert.equal((await post({ action: 'score', ...bob, round: 1, score: 1.5 })).status, 400);
  let sc = await post({ action: 'score', ...bob, round: 1, score: 5 });
  assert.equal(sc.status, 200);
  assert.equal(sc.body.score, 5);
  sc = await post({ action: 'score', ...bob, round: 1, score: 3 });
  assert.equal(sc.body.score, 5, 'scores never decrease');
  assert.equal((await post({ action: 'score', ...host, round: 1, score: 7 })).status, 200);

  s = await getState(host.code, bob.playerId);
  assert.equal(s.body.status, 'playing');
  assert.deepEqual(s.body.players.map((p) => [p.name, p.score]), [['Alice', 7], ['Bob', 5]]);

  // Past endsAt + 1500: reported as lobby, scores still visible.
  offset += 30100; // now ~= endsAt + 1600 (> endsAt + 1500)
  s = await getState(host.code);
  assert.equal(s.body.status, 'lobby');
  assert.equal(s.body.round, 1);
  assert.deepEqual(s.body.players.map((p) => p.score), [7, 5]);

  // Late scores (after endsAt + 2000) rejected.
  offset += 1000;
  assert.equal((await post({ action: 'score', ...bob, round: 1, score: 9 })).status, 409);

  // Connection tracking: Bob polled with playerId more recently than Alice.
  offset += 9000;
  await getState(host.code, bob.playerId);
  s = await getState(host.code);
  const conn = Object.fromEntries(s.body.players.map((p) => [p.name, p.connected]));
  assert.deepEqual(conn, { Alice: false, Bob: true });

  // Round 2 resets scores.
  const st2 = await post({ action: 'start', ...host });
  assert.equal(st2.status, 200);
  assert.equal(st2.body.round, 2);
  assert.deepEqual(st2.body.players.map((p) => p.score), [0, 0]);
});

test('host leaving promotes the earliest-joined remaining player', async () => {
  const host = sess((await post({ action: 'create', name: 'Host' })).body);
  offset += 10;
  const p2 = sess((await post({ action: 'join', code: host.code, name: 'Second' })).body);
  offset += 10;
  const p3 = sess((await post({ action: 'join', code: host.code, name: 'Third' })).body);

  const l = await post({ action: 'leave', ...host });
  assert.equal(l.status, 200);
  let s = await getState(host.code);
  assert.equal(s.body.hostId, p2.playerId);
  assert.deepEqual(s.body.players.map((p) => [p.name, p.isHost]), [['Second', true], ['Third', false]]);

  // Old host's credentials no longer work; new host can start.
  assert.equal((await post({ action: 'start', ...host })).status, 403);
  assert.equal((await post({ action: 'start', ...p2 })).status, 200);

  // Non-host leaving keeps the host.
  await post({ action: 'leave', ...p3 });
  s = await getState(host.code);
  assert.equal(s.body.hostId, p2.playerId);
  assert.equal(s.body.players.length, 1);

  // Last player leaving deletes the party.
  await post({ action: 'leave', ...p2 });
  assert.equal((await getState(host.code)).status, 404);
});

test('rejects invalid tokens, unknown parties and bad input', async () => {
  const host = sess((await post({ action: 'create', name: 'Host' })).body);

  for (const action of ['settings', 'start', 'score', 'leave']) {
    const r = await post({ action, code: host.code, playerId: host.playerId, token: 'nope', round: 0, score: 1, settings: {} });
    assert.equal(r.status, 403, action);
    assert.ok(r.body.error);
  }
  assert.equal((await post({ action: 'start', code: host.code, playerId: 'ghost', token: host.token })).status, 403);

  let r = await getState('ZZZZ');
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { error: 'Party not found' });
  assert.equal((await getState('Z!')).status, 404);
  assert.equal((await call({ method: 'GET', query: {} })).status, 400);
  assert.equal((await post({ action: 'join', code: 'ZZZZ', name: 'x' })).status, 404);
  assert.equal((await post({ action: 'bogus' })).status, 400);
  assert.equal((await post({ action: 'toString' })).status, 400);
  assert.equal((await call({ method: 'POST', body: '{not json' })).status, 400);
  assert.equal((await call({ method: 'DELETE' })).status, 405);

  // Settings missing.
  assert.equal((await post({ action: 'settings', ...host })).status, 400);
});

test('party is capped at 8 players', async () => {
  const host = sess((await post({ action: 'create', name: 'P0' })).body);
  for (let i = 1; i < MAX_PLAYERS; i++) {
    assert.equal((await post({ action: 'join', code: host.code, name: `P${i}` })).status, 200);
  }
  const r = await post({ action: 'join', code: host.code, name: 'Extra' });
  assert.equal(r.status, 409);
  assert.equal((await getState(host.code)).body.players.length, MAX_PLAYERS);
});

test('reads string bodies, streamed bodies and URL query strings', async () => {
  let r = await call({ method: 'POST', body: JSON.stringify({ action: 'create', name: 'Str' }) });
  assert.equal(r.status, 200);
  const code = r.body.code;

  const stream = Readable.from([Buffer.from(JSON.stringify({ action: 'join', code, name: 'Streamy' }))]);
  stream.method = 'POST';
  stream.url = '/api/party';
  r = await call({ rawReq: stream });
  assert.equal(r.status, 200);

  r = await call({ rawReq: { method: 'GET', url: `/api/party?code=${code.toLowerCase()}` } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.players.map((p) => p.name), ['Str', 'Streamy']);
});

test('names are sanitized', async () => {
  const r = await post({ action: 'create', name: '  a\u0000b   c ' + 'x'.repeat(50) });
  const s = await getState(r.body.code);
  assert.equal(s.body.players[0].name.length, 20);
  assert.ok(s.body.players[0].name.startsWith('ab c '));
  const r2 = await post({ action: 'join', code: r.body.code, name: '   ' });
  assert.equal(r2.status, 200);
  assert.equal((await getState(r.body.code)).body.players[1].name, 'Player');
});

test('normalizeSettings', () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({ add: false, sub: false, mul: false, div: false }), DEFAULT_SETTINGS);
  const s = normalizeSettings({ duration: 45, mul_left_min: 'abc', mul_left_max: -5, add_right_min: '7', div: 'false' });
  assert.equal(s.duration, 120);
  assert.equal(s.mul_left_min, 0);
  assert.equal(s.mul_left_max, 2);
  assert.equal(s.add_right_min, 7);
  assert.equal(s.div, false);
  assert.deepEqual(Object.keys(s), Object.keys(DEFAULT_SETTINGS));
});

test('all keys are prefixed with zm: and carry a TTL', async () => {
  const mem = createMemoryStore();
  setStore(mem);
  const host = sess((await post({ action: 'create', name: 'H' })).body);
  await post({ action: 'join', code: host.code, name: 'B' });
  await post({ action: 'start', ...host });
  offset += 4000;
  await post({ action: 'score', ...host, round: 1, score: 2 });
  assert.ok(mem._data.size > 0);
  for (const [key, entry] of mem._data) {
    assert.ok(key.startsWith('zm:'), key);
    assert.ok(entry.expiresAt !== null, `${key} has TTL`);
  }
});

test('REST store speaks the Upstash pipeline protocol', async () => {
  const backing = createMemoryStore();
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.headers.Authorization, 'Bearer secret');
    const cmds = JSON.parse(init.body);
    for (const cmd of cmds) for (const a of cmd) assert.equal(typeof a, 'string');
    const results = [];
    for (const cmd of cmds) {
      try {
        results.push({ result: (await backing.pipeline([cmd]))[0] });
      } catch (e) {
        results.push({ error: e.message });
      }
    }
    return { ok: true, status: 200, json: async () => results };
  };
  const rest = createRestStore('https://example.upstash.io/', 'secret', fakeFetch);
  setStore(rest);

  const host = sess((await post({ action: 'create', name: 'Rest' })).body);
  await post({ action: 'join', code: host.code, name: 'Two' });
  const s = await getState(host.code);
  assert.equal(s.status, 200);
  assert.deepEqual(s.body.players.map((p) => p.name), ['Rest', 'Two']);
  assert.ok(calls.every((c) => c.url === 'https://example.upstash.io/pipeline' && c.init.method === 'POST'));

  const res = await rest.pipeline([['HSET', 'zm:t', 'a', 1, 'b', 2], ['HGETALL', 'zm:t']]);
  assert.deepEqual(toHash(res[1]), { a: '1', b: '2' });

  const failing = createRestStore('https://x', 't', async () => ({ ok: true, status: 200, json: async () => [{ error: 'ERR boom' }] }));
  await assert.rejects(failing.pipeline([['GET', 'k']]), /boom/);
});
