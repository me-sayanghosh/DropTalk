import { mediaPermissionError } from '../rooms/permissions';
import { Router, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import { Message } from './message.model';
import { Room } from '../rooms/room.model';
import { User } from '../auth/user.model';
import { requireAuth } from '../../shared/middleware/auth';
import { getIO } from '../../shared/socket/index';
import { cacheService } from '../../shared/cache/cache.service';
import { getErrorMessage } from '../../shared/utils/helpers';
import {
  MAX_ENCRYPTED_MESSAGE_LENGTH,
  MAX_MESSAGE_LENGTH,
  attachmentRoomError,
  consumeSlowMode,
  messageLengthError,
  sanitizeAttachments,
} from './messageRules';

const DISAPPEARING_MS: Record<string, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
};

const router = Router();
router.use(requireAuth);

router.param('messageId', (_req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid messageId' });
  }
  next();
});

async function checkRoomAccess(roomId: string, userId: string, res: Response) {
  if (!mongoose.Types.ObjectId.isValid(roomId)) {
    res.status(400).json({ error: 'Invalid roomId' });
    return null;
  }
  const room = await Room.findById(roomId);
  if (!room) {
    res.status(404).json({ error: 'room not found' });
    return null;
  }
  if ((room.type === 'private' || room.isDM) && !room.members.some((m) => m.user.toString() === userId)) {
    res.status(403).json({
      error: room.isDM ? 'not a participant of this conversation' : 'not a member of this private room',
    });
    return null;
  }
  return room;
}

