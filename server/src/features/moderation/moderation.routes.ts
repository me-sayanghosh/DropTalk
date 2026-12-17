import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../../shared/middleware/auth';
import { requireRole, requireAtLeastRole } from '../../shared/middleware/roles';
import { Message } from '../messages/message.model';
import { User } from '../auth/user.model';
import { getIO, kickUserFromRoomSockets, toPublicSocketUser } from '../../shared/socket/index';
import { attachmentUrls, purgeUploadsInBackground } from '../upload/uploadCleanup';
import { cacheService } from '../../shared/cache/cache.service';
import { escapeRegex, getErrorMessage } from '../../shared/utils/helpers';
import { announceKeyRotationNeeded, bumpKeyEpoch, currentKeyEpoch } from '../keys/keyRotation';

const router = Router();
router.use(requireAuth);

router.param('roomId', (_req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid roomId' });
  }
  next();
});

router.param('userId', (_req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid userId' });
  }
  next();
});

router.param('messageId', (_req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid messageId' });
  }
  next();
});

interface RoomMemberRef {
  user: { toString(): string };
  role: string;
  muted?: boolean;
  joinedAt?: Date;
}

interface RoomBanRef {
  user: { toString(): string };
  bannedAt?: Date;
}

async function notifyRoomKick(roomIdStr: string, userId: string, banned: boolean) {
  const io = getIO();
  if (!io) return;

  await kickUserFromRoomSockets(io, roomIdStr, userId, banned);
  const remaining = await io.in(roomIdStr).fetchSockets();
  const seen = new Set<string>();
  const online: NonNullable<ReturnType<typeof toPublicSocketUser>>[] = [];
  for (const s of remaining) {
    const pub = toPublicSocketUser(s.user);
    if (pub && !seen.has(pub.id)) {
      seen.add(pub.id);
      online.push(pub);
    }
  }
  io.to(roomIdStr).emit('room:online', {
    roomId: roomIdStr,
    online,
  });
}

