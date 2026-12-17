import { Router, type Response } from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../../shared/middleware/auth';
import { Room } from '../rooms/room.model';
import { User } from '../auth/user.model';
import { getErrorMessage } from '../../shared/utils/helpers';
import { MAX_KEY_ENVELOPE_LENGTH, currentKeyEpoch, entryEpoch, upsertRoomKey } from './keyRotation';

const router = Router();
router.use(requireAuth);

router.param('roomId', (_req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid roomId' });
  }
  next();
});

async function requireMemberRoom(roomId: string, userId: string, res: Response) {
  const room = await Room.findById(roomId);
  if (!room) {
    res.status(404).json({ error: 'room not found' });
    return null;
  }
  if ((room.bannedUsers || []).some((b) => b.user.toString() === userId)) {
    res.status(403).json({ error: 'you are banned from this room' });
    return null;
  }
  const member = room.members.find((m) => m.user.toString() === userId);
  if (!member) {
    res.status(403).json({ error: 'not a member' });
    return null;
  }
  return { room, member };
}

router.post('/:roomId/keys', async (req, res) => {
  try {
    const { encryptedKey, targetUserId } = req.body || {};
    if (!encryptedKey || typeof encryptedKey !== 'string') {
      return res.status(400).json({ error: 'encryptedKey required' });
    }

    const access = await requireMemberRoom(String(req.params.roomId), req.user.id, res);
    if (!access) return;
    const { room, member } = access;

    const effectiveUserId = targetUserId ? String(targetUserId) : req.user.id;
    if (targetUserId && effectiveUserId !== req.user.id) {
      if (member.role !== 'owner' && member.role !== 'moderator') {
        return res.status(403).json({ error: 'only owner or moderator can store keys for other members' });
      }
      if (!mongoose.Types.ObjectId.isValid(effectiveUserId)) {
        return res.status(400).json({ error: 'invalid targetUserId' });
      }
      if (!room.members.some((m) => m.user.toString() === effectiveUserId)) {
        return res.status(404).json({ error: 'target user is not a member of this room' });
      }
    }

    const latest = currentKeyEpoch(room);
    const epoch = req.body?.epoch === undefined ? latest : Number(req.body.epoch);
    if (!Number.isInteger(epoch) || epoch < 1 || epoch > latest) {
      return res.status(400).json({ error: 'invalid key epoch' });
    }
    if (encryptedKey.length > MAX_KEY_ENVELOPE_LENGTH) {
      return res.status(400).json({ error: 'encryptedKey too large' });
    }
    upsertRoomKey(room, effectiveUserId, encryptedKey, epoch);

    await room.save();
    res.json({ ok: true });
  } catch (err) {
    console.error('[keys] store error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:roomId/keys', async (req, res) => {
  try {
    const access = await requireMemberRoom(String(req.params.roomId), req.user.id, res);
    if (!access) return;

    const myKeys = access.room.encryptedKeys
      .filter((ek) => ek.user.toString() === req.user.id)
      .map((ek) => ({ key: ek.key, keyId: ek.keyId, epoch: entryEpoch(ek) }));
    res.json({ encryptedKeys: myKeys, epoch: currentKeyEpoch(access.room) });
  } catch (err) {
    console.error('[keys] fetch error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:roomId/keys/all', async (req, res) => {
  try {
    const access = await requireMemberRoom(String(req.params.roomId), req.user.id, res);
    if (!access) return;

    const keys = access.room.encryptedKeys.map((ek) => ({
      user: ek.user.toString(),
      key: ek.key,
    }));
    res.json({ keys });
  } catch (err) {
    console.error('[keys] fetch-all error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Public keys of every member, for comparing safety numbers. Members only.
router.get('/:roomId/identity-keys', async (req, res) => {
  try {
    const access = await requireMemberRoom(String(req.params.roomId), req.user.id, res);
    if (!access) return;
    const users = await User.find({ _id: { $in: access.room.members.map((m) => m.user) } })
      .select('username +publicKeyJwk +publicKeyUpdatedAt')
      .lean();
    res.json({
      keys: users.map((u) => ({
        userId: u._id.toString(),
        username: u.username,
        publicKeyJwk: u.publicKeyJwk || null,
        updatedAt: u.publicKeyUpdatedAt || null,
      })),
    });
  } catch (err) {
    console.error('[keys] identity-keys error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
