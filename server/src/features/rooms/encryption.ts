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
