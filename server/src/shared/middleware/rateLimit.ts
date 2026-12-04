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
    const checkMulti = redis.multi();
    checkMulti.zremrangebyscore(key, 0, windowStart);
    checkMulti.zcard(key);
    const checkResults = await checkMulti.exec();
    const count = Number(checkResults?.[1]?.[1] ?? 0);
    if (count >= max) {
      return false;
    }

    const recordMulti = redis.multi();
    recordMulti.zadd(key, now, `${now}:${Math.random()}`);
    recordMulti.pexpire(key, windowMs);
    await recordMulti.exec();
    return true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[ratelimit] redis error:', msg);
    return true;
  }
}
