import { mediaPermissionError, memberCan } from '../rooms/permissions';
import { Router, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import { Message } from './message.model';
import { Room } from '../rooms/room.model';
import { User } from '../auth/user.model';
import { requireAuth } from '../../shared/middleware/auth';
import { cacheService } from '../../shared/cache/cache.service';
import { getIO } from '../../shared/socket/index';
import { checkSocketRateLimit } from '../../shared/middleware/rateLimit';
import { createNotification } from '../notifications/notifications.service';
import { escapeRegex, getErrorMessage } from '../../shared/utils/helpers';
import { mentionsForMessage } from './mentions';
import { isEncryptedRoom } from '../rooms/encryption';
import {
  parseReaction,
  reactionKey,
  reactionNotificationTitle,
  MAX_ENCRYPTED_MESSAGE_LENGTH,
  MAX_MESSAGE_LENGTH,
  attachmentRoomError,
  consumeSlowMode,
  extrasToStore,
  messageLengthError,
  previewForRoom,
  sanitizeAttachments,
  sealedContentError,
} from './messageRules';

const router = Router();

const DISAPPEARING_MS: Record<string, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
};

interface PopulatedSender {
  _id?: mongoose.Types.ObjectId | string;
  username?: string;
  profileImage?: string;
}

interface ReplyToSummary {
  id: string;
  senderUsername: string;
  text: string;
}

async function findExistingByClientMsgId(
  roomId: string,
  senderId: string,
  clientMsgId: string,
  fallbackUser: { id: string; username: string },
) {
  const existing = await Message.findOne({ room: roomId, sender: senderId, clientMsgId }).populate(
    'sender',
    'username profileImage',
  );
  if (!existing) return null;
  const client = existing.toClient();
  return {
    ...client,
    sender: client.sender || { id: fallbackUser.id, username: fallbackUser.username },
    senderUsername: client.senderUsername || fallbackUser.username,
  };
}

async function verifyRoomAccess(
  roomId: string,
  userId: string,
  res: Response,
  requireMembership = false,
) {
  if (!mongoose.Types.ObjectId.isValid(roomId)) {
    res.status(400).json({ error: 'invalid roomId' });
    return null;
  }
  const room = await Room.findById(roomId);
  if (!room) {
    res.status(404).json({ error: 'room not found' });
    return null;
  }
  if (requireMembership || room.type === 'private' || room.isDM) {
    const isMember = room.members.some((m) => m.user.toString() === userId);
    if (!isMember) {
      res.status(403).json({
        error: room.isDM
          ? 'not a participant of this conversation'
          : requireMembership
            ? 'not a member of this room'
            : 'not a member of this private room',
      });
      return null;
    }
  }
  return room;
}

router.use(requireAuth);

router.param('messageId', (_req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ error: 'Invalid messageId' });
  }
  next();
});

const ACTIVE_EXPIRY_FILTER = () => ({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });

