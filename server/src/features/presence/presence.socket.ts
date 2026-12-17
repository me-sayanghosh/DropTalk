import type { Server, Socket } from 'socket.io';
import { User } from '../auth/user.model';
import { Room } from '../rooms/room.model';
import { Message } from '../messages/message.model';
import { getErrorMessage } from '../../shared/utils/helpers';
import {
  getPresenceMap,
  setTyping,
  removeTyping,
  type PresenceRecord,
} from './presence.service';
import { getLastRead, setLastRead } from '../messages/readReceipts.service';
import { cacheService } from '../../shared/cache/cache.service';

interface LeanPrivacyUser {
  username?: string;
  privacySettings?: {
    showOnlineStatus?: boolean;
    showProfilePicture?: boolean;
    profilePicture?: string;
    online?: string;
    lastSeen?: string;
    readReceipts?: boolean;
    blockedUsers?: { toString(): string }[];
  };
}

interface LeanRoomMember {
  user: { toString(): string };
}

async function isDMBlockedForTyping(roomId: string, currentUserId: string): Promise<boolean> {
  const room = await Room.findById(roomId).select('isDM members').lean<{
    isDM?: boolean;
    members?: LeanRoomMember[];
  } | null>();
  if (!room?.isDM) return false;

  const partner = (room.members || []).find((m) => m.user.toString() !== currentUserId);
  if (!partner) return false;

  const partnerId = partner.user.toString();
  const [sender, receiver] = await Promise.all([
    User.findById(currentUserId).select('privacySettings').lean<LeanPrivacyUser | null>(),
    User.findById(partnerId).select('privacySettings').lean<LeanPrivacyUser | null>(),
  ]);

  const blockedByReceiver = (receiver?.privacySettings?.blockedUsers || []).some(
    (id) => id.toString() === currentUserId,
  );
  const blockedBySender = (sender?.privacySettings?.blockedUsers || []).some(
    (id) => id.toString() === partnerId,
  );
  return blockedByReceiver || blockedBySender;
}

