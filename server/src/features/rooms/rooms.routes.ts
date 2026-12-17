import { readableRoomText, roomTextError } from './encryption';
import {
  NEW_ROOM_PERMISSIONS,
  isAdminRole,
  memberCan,
  parsePermissionUpdate,
} from './permissions';
import { Router, type Response } from 'express';
import mongoose from 'mongoose';
import { Room } from './room.model';
import { User } from '../auth/user.model';
import { requireAuth } from '../../shared/middleware/auth';
import { DEFAULT_ROOMS, ROOM_TYPES } from '../../shared/utils/constants';
import { Message } from '../messages/message.model';
import { getIO, kickUserFromRoomSockets } from '../../shared/socket/index';
import { cacheService } from '../../shared/cache/cache.service';
import { getErrorMessage } from '../../shared/utils/helpers';
import { describeInvite, generateInviteCode, inviteRequiresApproval, inviteStatus, parseInviteOptions } from './invites';
import { attachmentUrls, purgeUploadsInBackground } from '../upload/uploadCleanup';
import { previewForRoom } from '../messages/messageRules';
import { announceKeyRotationNeeded, bumpKeyEpoch, currentKeyEpoch } from '../keys/keyRotation';

const router = Router();

const MAX_GROUP_ICON_LENGTH = 3_500_000;

// Public pre-auth invite preview for landing pages (/invite/[code], /join/[code])
router.get('/invite/:inviteCode', async (req, res) => {
  try {
    const inviteCode = String(req.params.inviteCode || '').trim();
    if (!inviteCode) {
      return res.status(400).json({ error: 'invalid or expired invite code' });
    }
    const room = await Room.findOne({ inviteCode });
    if (!room) return res.status(404).json({ error: 'invalid or expired invite code' });
    if ((room.expiresAt && room.expiresAt <= new Date()) || inviteStatus(room) !== 'ok') {
      return res.status(410).json({ error: 'invalid or expired invite code' });
    }

    res.json({
      id: room._id.toString(),
      name: room.name,
      groupIcon: room.groupIcon,
      // A sealed description means nothing before you have the key, so it is not previewed.
      groupDescription: readableRoomText(room.groupDescription),
      membersCount: room.members.length,
      requiresApproval: inviteRequiresApproval(room),
    });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err, 'Failed to load invite preview') });
  }
});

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

function findMember(room: { members: Array<{ user: { toString(): string }; role: string }> }, userId: string) {
  return room.members.find((m) => m.user.toString() === userId);
}


function handleError(res: Response, err: unknown) {
  return res.status(500).json({ error: getErrorMessage(err) });
}

// Private groups are invisible to everyone except their members and users who have
// a pending join request (who already know the room exists).
function visibleRoomsFilter(userId: string) {
  return {
    isDM: { $ne: true },
    $or: [
      { type: { $ne: 'private' } },
      { 'members.user': userId },
      { 'pendingRequests.user': userId },
    ],
  };
}