router.get('/:roomId/messages', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const { after, before, limit } = req.query;

    const room = await verifyRoomAccess(roomId, req.user.id, res);
    if (!room) return;

    const cacheKey = `msgs:${roomId}:${req.user.id}`;
    const isDefaultFetch = !after && !before && (!limit || parseInt(String(limit), 10) === 50);
    if (isDefaultFetch) {
      const cached = cacheService.get<{ messages: unknown[]; hasMore: boolean }>(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    }

    const query: Record<string, unknown> = {
      room: roomId,
      ...ACTIVE_EXPIRY_FILTER(),
    };
    if (after) {
      const afterStr = String(after);
      if (!mongoose.Types.ObjectId.isValid(afterStr)) {
        return res.status(400).json({ error: 'invalid after parameter' });
      }
      query._id = { $gt: new mongoose.Types.ObjectId(afterStr) };
    } else if (before) {
      const beforeStr = String(before);
      if (!mongoose.Types.ObjectId.isValid(beforeStr)) {
        return res.status(400).json({ error: 'invalid before parameter' });
      }
      query._id = { $lt: new mongoose.Types.ObjectId(beforeStr) };
    }

    const cap = Math.min(Math.max(parseInt(String(limit || ''), 10) || 50, 1), 500);
    let messages = await Message.find(query)
      .populate('sender', 'username profileImage')
      .sort({ _id: after ? 1 : -1 })
      .limit(cap);
    if (!after) {
      messages = messages.reverse();
    }

    const filtered = messages.filter(
      (m) => !(m.deletedFor || []).some((id) => id.toString() === req.user.id),
    );

    const replyToIds = filtered.filter((m) => m.replyTo).map((m) => m.replyTo);
    const replyToMap: Record<string, ReplyToSummary> = {};
    if (replyToIds.length > 0) {
      const replyToMsgs = await Message.find({
        _id: { $in: replyToIds },
        room: roomId,
        deleted: { $ne: true },
        deletedFor: { $ne: req.user.id },
      })
        .populate<{ sender: PopulatedSender | null }>('sender', 'username')
        .lean();
      for (const rm of replyToMsgs) {
        replyToMap[rm._id.toString()] = {
          id: rm._id.toString(),
          senderUsername: rm.sender?.username || 'unknown',
          text: rm.text ? rm.text.substring(0, 100) : '',
        };
      }
    }

    const clientMsgs = filtered.map((m) => ({
      ...m.toClient(),
      replyToData: m.replyTo ? replyToMap[m.replyTo.toString()] || null : null,
    }));

    const hasMore = messages.length === cap;
    if (isDefaultFetch) {
      cacheService.set(cacheKey, { messages: clientMsgs, hasMore }, 60);
    }

    res.json({
      messages: clientMsgs,
      hasMore,
    });
  } catch (err) {
    console.error('[messages] fetch error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/messages', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const {
      text = '',
      attachments = [],
      clientMsgId,
      replyTo,
      parentMessage,
      forwardedFrom,
      isVoiceNote = false,
      voiceDuration = 0,
      voiceWaveform = [],
      isForwarded = false,
      forwardedCount = 0,
      location = null,
      caption = '',
      mentions: requestedMentions,
      extras,
    } = req.body || {};
    const effectiveParent = parentMessage || req.body?.parentMessageId || null;
    const trimmedText = typeof text === 'string' ? text.trim() : '';

    if (!roomId || (!trimmedText && !location && (!attachments || attachments.length === 0))) {
      return res.status(400).json({ error: 'message text or attachment required' });
    }
    if (trimmedText.length > MAX_ENCRYPTED_MESSAGE_LENGTH) {
      return res.status(400).json({ error: `message must be ${MAX_MESSAGE_LENGTH} characters or fewer` });
    }
    const safeAttachments = sanitizeAttachments(attachments);
    if (!safeAttachments) {
      return res.status(400).json({ error: 'invalid attachments' });
    }

    const allowed = await checkSocketRateLimit(req.user.id, 'message', { windowMs: 60000, max: 60 });
    if (!allowed) return res.status(429).json({ error: 'rate limit exceeded, slow down' });

    const room = await Room.findById(roomId);
    if (!room) return res.status(404).json({ error: 'room not found' });
    const attachmentError = attachmentRoomError(room, safeAttachments);
    if (attachmentError) return res.status(400).json({ error: attachmentError });
    const contentError =
      messageLengthError(room, trimmedText) ||
      sealedContentError(room, { caption, location, voiceWaveform, voiceDuration, forwardedFrom, extras });
    if (contentError) return res.status(400).json({ error: contentError });

    const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === req.user.id);
    if (isBanned) return res.status(403).json({ error: 'you are banned from this room' });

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
    if (room.onlyAdminsCanMessage && member && !isAdmin) {
      return res.status(403).json({ error: 'Only admins can send messages in this group' });
    }
    const mediaError = member ? mediaPermissionError(room, member.role, { attachments, location, isVoiceNote }) : null;
    if (mediaError) return res.status(403).json({ error: mediaError });

    if (room.slowMode > 0 && member && !isAdmin) {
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
        const toUserBlockedFrom = (recipientUser?.privacySettings?.blockedUsers || []).some(
          (id) => id.toString() === req.user.id,
        );
        if (toUserBlockedFrom) {
          return res.status(403).json({ error: 'You cannot message this user' });
        }
        const fromUserBlockedTo = (senderUser?.privacySettings?.blockedUsers || []).some(
          (id) => id.toString() === partnerId,
        );
        if (fromUserBlockedTo) {
          return res.status(400).json({ error: 'You have blocked this user. Unblock to send a message.' });
        }
      }

      if (room.dmStatus === 'pending') {
        if (room.dmInitiator?.toString() !== req.user.id) {
          return res.status(403).json({ error: 'DM request is pending acceptance' });
        }
        const existingCount = await Message.countDocuments({ room: roomId });
        if (existingCount > 0) {
          return res.status(403).json({ error: 'Wait for the recipient to accept your DM request' });
        }
      }
    }

    if (clientMsgId) {
      const existingPayload = await findExistingByClientMsgId(roomId, req.user.id, String(clientMsgId), req.user);
      if (existingPayload) {
        return res.json({ ok: true, message: existingPayload });
      }
    }

    let validReplyTo: string | null = null;
    if (replyTo) {
      const replyStr = String(replyTo);
      if (!mongoose.Types.ObjectId.isValid(replyStr)) {
        return res.status(400).json({ error: 'invalid replyTo message id' });
      }
      const replyExists = await Message.exists({
        _id: replyStr,
        room: roomId,
        deleted: { $ne: true },
        deletedFor: { $ne: req.user.id },
      });
      if (!replyExists) {
        return res.status(404).json({ error: 'reply target not found in this room' });
      }
      validReplyTo = replyStr;
    }

    let validParent: string | null = null;
    if (effectiveParent) {
      const parentStr = String(effectiveParent);
      if (!mongoose.Types.ObjectId.isValid(parentStr)) {
        return res.status(400).json({ error: 'invalid parentMessage id' });
      }
      const parentExists = await Message.exists({
        _id: parentStr,
        room: roomId,
        deleted: { $ne: true },
      });
      if (!parentExists) {
        return res.status(404).json({ error: 'parent message not found in this room' });
      }
      validParent = parentStr;
    }

    const mentionIds = await mentionsForMessage(room, trimmedText, requestedMentions, req.user.id);
    const timerMs = room.disappearingTimer ? DISAPPEARING_MS[room.disappearingTimer] : undefined;
    const expiresAt = timerMs ? new Date(Date.now() + timerMs) : null;

    const msg = await Message.create({
      room: roomId,
      sender: req.user.id,
      text: trimmedText,
      attachments: safeAttachments,
      clientMsgId: clientMsgId || null,
      replyTo: validReplyTo,
      parentMessage: validParent,
      forwardedFrom: forwardedFrom || null,
      mentions: mentionIds,
      deliveryStatus: 'sent',
      expiresAt,
      isVoiceNote: !!isVoiceNote,
      voiceDuration: typeof voiceDuration === 'number' ? voiceDuration : 0,
      voiceWaveform: Array.isArray(voiceWaveform) ? voiceWaveform : [],
      isForwarded: !!isForwarded,
      forwardedCount: typeof forwardedCount === 'number' ? forwardedCount : 0,
      location: location && location.latitude != null ? location : undefined,
      caption: typeof caption === 'string' ? caption.slice(0, 500) : '',
      extras: extrasToStore(room, extras),
    });

    const payload = {
      ...msg.toClient(),
      sender: { id: req.user.id, username: req.user.username },
      senderUsername: req.user.username,
      replyTo: msg.replyTo ? msg.replyTo.toString() : null,
    };

    cacheService.delete(`msgs:${roomId}:*`);

    const io = getIO();
    io?.to(roomId).emit('message:new', { roomId, message: payload });
    if (validParent) {
      io?.to(roomId).emit('message:thread-reply', {
        roomId,
        parentMessageId: validParent,
        reply: payload,
      });
    }

    const memberIds = (room.members || [])
      .map((m) => (m.user ? m.user.toString() : ''))
      .filter((id) => id && id !== req.user.id);
    const mentionIdStrings = new Set(mentionIds.map((id) => id.toString()));

    // Notifications are persisted even when no socket server is attached
    // (e.g. serverless deployments), so they must not live behind `if (io)`.
    for (const memberId of memberIds) {
      // Members already in the room socket received the event above; avoid
      // delivering the same message to them a second time via their user room.
      io?.to(`user:${memberId}`).except(roomId).emit('message:new', { roomId, message: payload });

      if (!mentionIdStrings.has(memberId)) {
        createNotification({
          userId: memberId,
          actorId: req.user.id,
          type: room.isDM ? 'dm' : 'channel',
          title: room.isDM ? `New DM from @${req.user.username}` : `#${room.name}: @${req.user.username}`,
          message: previewForRoom(room, trimmedText),
          link: '/chat',
          roomId,
          messageId: msg._id,
        }).catch((e) => console.error('[notification] error:', getErrorMessage(e)));
      }
    }

    for (const mentionedId of mentionIds) {
      io?.to(`user:${mentionedId.toString()}`).emit('message:mention', {
        roomId,
        messageId: msg._id.toString(),
        fromUsername: req.user.username,
        text: previewForRoom(room, trimmedText, 120, ''),
        roomName: room.name,
      });
      createNotification({
        userId: mentionedId,
        actorId: req.user.id,
        type: 'mention',
        title: `@${req.user.username} mentioned you in #${room.name}`,
        message: previewForRoom(room, trimmedText, 100, ''),
        link: '/chat',
        roomId,
        messageId: msg._id,
      }).catch((e) => console.error('[mention notification] error:', getErrorMessage(e)));
    }

    res.status(201).json({ ok: true, message: payload });
  } catch (err) {
    const mongoErr = err as { code?: number };
    if (mongoErr.code === 11000 && req.body?.clientMsgId) {
      const existingPayload = await findExistingByClientMsgId(
        String(req.params.roomId),
        req.user.id,
        String(req.body.clientMsgId),
        req.user,
      );
      if (existingPayload) {
        return res.json({ ok: true, message: existingPayload });
      }
    }
    const message = getErrorMessage(err);
    console.error('[messages] post error:', message);
    res.status(500).json({ error: message });
  }
});

