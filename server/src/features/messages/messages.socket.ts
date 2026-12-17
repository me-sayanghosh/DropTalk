import { mediaPermissionError } from '../rooms/permissions';
import type { Server, Socket } from 'socket.io';
import mongoose from 'mongoose';
import { Message } from './message.model';
import { Room } from '../rooms/room.model';
import { User } from '../auth/user.model';
import { checkSocketRateLimit } from '../../shared/middleware/rateLimit';
import { removeTyping } from '../presence/presence.service';
import { attachmentUrls, purgeUploadsInBackground } from '../upload/uploadCleanup';
import { createNotification } from '../notifications/notifications.service';
import { cacheService } from '../../shared/cache/cache.service';
import { getErrorMessage } from '../../shared/utils/helpers';
import { mentionsForMessage } from './mentions';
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
  getDMBlockError,
  sanitizeAttachments,
  sealedContentError,
} from './messageRules';

type AckFn = (payload: Record<string, unknown>) => void;

const DISAPPEARING_MS: Record<string, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
};

async function findIdempotentPayload(roomId: string, senderId: string, clientMsgId?: string | null) {
  if (!clientMsgId) return null;
  const existing = await Message.findOne({ room: roomId, sender: senderId, clientMsgId }).lean();
  if (!existing) return null;
  return {
    ...existing,
    roomId: existing.room.toString(),
    senderId: existing.sender.toString(),
  };
}

