import mongoose from 'mongoose';
import type { Server, Socket } from 'socket.io';
import { Room } from '../rooms/room.model';
import { generateKeyId, getErrorMessage } from '../../shared/utils/helpers';

type AckFn = (payload: Record<string, unknown>) => void;

interface KeyStoreRoom {
  encryptedKeys: {
    findIndex: (fn: (ek: { user: { toString(): string } }) => boolean) => number;
    push: (entry: { user: string; key: string; keyId: string }) => void;
    [index: number]: { key: string; keyId?: string | null };
  };
}

function upsertRoomKey(room: KeyStoreRoom, userId: string, encryptedKey: string) {
  const keyId = generateKeyId();
  const existingIdx = (room.encryptedKeys || []).findIndex((ek) => ek.user.toString() === userId);
  if (existingIdx >= 0) {
    room.encryptedKeys[existingIdx].key = encryptedKey;
    room.encryptedKeys[existingIdx].keyId = keyId;
  } else {
    room.encryptedKeys.push({ user: userId, key: encryptedKey, keyId });
  }
}

async function verifyRoomKeyMember(roomId: string, userId: string, joined: Set<string>) {
  if (!mongoose.Types.ObjectId.isValid(roomId)) {
    throw new Error('invalid roomId');
  }
  const room = await Room.findById(roomId);
  if (!room) throw new Error('room not found');

  const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === userId);
  if (isBanned) throw new Error('you are banned from this room');

  const member = room.members.find((m) => m.user.toString() === userId);
  if (!member) throw new Error('not a member of this room');

  if (!joined.has(roomId)) throw new Error('join the room first');
  return { room, member };
}

export function registerKeyHandlers(
  socket: Socket,
  io: Server,
  { joined }: { joined: Set<string> },
) {
  socket.on('room:key-request', async ({ roomId, publicKeyJwk }: { roomId: string; publicKeyJwk?: unknown }, ack?: AckFn) => {
    try {
      if (!roomId) throw new Error('roomId required');
      const { room } = await verifyRoomKeyMember(roomId, socket.user.id, joined);
      if (room.type !== 'private') throw new Error('key exchange only for private rooms');

      if (publicKeyJwk && socket.user) {
        socket.user.publicKeyJwk = publicKeyJwk;
      }

      const myKeys = room.encryptedKeys.filter((ek) => ek.user.toString() === socket.user.id);
      if (myKeys.length > 0) {
        ack?.({
          ok: true,
          hasKey: true,
          encryptedKeys: myKeys.map((k) => ({ key: k.key, keyId: k.keyId })),
        });
        return;
      }

      const sockets = await io.in(roomId).fetchSockets();
      for (const s of sockets) {
        if (s.user?.id !== socket.user.id) {
          s.emit('room:key-share-request', {
            roomId,
            requesterId: socket.user.id,
            requesterUsername: socket.user.username,
            requesterPublicKeyJwk: socket.user.publicKeyJwk,
          });
        }
      }

      ack?.({ ok: true, hasKey: false });
    } catch (err) {
      const message = getErrorMessage(err);
      ack?.({ ok: false, error: message });
      socket.emit('error', { message });
    }
  });

  socket.on('room:key-share', async ({ roomId, targetUserId, encryptedKey }: { roomId: string; targetUserId: string; encryptedKey: string }, ack?: AckFn) => {
    try {
      if (!roomId || !targetUserId || !encryptedKey || typeof encryptedKey !== 'string') {
        throw new Error('roomId, targetUserId, and encryptedKey required');
      }
      if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
        throw new Error('invalid targetUserId');
      }

      const { room, member } = await verifyRoomKeyMember(roomId, socket.user.id, joined);

      const targetBanned = (room.bannedUsers || []).some((b) => b.user.toString() === targetUserId);
      if (targetBanned) throw new Error('target user is banned from this room');

      const targetIsMember = room.members.some((m) => m.user.toString() === targetUserId);
      if (!targetIsMember) throw new Error('target user is not a member of this room');

      const existingKey = (room.encryptedKeys || []).find((ek) => ek.user.toString() === targetUserId);
      const isAdmin = member.role === 'owner' || member.role === 'moderator';
      if (existingKey && targetUserId !== socket.user.id && !isAdmin) {
        throw new Error('only room admins can overwrite an existing member key');
      }

      upsertRoomKey(room, targetUserId, encryptedKey);
      await room.save();

      const payload = {
        roomId,
        encryptedKey,
        fromUserId: socket.user.id,
        fromUsername: socket.user.username,
      };

      io.to(`user:${targetUserId}`).emit('room:key-receive', payload);

      const targetSockets = await io.in(roomId).fetchSockets();
      for (const s of targetSockets) {
        if (s.user?.id === targetUserId) {
          s.emit('room:key-receive', payload);
        }
      }

      ack?.({ ok: true });
    } catch (err) {
      const message = getErrorMessage(err);
      ack?.({ ok: false, error: message });
      socket.emit('error', { message });
    }
  });

  socket.on('room:key-store', async ({ roomId, encryptedKey }: { roomId: string; encryptedKey: string }, ack?: AckFn) => {
    try {
      if (!roomId || !encryptedKey || typeof encryptedKey !== 'string') {
        throw new Error('roomId and encryptedKey required');
      }
      const { room } = await verifyRoomKeyMember(roomId, socket.user.id, joined);

      upsertRoomKey(room, socket.user.id, encryptedKey);
      await room.save();

      ack?.({ ok: true });
    } catch (err) {
      const message = getErrorMessage(err);
      ack?.({ ok: false, error: message });
      socket.emit('error', { message });
    }
  });
}
