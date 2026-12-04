import Redis from 'ioredis';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

let redis: any;
let usingFallback = false;

/**
 * Lightweight in-memory fallback that mirrors the tiny slice of the ioredis
 * API actually used by the app (hset, hget, hmget, sadd, srem, smembers,
 * set, get, del, incr, decr, scan, zadd, zcard, zremrangebyscore, pexpire,
 * multi, duplicate, quit, disconnect).
 *
 * This is NOT a production-grade Redis replacement — it simply lets the
 * server boot and run locally when Redis is not installed.
 */
class InMemoryRedis {
  _kv = new Map<string, string>();
  _hash = new Map<string, Map<string, string>>();
  _set = new Map<string, Set<string>>();
  _zset = new Map<string, Map<string, number>>();
  _timers = new Map<string, ReturnType<typeof setTimeout>>();

  /* ── helpers ── */
  _expire(key: string, ms: number) {
    if (this._timers.has(key)) clearTimeout(this._timers.get(key));
    const timer = setTimeout(() => {
      this._kv.delete(key);
      this._hash.delete(key);
      this._set.delete(key);
      this._zset.delete(key);
      this._timers.delete(key);
    }, ms);
    timer.unref?.();
    this._timers.set(key, timer);
  }

  /* ── string commands ── */
  async set(key: string, value: string, ...args: unknown[]) {
    const upperArgs = args.map((a) => (typeof a === 'string' ? a.toUpperCase() : a));
    if (upperArgs.includes('NX') && this._kv.has(key)) {
      return null;
    }
    this._kv.set(key, String(value));
    const pxIdx = upperArgs.indexOf('PX');
    if (pxIdx !== -1 && args[pxIdx + 1] != null) {
      this._expire(key, Number(args[pxIdx + 1]));
    }
    const exIdx = upperArgs.indexOf('EX');
    if (exIdx !== -1 && args[exIdx + 1] != null) {
      this._expire(key, Number(args[exIdx + 1]) * 1000);
    }
    return 'OK';
  }
  async get(key) { return this._kv.get(key) ?? null; }
  async del(...keys) {
    let count = 0;
    for (const k of keys) {
      if (this._kv.delete(k) || this._hash.delete(k) || this._set.delete(k) || this._zset.delete(k)) count++;
      if (this._timers.has(k)) { clearTimeout(this._timers.get(k)); this._timers.delete(k); }
    }
    return count;
  }
  async incr(key) {
    const v = (parseInt(this._kv.get(key) || '0', 10) || 0) + 1;
    this._kv.set(key, String(v));
    return v;
  }
  async decr(key) {
    const v = (parseInt(this._kv.get(key) || '0', 10) || 0) - 1;
    this._kv.set(key, String(v));
    return v;
  }

  /* ── hash commands ── */
  async hset(key, field, value) {
    if (!this._hash.has(key)) this._hash.set(key, new Map());
    this._hash.get(key).set(field, value);
    return 1;
  }
  async hget(key, field) { return this._hash.get(key)?.get(field) ?? null; }
  async hmget(key, ...fields) {
    const m = this._hash.get(key);
    return fields.map(f => m?.get(f) ?? null);
  }
  async hdel(key, ...fields) {
    const m = this._hash.get(key);
    if (!m) return 0;
    let count = 0;
    for (const f of fields) {
      if (m.delete(f)) count++;
    }
    return count;
  }
  async hgetall(key) {
    const m = this._hash.get(key);
    if (!m) return {};
    const res: Record<string, string> = {};
    for (const [k, v] of m) {
      res[k] = String(v);
    }
    return res;
  }
  async hexists(key, field) {
    return this._hash.get(key)?.has(field) ? 1 : 0;
  }

  /* ── set commands ── */
  async sadd(key, ...members) {
    if (!this._set.has(key)) this._set.set(key, new Set());
    const s = this._set.get(key);
    let added = 0;
    for (const m of members) { if (!s.has(m)) { s.add(m); added++; } }
    return added;
  }
  async srem(key, ...members) {
    const s = this._set.get(key);
    if (!s) return 0;
    let removed = 0;
    for (const m of members) { if (s.delete(m)) removed++; }
    return removed;
  }
  async smembers(key) { return [...(this._set.get(key) || [])]; }

  /* ── sorted set commands ── */
  async zadd(key, score, member) {
    if (!this._zset.has(key)) this._zset.set(key, new Map());
    this._zset.get(key).set(member, score);
    return 1;
  }
  async zcard(key) { return this._zset.get(key)?.size ?? 0; }
  async zremrangebyscore(key, min, max) {
    const m = this._zset.get(key);
    if (!m) return 0;
    let removed = 0;
    for (const [member, score] of m) {
      if (score >= min && score <= max) { m.delete(member); removed++; }
    }
    return removed;
  }
  async pexpire(key, ms) { this._expire(key, ms); return 1; }
  async expire(key, seconds) { this._expire(key, Number(seconds) * 1000); return 1; }

  /* ── scan (simplified) ── */
  async scan(_cursor: string | number, _match?: string, pattern = '*', _count?: string, _countVal?: number) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    const allKeys = [
      ...this._kv.keys(),
      ...this._hash.keys(),
      ...this._set.keys(),
      ...this._zset.keys(),
    ];
    const matched = allKeys.filter(k => regex.test(k));
    return ['0', matched];
  }

  /* ── multi / pipeline ── */
  multi() {
    const commands = [];
    const self = this;
    const chain = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'exec') {
          return async () => {
            const results = [];
            for (const [method, args] of commands) {
              try {
                const result = await self[method](...args);
                results.push([null, result]);
              } catch (err) {
                results.push([err, null]);
              }
            }
            return results;
          };
        }
        return (...args) => {
          commands.push([prop, args]);
          return chain;
        };
      },
    });
    return chain;
  }

  /* ── connection stubs ── */
  duplicate() { return this; }
  on(_event: string, _fn: (...args: unknown[]) => void) { return this; }
  async quit() {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
  }
  disconnect() {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
  }
}

try {
  redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      if (times > 3) return null;           // stop retrying after 3 attempts
      return Math.min(times * 200, 2000);
    },
    lazyConnect: true,                      // don't connect until first command
  });

  // Register error handler BEFORE connecting to prevent unhandled error events
  redis.on('error', () => {});

  // Attempt connection — if it fails, fall back to in-memory
  await redis.connect().catch(() => {
    throw new Error('Redis unavailable');
  });

  // Replace the no-op handler with a real one
  redis.removeAllListeners('error');
  redis.on('error', (err) => console.error('[redis] error:', err.message));
  console.log('[redis] connected');
} catch {
  // Clean up the failed ioredis instance to stop retry loops
  if (redis && typeof redis.disconnect === 'function') {
    try { redis.disconnect(); } catch {}
  }
  console.warn('[redis] not available — using in-memory fallback (fine for local dev)');
  redis = new InMemoryRedis();
  usingFallback = true;
}

export { usingFallback };
export default redis;