router.get('/', async (req, res) => {
  try {
    const visibleFilter = visibleRoomsFilter(req.user.id);
    let rooms = await Room.find(visibleFilter).sort({ createdAt: 1 });
    if (rooms.length === 0 && req.user?.id) {
      for (const d of DEFAULT_ROOMS) {
        await Room.findOneAndUpdate(
          { name: d.name },
          {
            $setOnInsert: {
              name: d.name,
              createdBy: req.user.id,
              type: d.type,
              members: [{ user: req.user.id, role: 'owner', joinedAt: new Date(), muted: false }],
            },
          },
          { upsert: true },
        ).catch(() => {});
      }
      rooms = await Room.find(visibleFilter).sort({ createdAt: 1 });
    }

    const membershipIds = new Set<string>();
    const pendingIds = new Set<string>();

    for (const r of rooms) {
      if (findMember(r, req.user.id)) membershipIds.add(r._id.toString());
      if (r.pendingRequests.some((pr) => pr.user.toString() === req.user.id)) {
        pendingIds.add(r._id.toString());
      }
    }

    const enrichedRooms = await Promise.all(
      rooms.map(async (r) => {
        const isMember = membershipIds.has(r._id.toString());
        const canSeeActivity = r.type !== 'private' || isMember;
        const summary = r.toSummary();

        let lastMessage = null;
        if (canSeeActivity) {
          const lastMsg = await Message.findOne({ room: r._id, deleted: { $ne: true } })
            .sort({ createdAt: -1 })
            .populate<{ sender: { username?: string } | null }>('sender', 'username')
            .lean();
          if (lastMsg) {
            lastMessage = {
              text: previewForRoom(r, lastMsg.text, Infinity, lastMsg.attachments?.length ? 'Sent an attachment' : ''),
              senderUsername: lastMsg.sender?.username || 'User',
              createdAt: lastMsg.createdAt,
            };
          }
        }

        return {
          ...summary,
          ...(memberCan(r, findMember(r, req.user.id)?.role, 'shareInvite') && findMember(r, req.user.id) ? { inviteCode: r.inviteCode || null } : {}),
          membersCount: r.members.length,
          ...(isMember
            ? {
                members: r.members.map((m) => ({
                  user: m.user.toString(),
                  role: m.role,
                  joinedAt: m.joinedAt,
                  muted: !!m.muted,
                })),
              }
            : {}),
          lastMessage,
        };
      }),
    );

    res.json({
      rooms: enrichedRooms,
      memberships: [...membershipIds],
      pending: [...pendingIds],
    });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/', async (req, res) => {
  try {
    const { name, type, inactivityMinutes } = req.body || {};
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'name required' });
    if (name.trim().length > 100) return res.status(400).json({ error: 'name must be 100 characters or fewer' });

    const roomType = ROOM_TYPES.includes(type) ? type : 'public';
    const existing = await Room.findOne({ name: name.trim() });
    if (existing) {
      const isMember = Boolean(findMember(existing, req.user.id));
      if (existing.isDM || (existing.type === 'private' && !isMember)) {
        return res.status(409).json({ error: 'A room with this name already exists' });
      }
      return res.status(200).json({ room: existing.toSummary() });
    }

    const expiresAt =
      roomType === 'ephemeral'
        ? new Date(
            Date.now() +
              (typeof inactivityMinutes === 'number' && inactivityMinutes > 0
                ? inactivityMinutes
                : 60) *
                60 *
                1000,
          )
        : undefined;

    const room = await Room.create({
      name: name.trim(),
      createdBy: req.user.id,
      type: roomType,
      members: [{ user: req.user.id, role: 'owner', joinedAt: new Date(), muted: false }],
      permissions: NEW_ROOM_PERMISSIONS,
      ...(expiresAt ? { expiresAt } : {}),
    });
    res.status(201).json({ room: room.toSummary() });
  } catch (err) {
    handleError(res, err);
  }
});

router.get('/:roomId', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });
    const isMember = Boolean(findMember(room, req.user.id));
    if ((room.type === 'private' || room.isDM) && !isMember) {
      return res.status(403).json({
        error: room.isDM ? 'not a participant of this conversation' : 'not a member of this private room',
      });
    }
    const client: Record<string, unknown> & ReturnType<typeof room.toClient> = room.toClient();
    const viewer = findMember(room, req.user.id);
    if (viewer && memberCan(room, viewer.role, 'shareInvite')) {
      client.inviteCode = room.inviteCode || null;
    }
    if (!isMember) {
      client.bannedUsers = [];
      client.pendingRequests = [];
    }
    res.json({ room: client });
  } catch (err) {
    handleError(res, err);
  }
});

