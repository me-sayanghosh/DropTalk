import { Router, type Response } from 'express';
import mongoose from 'mongoose';
import { Room } from '../rooms/room.model';
import { Message } from '../messages/message.model';
import { User } from '../auth/user.model';
import { requireAuth } from '../../shared/middleware/auth';
import { getIO } from '../../shared/socket/index';
import { cacheService } from '../../shared/cache/cache.service';
import { createNotification } from '../notifications/notifications.service';
import { generateKeyId, getErrorMessage } from '../../shared/utils/helpers';
import {
  MAX_ENCRYPTED_MESSAGE_LENGTH,
  MAX_MESSAGE_LENGTH,
  attachmentRoomError,
  extrasToStore,
  messageLengthError,
  previewForRoom,
  sanitizeAttachments,
  sealedContentError,
} from '../messages/messageRules';
import { MAX_KEY_ENVELOPE_LENGTH } from '../keys/keyRotation';

const router = Router();
router.use(requireAuth);

const DISAPPEARING_MS: Record<string, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
};

async function checkDMBlockStatus(
  userId: string,
  partnerId: string,
  res: Response,
  actionLabel = 'message',
): Promise<boolean> {
  const [currentUser, partnerUser] = await Promise.all([
    User.findById(userId),
    User.findById(partnerId),
  ]);
  if ((partnerUser?.privacySettings?.blockedUsers || []).some((id) => id.toString() === userId)) {
    res.status(403).json({
      error: actionLabel === 'accept'
        ? 'You cannot accept requests from this user'
        : 'You cannot message this user',
    });
    return true;
  }
  if ((currentUser?.privacySettings?.blockedUsers || []).some((id) => id.toString() === partnerId)) {
    res.status(400).json({
      error: actionLabel === 'accept'
        ? 'You have blocked this user. Unblock to accept request.'
        : 'You have blocked this user. Unblock to send a message.',
    });
    return true;
  }
  return false;
}