router.get('/:roomId/messages/:messageId/replies', async (req, res) => {
  try {
    const { roomId, messageId } = req.params;
    const room = await checkRoomAccess(String(roomId), req.user.id, res);
    if (!room) return;

    const parent = await Message.findOne({ _id: messageId, room: roomId, deleted: { $ne: true } });
    if (!parent) return res.status(404).json({ error: 'message not found' });

    const now = new Date();
    const replies = await Message.find({
      parentMessage: messageId,
      room: roomId,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
      .populate('sender', 'username profileImage')
      .sort({ createdAt: 1 })
      .limit(100);

    const filtered = replies.filter(
      (m) => !(m.deletedFor || []).some((id) => id.toString() === req.user.id),
    );

    res.json({ replies: filtered.map((m) => m.toClient()) });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

async function handlePostThreadReply(req: Request, res: Response) {
  try {
    const roomId = String(req.params.roomId);
    const messageId = String(req.params.messageId);
    const { text = '', attachments = [], clientMsgId } = req.body || {};
    const trimmed = typeof text === 'string' ? text.trim() : '';

    if (!trimmed && (!attachments || attachments.length === 0)) {
      return res.status(400).json({ error: 'message text or attachment required' });
    }
    if (trimmed.length > MAX_ENCRYPTED_MESSAGE_LENGTH) {
      return res.status(400).json({ error: `message must be ${MAX_MESSAGE_LENGTH} characters or fewer` });
    }
    const safeAttachments = sanitizeAttachments(attachments);
    if (!safeAttachments) {
      return res.status(400).json({ error: 'invalid attachments' });
    }

    const room = await checkRoomAccess(roomId, req.user.id, res);
    if (!room) return;
    const attachmentError = attachmentRoomError(room, safeAttachments);
    if (attachmentError) return res.status(400).json({ error: attachmentError });
    const lengthError = messageLengthError(room, trimmed);
    if (lengthError) return res.status(400).json({ error: lengthError });

    if ((room.bannedUsers || []).some((b) => b.user.toString() === req.user.id)) {
      return res.status(403).json({ error: 'you are banned from this room' });
    }

    let member = room.members.find((m) => m.user.toString() === req.user.id);
    if (!member) {
      if (room.type === 'public' && !room.isDM) {
        room.members.push({ user: req.user.id, role: 'member', joinedAt: new Date(), muted: false });
        await room.save();
        member = room.members.find((m) => m.user.toString() === req.user.id);
      } else {
        return res.status(403).json({ error: 'not a member of this room' });
      }
    }
    if (member?.muted) {
      return res.status(403).json({ error: 'you are muted in this room' });
    }

    const isAdmin = member?.role === 'owner' || member?.role === 'moderator';
    if (room.onlyAdminsCanMessage && !isAdmin) {
      return res.status(403).json({ error: 'Only admins can send messages in this group' });
    }
    const mediaError = member ? mediaPermissionError(room, member.role, { attachments: safeAttachments }) : null;
    if (mediaError) return res.status(403).json({ error: mediaError });

    if (room.slowMode > 0 && !isAdmin) {
      const remainingSec = consumeSlowMode(roomId, req.user.id, room.slowMode);
      if (remainingSec > 0) {
        return res.status(429).json({
          error: `Slow mode active. Please wait ${remainingSec} seconds before sending another message.`,
        });
      }
    }

    if (room.isDM) {
      const partnerMember = (room.members || []).find((m) => m.user.toString() !== req.user.id);
      if (partnerMember) {
        const partnerId = partnerMember.user.toString();
        const [senderUser, recipientUser] = await Promise.all([
          User.findById(req.user.id),
          User.findById(partnerId),
        ]);
        if ((recipientUser?.privacySettings?.blockedUsers || []).some((id) => id.toString() === req.user.id)) {
          return res.status(403).json({ error: 'You cannot message this user' });
        }
        if ((senderUser?.privacySettings?.blockedUsers || []).some((id) => id.toString() === partnerId)) {
          return res.status(400).json({ error: 'You have blocked this user. Unblock to send a message.' });
        }
      }
      if (room.dmStatus === 'pending' && room.dmInitiator?.toString() !== req.user.id) {
        return res.status(403).json({ error: 'DM request is pending acceptance' });
      }
    }

    const parent = await Message.findOne({ _id: messageId, room: roomId, deleted: { $ne: true } });
    if (!parent) return res.status(404).json({ error: 'parent message not found' });

    if (clientMsgId) {
      const existing = await Message.findOne({
        room: roomId,
        sender: req.user.id,
        clientMsgId: String(clientMsgId),
      }).populate('sender', 'username profileImage');
      if (existing) {
        return res.json({ ok: true, message: existing.toClient() });
      }
    }

    const timerMs = room.disappearingTimer ? DISAPPEARING_MS[room.disappearingTimer] : undefined;
    const expiresAt = timerMs ? new Date(Date.now() + timerMs) : null;

    const reply = await Message.create({
      room: roomId,
      sender: req.user.id,
      text: trimmed,
      attachments: safeAttachments,
      parentMessage: parent._id,
      clientMsgId: clientMsgId || null,
      expiresAt,
    });

    const populated = await Message.findById(reply._id).populate('sender', 'username profileImage');
    const payload = {
      ...populated!.toClient(),
      sender: { id: req.user.id, username: req.user.username },
      senderUsername: req.user.username,
    };

    cacheService.delete(`msgs:${roomId}:*`);

    const io = getIO();
    if (io) {
      io.to(roomId).emit('message:new', { roomId, message: payload });
      io.to(roomId).emit('message:thread-reply', {
        roomId,
        parentMessageId: parent._id.toString(),
        reply: payload,
      });
    }

    res.status(201).json({ ok: true, message: payload });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
}

router.post('/:roomId/messages/:messageId/reply', handlePostThreadReply);
router.post('/:roomId/messages/:messageId/replies', handlePostThreadReply);

router.get('/:roomId/threads', async (req, res) => {
  try {
    const room = await checkRoomAccess(String(req.params.roomId), req.user.id, res);
    if (!room) return;

    const userObjectId = new mongoose.Types.ObjectId(req.user.id);
    const now = new Date();
    const threads = await Message.aggregate([
      {
        $match: {
          room: room._id,
          parentMessage: null,
          deleted: { $ne: true },
          deletedFor: { $ne: userObjectId },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
      },
      {
        $lookup: {
          from: 'messages',
          let: { parentId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$parentMessage', '$$parentId'] },
                deleted: { $ne: true },
                deletedFor: { $ne: userObjectId },
                $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
              },
            },
            { $sort: { createdAt: 1 } },
          ],
          as: 'replies',
        },
      },
      { $match: { 'replies.0': { $exists: true } } },
      {
        $addFields: {
          replyCount: { $size: '$replies' },
          lastReply: { $last: '$replies' },
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: 'sender',
          foreignField: '_id',
          as: 'senderUser',
        },
      },
      { $unwind: { path: '$senderUser', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'users',
          localField: 'lastReply.sender',
          foreignField: '_id',
          as: 'lastReplySender',
        },
      },
      { $unwind: { path: '$lastReplySender', preserveNullAndEmptyArrays: true } },
      { $sort: { 'lastReply.createdAt': -1 } },
      { $limit: 50 },
      {
        $project: {
          _id: 1,
          id: '$_id',
          text: 1,
          sender: {
            id: '$sender',
            username: { $ifNull: ['$senderUser.username', 'User'] },
          },
          createdAt: 1,
          replyCount: 1,
          lastReply: {
            id: '$lastReply._id',
            text: '$lastReply.text',
            createdAt: '$lastReply.createdAt',
            senderUsername: { $ifNull: ['$lastReplySender.username', 'User'] },
          },
        },
      },
    ]);

    res.json({ threads });
  } catch (err) {
    res.status(500).json({ error: getErrorMessage(err) });
  }
});

export default router;