router.put('/:roomId', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });

    const member = findMember(room, req.user.id);
    if (!member || member.role !== 'owner') {
      return res.status(403).json({ error: 'only the room owner can update settings' });
    }

    const { name, type, inactivityMinutes } = req.body || {};
    if (name && name.trim() && name.trim() !== room.name) {
      const existingName = await Room.findOne({ name: name.trim(), _id: { $ne: room._id } });
      if (existingName) return res.status(409).json({ error: 'room name already taken' });
      room.name = name.trim();
    }
    if (ROOM_TYPES.includes(type)) room.type = type;

    if (room.type === 'ephemeral') {
      const minutes = typeof inactivityMinutes === 'number' && inactivityMinutes > 0 ? inactivityMinutes : 60;
      room.expiresAt = new Date(Date.now() + minutes * 60 * 1000);
    } else {
      room.expiresAt = null;
    }

    await room.save();
    res.json({ room: room.toClient() });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/:roomId/request-join', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });
    if (room.type !== 'private') return res.status(400).json({ error: 'only private rooms require join requests' });

    const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === req.user.id);
    if (isBanned) return res.status(403).json({ error: 'you are banned from this room' });
    if (findMember(room, req.user.id)) return res.status(400).json({ error: 'already a member' });

    const alreadyRequested = room.pendingRequests.some((r) => r.user.toString() === req.user.id);
    if (alreadyRequested) return res.status(400).json({ error: 'request already pending' });

    room.pendingRequests.push({ user: req.user.id, requestedAt: new Date() });
    await room.save();

    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

router.get('/:roomId/pending-requests', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });

    const member = findMember(room, req.user.id);
    if (!isAdminRole(member?.role)) {
      return res.status(403).json({ error: 'only admins can view pending requests' });
    }

    const requesterIds = room.pendingRequests.map((r) => r.user);
    const users = requesterIds.length
      ? await User.find({ _id: { $in: requesterIds } }).select('username').lean()
      : [];
    const usernameMap = new Map(users.map((u) => [u._id.toString(), u.username]));

    const requests = room.pendingRequests.map((r) => ({
      user: r.user.toString(),
      username: usernameMap.get(r.user.toString()) || 'unknown',
      requestedAt: r.requestedAt,
    }));

    res.json({ requests });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/:roomId/pending-requests/:requestId/grant', async (req, res) => {
  try {
    const requestId = String(req.params.requestId || '');
    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return res.status(400).json({ error: 'Invalid requestId' });
    }
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });

    const member = findMember(room, req.user.id);
    if (!isAdminRole(member?.role)) {
      return res.status(403).json({ error: 'only admins can grant requests' });
    }

    const requestIndex = room.pendingRequests.findIndex((r) => r.user.toString() === requestId);
    if (requestIndex === -1) return res.status(404).json({ error: 'request not found' });

    const userId = room.pendingRequests[requestIndex].user.toString();
    const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === userId);
    if (isBanned) {
      room.pendingRequests.splice(requestIndex, 1);
      await room.save();
      return res.status(403).json({ error: 'cannot grant request for a banned user' });
    }

    room.pendingRequests.splice(requestIndex, 1);
    if (!findMember(room, userId)) {
      room.members.push({ user: userId, role: 'member', joinedAt: new Date(), muted: false });
    }
    await room.save();

    const io = getIO();
    if (io) {
      const targetUser = await User.findById(userId).select('username').lean();
      io.to(req.params.roomId).emit('room:request-granted', {
        roomId: req.params.roomId,
        userId,
        username: targetUser?.username || 'User',
      });
      io.to(`user:${userId}`).emit('room:request-granted', {
        roomId: req.params.roomId,
        userId,
        username: targetUser?.username || 'User',
      });
      io.to(`user:${userId}`).emit('room:auto-join', {
        roomId: req.params.roomId,
        room: room.toSummary(),
      });
    }

    res.json({ ok: true, userId });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/:roomId/pending-requests/:requestId/deny', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });

    const member = findMember(room, req.user.id);
    if (!isAdminRole(member?.role)) {
      return res.status(403).json({ error: 'only admins can deny requests' });
    }

    const requestIndex = room.pendingRequests.findIndex((r) => r.user.toString() === req.params.requestId);
    if (requestIndex === -1) return res.status(404).json({ error: 'request not found' });

    const userId = room.pendingRequests[requestIndex].user.toString();
    room.pendingRequests.splice(requestIndex, 1);
    await room.save();

    res.json({ ok: true, userId });
  } catch (err) {
    handleError(res, err);
  }
});

