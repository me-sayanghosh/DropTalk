import mongoose from 'mongoose';
import { User } from '../auth/user.model';
import { escapeRegex } from '../../shared/utils/helpers';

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
