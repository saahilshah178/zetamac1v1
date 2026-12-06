// Tiny Redis client over the Upstash REST API (pipeline endpoint), with an
// in-memory fallback for local development when no credentials are configured.
//
// Usage:
//   const results = await pipeline([['GET', 'k'], ['HGETALL', 'h']]);
//   const value = await command('GET', 'k');
// Results mirror Redis replies (HGETALL returns a flat [field, value, ...] array;
// use toHash() to turn it into an object). A per-command error throws.
//
// The Redis instance is shared with other apps: callers should prefix keys with
// KEY_PREFIX ('zm:').

export const KEY_PREFIX = 'zm:';

export class StoreError extends Error {}

/** Build a store backed by the Upstash REST pipeline endpoint. */
export function createRestStore(url, token, fetchImpl = globalThis.fetch) {
  const base = String(url).replace(/\/+$/, '');
  return {
    kind: 'rest',
    async pipeline(commands) {
      if (!commands.length) return [];
      const body = JSON.stringify(commands.map((cmd) => cmd.map((a) => String(a))));
      const resp = await fetchImpl(`${base}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body,
      });
      let data;
      try {
        data = await resp.json();
      } catch {
        throw new StoreError(`Redis REST error: HTTP ${resp.status} (invalid JSON)`);
      }
      if (!resp.ok || !Array.isArray(data)) {
        const msg = data && data.error ? data.error : `HTTP ${resp.status}`;
        throw new StoreError(`Redis REST error: ${msg}`);
      }
      return data.map((item) => {
        if (item && item.error) throw new StoreError(`Redis error: ${item.error}`);
        return item ? item.result : null;
      });
    },
  };
}

/** Build an in-memory store supporting the subset of commands this app uses. */
export function createMemoryStore(now = () => Date.now()) {
  const data = new Map(); // key -> { type: 'string'|'hash', value, expiresAt: number|null }

  function live(key) {
    const entry = data.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= now()) {
      data.delete(key);
      return null;
    }
    return entry;
  }

  function hashEntry(key, create) {
    let entry = live(key);
    if (entry && entry.type !== 'hash') throw new StoreError('WRONGTYPE Operation against a key holding the wrong kind of value');
    if (!entry && create) {
      entry = { type: 'hash', value: new Map(), expiresAt: null };
      data.set(key, entry);
    }
    return entry;
  }

  function exec([rawName, ...rawArgs]) {
    const name = String(rawName).toUpperCase();
    const args = rawArgs.map((a) => String(a));
    switch (name) {
      case 'GET': {
        const entry = live(args[0]);
        if (!entry) return null;
        if (entry.type !== 'string') throw new StoreError('WRONGTYPE Operation against a key holding the wrong kind of value');
        return entry.value;
      }
      case 'SET': {
        const [key, value, ...opts] = args;
        let ex = null;
        let nx = false;
        for (let i = 0; i < opts.length; i++) {
          const o = opts[i].toUpperCase();
          if (o === 'EX') ex = Number(opts[++i]) * 1000;
          else if (o === 'PX') ex = Number(opts[++i]);
          else if (o === 'NX') nx = true;
          else throw new StoreError(`Unsupported SET option ${o}`);
        }
        if (nx && live(key)) return null;
        data.set(key, { type: 'string', value, expiresAt: ex !== null ? now() + ex : null });
        return 'OK';
      }
      case 'HSET': {
        const [key, ...pairs] = args;
        if (pairs.length === 0 || pairs.length % 2) throw new StoreError('wrong number of arguments for HSET');
        const entry = hashEntry(key, true);
        let added = 0;
        for (let i = 0; i < pairs.length; i += 2) {
          if (!entry.value.has(pairs[i])) added++;
          entry.value.set(pairs[i], pairs[i + 1]);
        }
        return added;
      }
      case 'HGET': {
        const entry = hashEntry(args[0], false);
        return entry && entry.value.has(args[1]) ? entry.value.get(args[1]) : null;
      }
      case 'HGETALL': {
        const entry = hashEntry(args[0], false);
        if (!entry) return [];
        const out = [];
        for (const [f, v] of entry.value) out.push(f, v);
        return out;
      }
      case 'HLEN': {
        const entry = hashEntry(args[0], false);
        return entry ? entry.value.size : 0;
      }
      case 'HDEL': {
        const [key, ...fields] = args;
        const entry = hashEntry(key, false);
        if (!entry) return 0;
        let removed = 0;
        for (const f of fields) if (entry.value.delete(f)) removed++;
        if (entry.value.size === 0) data.delete(key);
        return removed;
      }
      case 'EXPIRE': {
        const entry = live(args[0]);
        if (!entry) return 0;
        entry.expiresAt = now() + Number(args[1]) * 1000;
        return 1;
      }
      case 'DEL': {
        let removed = 0;
        for (const key of args) if (live(key) && data.delete(key)) removed++;
        return removed;
      }
      default:
        throw new StoreError(`Unsupported command ${name} in memory store`);
    }
  }

  return {
    kind: 'memory',
    async pipeline(commands) {
      return commands.map(exec);
    },
    _data: data,
  };
}

let defaultStore = null;

/** The process-wide store: REST if credentials are configured, else in-memory. */
export function getStore() {
  if (defaultStore) return defaultStore;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    defaultStore = createRestStore(url, token);
  } else {
    if (process.env.VERCEL) {
      console.warn('[store] No Redis credentials found; using in-memory store (state will not be shared between instances).');
    }
    defaultStore = createMemoryStore();
  }
  return defaultStore;
}

/** Override the process-wide store (tests). Pass null to reset to auto-detection. */
export function setStore(store) {
  defaultStore = store;
}

export function pipeline(commands) {
  return getStore().pipeline(commands);
}

export async function command(...args) {
  const [result] = await pipeline([args]);
  return result;
}

/** Convert a flat HGETALL reply into a plain object. Accepts objects as-is. */
export function toHash(reply) {
  if (!reply) return {};
  if (!Array.isArray(reply)) return { ...reply };
  const out = {};
  for (let i = 0; i + 1 < reply.length; i += 2) out[reply[i]] = reply[i + 1];
  return out;
}
