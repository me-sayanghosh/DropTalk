/**
 * Per-room permissions an admin (owner or moderator) can hand to everyone or keep for
 * admins. Owners and moderators can always do all of these.
 *
 * Rooms created before permissions existed have nothing stored, so they resolve to the
 * behaviour they always had (anyone could pin; only admins edited info or saw the link).
 * New rooms start stricter: only admins pin.
 */

export const PERMISSION_KEYS = ['pinMessages', 'sendMedia', 'editInfo', 'shareInvite'] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];
export type PermissionLevel = 'everyone' | 'admins';
export type RoomPermissions = Record<PermissionKey, PermissionLevel>;

const LEGACY_DEFAULTS: RoomPermissions = {
  pinMessages: 'everyone',
  sendMedia: 'everyone',
  editInfo: 'admins',
  shareInvite: 'admins',
};

/** Stored on every group created from now on. */
export const NEW_ROOM_PERMISSIONS: Partial<RoomPermissions> = { pinMessages: 'admins' };

type RoomWithPermissions = {
  isDM?: boolean | null;
  permissions?: Partial<Record<PermissionKey, string | null>> | null;
};

export function isAdminRole(role?: string | null): boolean {
  return role === 'owner' || role === 'moderator';
}

export function resolvePermissions(room: RoomWithPermissions): RoomPermissions {
  const stored = room.permissions || {};
  const out = { ...LEGACY_DEFAULTS };
  for (const key of PERMISSION_KEYS) {
    const value = stored[key];
    if (value === 'everyone' || value === 'admins') out[key] = value;
  }
  return out;
}

/** Whether a member with this role may do `key` in the room. DMs have no admins, so everyone may. */
export function memberCan(room: RoomWithPermissions, role: string | null | undefined, key: PermissionKey): boolean {
  if (room.isDM) return true;
  if (isAdminRole(role)) return true;
  return resolvePermissions(room)[key] === 'everyone';
}

export function parsePermissionUpdate(input: unknown): { value: Partial<RoomPermissions> } | { error: string } {
  if (input === undefined) return { value: {} };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'permissions must be an object' };
  const value: Partial<RoomPermissions> = {};
  for (const [key, level] of Object.entries(input as Record<string, unknown>)) {
    if (!(PERMISSION_KEYS as readonly string[]).includes(key)) return { error: `unknown permission: ${key}` };
    if (level !== 'everyone' && level !== 'admins') return { error: `${key} must be "everyone" or "admins"` };
    value[key as PermissionKey] = level;
  }
  return { value };
}

/** Error text when a non-admin sends files, voice notes or a location where only admins may. */
export function mediaPermissionError(
  room: RoomWithPermissions,
  role: string | null | undefined,
  content: { attachments?: unknown; location?: unknown; isVoiceNote?: unknown },
): string | null {
  const hasMedia =
    (Array.isArray(content.attachments) && content.attachments.length > 0) ||
    !!content.location ||
    !!content.isVoiceNote;
  if (!hasMedia || memberCan(room, role, 'sendMedia')) return null;
  return 'Only admins can send files, voice notes or locations in this group';
}
