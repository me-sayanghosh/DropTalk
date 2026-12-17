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
        // The sender's own idea of the size would be the real, unpadded one.
        size: 0,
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

/**
 * Text in an encrypted room is base64 ciphertext, padded to hide its length, so it is
 * longer than what was typed. The real limit is enforced on the typed text by the client;
 * the server only caps the ciphertext at something generous.
 */
export const MAX_ENCRYPTED_MESSAGE_LENGTH = 32000;
export const MAX_EXTRAS_LENGTH = 8192;

type RoomLike = { type?: string | null; isDM?: boolean | null; dmEncrypted?: boolean | null };

/** Applies the normal length cap once the room is known (the early check uses the larger cap). */
export function messageLengthError(room: RoomLike, text: string): string | null {
  if (isEncryptedRoom(room)) return text.length > MAX_ENCRYPTED_MESSAGE_LENGTH ? 'message is too long' : null;
  return text.length > MAX_MESSAGE_LENGTH ? `message must be ${MAX_MESSAGE_LENGTH} characters or fewer` : null;
}

/**
 * Captions, locations and voice waveforms describe what a message contains. In an
 * encrypted room they must travel inside `extras` (encrypted by the sender) instead of
 * as readable fields, and `extras` makes no sense anywhere else.
 */
export function sealedContentError(
  room: RoomLike,
  body: {
    caption?: unknown;
    location?: unknown;
    voiceWaveform?: unknown;
    voiceDuration?: unknown;
    forwardedFrom?: unknown;
    extras?: unknown;
  },
): string | null {
  const hasExtras = body.extras !== undefined && body.extras !== null && body.extras !== '';
  if (!isEncryptedRoom(room)) {
    return hasExtras ? 'extras are only allowed in encrypted rooms' : null;
  }
  if (hasExtras && (typeof body.extras !== 'string' || body.extras.length > MAX_EXTRAS_LENGTH)) {
    return 'invalid extras';
  }
  if (typeof body.caption === 'string' && body.caption.length > 0) return 'captions must be encrypted in this room';
  if (body.location) return 'locations must be encrypted in this room';
  if (Array.isArray(body.voiceWaveform) && body.voiceWaveform.length > 0) return 'voice details must be encrypted in this room';
  if (typeof body.voiceDuration === 'number' && body.voiceDuration > 0) return 'voice details must be encrypted in this room';
  if (body.forwardedFrom) return 'forwarding is not available in encrypted rooms';
  return null;
}

/** The extras to store: only meaningful (and only kept) in encrypted rooms. */
export function extrasToStore(room: RoomLike, extras: unknown): string {
  return isEncryptedRoom(room) && typeof extras === 'string' ? extras : '';
}

/**
 * Reactions. In an encrypted room the emoji says how people feel about a message, so the
 * sender seals it: "rx1.<tag>.<ciphertext>". The tag is a keyed hash of the emoji, the
 * same for everyone in the room, so the server can still group and toggle reactions
 * without knowing which emoji they are.
 */
const SEALED_REACTION_RE = /^rx1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9+/]{16,200}={0,2})$/;

export interface ParsedReaction {
  ok: boolean;
  emoji: string;
  key: string;
  error: string;
}

const rejectReaction = (error: string): ParsedReaction => ({ ok: false, emoji: '', key: '', error });

export function parseReaction(room: { type?: string | null; isDM?: boolean | null; dmEncrypted?: boolean | null }, raw: unknown): ParsedReaction {
  if (typeof raw !== 'string' || !raw.trim()) return rejectReaction('Emoji required');
  const emoji = raw.trim();
  if (isEncryptedRoom(room)) {
    const match = SEALED_REACTION_RE.exec(emoji);
    if (!match) return rejectReaction('reactions must be encrypted in this room');
    return { ok: true, emoji, key: match[1], error: '' };
  }
  if (emoji.length > MAX_EMOJI_LENGTH || emoji.startsWith('rx1.')) return rejectReaction('invalid emoji');
  return { ok: true, emoji, key: emoji, error: '' };
}

/** What identifies a stored reaction when deciding whether two are "the same". */
export function reactionKey(stored: string): string {
  const match = SEALED_REACTION_RE.exec(stored);
  return match ? match[1] : stored;
}

export function reactionNotificationTitle(
  room: { type?: string | null; isDM?: boolean | null; dmEncrypted?: boolean | null },
  username: string,
  emoji: string,
): string {
  return isEncryptedRoom(room) ? `@${username} reacted to your message` : `@${username} reacted with ${emoji}`;
}