async function handleMessageEdit(req: Request, res: Response) {
  try {
    const roomId = String(req.params.roomId);
    const messageId = String(req.params.messageId);
    const { text } = req.body || {};
    const trimmed = typeof text === 'string' ? text.trim() : '';

    if (!trimmed) {
      return res.status(400).json({ error: 'Message text required' });
    }
    if (trimmed.length > MAX_ENCRYPTED_MESSAGE_LENGTH) {
      return res.status(400).json({ error: `message must be ${MAX_MESSAGE_LENGTH} characters or fewer` });
    }

    const room = await verifyRoomAccess(roomId, req.user.id, res, true);
    if (!room) return;
    const editLengthError = messageLengthError(room, trimmed);
    if (editLengthError) return res.status(400).json({ error: editLengthError });
    if ((room.bannedUsers || []).some((b) => b.user.toString() === req.user.id)) {
      return res.status(403).json({ error: 'you are banned from this room' });
    }
    const member = room.members.find((m) => m.user.toString() === req.user.id);
    if (member?.muted) {
      return res.status(403).json({ error: 'you are muted in this room' });
    }

    const message = await Message.findOne({ _id: messageId, room: roomId });
    if (!message) return res.status(404).json({ error: 'Message not found' });

    if (message.sender.toString() !== req.user.id) {
      return res.status(403).json({ error: 'Only the author can edit this message' });
    }

    if (message.deleted) {
      return res.status(400).json({ error: 'Cannot edit deleted message' });
    }

    message.text = trimmed;
    message.edited = true;
    message.editedAt = new Date();
    await message.save();

    cacheService.delete(`msgs:${roomId}:*`);

    const payload = {
      messageId: message._id.toString(),
      roomId,
      text: message.text,
      edited: true,
      editedAt: message.editedAt,
    };

    getIO()?.to(roomId).emit('message:edited', payload);
    res.json({ ok: true, message: payload });
  } catch (err) {
    const message = getErrorMessage(err);
    console.error('[messages] edit error:', message);
    res.status(500).json({ error: message });
  }
}

