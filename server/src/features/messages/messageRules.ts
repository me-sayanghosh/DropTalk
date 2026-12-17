import { User } from '../auth/user.model';

export const MAX_MESSAGE_LENGTH = 4000;
export const MAX_EMOJI_LENGTH = 32;

// Shared by the REST and Socket.IO send paths so slow mode cannot be bypassed
// by alternating transports.
const slowModeLastSent = new Map<string, number>();
const SLOW_MODE_PRUNE_THRESHOLD = 5000;
const SLOW_MODE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function pruneSlowModeEntries(now: number) {
  if (slowModeLastSent.size < SLOW_MODE_PRUNE_THRESHOLD) return;
  for (const [key, ts] of slowModeLastSent) {
    if (now - ts > SLOW_MODE_MAX_AGE_MS) slowModeLastSent.delete(key);
  }
}

/**
 * Returns the number of seconds the user still has to wait (0 when they may send).
 * When allowed, the send time is recorded.
 */
export function consumeSlowMode(roomId: string, userId: string, slowModeSeconds: number): number {
  if (!(slowModeSeconds > 0)) return 0;
  const key = `${roomId}:${userId}`;
  const now = Date.now();
  const last = slowModeLastSent.get(key);
  if (last && now - last < slowModeSeconds * 1000) {
    return Math.ceil((slowModeSeconds * 1000 - (now - last)) / 1000);
  }
  pruneSlowModeEntries(now);
  slowModeLastSent.set(key, now);
  return 0;
}

export function clearSlowModeState(): void {
  slowModeLastSent.clear();
}

type IdLike = { toString(): string };

/**
 * Checks whether a DM participant pair is blocked in either direction.
 * Returns an error message, or null when messaging is allowed.
 */
export async function getDMBlockError(senderId: string, partnerId: string): Promise<string | null> {
  const [sender, partner] = await Promise.all([
    User.findById(senderId).select('privacySettings.blockedUsers').lean(),
    User.findById(partnerId).select('privacySettings.blockedUsers').lean(),
  ]);
  const blockedBy = (partner?.privacySettings?.blockedUsers || []) as IdLike[];
  if (blockedBy.some((id) => id.toString() === senderId)) return 'You cannot message this user';
  const blocked = (sender?.privacySettings?.blockedUsers || []) as IdLike[];
  if (blocked.some((id) => id.toString() === partnerId)) {
    return 'You have blocked this user. Unblock to send a message.';
  }
  return null;
}
