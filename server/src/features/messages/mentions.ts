import mongoose from 'mongoose';
import { User } from '../auth/user.model';
import { escapeRegex } from '../../shared/utils/helpers';
import { isEncryptedRoom } from '../rooms/encryption';

const MAX_MENTIONS_PER_MESSAGE = 20;

/** Extracts unique @username tokens (usernames may contain letters, digits, `_` and `-`). */
export function parseMentions(text: string): string[] {
  const matches = text.match(/@([A-Za-z0-9_-]+)/g) || [];
  const names = matches
    .map((m) => m.slice(1).replace(/-+$/, '').toLowerCase())
    .filter(Boolean);
  return [...new Set(names)].slice(0, MAX_MENTIONS_PER_MESSAGE);
}

/**
 * Resolves mentioned usernames to user ids.
 *
 * - Matching is case-insensitive (usernames keep their original casing in the DB).
 * - Only members of the room are returned, so mentioning an outsider can neither
 *   notify them nor leak the room name / message text to them.
 */
export async function resolveMentionIds(
  usernames: string[],
  senderId: string,
  roomMemberIds: Iterable<{ toString(): string }>,
): Promise<mongoose.Types.ObjectId[]> {
  if (usernames.length === 0) return [];
  const memberSet = new Set<string>();
  for (const id of roomMemberIds) memberSet.add(id.toString());

  const users = await User.find({
    username: { $in: usernames.map((u) => new RegExp(`^${escapeRegex(u)}$`, 'i')) },
  })
    .select('_id')
    .lean();

  return users
    .map((u) => u._id as mongoose.Types.ObjectId)
    .filter((id) => id.toString() !== senderId && memberSet.has(id.toString()));
}

/**
 * In an encrypted room the server only sees ciphertext, so it cannot read @names out of
 * the text. The sender's client lists who it mentioned instead. Only ids of other room
 * members are kept, so this cannot notify an outsider.
 */
export function explicitMentionIds(
  requested: unknown,
  senderId: string,
  roomMemberIds: Iterable<{ toString(): string }>,
): mongoose.Types.ObjectId[] {
  if (!Array.isArray(requested)) return [];
  const memberSet = new Set<string>();
  for (const id of roomMemberIds) memberSet.add(id.toString());

  const result = new Map<string, mongoose.Types.ObjectId>();
  for (const raw of requested) {
    if (result.size >= MAX_MENTIONS_PER_MESSAGE) break;
    const id = typeof raw === 'string' ? raw : '';
    if (!mongoose.Types.ObjectId.isValid(id) || id === senderId || !memberSet.has(id)) continue;
    result.set(id, new mongoose.Types.ObjectId(id));
  }
  return [...result.values()];
}

/** Mentions for a new message: listed by the client in encrypted rooms, parsed from the text elsewhere. */
export async function mentionsForMessage(
  room: { type?: string | null; isDM?: boolean | null; dmEncrypted?: boolean | null; members?: Array<{ user: { toString(): string } }> },
  text: string,
  requested: unknown,
  senderId: string,
): Promise<mongoose.Types.ObjectId[]> {
  const memberIds = (room.members || []).map((m) => m.user);
  if (isEncryptedRoom(room)) return explicitMentionIds(requested, senderId, memberIds);
  return resolveMentionIds(parseMentions(text), senderId, memberIds);
}