async function findExistingDMMessage(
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

router.post('/send', async (req, res) => {
  try {
    const { toUserId, text, attachments = [], encryption } = req.body || {};
    // For an end-to-end encrypted conversation the sender generates the room key and
    // wraps it for both people, so the first message can be encrypted before any
    // key exchange. Only valid when this request creates the conversation.
    const wantsEncryption = !!encryption;
    const envelopes = wantsEncryption
      ? {
          self: (encryption as { selfKey?: unknown }).selfKey,
          partner: (encryption as { partnerKey?: unknown }).partnerKey,
        }
      : null;
    if (
      envelopes &&
      !(
        typeof envelopes.self === 'string' &&
        envelopes.self.length > 0 &&
        envelopes.self.length <= MAX_KEY_ENVELOPE_LENGTH &&
        typeof envelopes.partner === 'string' &&
        envelopes.partner.length > 0 &&
        envelopes.partner.length <= MAX_KEY_ENVELOPE_LENGTH
      )
    ) {
      return res.status(400).json({ error: 'invalid encryption keys' });
    }
    const fromUserId = req.user.id;
    const trimmedText = typeof text === 'string' ? text.trim() : '';

    if (!toUserId || (!trimmedText && (!attachments || attachments.length === 0))) {
      return res.status(400).json({ error: 'toUserId and message text or attachment required' });
    }
    if (trimmedText.length > MAX_ENCRYPTED_MESSAGE_LENGTH) {
      return res.status(400).json({ error: `message must be ${MAX_MESSAGE_LENGTH} characters or fewer` });
    }
    const safeAttachments = sanitizeAttachments(attachments);
    if (!safeAttachments) {
      return res.status(400).json({ error: 'invalid attachments' });
    }
    if (!mongoose.Types.ObjectId.isValid(String(toUserId))) {
      return res.status(400).json({ error: 'Invalid recipient userId' });
    }
    if (toUserId === fromUserId) {
      return res.status(400).json({ error: 'Cannot DM yourself' });
    }

    const [toUser, fromUser] = await Promise.all([User.findById(toUserId), User.findById(fromUserId)]);
    if (!toUser) return res.status(404).json({ error: 'User not found' });
    if (!fromUser) return res.status(404).json({ error: 'Sender not found' });

    if (await checkDMBlockStatus(fromUserId, String(toUserId), res)) return;

    let room = await Room.findOne({
      isDM: true,
      'members.user': { $all: [fromUserId, toUserId] },
    });

    let created = false;
    if (!room) {
      const dmName = `dm-${[fromUserId, toUserId].sort().join('-')}`;
      try {
        room = await Room.create({
          name: dmName,
          createdBy: fromUserId,
          type: 'private',
          isDM: true,
          dmStatus: 'pending',
          dmInitiator: fromUserId,
          dmEncrypted: wantsEncryption,
          encryptedKeys: envelopes
            ? [
                { user: fromUserId, key: envelopes.self, keyId: generateKeyId(), epoch: 1 },
                { user: toUserId, key: envelopes.partner, keyId: generateKeyId(), epoch: 1 },
              ]
            : [],
          members: [
            { user: fromUserId, role: 'member' },
            { user: toUserId, role: 'member' },
          ],
        });
        created = true;
      } catch (createErr: unknown) {
        if ((createErr as { code?: number })?.code === 11000) {
          room = await Room.findOne({ name: dmName });
        } else {
          throw createErr;
        }
      }
      if (!room) {
        return res.status(500).json({ error: 'Failed to initialize direct message conversation' });
      }
    }

    // Key envelopes and the encrypted first message are only meaningful for a conversation
    // this request created. If it already exists, the client has to use that conversation's
    // own key (or plaintext, for an older DM), so refuse rather than mix them.
    if (!created && (wantsEncryption || room.dmEncrypted)) {
      return res.status(409).json({
        error: 'This conversation already exists. Open it and send your message there.',
        code: 'dm_exists',
      });
    }
    const dmAttachmentError = attachmentRoomError(room, safeAttachments);
    if (dmAttachmentError) return res.status(400).json({ error: dmAttachmentError });
    const dmLengthError = messageLengthError(room, trimmedText);
    if (dmLengthError) return res.status(400).json({ error: dmLengthError });

    const existingCount = await Message.countDocuments({ room: room._id });
    if (room.dmStatus === 'pending') {
      if (room.dmInitiator && room.dmInitiator.toString() !== fromUserId) {
        return res.status(403).json({ error: 'DM request is pending acceptance' });
      }
      if (existingCount > 0) {
        return res.json({ room: room.toClient(), alreadySent: true });
      }
    }

    const timerMs = room.disappearingTimer ? DISAPPEARING_MS[room.disappearingTimer] : undefined;
    const expiresAt = timerMs ? new Date(Date.now() + timerMs) : null;

    const msg = await Message.create({
      room: room._id,
      sender: fromUserId,
      text: trimmedText,
      attachments: safeAttachments,
      expiresAt,
    });
    cacheService.delete(`msgs:${room._id.toString()}:*`);

    const io = getIO();
    const payload = {
      ...msg.toClient(),
      sender: { id: fromUserId, username: req.user.username },
    };

    io?.to(room._id.toString()).emit('message:new', {
      roomId: room._id.toString(),
      message: payload,
    });

    if (room.dmStatus === 'pending') {
      io?.to(`user:${toUserId}`).emit('dm:new-request', {
        roomId: room._id.toString(),
        fromUserId,
        fromUsername: req.user.username,
        toUserId,
      });
    } else {
      // Established conversation: deliver as a normal message, not a new request.
      io?.to(`user:${toUserId}`)
        .except(room._id.toString())
        .emit('message:new', { roomId: room._id.toString(), message: payload });
    }

    createNotification({
      userId: toUserId,
      actorId: fromUserId,
      type: 'dm',
      title: `New DM from @${req.user.username}`,
      message: previewForRoom(room, trimmedText),
      link: '/chat',
      roomId: room._id,
      messageId: msg._id,
    }).catch((e) => console.error('[dm notification] error:', getErrorMessage(e)));

    res.status(201).json({ room: room.toClient(), message: payload });
  } catch (err) {
    console.error('[dm] send error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/conversations', async (req, res) => {
  try {
    const userId = req.user.id;
    const rooms = await Room.find({
      isDM: true,
      'members.user': userId,
    }).sort({ updatedAt: -1 });

    const enriched = await Promise.all(
      rooms.map(async (room) => {
        const partnerMember = room.members.find((m) => m.user.toString() !== userId);
        const partner = partnerMember ? await User.findById(partnerMember.user).lean() : null;

        let partnerProfileImage = partner?.profileImage || '';
        if (partner) {
          const partnerBlockedMe = (partner.privacySettings?.blockedUsers || []).some(
            (id) => id.toString() === userId,
          );
          const hideDP =
            !partner.privacySettings?.showProfilePicture ||
            partner.privacySettings?.profilePhoto === 'nobody' ||
            partnerBlockedMe;
          if (hideDP) {
            partnerProfileImage = '';
          }
        }

        const lastMsg = await Message.findOne({
          room: room._id,
          deletedFor: { $ne: userId },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
        })
          .sort({ createdAt: -1 })
          .lean();

        return {
          ...room.toClient(),
          partner: partner
            ? {
                id: partner._id.toString(),
                username: partner.username,
                name: partner.name || '',
                profileImage: partnerProfileImage,
              }
            : null,
          lastMessage: lastMsg
            ? {
                text: lastMsg.deleted ? '' : previewForRoom(room, lastMsg.text, Infinity, ''),
                createdAt: lastMsg.createdAt,
              }
            : null,
        };
      }),
    );

    res.json({ conversations: enriched });
  } catch (err) {
    console.error('[dm] list error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/accept', async (req, res) => {
  try {
    const userId = req.user.id;
    const room = await Room.findOne({
      _id: req.params.roomId,
      isDM: true,
      'members.user': userId,
    });
    if (!room) return res.status(404).json({ error: 'DM not found' });

    if (room.dmInitiator?.toString() === userId) {
      return res.status(403).json({ error: 'Initiator cannot accept their own request' });
    }

    const partnerMember = (room.members || []).find((m) => m.user.toString() !== userId);
    if (partnerMember && (await checkDMBlockStatus(userId, partnerMember.user.toString(), res, 'accept'))) {
      return;
    }

    room.dmStatus = 'accepted';
    await room.save();

    const io = getIO();
    if (io) {
      const roomIdStr = room._id.toString();
      io.to(roomIdStr).emit('dm:accepted', { roomId: roomIdStr, acceptedBy: userId });
      for (const m of room.members) {
        io.to(`user:${m.user.toString()}`).emit('dm:accepted', { roomId: roomIdStr, acceptedBy: userId });
      }
    }

    res.json({ room: room.toClient() });
  } catch (err) {
    console.error('[dm] accept error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Switch an existing plain conversation to end-to-end encryption. Messages from before
// stay as they are (the server has already seen them); everything after is encrypted.
// It can only be turned on, never off, and only the two people in the chat can do it.
router.post('/:roomId/encrypt', async (req, res) => {
  try {
    const userId = req.user.id;
    const { encryption } = req.body || {};
    if (
      !encryption ||
      typeof encryption.selfKey !== 'string' ||
      typeof encryption.partnerKey !== 'string' ||
      !encryption.selfKey ||
      !encryption.partnerKey ||
      encryption.selfKey.length > MAX_KEY_ENVELOPE_LENGTH ||
      encryption.partnerKey.length > MAX_KEY_ENVELOPE_LENGTH
    ) {
      return res.status(400).json({ error: 'invalid encryption keys' });
    }
    const room = await Room.findOne({ _id: req.params.roomId, isDM: true, 'members.user': userId });
    if (!room) return res.status(404).json({ error: 'DM not found' });
    const partnerMember = (room.members || []).find((m) => m.user.toString() !== userId);
    if (!partnerMember) return res.status(400).json({ error: 'DM has no other participant' });
    if (room.dmEncrypted) return res.status(409).json({ error: 'already encrypted', code: 'already_encrypted' });
    if (await checkDMBlockStatus(userId, partnerMember.user.toString(), res)) return;

    const upgraded = await Room.findOneAndUpdate(
      { _id: room._id, dmEncrypted: { $ne: true } },
      {
        $set: {
          dmEncrypted: true,
          dmEncryptedAt: new Date(),
          encryptedKeys: [
            { user: userId, key: encryption.selfKey, keyId: generateKeyId(), epoch: 1 },
            { user: partnerMember.user, key: encryption.partnerKey, keyId: generateKeyId(), epoch: 1 },
          ],
        },
      },
      { new: true },
    );
    if (!upgraded) return res.status(409).json({ error: 'already encrypted', code: 'already_encrypted' });
    cacheService.delete(`msgs:${room._id.toString()}:*`);

    const summary = upgraded.toClient();
    const io = getIO();
    if (io) {
      for (const m of upgraded.members) {
        io.to(`user:${m.user.toString()}`).emit('dm:encrypted', { roomId: upgraded._id.toString(), room: summary });
      }
    }
    res.json({ room: summary });
  } catch (err) {
    console.error('[dm] encrypt error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:roomId', async (req, res) => {
  try {
    const userId = req.user.id;
    const room = await Room.findOne({
      _id: req.params.roomId,
      isDM: true,
      'members.user': userId,
    });
    if (!room) return res.status(404).json({ error: 'DM not found' });

    const memberIds = room.members.map((m) => m.user.toString());
    const roomIdStr = room._id.toString();

    await Message.deleteMany({ room: room._id });
    await room.deleteOne();
    cacheService.delete(`msgs:${roomIdStr}:*`);

    const io = getIO();
    if (io) {
      io.to(roomIdStr).emit('dm:removed', { roomId: roomIdStr, removedBy: userId });
      for (const mId of memberIds) {
        io.to(`user:${mId}`).emit('dm:removed', { roomId: roomIdStr, removedBy: userId });
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[dm] remove error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:roomId/messages', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const userId = req.user.id;
    const { after, before, limit } = req.query;

    const room = await Room.findOne({
      _id: roomId,
      isDM: true,
      'members.user': userId,
    });
    if (!room) return res.status(404).json({ error: 'DM not found' });

    const query: Record<string, unknown> = {
      room: roomId,
      parentMessage: null,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    };
    if (after && mongoose.Types.ObjectId.isValid(String(after))) {
      query._id = { $gt: new mongoose.Types.ObjectId(String(after)) };
    } else if (before && mongoose.Types.ObjectId.isValid(String(before))) {
      query._id = { $lt: new mongoose.Types.ObjectId(String(before)) };
    }

    const cap = Math.min(Math.max(parseInt(String(limit || ''), 10) || 50, 1), 500);
    let messages = await Message.find(query)
      .populate('sender', 'username profileImage')
      .sort({ _id: after ? 1 : -1 })
      .limit(cap);
    if (!after) {
      messages = messages.reverse();
    }

    const filtered = messages.filter((m) => !m.deletedFor.some((id) => id.toString() === userId));
    const replyIds = filtered.map((m) => m.replyTo).filter(Boolean);
    const replyDocs = replyIds.length
      ? await Message.find({
          _id: { $in: replyIds },
          room: roomId,
          deleted: { $ne: true },
          deletedFor: { $ne: userId },
        })
          .populate<{ sender: { username?: string } | null }>('sender', 'username')
          .lean()
      : [];
    const replyMap = Object.fromEntries(
      replyDocs.map((r) => [
        r._id.toString(),
        { text: r.text, senderUsername: r.sender?.username || 'Unknown' },
      ]),
    );

    const result = filtered.map((m) => ({
      ...m.toClient(),
      replyToData: m.replyTo ? replyMap[m.replyTo.toString()] || null : null,
    }));

    res.json({ messages: result });
  } catch (err) {
    console.error('[dm] messages error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:roomId/messages', async (req, res) => {
  try {
    const roomId = String(req.params.roomId);
    const userId = req.user.id;
    const {
      text = '',
      attachments = [],
      clientMsgId,
      replyTo,
      isVoiceNote = false,
      voiceDuration = 0,
      voiceWaveform = [],
      isForwarded = false,
      forwardedCount = 0,
      location = null,
      caption = '',
      extras,
    } = req.body || {};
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

    const room = await Room.findOne({
      _id: roomId,
      isDM: true,
      'members.user': userId,
    });
    if (!room) return res.status(404).json({ error: 'DM not found' });
    const attachmentError = attachmentRoomError(room, safeAttachments);
    if (attachmentError) return res.status(400).json({ error: attachmentError });
    const contentError =
      messageLengthError(room, trimmedText) ||
      sealedContentError(room, { caption, location, voiceWaveform, voiceDuration, extras });
    if (contentError) return res.status(400).json({ error: contentError });

    const partnerMember = (room.members || []).find((m) => m.user.toString() !== userId);
    if (partnerMember && (await checkDMBlockStatus(userId, partnerMember.user.toString(), res))) {
      return;
    }

    if (room.dmStatus === 'pending') {
      if (room.dmInitiator?.toString() !== userId) {
        return res.status(403).json({ error: 'DM request is pending acceptance' });
      }
      const existingCount = await Message.countDocuments({ room: roomId });
      if (existingCount > 0) {
        return res.status(403).json({ error: 'Wait for the recipient to accept your DM request' });
      }
    }

    if (clientMsgId) {
      const existingPayload = await findExistingDMMessage(roomId, userId, String(clientMsgId), req.user);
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
        deletedFor: { $ne: userId },
      });
      if (!replyExists) {
        return res.status(404).json({ error: 'reply target not found in this DM' });
      }
      validReplyTo = replyStr;
    }

    const timerMs = room.disappearingTimer ? DISAPPEARING_MS[room.disappearingTimer] : undefined;
    const expiresAt = timerMs ? new Date(Date.now() + timerMs) : null;

    const msg = await Message.create({
      room: roomId,
      sender: userId,
      text: trimmedText,
      attachments: safeAttachments,
      clientMsgId: clientMsgId || null,
      replyTo: validReplyTo,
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

    room.updatedAt = new Date();
    await room.save();

    const roomIdStr = room._id.toString();
    cacheService.delete(`msgs:${roomIdStr}:*`);

    const payload = {
      ...msg.toClient(),
      sender: {
        id: userId,
        username: req.user.username,
        profileImage: (req.user as { profileImage?: string }).profileImage || '',
      },
      senderUsername: req.user.username,
    };

    const io = getIO();
    io?.to(roomIdStr).emit('message:new', { roomId: roomIdStr, message: payload });

    if (partnerMember) {
      const partnerId = partnerMember.user.toString();
      io?.to(`user:${partnerId}`).except(roomIdStr).emit('message:new', { roomId: roomIdStr, message: payload });

      createNotification({
        userId: partnerId,
        actorId: userId,
        type: 'dm',
        title: `New DM from @${req.user.username}`,
        message: previewForRoom(room, trimmedText),
        link: '/chat',
        roomId: room._id,
        messageId: msg._id,
      }).catch((e) => console.error('[dm notification] error:', getErrorMessage(e)));
    }

    res.status(201).json({ ok: true, message: payload });
  } catch (err) {
    if ((err as { code?: number }).code === 11000 && req.body?.clientMsgId) {
      const existingPayload = await findExistingDMMessage(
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
    console.error('[dm] post message error:', message);
    res.status(500).json({ error: message });
  }
});

export default router;