router.put('/:roomId/settings', async (req, res) => {
  try {
    const { name, topic, category, slowMode } = req.body || {};
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });

    const member = findMember(room, req.user.id);
    const isAdmin = isAdminRole(member?.role);
    if (!isAdmin && !(member && memberCan(room, member.role, 'editInfo'))) {
      return res.status(403).json({ error: 'only owners and moderators can update channel settings' });
    }
    // Slow mode stays with admins even when members may edit the group's details.
    if (!isAdmin && slowMode !== undefined) {
      return res.status(403).json({ error: 'only owners and moderators can change slow mode' });
    }

    if (name && name.trim()) {
      const existing = await Room.findOne({ name: name.trim(), _id: { $ne: room._id } });
      if (existing) return res.status(400).json({ error: 'room name already taken' });
      room.name = name.trim();
    }

    if (topic !== undefined) {
      if (room.type === 'private' && !room.isDM) {
        // Encrypted groups store the topic sealed; trimming or cutting it would corrupt it.
        const topicError = roomTextError(room, topic, 'topic');
        if (topicError) return res.status(400).json({ error: topicError });
        room.topic = topic;
      } else {
        room.topic = typeof topic === 'string' ? topic.trim().substring(0, 250) : '';
      }
    }
    if (category !== undefined) room.category = typeof category === 'string' ? category.trim().substring(0, 50) : 'General';
    if (slowMode !== undefined) room.slowMode = Math.max(0, parseInt(slowMode, 10) || 0);

    await room.save();
    res.json({ room: room.toClient() });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/:roomId/leave', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });
    if (room.isDM) {
      return res.status(400).json({ error: 'cannot leave a direct message conversation' });
    }

    const memberIdx = room.members.findIndex((m) => m.user.toString() === req.user.id);
    if (memberIdx === -1) return res.status(400).json({ error: 'not a member of this room' });

    const leavingMember = room.members[memberIdx];
    const hasOtherOwners = room.members.some(
      (m, idx) => idx !== memberIdx && m.role === 'owner',
    );
    if (leavingMember.role === 'owner' && !hasOtherOwners && room.members.length > 1) {
      return res.status(400).json({ error: 'transfer ownership to another member before leaving' });
    }

    room.members.splice(memberIdx, 1);
    room.encryptedKeys.pull({ user: req.user.id });
    const rotate = bumpKeyEpoch(room);
    await room.save();

    const io = getIO();
    if (io) {
      await kickUserFromRoomSockets(io, req.params.roomId, req.user.id, false);
      io.to(req.params.roomId).emit('room:user-left', {
        roomId: req.params.roomId,
        userId: req.user.id,
      });
      if (rotate) announceKeyRotationNeeded(io, req.params.roomId, currentKeyEpoch(room));
    }

    res.json({ ok: true, roomId: req.params.roomId });
  } catch (err) {
    handleError(res, err);
  }
});

router.delete('/:roomId', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });

    // Only a *current* owner may delete. Being the original creator is not enough:
    // a creator who transferred ownership or left must not retain delete rights.
    const member = findMember(room, req.user.id);
    const isOwner = member?.role === 'owner';
    if (!isOwner) {
      return res.status(403).json({ error: 'only the room owner can delete this channel' });
    }

    const withFiles = await Message.find({ room: room._id, 'attachments.0': { $exists: true } })
      .select('attachments.url')
      .lean();
    await Message.deleteMany({ room: room._id });
    await Room.findByIdAndDelete(room._id);
    purgeUploadsInBackground(withFiles.flatMap((m) => attachmentUrls(m.attachments)));
    cacheService.delete(`msgs:${room._id}:*`);

    getIO()?.to(req.params.roomId).emit('room:deleted', { roomId: req.params.roomId });
    res.json({ ok: true, roomId: req.params.roomId });
  } catch (err) {
    handleError(res, err);
  }
});

