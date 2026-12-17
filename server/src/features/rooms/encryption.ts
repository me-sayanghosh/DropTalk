/**
 * Whether a room's messages and files are end-to-end encrypted.
 *
 * Private channels always are. Direct messages are stored as `type: 'private'` too, but
 * DMs created before encryption existed hold plaintext, so a DM only counts when it was
 * created with a room key (`dmEncrypted`).
 */
export function isEncryptedRoom(room: {
  type?: string | null;
  isDM?: boolean | null;
  dmEncrypted?: boolean | null;
}): boolean {
  if (room.type !== 'private') return false;
  return room.isDM ? room.dmEncrypted === true : true;
}

/**
 * A group's topic and description say what the group is about, so in encrypted groups
 * the creator's browser seals them with the room key. The server stores the opaque
 * string and cannot tell what it says.
 */
export const SEALED_ROOM_TEXT_PREFIX = 'enc:v1:';
export const MAX_SEALED_ROOM_TEXT = 2048;

export function isSealedRoomText(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(SEALED_ROOM_TEXT_PREFIX);
}

/** Text safe to show without a key: sealed values mean nothing to someone who cannot open them. */
export function readableRoomText(value: string | null | undefined): string {
  return isSealedRoomText(value) ? '' : value || '';
}

/** Error text when a topic/description is not acceptable for this room, otherwise null. */
export function roomTextError(
  room: { type?: string | null; isDM?: boolean | null },
  value: unknown,
  label: string,
): string | null {
  if (typeof value !== 'string') return `${label} must be text`;
  if (value === '') return null;
  if (room.type === 'private' && !room.isDM) {
    if (!isSealedRoomText(value)) return `${label} must be encrypted in this group`;
    if (value.length > MAX_SEALED_ROOM_TEXT) return `${label} is too long`;
  }
  return null;
}
