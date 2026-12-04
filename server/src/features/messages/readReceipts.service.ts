import redis from '../../shared/config/redis';

export interface ReadReceipt {
  messageId: string;
  timestamp: number;
}

async function scanReceiptKeys(pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [nextCursor, found] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = nextCursor;
    keys.push(...found);
  } while (cursor !== '0');
  return keys;
}

export async function setLastRead(roomId: string, userId: string, messageId: string) {
  const key = `readreceipt:${roomId}:${userId}`;
  const data = JSON.stringify({ messageId, timestamp: Date.now() });
  await redis.set(key, data);
}

export async function getLastRead(roomId: string, userId: string): Promise<ReadReceipt | null> {
  const raw = await redis.get(`readreceipt:${roomId}:${userId}`);
  return raw ? (JSON.parse(raw) as ReadReceipt) : null;
}

export async function getReadReceiptsForRoom(roomId: string): Promise<Record<string, ReadReceipt>> {
  const keys = await scanReceiptKeys(`readreceipt:${roomId}:*`);
  const result: Record<string, ReadReceipt> = {};
  for (const key of keys) {
    const userId = key.split(':').pop();
    if (!userId) continue;
    const raw = await redis.get(key);
    if (raw) {
      result[userId] = JSON.parse(raw) as ReadReceipt;
    }
  }
  return result;
}

export async function removeReadReceiptsForRoom(roomId: string) {
  const keys = await scanReceiptKeys(`readreceipt:${roomId}:*`);
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}
