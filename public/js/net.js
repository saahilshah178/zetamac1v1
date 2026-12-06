// Browser API client for /api/party. See CONTRACT.md.
// session = { code, playerId, token }

const ENDPOINT = '/api/party';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function request(method, { body, query } = {}) {
  let url = ENDPOINT;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v != null && v !== '') qs.set(k, String(v));
    url += `?${qs}`;
  }
  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch (err) {
    throw new ApiError(0, 'Network error');
  }
  let data = null;
  try {
    data = await resp.json();
  } catch {
    // fall through
  }
  if (!resp.ok) throw new ApiError(resp.status, (data && data.error) || `Request failed (${resp.status})`);
  return data;
}

const post = (body) => request('POST', { body });
const auth = (session) => ({ code: session.code, playerId: session.playerId, token: session.token });

export function createParty(name) {
  return post({ action: 'create', name });
}

export function joinParty(code, name) {
  return post({ action: 'join', code: String(code || '').trim().toUpperCase(), name });
}

/** Host only. Resolves to the updated PartyState. */
export function updateSettings(session, settings) {
  return post({ action: 'settings', ...auth(session), settings });
}

/** Host only. Resolves to the updated PartyState (status 'playing', new round/seed/startAt/endsAt). */
export function startRound(session) {
  return post({ action: 'start', ...auth(session) });
}

/** Resolves to { ok, round, score } where score is the stored (max) score. */
export function reportScore(session, round, score) {
  return post({ action: 'score', ...auth(session), round, score });
}

export function leaveParty(session) {
  return post({ action: 'leave', ...auth(session) });
}

/** Fetch PartyState once. Passing playerId marks that player as connected. */
export function getState(code, playerId) {
  return request('GET', { query: { code: String(code || '').trim().toUpperCase(), playerId } });
}

/**
 * Poll party state. Calls onState(state) with state.clockOffset (serverNow - Date.now()
 * estimate) attached. On 404 calls onState({ error }) and stops; other errors retry
 * with backoff (up to 2s). Pass playerId (optional, non-contract 4th arg) so the server
 * marks this player as connected. Returns an unsubscribe function.
 */
export function subscribe(code, onState, intervalMs = 400, playerId) {
  let stopped = false;
  let timer = null;
  let failures = 0;
  // Best clock sample so far; its "effective RTT" grows with age so fresher samples
  // eventually replace it (handles drift and network changes).
  let best = null; // { rtt, offset, at }

  const effectiveRtt = (sample, now) => sample.rtt + (now - sample.at) / 1000;

  async function tick() {
    if (stopped) return;
    const sent = Date.now();
    let delay = intervalMs;
    try {
      const state = await getState(code, playerId);
      const recv = Date.now();
      if (stopped) return;
      failures = 0;
      if (typeof state.serverNow === 'number') {
        const sample = { rtt: recv - sent, offset: state.serverNow - (sent + recv) / 2, at: recv };
        if (!best || sample.rtt <= effectiveRtt(best, recv)) best = sample;
      }
      state.clockOffset = best ? best.offset : 0;
      try {
        onState(state);
      } catch (cbErr) {
        console.error('subscribe: onState threw', cbErr);
      }
    } catch (err) {
      if (stopped) return;
      if (err && err.status === 404) {
        stopped = true;
        onState({ error: err.message || 'Party not found' });
        return;
      }
      failures++;
      delay = Math.min(2000, Math.max(intervalMs, 250) * 2 ** Math.min(failures, 4));
    }
    if (!stopped) timer = setTimeout(tick, delay);
  }

  tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
