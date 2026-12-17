import { User } from '../auth/user.model';
import { isEncryptedRoom } from '../rooms/encryption';

export const MAX_MESSAGE_LENGTH = 4000;
export const MAX_EMOJI_LENGTH = 32;

export const ENCRYPTED_PREVIEW = 'Encrypted message';

/**
 * Text that is safe to put in notifications and previews. In a private room `text` is
 * ciphertext the server cannot read, so it is replaced with a placeholder instead of
 * being stored in the notification (where it would show as gibberish and linger).
 */
export function previewForRoom(
  room: { type?: string | null; isDM?: boolean | null; dmEncrypted?: boolean | null },
  text: string | null | undefined,
  max = 100,
  emptyFallback = 'Sent an attachment',
): string {
  if (!text) return emptyFallback;
  if (isEncryptedRoom(room)) return ENCRYPTED_PREVIEW;
  return text.substring(0, max);
}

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

export interface SanitizedAttachment {
  url: string;
  filename: string;
  fileType: 'image' | 'video' | 'audio' | 'document';
  mimeType: string;
  size: number;
  encrypted?: boolean;
  meta?: string;
}

const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MAX_ATTACHMENT_META_LENGTH = 4096;
const ATTACHMENT_URL_REGEX = /^\/uploads\/[A-Za-z0-9._-]+$/;
const ATTACHMENT_FILE_TYPES = ['image', 'video', 'audio', 'document'] as const;

/**
 * Attachments must reference files served from our own /uploads directory.
 * Accepting arbitrary URLs let senders embed third-party tracking resources
 * (leaking recipients' IPs) and oversized/ill-shaped payloads straight into
 * Mongo. Returns null when the payload is invalid.
 */
export function sanitizeAttachments(raw: unknown): SanitizedAttachment[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) return null;

  const cleaned: SanitizedAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const a = item as Record<string, unknown>;
    if (typeof a.url !== 'string' || !ATTACHMENT_URL_REGEX.test(a.url)) return null;

    if (a.encrypted === true) {
      // The server cannot see inside, so reveal nothing: real name, type and size live in `meta`.
      if (typeof a.meta !== 'string' || !a.meta || a.meta.length > MAX_ATTACHMENT_META_LENGTH) return null;
      cleaned.push({
        url: a.url,
        filename: 'encrypted',
        fileType: 'document',
        mimeType: 'application/octet-stream',
        size: typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? a.size : 0,
        encrypted: true,
        meta: a.meta,
      });
      continue;
    }
    const filename = typeof a.filename === 'string' && a.filename.trim() ? a.filename.trim().slice(0, 255) : a.url.split('/').pop() || 'file';
    const fileType = ATTACHMENT_FILE_TYPES.includes(a.fileType as (typeof ATTACHMENT_FILE_TYPES)[number])
      ? (a.fileType as SanitizedAttachment['fileType'])
      : 'document';
    cleaned.push({
      url: a.url,
      filename,
      fileType,
      mimeType: typeof a.mimeType === 'string' ? a.mimeType.slice(0, 100) : '',
      size: typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? a.size : 0,
    });
  }
  return cleaned;
}

/**
 * Files in a private room must be encrypted by the sender (otherwise they would sit in
 * /uploads as readable plaintext), and encrypted files only make sense in private rooms.
 * Returns an error message, or null when the attachments are acceptable for the room.
 */
export function attachmentRoomError(
  room: { type?: string | null; isDM?: boolean | null; dmEncrypted?: boolean | null },
  attachments: SanitizedAttachment[],
): string | null {
  if (attachments.length === 0) return null;
  if (isEncryptedRoom(room)) {
    if (attachments.some((a) => !a.encrypted)) return 'attachments in private rooms must be encrypted';
  } else if (attachments.some((a) => a.encrypted)) {
    return 'encrypted attachments are only allowed in private rooms';
  }
  return null;
}
