/**
 * Finds the @usernames in a message and returns the ids of the room members they name.
 *
 * Encrypted rooms need this on the client: the server only sees ciphertext, so it cannot
 * read the names itself and trusts this list (limited to members) to know who to notify.
 * The matching rules mirror the server's parser: letters, digits, `_` and `-`, ignoring case.
 */
export function extractMentionIds(
  text: string,
  members: Array<{ user: string; username?: string }>,
  selfId?: string,
): string[] {
  const names = (text.match(/@([A-Za-z0-9_-]+)/g) || [])
    .map((m) => m.slice(1).replace(/-+$/, '').toLowerCase())
    .filter(Boolean);
  if (names.length === 0) return [];
  const wanted = new Set(names);
  const ids = new Set<string>();
  for (const m of members) {
    if (m.user !== selfId && m.username && wanted.has(m.username.toLowerCase())) ids.add(m.user);
  }
  return [...ids].slice(0, 20);
}