router.put('/:roomId/messages/:messageId', handleMessageEdit);
router.patch('/:roomId/messages/:messageId', handleMessageEdit);

async function handleDeleteForMe(req: Request, res: Response) {
  try {
    const roomId = String(req.params.roomId);
    const messageId = String(req.params.messageId);

    const room = await verifyRoomAccess(roomId, req.user.id, res, true);
    if (!room) return;

    const message = await Message.findOne({ _id: messageId, room: roomId });
    if (!message) return res.status(404).json({ error: 'message not found' });

    if (!message.deletedFor.some((id) => id.toString() === req.user.id)) {
      message.deletedFor.push(new mongoose.Types.ObjectId(req.user.id));
      await message.save();
    }

    cacheService.delete(`msgs:${roomId}:${req.user.id}`);
    getIO()?.to(`user:${req.user.id}`).emit('message:deleted-for-me', { roomId, messageId });
    res.json({ ok: true, messageId });
  } catch (err) {
    const message = getErrorMessage(err);
    console.error('[messages] delete-for-me error:', message);
    res.status(500).json({ error: message });
  }
}

router.delete('/:roomId/messages/:messageId/me', handleDeleteForMe);
router.post('/:roomId/messages/:messageId/delete-for-me', handleDeleteForMe);

router.post('/:roomId/messages/:messageId/react', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const messageId = String(req.params.messageId);
    const { emoji } = req.body || {};

    const room = await verifyRoomAccess(roomId, req.user.id, res, true);
    if (!room) return;

    const parsed = parseReaction(room, emoji);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    let message = await Message.findOne({ _id: messageId, room: roomId });
    if (!message) return res.status(404).json({ error: 'message not found' });
    if (message.deleted) return res.status(400).json({ error: 'cannot react to a deleted message' });

    const cleanEmoji = parsed.emoji;
    const userObjectId = new mongoose.Types.ObjectId(req.user.id);
    let isAdded = false;
    let saved = false;
    let attempts = 0;

    while (!saved && attempts < 3) {
      attempts++;
      try {
        isAdded = false;
        const reaction = message.reactions.find((r) => reactionKey(r.emoji) === parsed.key);

        if (reaction) {
          const userIdx = reaction.users.findIndex((u) => u.toString() === req.user.id);
          if (userIdx >= 0) {
            // Removing the last person drops the whole reaction. Editing its users and
            // pulling it in the same save conflict, which left an empty ghost behind.
            if (reaction.users.length === 1) {
              message.reactions.pull(reaction._id);
            } else {
              reaction.users.splice(userIdx, 1);
            }
          } else {
            reaction.users.push(userObjectId);
            isAdded = true;
          }
        } else {
          message.reactions.push({ emoji: cleanEmoji, users: [userObjectId] });
          isAdded = true;
        }

        await message.save();
        saved = true;
      } catch (saveErr) {
        if ((saveErr as { name?: string }).name === 'VersionError' && attempts < 3) {
          const refreshed = await Message.findOne({ _id: messageId, room: roomId });
          if (refreshed) {
            message = refreshed;
            continue;
          }
        }
        throw saveErr;
      }
    }

    cacheService.delete(`msgs:${roomId}:*`);

    const formattedReactions = message.reactions.map((r) => ({
      emoji: r.emoji,
      users: r.users.map((u) => u.toString()),
    }));

    getIO()?.to(roomId).emit('message:reaction', { roomId, messageId, reactions: formattedReactions });

    if (isAdded && message.sender.toString() !== req.user.id) {
      const reactedRoom = await Room.findById(roomId).select('type isDM dmEncrypted').lean();
      createNotification({
        userId: message.sender.toString(),
        actorId: req.user.id,
        type: 'reaction',
        title: reactionNotificationTitle(reactedRoom || {}, req.user.username, cleanEmoji),
        message: previewForRoom(reactedRoom || {}, message.text, 100, 'Reacted to your message'),
        link: '/chat',
        roomId,
        messageId: message._id.toString(),
      }).catch((e) => console.error('[reaction notification] error:', getErrorMessage(e)));
    }

    res.json({ ok: true, reactions: formattedReactions });
  } catch (err) {
    const message = getErrorMessage(err);
    console.error('[messages] react error:', message);
    res.status(500).json({ error: message });
  }
});

