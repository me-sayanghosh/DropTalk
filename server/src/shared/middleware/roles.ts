import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { Room } from '../../features/rooms/room.model';
import { ROLE_HIERARCHY } from '../utils/constants';

type RoleName = keyof typeof ROLE_HIERARCHY;

function withRoomMemberCheck(
  predicate: (role: string) => boolean,
  forbiddenMessage: string,
  logTag: string
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const roomId = typeof req.params.roomId === 'string' ? req.params.roomId : '';
      if (!roomId || !mongoose.Types.ObjectId.isValid(roomId)) {
        return res.status(400).json({ error: 'valid roomId required' });
      }

      const room = await Room.findById(roomId);
      if (!room) return res.status(404).json({ error: 'room not found' });

      const memberEntry = room.members.find((m) => m.user.toString() === req.user?.id);
      if (!memberEntry) return res.status(403).json({ error: 'not a member of this room' });

      if (!predicate(memberEntry.role)) {
        return res.status(403).json({ error: forbiddenMessage });
      }

      req.room = room;
      req.roomMember = memberEntry;
      next();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[roles] ${logTag} error:`, msg);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

export function requireRole(...allowedRoles: string[]) {
  return withRoomMemberCheck(
    (role) => allowedRoles.length === 0 || allowedRoles.includes(role),
    `requires role: ${allowedRoles.join(' or ')}`,
    'requireRole'
  );
}

export function requireAtLeastRole(minRole: RoleName) {
  return withRoomMemberCheck(
    (role) => (ROLE_HIERARCHY[role as RoleName] || 0) >= ROLE_HIERARCHY[minRole],
    `requires at least ${minRole} role`,
    'requireAtLeastRole'
  );
}
