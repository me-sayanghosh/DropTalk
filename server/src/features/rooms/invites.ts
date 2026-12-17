import crypto from 'crypto';

/**
 * Invite links.
 *
 * A room has at most one invite link. Its settings are fixed when the link is created
 * (to change them, make a new link, which also retires the old one), and it can be:
 *  - time limited (`inviteExpiresAt`),
 *  - use limited (`inviteMaxUses`, counted when someone redeems it),
 *  - gated by admin approval (`inviteRequiresApproval`; defaults to on for private rooms).
 */

export const DEFAULT_INVITE_EXPIRY_HOURS = 24 * 7;
export const MAX_INVITE_EXPIRY_HOURS = 24 * 365;
export const MAX_INVITE_USES = 1000;

export function generateInviteCode(): string {
  return crypto.randomBytes(12).toString('hex');
}

interface InviteRoom {
  type?: string | null;
  inviteCode?: string | null;
  inviteExpiresAt?: Date | null;
  inviteMaxUses?: number | null;
  inviteUses?: number | null;
  inviteRequiresApproval?: boolean | null;
}

export function inviteRequiresApproval(room: InviteRoom): boolean {
  return typeof room.inviteRequiresApproval === 'boolean'
    ? room.inviteRequiresApproval
    : room.type === 'private';
}

export type InviteStatus = 'ok' | 'expired' | 'exhausted';

export function inviteStatus(room: InviteRoom, now = new Date()): InviteStatus {
  if (room.inviteExpiresAt && room.inviteExpiresAt <= now) return 'expired';
  if (room.inviteMaxUses != null && (room.inviteUses || 0) >= room.inviteMaxUses) return 'exhausted';
  return 'ok';
}

export function describeInvite(room: InviteRoom) {
  return {
    inviteCode: room.inviteCode || null,
    expiresAt: room.inviteExpiresAt || null,
    maxUses: room.inviteMaxUses ?? null,
    uses: room.inviteUses || 0,
    requiresApproval: inviteRequiresApproval(room),
  };
}

export interface InviteOptions {
  expiresAt: Date | null;
  maxUses: number | null;
  requiresApproval: boolean;
}

/** Validates the body of a "create invite link" request. */
export function parseInviteOptions(
  body: Record<string, unknown> | undefined,
  roomType: string | null | undefined,
  now = new Date(),
): { error: string } | { options: InviteOptions } {
  const { expiresInHours, maxUses, requiresApproval } = body || {};

  let expiresAt: Date | null;
  if (expiresInHours === undefined) {
    expiresAt = new Date(now.getTime() + DEFAULT_INVITE_EXPIRY_HOURS * 3600 * 1000);
  } else if (expiresInHours === null) {
    expiresAt = null;
  } else if (
    typeof expiresInHours === 'number' &&
    Number.isInteger(expiresInHours) &&
    expiresInHours >= 1 &&
    expiresInHours <= MAX_INVITE_EXPIRY_HOURS
  ) {
    expiresAt = new Date(now.getTime() + expiresInHours * 3600 * 1000);
  } else {
    return { error: `expiresInHours must be a whole number from 1 to ${MAX_INVITE_EXPIRY_HOURS}, or null` };
  }

  let uses: number | null = null;
  if (maxUses !== undefined && maxUses !== null) {
    if (typeof maxUses !== 'number' || !Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_INVITE_USES) {
      return { error: `maxUses must be a whole number from 1 to ${MAX_INVITE_USES}, or null` };
    }
    uses = maxUses;
  }

  let approval: boolean;
  if (requiresApproval === undefined) {
    approval = roomType === 'private';
  } else if (typeof requiresApproval === 'boolean') {
    approval = requiresApproval;
  } else {
    return { error: 'requiresApproval must be true or false' };
  }

  return { options: { expiresAt, maxUses: uses, requiresApproval: approval } };
}