router.post('/:roomId/members/:userId/kick', requireAtLeastRole('moderator'), async (req, res) => {
  try {
    const userId = String(req.params.userId);
    const { ban } = req.body || {};
    const room = req.room;

    const target = room.members.find((m: RoomMemberRef) => m.user.toString() === userId);
    if (!target) return res.status(404).json({ error: 'user not a member' });
    if (target.role === 'owner') return res.status(403).json({ error: 'cannot kick the owner' });

    if (req.roomMember.role === 'moderator' && target.role === 'moderator') {
      return res.status(403).json({ error: 'moderators cannot kick other moderators' });
    }

    if (ban) {
      const alreadyBanned = (room.bannedUsers || []).some((b: RoomBanRef) => b.user.toString() === userId);
      if (!alreadyBanned) {
        room.bannedUsers.push({ user: userId, bannedAt: new Date(), bannedBy: req.user.id });
      }
    }

    room.members.pull({ user: userId });
    room.encryptedKeys?.pull({ user: userId });
    const rotate = bumpKeyEpoch(room);
    await room.save();

    await notifyRoomKick(room._id.toString(), userId, !!ban);
    if (rotate) announceKeyRotationNeeded(getIO(), room._id.toString(), currentKeyEpoch(room));
    res.json({ ok: true, kicked: userId, banned: !!ban });
  } catch (err) {
    console.error('[moderation] kick error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/members/:userId/mute', requireAtLeastRole('moderator'), async (req, res) => {
  try {
    const userId = String(req.params.userId);
    const room = req.room;

    const target = room.members.find((m: RoomMemberRef) => m.user.toString() === userId);
    if (!target) return res.status(404).json({ error: 'user not a member' });
    if (target.role === 'owner') return res.status(403).json({ error: 'cannot mute the owner' });

    if (req.roomMember.role === 'moderator' && target.role === 'moderator') {
      return res.status(403).json({ error: 'moderators cannot mute other moderators' });
    }

    target.muted = !target.muted;
    await room.save();

    res.json({ ok: true, userId, muted: target.muted });
  } catch (err) {
    console.error('[moderation] mute error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/members/:userId/role', requireRole('owner'), async (req, res) => {
  try {
    const userId = String(req.params.userId);
    const { role } = req.body || {};
    const room = req.room;

    if (userId === req.user.id) {
      return res.status(400).json({ error: 'cannot change your own role' });
    }
    if (!['owner', 'moderator', 'member'].includes(role)) {
      return res.status(400).json({ error: 'role must be owner, moderator or member' });
    }

    const target = room.members.find((m: RoomMemberRef) => m.user.toString() === userId);
    if (!target) return res.status(404).json({ error: 'user not a member' });

    if (role === 'owner') {
      // Ownership transfer: without this a multi-member room's only owner could
      // neither leave (leave requires another owner) nor hand the room over.
      if (room.isDM) return res.status(400).json({ error: 'cannot transfer ownership of a direct message' });
      target.role = 'owner';
      req.roomMember.role = 'moderator';
      await room.save();
      return res.json({ ok: true, userId, role, previousOwnerRole: 'moderator' });
    }

    target.role = role;
    await room.save();

    res.json({ ok: true, userId, role });
  } catch (err) {
    console.error('[moderation] role error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:roomId/messages/:messageId', requireAtLeastRole('member'), async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const messageId = String(req.params.messageId);

    const message = await Message.findOne({ _id: messageId, room: roomId });
    if (!message) return res.status(404).json({ error: 'message not found' });

    const isSender = message.sender.toString() === req.user.id;
    const isMod = ['owner', 'moderator'].includes(req.roomMember.role);
    if (!isSender && !isMod) {
      return res.status(403).json({ error: 'no permission to delete this message' });
    }

    const removedUrls = attachmentUrls(message.attachments);
    message.deleted = true;
    message.deletedBy = new mongoose.Types.ObjectId(req.user.id);
    message.text = '';
    message.attachments.splice(0);
    message.location = undefined;
    message.caption = '';
    message.isVoiceNote = false;
    message.voiceDuration = 0;
    message.voiceWaveform = [];
    await message.save();
    purgeUploadsInBackground(removedUrls);

    cacheService.delete(`msgs:${roomId}:*`);
    getIO()?.to(roomId).emit('message:deleted', { roomId, messageId });

    res.json({ ok: true, messageId });
  } catch (err) {
    console.error('[moderation] delete-message error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/messages/:messageId/report', requireAtLeastRole('member'), async (req, res) => {
  try {
    const { roomId, messageId } = req.params;
    const message = await Message.findOne({ _id: messageId, room: roomId });
    if (!message) return res.status(404).json({ error: 'message not found' });

    message.reported = true;
    await message.save();

    res.json({ ok: true, messageId });
  } catch (err) {
    console.error('[moderation] report error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:roomId/members', requireAtLeastRole('member'), async (req, res) => {
  try {
    const room = req.room;
    if (!room) return res.status(404).json({ error: 'room not found' });

    const userIds = room.members.map((m: RoomMemberRef) => m.user);
    const users = await User.find({ _id: { $in: userIds } }).select('username').lean();
    const usernameMap = new Map(users.map((u) => [u._id.toString(), u.username]));

    const members = room.members.map((m: RoomMemberRef) => ({
      user: m.user.toString(),
      username: usernameMap.get(m.user.toString()) || 'unknown',
      role: m.role,
      muted: m.muted,
      joinedAt: m.joinedAt,
    }));

    res.json({ members });
  } catch (err) {
    console.error('[moderation] members error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/ban/:userId', requireAtLeastRole('moderator'), async (req, res) => {
  try {
    const userId = String(req.params.userId);
    const room = req.room;

    if (userId === req.user.id) return res.status(400).json({ error: 'cannot ban yourself' });

    const target = room.members.find((m: RoomMemberRef) => m.user.toString() === userId);
    if (target?.role === 'owner') {
      return res.status(403).json({ error: 'cannot ban the room owner' });
    }
    if (req.roomMember.role === 'moderator' && target?.role === 'moderator') {
      return res.status(403).json({ error: 'moderators cannot ban other moderators' });
    }

    const alreadyBanned = (room.bannedUsers || []).some((b: RoomBanRef) => b.user.toString() === userId);
    if (alreadyBanned) return res.status(400).json({ error: 'already banned' });

    room.bannedUsers.push({ user: userId, bannedAt: new Date(), bannedBy: req.user.id });
    room.members.pull({ user: userId });
    room.encryptedKeys?.pull({ user: userId });
    const rotate = bumpKeyEpoch(room);
    await room.save();

    await notifyRoomKick(room._id.toString(), userId, true);
    if (rotate) announceKeyRotationNeeded(getIO(), room._id.toString(), currentKeyEpoch(room));
    res.json({ ok: true, banned: userId });
  } catch (err) {
    console.error('[moderation] ban error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/unban/:userId', requireAtLeastRole('moderator'), async (req, res) => {
  try {
    const userId = String(req.params.userId);
    const room = req.room;

    const banIndex = (room.bannedUsers || []).findIndex((b: RoomBanRef) => b.user.toString() === userId);
    if (banIndex === -1) return res.status(404).json({ error: 'user not banned' });

    room.bannedUsers.splice(banIndex, 1);
    await room.save();

    res.json({ ok: true, unbanned: userId });
  } catch (err) {
    console.error('[moderation] unban error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:roomId/banned', requireAtLeastRole('moderator'), async (req, res) => {
  try {
    const room = req.room;
    const userIds = (room.bannedUsers || []).map((b: RoomBanRef) => b.user);
    const users = await User.find({ _id: { $in: userIds } }).select('username').lean();
    const usernameMap = new Map(users.map((u) => [u._id.toString(), u.username]));

    const banned = (room.bannedUsers || []).map((b: RoomBanRef) => ({
      user: b.user.toString(),
      username: usernameMap.get(b.user.toString()) || 'unknown',
      bannedAt: b.bannedAt,
    }));

    res.json({ banned });
  } catch (err) {
    console.error('[moderation] banned-list error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:roomId/members/search', requireAtLeastRole('member'), async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const room = req.room;
    const memberList: RoomMemberRef[] = room.members || [];
    const memberUserIds = memberList.map((m) => m.user);

    const query: Record<string, unknown> = { _id: { $in: memberUserIds } };
    if (q) {
      const escaped = escapeRegex(q);
      query.$or = [
        { username: { $regex: escaped, $options: 'i' } },
        { name: { $regex: escaped, $options: 'i' } },
      ];
    }

    const users = await User.find(query).select('username name profileImage').limit(50).lean();
    const memberRoleMap = new Map(memberList.map((m) => [m.user.toString(), m.role]));

    const results = users.map((u) => ({
      id: u._id.toString(),
      username: u.username,
      name: u.name || '',
      profileImage: u.profileImage || '',
      role: memberRoleMap.get(u._id.toString()) || 'member',
    }));

    res.json({ members: results });
  } catch (err) {
    console.error('[moderation] members search error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