router.put('/:roomId/disappearing-timer', async (req, res) => {
  try {
    const { disappearingTimer } = req.body || {};
    if (!['off', '24h', '7d', '90d'].includes(disappearingTimer)) {
      return res.status(400).json({ error: 'invalid disappearing timer. Must be off, 24h, 7d, or 90d' });
    }

    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });
    const member = findMember(room, req.user.id);
    if (!member) {
      return res.status(403).json({ error: 'must be a member to change disappearing messages timer' });
    }
    if (!room.isDM && !isAdminRole(member.role)) {
      return res.status(403).json({ error: 'only channel admins can change disappearing messages timer' });
    }

    room.disappearingTimer = disappearingTimer;
    await room.save();

    getIO()?.to(req.params.roomId).emit('room:disappearing-timer-updated', {
      roomId: req.params.roomId,
      disappearingTimer,
      updatedBy: req.user.id,
    });

    res.json({ ok: true, roomId: req.params.roomId, disappearingTimer });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/create-group', async (req, res) => {
  try {
    const { name, participantIds = [], groupIcon = '', groupDescription = '' } = req.body || {};
    // New groups are encrypted and have no key yet, so a description is added afterwards
    // (sealed) with PUT /:roomId/group-info.
    if (typeof groupDescription === 'string' && groupDescription.trim()) {
      return res.status(400).json({ error: 'description must be encrypted: set it after the group is created' });
    }
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Group name is required' });
    }
    if (name.trim().length > 100) {
      return res.status(400).json({ error: 'name must be 100 characters or fewer' });
    }
    if (typeof groupIcon !== 'string' || groupIcon.length > MAX_GROUP_ICON_LENGTH) {
      return res.status(400).json({ error: 'groupIcon must be an image string under 2.5 MB' });
    }

    const requestedParticipants = Array.isArray(participantIds)
      ? participantIds.filter((id): id is string => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id))
      : [];

    // Only add real users, and never anyone who has blocked the creator (or whom
    // the creator has blocked): adding them would bypass their block list.
    const [existingUsers, creator] = await Promise.all([
      requestedParticipants.length
        ? User.find({ _id: { $in: requestedParticipants } }).select('_id privacySettings.blockedUsers').lean()
        : Promise.resolve([]),
      User.findById(req.user.id).select('privacySettings.blockedUsers').lean(),
    ]);
    const creatorBlocked = new Set((creator?.privacySettings?.blockedUsers || []).map((id) => id.toString()));
    const validParticipants = existingUsers
      .filter((u) => {
        const uid = u._id.toString();
        const blockedCreator = (u.privacySettings?.blockedUsers || []).some((id) => id.toString() === req.user.id);
        return !blockedCreator && !creatorBlocked.has(uid);
      })
      .map((u) => u._id.toString());
    const uniqueMembers = Array.from(new Set([req.user.id, ...validParticipants]));

    const existing = await Room.findOne({ name: name.trim() });
    if (existing) {
      return res.status(409).json({ error: 'A group or channel with this name already exists' });
    }

    const groupRoom = await Room.create({
      name: name.trim(),
      createdBy: req.user.id,
      type: 'private',
      isDM: false,
      groupIcon: groupIcon || '',
      groupDescription: '',
      permissions: NEW_ROOM_PERMISSIONS,
      members: uniqueMembers.map((uid) => ({
        user: uid,
        role: uid === req.user.id ? 'owner' : 'member',
        joinedAt: new Date(),
        muted: false,
      })),
    });

    res.status(201).json({ room: groupRoom.toClient() });
  } catch (err) {
    handleError(res, err);
  }
});