export function registerPresenceHandlers(
  socket: Socket,
  _io: Server,
  { joined }: { joined: Set<string> },
) {
  socket.on('user:typing', async ({ roomId }: { roomId: string }) => {
    try {
      if (!joined.has(roomId)) return;
      if (await isDMBlockedForTyping(roomId, socket.user.id)) return;

      await setTyping(roomId, socket.user.id, 3000);
      const typingUser = await User.findById(socket.user.id)
        .select('privacySettings.showProfilePicture privacySettings.profilePicture')
        .lean<LeanPrivacyUser | null>();
      const hideProfileImage =
        typingUser?.privacySettings?.showProfilePicture === false ||
        typingUser?.privacySettings?.profilePicture === 'nobody';
      socket.to(roomId).emit('user:typing', {
        roomId,
        user: {
          id: socket.user.id,
          username: socket.user.username,
          name: socket.user.name || socket.user.username,
          profileImage: hideProfileImage ? '' : socket.user.profileImage || '',
        },
      });
    } catch (err) {
      console.error('[socket] user:typing error:', getErrorMessage(err));
    }
  });

  socket.on('user:stopped-typing', async ({ roomId }: { roomId: string }) => {
    try {
      if (!joined.has(roomId)) return;
      if (await isDMBlockedForTyping(roomId, socket.user.id)) return;

      await removeTyping(roomId, socket.user.id);
      socket.to(roomId).emit('user:stopped-typing', {
        roomId,
        userId: socket.user.id,
      });
    } catch (err) {
      console.error('[socket] user:stopped-typing error:', getErrorMessage(err));
    }
  });

  socket.on('message:read', async ({ roomId, lastReadMessageId }: { roomId: string; lastReadMessageId: string }) => {
    try {
      if (!joined.has(roomId)) return;

      const [user, room] = await Promise.all([
        User.findById(socket.user.id).select('privacySettings').lean<LeanPrivacyUser | null>(),
        Room.findById(roomId).select('isDM members').lean<{
          isDM?: boolean;
          members?: LeanRoomMember[];
        } | null>(),
      ]);

      const readReceiptsEnabled = user?.privacySettings?.readReceipts !== false;
      if (!readReceiptsEnabled && room?.isDM) return;

      if (!/^[a-f\d]{24}$/i.test(String(roomId || ''))) return;
      if (lastReadMessageId && !/^[a-f\d]{24}$/i.test(String(lastReadMessageId))) return;

      if (await isDMBlockedForTyping(roomId, socket.user.id)) return;

      if (lastReadMessageId) {
        const msgInRoom = await Message.exists({ _id: lastReadMessageId, room: roomId });
        if (!msgInRoom) return;
      }

      const prevRead = await getLastRead(roomId, socket.user.id);
      if (lastReadMessageId && (!prevRead?.messageId || String(lastReadMessageId) >= String(prevRead.messageId))) {
        await setLastRead(roomId, socket.user.id, lastReadMessageId);
      } else if (!prevRead?.messageId && !lastReadMessageId) {
        await setLastRead(roomId, socket.user.id, lastReadMessageId);
      }

      if (lastReadMessageId) {
        try {
          const readTimestamp = new Date();
          await Message.updateMany(
            {
              room: roomId,
              _id: { $lte: lastReadMessageId },
              sender: { $ne: socket.user.id },
              'readBy.user': { $ne: socket.user.id },
            },
            {
              $set: { deliveryStatus: 'read', readAt: readTimestamp },
              $push: { readBy: { user: socket.user.id, readAt: readTimestamp } },
            },
          );
          await cacheService.delete(`msgs:${roomId}:*`);
        } catch (dbErr) {
          console.error('[presence] error updating read deliveryStatus:', getErrorMessage(dbErr));
        }
      }

      socket.to(roomId).emit('message:read', {
        roomId,
        userId: socket.user.id,
        lastReadMessageId,
      });
    } catch (err) {
      console.error('[socket] message:read error:', getErrorMessage(err));
    }
  });

  socket.on('presence:request-map', async (ack?: (map: Record<string, PresenceRecord & { username: string }>) => void) => {
    try {
      const map = await getPresenceMap();
      const enriched: Record<string, PresenceRecord & { username: string }> = {};

      const currentUser = await User.findById(socket.user.id)
        .select('privacySettings')
        .lean<LeanPrivacyUser | null>();
      const currentBlockedSet = new Set(
        (currentUser?.privacySettings?.blockedUsers || []).map((id) => id.toString()),
      );

      const otherIds = Object.keys(map).filter((id) => id !== socket.user.id && !currentBlockedSet.has(id));
      const otherUsers = otherIds.length
        ? await User.find({ _id: { $in: otherIds } })
            .select('username privacySettings')
            .lean<Array<LeanPrivacyUser & { _id: { toString(): string } }>>()
        : [];
      const otherUserMap = new Map(otherUsers.map((u) => [u._id.toString(), u]));

      for (const [userId, pres] of Object.entries(map)) {
        if (userId === socket.user.id) {
          enriched[userId] = { ...pres, username: socket.user.username };
          continue;
        }
        if (currentBlockedSet.has(userId)) continue;

        const user = otherUserMap.get(userId);
        if (!user) continue;

        const hasBlockedCurrent = (user.privacySettings?.blockedUsers || []).some(
          (id) => id.toString() === socket.user.id,
        );
        if (hasBlockedCurrent) continue;

        const showOnline = user.privacySettings?.showOnlineStatus !== false;
        const onlineRule = user.privacySettings?.online || 'everyone';
        const lastSeenRule = user.privacySettings?.lastSeen || 'everyone';
        if (!showOnline || (onlineRule === 'same_as_last_seen' && lastSeenRule === 'nobody')) {
          continue;
        }

        enriched[userId] = { ...pres, username: user.username || 'unknown' };
      }
      ack?.(enriched);
    } catch (err) {
      console.error('[socket] presence:request-map error:', getErrorMessage(err));
      ack?.({});
    }
  });
}
