import mongoose from 'mongoose';
import type { Server, Socket } from 'socket.io';
import { Room } from '../rooms/room.model';
import { generateKeyId, getErrorMessage } from '../../shared/utils/helpers';
import {
  MAX_KEY_ENVELOPE_LENGTH,
  currentKeyEpoch,
  entryEpoch,
  isRotationPending,
  upsertRoomKey,
} from './keyRotation';

const MAX_SHARED_KEYS = 50;

function parseEpoch(value: unknown, max: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('invalid key epoch');
  return n;
}

function isEnvelope(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_ENVELOPE_LENGTH;
}

type AckFn = (payload: Record<string, unknown>) => void;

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

      const epoch = currentKeyEpoch(room);
      const rotationNeeded = isRotationPending(room);
      const myKeys = room.encryptedKeys.filter((ek) => ek.user.toString() === socket.user.id);
      const hasLatest = myKeys.some((k) => entryEpoch(k) === epoch);
      const envelopes = myKeys.map((k) => ({ key: k.key, keyId: k.keyId, epoch: entryEpoch(k) }));

      if (hasLatest) {
        ack?.({ ok: true, hasKey: true, encryptedKeys: envelopes, epoch, rotationNeeded: false });
        return;
      }

      // After a removal nobody holds the latest key yet: an admin must rotate first, so
      // there is nobody to ask for it.
      if (!rotationNeeded) {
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
      }

      ack?.({ ok: true, hasKey: false, encryptedKeys: envelopes, epoch, rotationNeeded });
    } catch (err) {
      const message = getErrorMessage(err);
      ack?.({ ok: false, error: message });
      socket.emit('error', { message });
    }
  });

  async function deliverKey(
    roomId: string,
    targetUserId: string,
    payload: { encryptedKey: string; epoch: number },
  ) {
    const body = {
      roomId,
      encryptedKey: payload.encryptedKey,
      epoch: payload.epoch,
      fromUserId: socket.user.id,
      fromUsername: socket.user.username,
    };
    io.to(`user:${targetUserId}`).emit('room:key-receive', body);
    const roomSockets = await io.in(roomId).fetchSockets();
    for (const s of roomSockets) {
      if (s.user?.id === targetUserId) s.emit('room:key-receive', body);
    }
  }

  socket.on(
    'room:key-share',
    async (
      {
        roomId,
        targetUserId,
        encryptedKey,
        epoch,
        keys,
      }: {
        roomId: string;
        targetUserId: string;
        encryptedKey?: string;
        epoch?: number;
        keys?: Array<{ epoch: number; encryptedKey: string }>;
      },
      ack?: AckFn,
    ) => {
      try {
        if (!roomId || !targetUserId) {
          throw new Error('roomId and targetUserId required');
        }
        if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
          throw new Error('invalid targetUserId');
        }

        const { room, member } = await verifyRoomKeyMember(roomId, socket.user.id, joined);
        const latest = currentKeyEpoch(room);

        // Accept either a list of envelopes (one per epoch the sender holds) or the
        // legacy single envelope, which is for the current epoch unless stated.
        const rawList = Array.isArray(keys) && keys.length > 0
          ? keys
          : [{ epoch: epoch ?? latest, encryptedKey: encryptedKey as string }];
        if (rawList.length > MAX_SHARED_KEYS) throw new Error('too many keys');

        const list = rawList.map((k) => {
          if (!isEnvelope(k.encryptedKey)) throw new Error('encryptedKey required');
          return { epoch: parseEpoch(k.epoch, latest), encryptedKey: k.encryptedKey };
        });

        const targetBanned = (room.bannedUsers || []).some((b) => b.user.toString() === targetUserId);
        if (targetBanned) throw new Error('target user is banned from this room');

        const targetIsMember = room.members.some((m) => m.user.toString() === targetUserId);
        if (!targetIsMember) throw new Error('target user is not a member of this room');

        const isAdmin = member.role === 'owner' || member.role === 'moderator';
        for (const item of list) {
          const existing = room.encryptedKeys.find(
            (ek) => ek.user.toString() === targetUserId && entryEpoch(ek) === item.epoch,
          );
          if (existing && targetUserId !== socket.user.id && !isAdmin) {
            throw new Error('only room admins can overwrite an existing member key');
          }
        }

        for (const item of list) {
          upsertRoomKey(room, targetUserId, item.encryptedKey, item.epoch);
        }
        await room.save();

        for (const item of list) {
          await deliverKey(roomId, targetUserId, item);
        }

        ack?.({ ok: true });
      } catch (err) {
        const message = getErrorMessage(err);
        ack?.({ ok: false, error: message });
        socket.emit('error', { message });
      }
    },
  );

  socket.on(
    'room:key-store',
    async (
      { roomId, encryptedKey, epoch }: { roomId: string; encryptedKey: string; epoch?: number },
      ack?: AckFn,
    ) => {
      try {
        if (!roomId || !isEnvelope(encryptedKey)) {
          throw new Error('roomId and encryptedKey required');
        }
        const { room } = await verifyRoomKeyMember(roomId, socket.user.id, joined);
        const keyEpoch = parseEpoch(epoch ?? currentKeyEpoch(room), currentKeyEpoch(room));

        upsertRoomKey(room, socket.user.id, encryptedKey, keyEpoch);
        await room.save();

        ack?.({ ok: true });
      } catch (err) {
        const message = getErrorMessage(err);
        ack?.({ ok: false, error: message });
        socket.emit('error', { message });
      }
    },
  );

  // Admins need the public keys of the members who are online to wrap a new room key for
  // them. Keys come from each member's own connection, so a member can only vouch for
  // their own userId.
  socket.on('room:key-public-keys', async ({ roomId }: { roomId: string }, ack?: AckFn) => {
    try {
      if (!roomId) throw new Error('roomId required');
      const { room, member } = await verifyRoomKeyMember(roomId, socket.user.id, joined);
      if (room.type !== 'private') throw new Error('key exchange only for private rooms');
      if (member.role !== 'owner' && member.role !== 'moderator') {
        throw new Error('only room admins can rotate the room key');
      }

      const memberIds = new Set(room.members.map((m) => m.user.toString()));
      const seen = new Set<string>();
      const keys: Array<{ userId: string; publicKeyJwk: unknown }> = [];
      for (const s of await io.in(roomId).fetchSockets()) {
        const id = s.user?.id;
        if (!id || seen.has(id) || !memberIds.has(id) || !s.user?.publicKeyJwk) continue;
        seen.add(id);
        keys.push({ userId: id, publicKeyJwk: s.user.publicKeyJwk });
      }
      ack?.({ ok: true, keys, epoch: currentKeyEpoch(room) });
    } catch (err) {
      const message = getErrorMessage(err);
      ack?.({ ok: false, error: message });
      socket.emit('error', { message });
    }
  });

  // An admin client generated the next room key after a member was removed and wrapped it
  // for every remaining member it has a public key for. Members that were offline get
  // theirs later through the normal key-share flow.
  socket.on(
    'room:key-rotate',
    async (
      {
        roomId,
        epoch,
        keys,
      }: { roomId: string; epoch: number; keys: Array<{ userId: string; encryptedKey: string }> },
      ack?: AckFn,
    ) => {
      try {
        if (!roomId || !Array.isArray(keys) || keys.length === 0) {
          throw new Error('roomId, epoch and keys required');
        }
        const { room, member } = await verifyRoomKeyMember(roomId, socket.user.id, joined);
        if (room.type !== 'private') throw new Error('key rotation only for private rooms');
        if (member.role !== 'owner' && member.role !== 'moderator') {
          throw new Error('only room admins can rotate the room key');
        }

        const latest = currentKeyEpoch(room);
        const nextEpoch = parseEpoch(epoch, latest);
        if (nextEpoch !== latest || latest < 2) throw new Error('stale key epoch');
        if (keys.length > room.members.length) throw new Error('too many keys');

        const memberIds = new Set(room.members.map((m) => m.user.toString()));
        const seen = new Set<string>();
        const entries = keys.map((k) => {
          const userId = String(k.userId);
          if (!mongoose.Types.ObjectId.isValid(userId) || !memberIds.has(userId)) {
            throw new Error('key target is not a member of this room');
          }
          if (seen.has(userId)) throw new Error('duplicate key target');
          seen.add(userId);
          if (!isEnvelope(k.encryptedKey)) throw new Error('encryptedKey required');
          return { user: userId, key: k.encryptedKey, keyId: generateKeyId(), epoch: nextEpoch };
        });
        if (!seen.has(socket.user.id)) throw new Error('rotation must include the rotating admin');

        // Atomic: only the first admin to finish wins; a concurrent removal bumps keyEpoch
        // and makes this a stale rotation.
        const result = await Room.updateOne(
          { _id: roomId, keyEpoch: nextEpoch, 'encryptedKeys.epoch': { $ne: nextEpoch } },
          { $push: { encryptedKeys: { $each: entries } } },
        );
        if (result.modifiedCount === 0) throw new Error('key rotation already completed or stale');

        for (const e of entries) {
          await deliverKey(roomId, e.user, { encryptedKey: e.key, epoch: nextEpoch });
        }
        io.to(roomId).emit('room:key-rotated', { roomId, epoch: nextEpoch });

        ack?.({ ok: true, epoch: nextEpoch });
      } catch (err) {
        const message = getErrorMessage(err);
        ack?.({ ok: false, error: message });
        socket.emit('error', { message });
      }
    },
  );
}