router.put('/:roomId/group-info', async (req, res) => {
  try {
    const { groupIcon, groupDescription, name } = req.body || {};
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });
    if (room.isDM) return res.status(400).json({ error: 'cannot edit group info on a direct message' });

    const member = findMember(room, req.user.id);
    if (!member || !memberCan(room, member.role, 'editInfo')) {
      return res.status(403).json({ error: 'only group admins can update group info' });
    }

    if (name && name.trim() && name.trim() !== room.name) {
      const duplicate = await Room.findOne({ name: name.trim(), _id: { $ne: room._id } });
      if (duplicate) return res.status(409).json({ error: 'group name already taken' });
      room.name = name.trim();
    }
    if (groupIcon !== undefined) {
      if (typeof groupIcon !== 'string' || groupIcon.length > MAX_GROUP_ICON_LENGTH) {
        return res.status(400).json({ error: 'groupIcon must be an image string under 2.5 MB' });
      }
      room.groupIcon = groupIcon;
    }
    if (groupDescription !== undefined) {
      if (room.type === 'private') {
        const descriptionError = roomTextError(room, groupDescription, 'description');
        if (descriptionError) return res.status(400).json({ error: descriptionError });
        room.groupDescription = groupDescription;
      } else {
        room.groupDescription = String(groupDescription).slice(0, 500);
      }
    }

    await room.save();

    getIO()?.to(req.params.roomId).emit('room:group-info-updated', {
      roomId: room._id.toString(),
      name: room.name,
      groupIcon: room.groupIcon,
      groupDescription: room.groupDescription,
    });

    res.json({ room: room.toClient() });
  } catch (err) {
    handleError(res, err);
  }
});

router.put('/:roomId/permissions', async (req, res) => {
  try {
    const { onlyAdminsCanMessage, permissions } = req.body || {};
    const room = await Room.findById(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });
    if (room.isDM) return res.status(400).json({ error: 'direct messages have no group permissions' });

    const member = findMember(room, req.user.id);
    if (!isAdminRole(member?.role)) {
      return res.status(403).json({ error: 'only admins can change group permissions' });
    }

    const parsed = parsePermissionUpdate(permissions);
    if ('error' in parsed) return res.status(400).json({ error: parsed.error });

    if (onlyAdminsCanMessage !== undefined) room.onlyAdminsCanMessage = !!onlyAdminsCanMessage;
    // Writing one level at a time keeps unrelated settings (including legacy unset ones) as they were.
    for (const [key, level] of Object.entries(parsed.value)) {
      room.set(`permissions.${key}`, level);
    }
    await room.save();

    const summary = room.toSummary();
    getIO()?.to(req.params.roomId).emit('room:permissions-updated', {
      roomId: room._id.toString(),
      onlyAdminsCanMessage: room.onlyAdminsCanMessage,
      permissions: summary.permissions,
    });

    res.json({ room: room.toClient() });
  } catch (err) {
    handleError(res, err);
  }
});

function requireInviteAdmin(
  room: { isDM?: boolean | null; members: Array<{ user: { toString(): string }; role: string }> } | null,
  userId: string,
  res: Response,
) {
  if (!room) {
    res.status(404).json({ error: 'room not found' });
    return false;
  }
  if (room.isDM) {
    res.status(400).json({ error: 'direct messages have no invite links' });
    return false;
  }
  if (!isAdminRole(findMember(room, userId)?.role)) {
    res.status(403).json({ error: 'only admins can manage invite links' });
    return false;
  }
  return true;
}

// Current link and its settings (admins only). Does not create one.
router.get('/:roomId/invite-code', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    // Members may see (and so share) the link when the admins allow it; only admins change it.
    const viewer = room ? findMember(room, req.user.id) : undefined;
    const mayView = room && !room.isDM && viewer && memberCan(room, viewer.role, 'shareInvite');
    if (!mayView && !requireInviteAdmin(room, req.user.id, res)) return;
    if (!room) return;
    res.json({ ...describeInvite(room), status: inviteStatus(room), canManage: isAdminRole(viewer?.role) });
  } catch (err) {
    handleError(res, err);
  }
});