router.get('/:roomId/pinned', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const room = await verifyRoomAccess(roomId, req.user.id, res);
    if (!room) return;

    const pinnedIds = (room.pinnedMessages || []).filter(Boolean);
    if (pinnedIds.length === 0) {
      return res.json({ ok: true, pinnedMessages: [] });
    }

    const messages = await Message.find({
      _id: { $in: pinnedIds },
      room: roomId,
      deleted: false,
      ...ACTIVE_EXPIRY_FILTER(),
    })
      .populate('sender', 'username profileImage')
      .sort({ createdAt: -1 });

    const filtered = messages.filter(
      (m) => !(m.deletedFor || []).some((id) => id.toString() === req.user.id),
    );

    const formatted = filtered.map((m) => m.toClient());
    res.json({
      ok: true,
      pinnedMessages: formatted,
      messages: formatted,
    });
  } catch (err) {
    const message = getErrorMessage(err);
    console.error('[messages] pinned fetch error:', message);
    res.status(500).json({ error: message });
  }
});

router.post('/:roomId/messages/:messageId/pin', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const messageId = String(req.params.messageId);

    const room = await verifyRoomAccess(roomId, req.user.id, res, true);
    if (!room) return;
    if (!memberCan(room, room.members.find((m) => m.user.toString() === req.user.id)?.role, 'pinMessages')) {
      return res.status(403).json({ error: 'only admins can pin messages in this group' });
    }

    const message = await Message.findOne({ _id: messageId, room: roomId });
    if (!message) return res.status(404).json({ error: 'message not found' });

    if (!room.pinnedMessages) room.pinnedMessages = [];
    if (!room.pinnedMessages.some((p) => p.toString() === messageId)) {
      room.pinnedMessages.push(message._id);
      await room.save();
    }

    const pinnedIds = room.pinnedMessages.map((p) => p.toString());
    getIO()?.to(roomId).emit('message:pinned', { roomId, messageId, pinnedMessages: pinnedIds });

    res.json({ ok: true, pinnedMessages: pinnedIds });
  } catch (err) {
    const message = getErrorMessage(err);
    console.error('[messages] pin error:', message);
    res.status(500).json({ error: message });
  }
});