export function registerMessageHandlers(
  socket: Socket,
  io: Server,
  { joined }: { joined: Set<string> },
) {
  socket.on(
    'message:send',
    async (
      {
        roomId,
        text = '',
        attachments = [],
        clientMsgId,
        replyTo,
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
      }: Record<string, unknown>,
      ack?: AckFn,
    ) => {
      const targetRoomId = typeof roomId === 'string' ? roomId : '';
      const rawClientMsgId = typeof clientMsgId === 'string' ? clientMsgId : null;
      try {
        const trimmedText = typeof text === 'string' ? text.trim() : '';
        const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
        if (!targetRoomId || (!trimmedText && !location && !hasAttachments)) {
          throw new Error('roomId and message text or attachment required');
        }
        if (trimmedText.length > MAX_ENCRYPTED_MESSAGE_LENGTH) {
          throw new Error(`message must be ${MAX_MESSAGE_LENGTH} characters or fewer`);
        }
        const safeAttachments = sanitizeAttachments(attachments);
        if (!safeAttachments) throw new Error('invalid attachments');

        const allowed = await checkSocketRateLimit(socket.user.id, 'message', { windowMs: 60000, max: 30 });
        if (!allowed) throw new Error('rate limit exceeded, slow down');

        const room = await Room.findById(targetRoomId);
        if (!room) throw new Error('room not found');
        const attachmentError = attachmentRoomError(room, safeAttachments);
        if (attachmentError) throw new Error(attachmentError);
        const contentError =
          messageLengthError(room, trimmedText) ||
          sealedContentError(room, { caption, location, voiceWaveform, voiceDuration, forwardedFrom, extras });
        if (contentError) throw new Error(contentError);

        const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === socket.user.id);
        if (isBanned) throw new Error('you are banned from this room');

        if (!joined.has(targetRoomId)) {
          const existingMember = room.members.find((m) => m.user.toString() === socket.user.id);
          if (!existingMember) {
            if (room.type === 'public' && !room.isDM) {
              room.members.push({ user: socket.user.id, role: 'member', joinedAt: new Date(), muted: false });
              await room.save();
            } else {
              throw new Error('not a member of this room');
            }
          }
          socket.join(targetRoomId);
          joined.add(targetRoomId);
        }

        const member = room.members.find((m) => m.user.toString() === socket.user.id);
        if (member?.muted) throw new Error('you are muted in this room');

        const isAdmin = member?.role === 'owner' || member?.role === 'moderator';
        if (room.onlyAdminsCanMessage && member && !isAdmin) {
          throw new Error('Only admins can send messages in this group');
        }
        const mediaError = member ? mediaPermissionError(room, member.role, { attachments, location, isVoiceNote }) : null;
        if (mediaError) throw new Error(mediaError);

        if (room.slowMode > 0 && (!member || !isAdmin)) {
          const remainingSec = consumeSlowMode(targetRoomId, socket.user.id, room.slowMode);
          if (remainingSec > 0) {
            throw new Error(`Slow mode active. Please wait ${remainingSec} seconds before sending another message.`);
          }
        }

        if (room.isDM) {
          const partnerMember = (room.members || []).find((m) => m.user?.toString() !== socket.user.id);
          if (partnerMember) {
            const partnerId = partnerMember.user.toString();
            const [senderUser, recipientUser] = await Promise.all([
              User.findById(socket.user.id),
              User.findById(partnerId),
            ]);
            const toUserBlockedFrom = (recipientUser?.privacySettings?.blockedUsers || []).some(
              (id) => id.toString() === socket.user.id,
            );
            if (toUserBlockedFrom) {
              throw new Error('You cannot message this user');
            }
            const fromUserBlockedTo = (senderUser?.privacySettings?.blockedUsers || []).some(
              (id) => id.toString() === partnerId,
            );
            if (fromUserBlockedTo) {
              throw new Error('You have blocked this user. Unblock to send a message.');
            }
          }

          if (room.dmStatus === 'pending') {
            if (room.dmInitiator?.toString() !== socket.user.id) {
              throw new Error('DM request is pending acceptance');
            }
            const existingCount = await Message.countDocuments({ room: targetRoomId });
            if (existingCount > 0) {
              throw new Error('Wait for the recipient to accept your DM request');
            }
          }
        }

        const existingPayload = await findIdempotentPayload(targetRoomId, socket.user.id, rawClientMsgId);
        if (existingPayload) {
          ack?.({ ok: true, message: existingPayload });
          return;
        }

        let validReplyTo: string | null = null;
        if (replyTo) {
          const replyStr = String(replyTo);
          if (!mongoose.Types.ObjectId.isValid(replyStr)) {
            throw new Error('invalid replyTo message id');
          }
          const replyExists = await Message.exists({
            _id: replyStr,
            room: targetRoomId,
            deleted: { $ne: true },
            deletedFor: { $ne: socket.user.id },
          });
          if (!replyExists) throw new Error('reply target not found in this room');
          validReplyTo = replyStr;
        }

        await removeTyping(targetRoomId, socket.user.id);

        const mentionIds = await mentionsForMessage(room, trimmedText, requestedMentions, socket.user.id);
        const timerMs = room.disappearingTimer ? DISAPPEARING_MS[room.disappearingTimer] : undefined;
        const expiresAt = timerMs ? new Date(Date.now() + timerMs) : null;
        const loc = location && typeof location === 'object' ? (location as { latitude?: number }) : null;

        const msg = await Message.create({
          room: targetRoomId,
          sender: socket.user.id,
          text: trimmedText,
          attachments: safeAttachments,
          clientMsgId: rawClientMsgId,
          replyTo: validReplyTo,
          forwardedFrom: forwardedFrom || null,
          mentions: mentionIds,
          deliveryStatus: 'sent',
          expiresAt,
          isVoiceNote: !!isVoiceNote,
          voiceDuration: typeof voiceDuration === 'number' ? voiceDuration : 0,
          voiceWaveform: Array.isArray(voiceWaveform) ? voiceWaveform : [],
          isForwarded: !!isForwarded,
          forwardedCount: typeof forwardedCount === 'number' ? forwardedCount : 0,
          location: loc && loc.latitude != null ? loc : undefined,
          caption: typeof caption === 'string' ? caption.slice(0, 500) : '',
          extras: extrasToStore(room, extras),
        });

        const payload = {
          ...msg.toClient(),
          sender: { id: socket.user.id, username: socket.user.username },
          senderUsername: socket.user.username,
          replyTo: msg.replyTo ? msg.replyTo.toString() : null,
        };

        cacheService.delete(`msgs:${targetRoomId}:*`);
        io.to(targetRoomId).emit('message:new', { roomId: targetRoomId, message: payload });

        const memberIds = (room.members || [])
          .map((m) => (m.user ? m.user.toString() : ''))
          .filter((id) => id && id !== socket.user.id);
        const mentionIdStrings = new Set(mentionIds.map((id) => id.toString()));

        for (const memberId of memberIds) {
          io.to(`user:${memberId}`).except(targetRoomId).emit('message:new', { roomId: targetRoomId, message: payload });
          if (mentionIdStrings.has(memberId)) continue;

          createNotification({
            userId: memberId,
            actorId: socket.user.id,
            type: room.isDM ? 'dm' : 'channel',
            title: room.isDM ? `New DM from @${socket.user.username}` : `#${room.name}: @${socket.user.username}`,
            message: previewForRoom(room, trimmedText),
            link: '/chat',
            roomId: targetRoomId,
            messageId: msg._id,
          }).catch((e) => console.error('[notification] error:', getErrorMessage(e)));
        }

        for (const mentionedId of mentionIds) {
          io.to(`user:${mentionedId.toString()}`).emit('message:mention', {
            roomId: targetRoomId,
            messageId: msg._id.toString(),
            fromUsername: socket.user.username,
            text: previewForRoom(room, trimmedText, 120, ''),
            roomName: room.name,
          });

          createNotification({
            userId: mentionedId,
            actorId: socket.user.id,
            type: 'mention',
            title: `@${socket.user.username} mentioned you in #${room.name}`,
            message: previewForRoom(room, trimmedText, 100, ''),
            link: '/chat',
            roomId: targetRoomId,
            messageId: msg._id,
          }).catch((e) => console.error('[mention notification] error:', getErrorMessage(e)));
        }

        ack?.({ ok: true, message: payload });
      } catch (err) {
        if ((err as { code?: number }).code === 11000) {
          const existingPayload = await findIdempotentPayload(targetRoomId, socket.user.id, rawClientMsgId);
          if (existingPayload) {
            ack?.({ ok: true, message: existingPayload });
            return;
          }
        }
        const message = getErrorMessage(err);
        ack?.({ ok: false, error: message });
        socket.emit('error', { message });
      }
    },
  );

  socket.on('message:delete', async ({ roomId, messageId }: { roomId: string; messageId: string }, ack?: AckFn) => {
    try {
      const room = await Room.findById(roomId);
      if (!room) throw new Error('room not found');

      const member = room.members.find((m) => m.user.toString() === socket.user.id);
      if (!member) throw new Error('not a member');

      const msg = await Message.findOne({ _id: messageId, room: roomId });
      if (!msg) throw new Error('message not found');

      const isSender = msg.sender.toString() === socket.user.id;
      const isMod = member.role === 'owner' || member.role === 'moderator';
      if (!isSender && !isMod) throw new Error('no permission');

      const removedUrls = attachmentUrls(msg.attachments);
      msg.deleted = true;
      msg.deletedBy = new mongoose.Types.ObjectId(socket.user.id);
      msg.text = '';
      msg.attachments.splice(0);
      msg.location = undefined;
      msg.caption = '';
      msg.isVoiceNote = false;
      msg.voiceDuration = 0;
      msg.voiceWaveform = [];
      await msg.save();
      purgeUploadsInBackground(removedUrls);

      cacheService.delete(`msgs:${roomId}:*`);
      io.to(roomId).emit('message:deleted', { roomId, messageId });
      ack?.({ ok: true });
    } catch (err) {
      const message = getErrorMessage(err);
      ack?.({ ok: false, error: message });
      socket.emit('error', { message });
    }
  });

  socket.on('message:delete-for-me', async ({ roomId, messageId }: { roomId: string; messageId: string }, ack?: AckFn) => {
    try {
      if (!roomId || !messageId) throw new Error('roomId and messageId required');
      const room = await Room.findById(roomId);
      if (!room) throw new Error('room not found');

      const member = room.members.find((m) => m.user.toString() === socket.user.id);
      if (!member) throw new Error('not a member');

      const msg = await Message.findOne({ _id: messageId, room: roomId });
      if (!msg) throw new Error('message not found');

      if (!msg.deletedFor.some((id) => id.toString() === socket.user.id)) {
        msg.deletedFor.push(new mongoose.Types.ObjectId(socket.user.id));
        await msg.save();
      }

      cacheService.delete(`msgs:${roomId}:${socket.user.id}`);
      socket.emit('message:deleted-for-me', { roomId, messageId });
      ack?.({ ok: true });
    } catch (err) {
      ack?.({ ok: false, error: getErrorMessage(err) });
    }
  });

  socket.on(
    'message:thread-reply',
    async (
      {
        roomId,
        parentMessageId,
        text,
        clientMsgId,
        replyTo,
      }: {
        roomId: string;
        parentMessageId: string;
        text?: string;
        clientMsgId?: string;
        replyTo?: string;
      },
      ack?: AckFn,
    ) => {
      try {
        if (!roomId || !parentMessageId || typeof text !== 'string' || !text.trim()) {
          throw new Error('roomId, parentMessageId, and text required');
        }
        if (text.trim().length > MAX_ENCRYPTED_MESSAGE_LENGTH) {
          throw new Error(`message must be ${MAX_MESSAGE_LENGTH} characters or fewer`);
        }
        if (!mongoose.Types.ObjectId.isValid(roomId) || !mongoose.Types.ObjectId.isValid(parentMessageId)) {
          throw new Error('invalid roomId or parentMessageId');
        }

        const allowed = await checkSocketRateLimit(socket.user.id, 'message', { windowMs: 60000, max: 30 });
        if (!allowed) throw new Error('rate limit exceeded, slow down');

        const room = await Room.findById(roomId);
        if (!room) throw new Error('room not found');
        if (!joined.has(roomId)) throw new Error('join the room before sending');
        const threadLengthError = messageLengthError(room, text.trim());
        if (threadLengthError) throw new Error(threadLengthError);

        const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === socket.user.id);
        if (isBanned) {
          joined.delete(roomId);
          socket.leave(roomId);
          throw new Error('you are banned from this room');
        }

        const member = room.members.find((m) => m.user.toString() === socket.user.id);
        if (!member) {
          joined.delete(roomId);
          socket.leave(roomId);
          throw new Error('not a member of this room');
        }
        if (member.muted) throw new Error('you are muted in this room');

        // Thread replies must obey the same posting rules as top-level messages.
        const isAdminMember = member.role === 'owner' || member.role === 'moderator';
        if (room.onlyAdminsCanMessage && !isAdminMember) {
          throw new Error('Only admins can send messages in this group');
        }
        if (room.isDM) {
          const partner = room.members.find((m) => m.user.toString() !== socket.user.id);
          if (partner) {
            const blockError = await getDMBlockError(socket.user.id, partner.user.toString());
            if (blockError) throw new Error(blockError);
          }
        }
        if (room.slowMode > 0 && !isAdminMember) {
          const remainingSec = consumeSlowMode(roomId, socket.user.id, room.slowMode);
          if (remainingSec > 0) {
            throw new Error(`Slow mode active. Please wait ${remainingSec} seconds before sending another message.`);
          }
        }

        const parent = await Message.findOne({ _id: parentMessageId, room: roomId, deleted: { $ne: true } });
        if (!parent) throw new Error('parent message not found');

        const existingPayload = await findIdempotentPayload(roomId, socket.user.id, clientMsgId);
        if (existingPayload) {
          ack?.({ ok: true, message: existingPayload });
          return;
        }

        let validReplyTo: string | null = null;
        if (replyTo) {
          const replyStr = String(replyTo);
          if (!mongoose.Types.ObjectId.isValid(replyStr)) {
            throw new Error('invalid replyTo message id');
          }
          const replyExists = await Message.exists({
            _id: replyStr,
            room: roomId,
            deleted: { $ne: true },
            deletedFor: { $ne: socket.user.id },
          });
          if (!replyExists) throw new Error('reply target not found in this room');
          validReplyTo = replyStr;
        }

        const timerMs = room.disappearingTimer ? DISAPPEARING_MS[room.disappearingTimer] : undefined;
        const expiresAt = timerMs ? new Date(Date.now() + timerMs) : null;

        const msg = await Message.create({
          room: roomId,
          sender: socket.user.id,
          text: text.trim(),
          parentMessage: parentMessageId,
          clientMsgId: clientMsgId || null,
          replyTo: validReplyTo,
          expiresAt,
        });

        const payload = {
          ...msg.toClient(),
          sender: { id: socket.user.id, username: socket.user.username },
          replyTo: msg.replyTo ? msg.replyTo.toString() : null,
        };
        cacheService.delete(`msgs:${roomId}:*`);
        io.to(roomId).emit('message:new', { roomId, message: payload });
        io.to(roomId).emit('message:thread-reply', { roomId, parentMessageId, reply: payload });
        ack?.({ ok: true, message: payload });
      } catch (err) {
        if ((err as { code?: number }).code === 11000) {
          const existingPayload = await findIdempotentPayload(roomId, socket.user.id, clientMsgId);
          if (existingPayload) {
            ack?.({ ok: true, message: existingPayload });
            return;
          }
        }
        const message = getErrorMessage(err);
        ack?.({ ok: false, error: message });
        socket.emit('error', { message });
      }
    },
  );

  socket.on('message:react', async ({ roomId, messageId, emoji }: { roomId: string; messageId: string; emoji: string }, ack?: AckFn) => {
    try {
      if (!roomId || !messageId || typeof emoji !== 'string' || !emoji.trim()) {
        throw new Error('roomId, messageId, and emoji required');
      }
      if (!joined.has(roomId)) throw new Error('join the room first');

      const room = await Room.findById(roomId);
      if (!room) throw new Error('room not found');
      if ((room.bannedUsers || []).some((b) => b.user.toString() === socket.user.id) || !room.members.some((m) => m.user.toString() === socket.user.id)) {
        joined.delete(roomId);
        socket.leave(roomId);
        throw new Error('not a member of this room');
      }

      const parsed = parseReaction(room, emoji);
      if (!parsed.ok) throw new Error(parsed.error);

      let msg = await Message.findOne({ _id: messageId, room: roomId });
      if (!msg) throw new Error('message not found');
      if (msg.deleted) throw new Error('cannot react to a deleted message');

      const userObjectId = new mongoose.Types.ObjectId(socket.user.id);
      let isAdded = false;
      let saved = false;
      let attempts = 0;

      while (!saved && attempts < 3) {
        attempts++;
        try {
          isAdded = false;
          const reaction = msg.reactions.find((r) => reactionKey(r.emoji) === parsed.key);
          if (reaction) {
            const userIdx = reaction.users.findIndex((u) => u.toString() === socket.user.id);
            if (userIdx >= 0) {
              if (reaction.users.length === 1) {
                msg.reactions.pull(reaction._id);
              } else {
                reaction.users.splice(userIdx, 1);
              }
            } else {
              reaction.users.push(userObjectId);
              isAdded = true;
            }
          } else {
            msg.reactions.push({ emoji: parsed.emoji, users: [userObjectId] });
            isAdded = true;
          }

          await msg.save();
          saved = true;
        } catch (saveErr) {
          if ((saveErr as { name?: string }).name === 'VersionError' && attempts < 3) {
            const refreshed = await Message.findOne({ _id: messageId, room: roomId });
            if (refreshed) {
              msg = refreshed;
              continue;
            }
          }
          throw saveErr;
        }
      }

      cacheService.delete(`msgs:${roomId}:*`);

      const reactions = msg.reactions.map((r) => ({
        emoji: r.emoji,
        users: r.users.map((u) => u.toString()),
      }));

      io.to(roomId).emit('message:reaction', { roomId, messageId, reactions });

      if (isAdded && msg.sender.toString() !== socket.user.id) {
        const reactedRoom = await Room.findById(roomId).select('type isDM dmEncrypted').lean();
        createNotification({
          userId: msg.sender.toString(),
          actorId: socket.user.id,
          type: 'reaction',
          title: reactionNotificationTitle(reactedRoom || {}, socket.user.username, parsed.emoji),
          message: previewForRoom(reactedRoom || {}, msg.text, 100, 'Reacted to your message'),
          link: '/chat',
          roomId,
          messageId: msg._id.toString(),
        }).catch((e) => console.error('[reaction notification] error:', getErrorMessage(e)));
      }

      ack?.({ ok: true, reactions });
    } catch (err) {
      const message = getErrorMessage(err);
      ack?.({ ok: false, error: message });
      socket.emit('error', { message });
    }
  });

  socket.on('message:edit', async ({ roomId, messageId, text }: { roomId: string; messageId: string; text?: string }, ack?: AckFn) => {
    try {
      if (!roomId || !messageId || typeof text !== 'string' || !text.trim()) {
        throw new Error('roomId, messageId, and text required');
      }
      if (text.trim().length > MAX_ENCRYPTED_MESSAGE_LENGTH) {
        throw new Error(`message must be ${MAX_MESSAGE_LENGTH} characters or fewer`);
      }
      if (!joined.has(roomId)) throw new Error('join the room first');

      const room = await Room.findById(roomId);
      if (!room) throw new Error('room not found');
      const editLengthError = messageLengthError(room, text.trim());
      if (editLengthError) throw new Error(editLengthError);
      const member = room.members.find((m) => m.user.toString() === socket.user.id);
      if ((room.bannedUsers || []).some((b) => b.user.toString() === socket.user.id) || !member) {
        joined.delete(roomId);
        socket.leave(roomId);
        throw new Error('not a member of this room');
      }
      if (member.muted) throw new Error('you are muted in this room');

      const msg = await Message.findOne({ _id: messageId, room: roomId });
      if (!msg) throw new Error('message not found');
      if (msg.sender.toString() !== socket.user.id) throw new Error('only the author can edit this message');
      if (msg.deleted) throw new Error('cannot edit deleted message');

      msg.text = text.trim();
      msg.edited = true;
      msg.editedAt = new Date();
      await msg.save();

      cacheService.delete(`msgs:${roomId}:*`);

      const payload = {
        messageId: msg._id.toString(),
        roomId,
        text: msg.text,
        edited: true,
        editedAt: msg.editedAt,
      };

      io.to(roomId).emit('message:edited', payload);
      ack?.({ ok: true, message: payload });
    } catch (err) {
      ack?.({ ok: false, error: getErrorMessage(err) });
    }
  });

  socket.on('message:pin', async ({ roomId, messageId }: { roomId: string; messageId: string }, ack?: AckFn) => {
    try {
      if (!roomId || !messageId) throw new Error('roomId and messageId required');
      if (!joined.has(roomId)) throw new Error('join the room first');

      const room = await Room.findById(roomId);
      if (!room) throw new Error('room not found');
      if ((room.bannedUsers || []).some((b) => b.user.toString() === socket.user.id) || !room.members.some((m) => m.user.toString() === socket.user.id)) {
        joined.delete(roomId);
        socket.leave(roomId);
        throw new Error('not a member of this room');
      }

      const msg = await Message.findOne({ _id: messageId, room: roomId });
      if (!msg) throw new Error('message not found');

      if (!room.pinnedMessages) room.pinnedMessages = [];
      if (!room.pinnedMessages.some((p) => p.toString() === messageId)) {
        room.pinnedMessages.push(msg._id);
        await room.save();
      }

      const pinnedIds = room.pinnedMessages.map((p) => p.toString());
      io.to(roomId).emit('message:pinned', { roomId, messageId, pinnedMessages: pinnedIds });
      ack?.({ ok: true, pinnedMessages: pinnedIds });
    } catch (err) {
      ack?.({ ok: false, error: getErrorMessage(err) });
    }
  });

  socket.on('message:unpin', async ({ roomId, messageId }: { roomId: string; messageId: string }, ack?: AckFn) => {
    try {
      if (!roomId || !messageId) throw new Error('roomId and messageId required');
      if (!joined.has(roomId)) throw new Error('join the room first');

      const room = await Room.findById(roomId);
      if (!room) throw new Error('room not found');
      if ((room.bannedUsers || []).some((b) => b.user.toString() === socket.user.id) || !room.members.some((m) => m.user.toString() === socket.user.id)) {
        joined.delete(roomId);
        socket.leave(roomId);
        throw new Error('not a member of this room');
      }

      if (room.pinnedMessages) {
        room.pinnedMessages = room.pinnedMessages.filter((p) => p.toString() !== messageId);
        await room.save();
      }

      const pinnedIds = (room.pinnedMessages || []).map((p) => p.toString());
      io.to(roomId).emit('message:unpinned', { roomId, messageId, pinnedMessages: pinnedIds });
      ack?.({ ok: true, pinnedMessages: pinnedIds });
    } catch (err) {
      ack?.({ ok: false, error: getErrorMessage(err) });
    }
  });

  socket.on('message:ack-received', async ({ roomId, messageId }: { roomId: string; messageId: string }, ack?: AckFn) => {
    try {
      if (!roomId || !messageId || !mongoose.Types.ObjectId.isValid(roomId) || !mongoose.Types.ObjectId.isValid(messageId)) {
        return ack?.({ ok: false, error: 'valid roomId and messageId required' });
      }

      const room = await Room.findById(roomId).select('members bannedUsers').lean();
      if (!room) return ack?.({ ok: false, error: 'room not found' });
      const isMember = (room.members || []).some((m) => m.user.toString() === socket.user.id);
      const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === socket.user.id);
      if (!isMember || isBanned) {
        return ack?.({ ok: false, error: 'not authorized for this room' });
      }

      const msg = await Message.findOne({ _id: messageId, room: roomId });
      if (!msg) return ack?.({ ok: false, error: 'message not found' });
      if (msg.sender.toString() === socket.user.id) {
        return ack?.({ ok: true });
      }

      if (msg.deliveryStatus === 'sent') {
        msg.deliveryStatus = 'delivered';
        msg.deliveredAt = new Date();
        await msg.save();
        cacheService.delete(`msgs:${roomId}:*`);

        const deliveredPayload = {
          roomId,
          messageId: msg._id.toString(),
          deliveredTo: socket.user.id,
          deliveredAt: msg.deliveredAt,
        };
        io.to(roomId).emit('message:delivered', deliveredPayload);
        if (msg.sender) {
          io.to(`user:${msg.sender.toString()}`).emit('message:delivered', deliveredPayload);
        }
      }

      ack?.({ ok: true });
    } catch (err) {
      ack?.({ ok: false, error: getErrorMessage(err) });
    }
  });
}