// Create a new link. Any previous link stops working, because a room has one link at a time.
router.post('/:roomId/invite-code', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!requireInviteAdmin(room, req.user.id, res) || !room) return;

    // Opening the invite dialog used to create a link as a side effect; only do that now
    // for an explicit request, and hand back an existing, still-valid link unchanged.
    if (room.inviteCode && !req.body?.regenerate) {
      return res.json({ ...describeInvite(room), status: inviteStatus(room) });
    }

    const parsed = parseInviteOptions(req.body, room.type);
    if ('error' in parsed) return res.status(400).json({ error: parsed.error });

    room.inviteCode = generateInviteCode();
    room.inviteExpiresAt = parsed.options.expiresAt;
    room.inviteMaxUses = parsed.options.maxUses;
    room.inviteUses = 0;
    room.inviteRequiresApproval = parsed.options.requiresApproval;
    await room.save();

    res.status(201).json({ ...describeInvite(room), status: inviteStatus(room) });
  } catch (err) {
    handleError(res, err);
  }
});

// Turn the link off completely.
router.delete('/:roomId/invite-code', async (req, res) => {
  try {
    const room = await Room.findById(req.params.roomId);
    if (!requireInviteAdmin(room, req.user.id, res) || !room) return;

    await Room.updateOne(
      { _id: room._id },
      {
        $unset: { inviteCode: '', inviteRequiresApproval: '' },
        $set: { inviteExpiresAt: null, inviteMaxUses: null, inviteUses: 0 },
      },
    );
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/join/:inviteCode', async (req, res) => {
  try {
    const inviteCode = String(req.params.inviteCode || '').trim();
    const room = inviteCode ? await Room.findOne({ inviteCode }) : null;
    if (!room) return res.status(404).json({ error: 'invalid or expired invite code' });

    if (room.expiresAt && room.expiresAt <= new Date()) {
      return res.status(410).json({ error: 'this room has expired' });
    }
    if (inviteStatus(room) !== 'ok') {
      return res.status(410).json({ error: 'invalid or expired invite code' });
    }

    const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === req.user.id);
    if (isBanned) return res.status(403).json({ error: 'you are banned from this room' });

    if (findMember(room, req.user.id)) {
      return res.json({ room: room.toClient(), alreadyMember: true });
    }

    const needsApproval = inviteRequiresApproval(room);
    if (needsApproval && room.pendingRequests.some((r) => r.user.toString() === req.user.id)) {
      return res.json({ pending: true, room: { id: room._id.toString(), name: room.name } });
    }

    // Redeeming the link uses it up. Claimed atomically so a single-use link cannot be
    // spent twice by concurrent requests.
    const now = new Date();
    const claimed = await Room.updateOne(
      {
        _id: room._id,
        inviteCode,
        $and: [
          { $or: [{ inviteExpiresAt: null }, { inviteExpiresAt: { $gt: now } }] },
          { $or: [{ inviteMaxUses: null }, { $expr: { $lt: [{ $ifNull: ['$inviteUses', 0] }, '$inviteMaxUses'] } }] },
        ],
      },
      { $inc: { inviteUses: 1 } },
    );
    if (claimed.modifiedCount === 0) {
      return res.status(410).json({ error: 'invalid or expired invite code' });
    }

    if (needsApproval) {
      room.pendingRequests.push({ user: req.user.id, requestedAt: new Date() });
      await room.save();

      getIO()?.to(room._id.toString()).emit('room:new-request', {
        roomId: room._id.toString(),
        user: { id: req.user.id, username: req.user.username },
        requestedAt: new Date(),
      });
      return res.json({ pending: true, room: { id: room._id.toString(), name: room.name } });
    }

    room.pendingRequests.pull({ user: req.user.id });
    room.members.push({
      user: req.user.id,
      role: 'member',
      joinedAt: new Date(),
      muted: false,
    });
    await room.save();

    getIO()?.to(room._id.toString()).emit('room:user-joined', {
      roomId: room._id.toString(),
      userId: req.user.id,
    });

    res.json({ room: room.toClient(), joined: true });
  } catch (err) {
    handleError(res, err);
  }
});

export default router;