async function handleUnpinMessage(req: Request, res: Response) {
  try {
    const roomId = String(req.params.roomId);
    const messageId = String(req.params.messageId);

    const room = await verifyRoomAccess(roomId, req.user.id, res, true);
    if (!room) return;
    if (!memberCan(room, room.members.find((m) => m.user.toString() === req.user.id)?.role, 'pinMessages')) {
      return res.status(403).json({ error: 'only admins can unpin messages in this group' });
    }

    if (room.pinnedMessages) {
      room.pinnedMessages = room.pinnedMessages.filter((p) => p.toString() !== messageId);
      await room.save();
    }

    const pinnedIds = (room.pinnedMessages || []).map((p) => p.toString());
    getIO()?.to(roomId).emit('message:unpinned', { roomId, messageId, pinnedMessages: pinnedIds });

    res.json({ ok: true, pinnedMessages: pinnedIds });
  } catch (err) {
    const message = getErrorMessage(err);
    console.error('[messages] unpin error:', message);
    res.status(500).json({ error: message });
  }
}

router.delete('/:roomId/messages/:messageId/pin', handleUnpinMessage);
router.post('/:roomId/messages/:messageId/unpin', handleUnpinMessage);

router.get('/:roomId/messages/search', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) return res.json({ messages: [] });

    const room = await verifyRoomAccess(roomId, req.user.id, res);
    if (!room) return;

    // The server only holds ciphertext for encrypted rooms, so matching text here would
    // find nothing. The client downloads and searches the decrypted history instead.
    if (isEncryptedRoom(room)) return res.json({ messages: [], encrypted: true });

    const messages = await Message.find({
      room: roomId,
      text: new RegExp(escapeRegex(q), 'i'),
      deleted: false,
      ...ACTIVE_EXPIRY_FILTER(),
    })
      .populate('sender', 'username profileImage')
      .sort({ createdAt: -1 })
      .limit(30);

    const filtered = messages.filter(
      (m) => !(m.deletedFor || []).some((id) => id.toString() === req.user.id),
    );

    res.json({
      messages: filtered.map((m) => {
        const client = m.toClient();
        return {
          ...client,
          sender: client.sender || { id: client.senderId, username: 'User', profileImage: '' },
        };
      }),
    });
  } catch (err) {
    console.error('[messages] search error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/backfill', requireAuth, async (req, res) => {
  try {
    const { rooms } = req.body || {};
    if (!Array.isArray(rooms) || rooms.length === 0) {
      return res.status(400).json({ error: 'rooms array required' });
    }
    const results = await backfillMessages(req.user.id, rooms.slice(0, 20));
    res.json({ backfill: results });
  } catch (err) {
    console.error('[messages] backfill error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;

export async function backfillMessages(
  userId: string,
  rooms: Array<{ roomId?: string; after?: string }>,
) {
  const results: Record<string, unknown[]> = {};
  const validRooms = rooms.filter(
    (r): r is { roomId: string; after: string } =>
      Boolean(
        r.roomId &&
          r.after &&
          mongoose.Types.ObjectId.isValid(r.roomId) &&
          mongoose.Types.ObjectId.isValid(r.after),
      ),
  );

  if (validRooms.length === 0) return results;

  const roomIds = validRooms.map((r) => new mongoose.Types.ObjectId(r.roomId));
  const roomDocs = await Room.find({ _id: { $in: roomIds } }).lean();

  const accessibleIds = new Set<string>();
  for (const doc of roomDocs) {
    if ((doc.type === 'private' || doc.isDM) && !doc.members.some((m) => m.user.toString() === userId)) {
      continue;
    }
    accessibleIds.add(doc._id.toString());
  }

  const queries = validRooms
    .filter((r) => accessibleIds.has(r.roomId))
    .map(async (r) => {
      try {
        const messages = await Message.find({
          room: new mongoose.Types.ObjectId(r.roomId),
          _id: { $gt: new mongoose.Types.ObjectId(r.after) },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
        })
          .sort({ _id: 1 })
          .limit(100)
          .populate<{ sender: PopulatedSender | null }>('sender', 'username profileImage')
          .lean();

        const filtered = messages.filter(
          (m) => !(m.deletedFor || []).some((id) => id.toString() === userId),
        );

        results[r.roomId] = filtered.map((m) => {
          const senderDoc = m.sender as PopulatedSender | mongoose.Types.ObjectId | null;
          const populatedSender =
            senderDoc && typeof senderDoc === 'object' && 'username' in senderDoc ? (senderDoc as PopulatedSender) : null;
          const senderId = populatedSender?._id ? String(populatedSender._id) : String(senderDoc ?? '');
          return {
          id: m._id.toString(),
          roomId: m.room.toString(),
          senderId,
          sender: populatedSender
            ? {
                id: senderId,
                username: populatedSender.username || 'User',
                profileImage: populatedSender.profileImage || '',
              }
            : undefined,
          senderUsername: populatedSender?.username || null,
          clientMsgId: m.clientMsgId || null,
          text: m.text,
          // Without these, backfilled media/voice/location messages rendered as empty bubbles.
          attachments: m.attachments || [],
          caption: m.caption || '',
          extras: m.extras || '',
          edited: !!m.edited,
          editedAt: m.editedAt || null,
          isVoiceNote: !!m.isVoiceNote,
          voiceDuration: m.voiceDuration || 0,
          voiceWaveform: m.voiceWaveform || [],
          isForwarded: !!m.isForwarded,
          forwardedCount: m.forwardedCount || 0,
          forwardedFrom: m.forwardedFrom || null,
          location: m.location?.latitude != null ? m.location : null,
          mentions: (m.mentions || []).map((id) => id.toString()),
          deliveryStatus: m.deliveryStatus || 'sent',
          parentMessage: m.parentMessage ? m.parentMessage.toString() : null,
          replyTo: m.replyTo ? m.replyTo.toString() : null,
          deletedFor: (m.deletedFor || []).map((id) => id.toString()),
          deleted: m.deleted,
          reported: m.reported,
          reactions: (m.reactions || []).map((rx) => ({
            emoji: rx.emoji,
            users: rx.users.map((u) => u.toString()),
          })),
          createdAt: m.createdAt,
          };
        });
      } catch {
        results[r.roomId] = [];
      }
    });

  await Promise.all(queries);
  return results;
}
