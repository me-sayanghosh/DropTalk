import redis from '../config/redis';

export async function checkSocketRateLimit(
  userId: string,
  action: string,
  { windowMs = 60000, max = 30 }: { windowMs?: number; max?: number } = {}
): Promise<boolean> {
  const key = `ratelimit:socket:${action}:${userId}`;
  const now = Date.now();
  const windowStart = now - windowMs;

  try {
    const multi = redis.multi();
    multi.zremrangebyscore(key, 0, windowStart);
    multi.zadd(key, now, `${now}:${Math.random()}`);
    multi.zcard(key);
    multi.pexpire(key, windowMs);
    const results = await multi.exec();
    const count = Number(results?.[2]?.[1] ?? 0);
    return count <= max;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[ratelimit] redis error:', msg);
    return true;
  }
}
