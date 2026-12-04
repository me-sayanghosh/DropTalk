import { Router, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import { Message } from './message.model';
import { Room } from '../rooms/room.model';
import { requireAuth } from '../../shared/middleware/auth';
import { getIO } from '../../shared/socket/index';
import { cacheService } from '../../shared/cache/cache.service';
import { getErrorMessage } from '../../shared/utils/helpers';

const router = Router();
router.use(requireAuth);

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

    const parent = await Message.findOne({ _id: messageId, room: roomId });
    if (!parent) return res.status(404).json({ error: 'message not found' });

    const replies = await Message.find({ parentMessage: messageId })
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

    const room = await checkRoomAccess(roomId, req.user.id, res);
    if (!room) return;

    const parent = await Message.findOne({ _id: messageId, room: roomId });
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

    const reply = await Message.create({
      room: roomId,
      sender: req.user.id,
      text: trimmed,
      attachments: Array.isArray(attachments) ? attachments : [],
      parentMessage: parent._id,
      clientMsgId: clientMsgId || null,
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

    const threads = await Message.aggregate([
      { $match: { room: room._id, parentMessage: null, deleted: { $ne: true } } },
      {
        $lookup: {
          from: 'messages',
          let: { parentId: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$parentMessage', '$$parentId'] }, deleted: { $ne: true } } },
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
