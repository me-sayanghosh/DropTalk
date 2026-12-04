import type http from 'node:http';
import { Server, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { createAdapter } from '@socket.io/redis-adapter';
import type Redis from 'ioredis';
import mongoose from 'mongoose';
import { User } from '../../features/auth/user.model';
import redis, { usingFallback as redisUsingFallback } from '../config/redis';
import {
  incrementPresence,
  decrementPresence,
  startHeartbeat,
  clearUserCurrentRoom,
} from '../../features/presence/presence.service';
import { registerRoomHandlers } from '../../features/rooms/rooms.socket';
import { registerMessageHandlers } from '../../features/messages/messages.socket';
import { registerPresenceHandlers } from '../../features/presence/presence.socket';
import { registerKeyHandlers } from '../../features/keys/keys.socket';
import { registerWebRTCHandlers, cleanupWebRTCOnDisconnect } from './webrtc.socket';
import { CORS_ORIGINS, getRuntimeJwtSecret } from '../utils/constants';
import { cacheService } from '../cache/cache.service';
import type { AuthUserContext } from '../../types';

let ioInstance: Server | null = null;

export function getIO(): Server | null {
  return ioInstance;
}

export function isUserOnlineHidden(user?: AuthUserContext | null): boolean {
  const showOnline = user?.privacySettings?.showOnlineStatus !== false;
  const onlineRule = user?.privacySettings?.online || 'everyone';
  const lastSeenRule = user?.privacySettings?.lastSeen || 'everyone';
  return !showOnline || (onlineRule === 'same_as_last_seen' && lastSeenRule === 'nobody');
}

export function toPublicSocketUser(user?: AuthUserContext | null) {
  if (!user) return null;
  const hideDP = user.privacySettings?.showProfilePicture === false;
  return {
    id: user.id,
    username: user.username,
    name: user.name || user.username,
    profileImage: hideDP ? '' : user.profileImage || '',
  };
}

export async function emitFilteredPresenceUpdate(
  io: Server,
  userId: string,
  payload: Record<string, unknown>,
  senderBlockedList: unknown[] = [],
) {
  const senderBlocked = new Set(senderBlockedList.map((id) => String(id)));
  const sockets = await io.fetchSockets();
  for (const s of sockets) {
    const viewer = s.user;
    if (!viewer?.id) continue;
    if (viewer.id !== userId) {
      if (senderBlocked.has(viewer.id)) continue;
      const viewerBlocked = (viewer.privacySettings?.blockedUsers || []).map((id) => String(id));
      if (viewerBlocked.includes(userId)) continue;
    }
    s.emit('presence:update', payload);
  }
}

export async function kickUserFromRoomSockets(
  io: Server,
  roomId: string,
  userId: string,
  banned: boolean,
) {
  io.to(roomId).emit('room:user-kicked', { roomId, userId, banned });
  const targetSockets = await io.in(roomId).fetchSockets();
  for (const s of targetSockets) {
    if (s.user?.id === userId) {
      s.leave(roomId);
      const localSocket = io.sockets.sockets.get(s.id);
      const localJoined = localSocket?.data?.joinedRooms as Set<string> | undefined;
      localJoined?.delete(roomId);
      s.emit('room:kicked', { roomId, banned });
    }
  }
}

export function attachSocket(httpServer: http.Server) {
  const io = new Server(httpServer, {
    cors: { origin: CORS_ORIGINS, credentials: true },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  let pubClient: Redis | undefined;
  let subClient: Redis | undefined;
  if (!redisUsingFallback) {
    pubClient = redis.duplicate();
    subClient = redis.duplicate();
    pubClient.on('error', (err) => console.error('[redis] pubClient error:', err.message));
    subClient.on('error', (err) => console.error('[redis] subClient error:', err.message));
    io.adapter(createAdapter(pubClient, subClient));
  }
  ioInstance = io;

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) return next(new Error('missing token'));
      const payload = jwt.verify(token, getRuntimeJwtSecret()) as { sub?: unknown };
      if (typeof payload.sub !== 'string' || !mongoose.Types.ObjectId.isValid(payload.sub)) {
        return next(new Error('unauthorized'));
      }
      if (cacheService.get<boolean>(`revoked:user:${payload.sub}`)) {
        return next(new Error('unauthorized'));
      }
      const user = await User.findById(payload.sub);
      if (!user) return next(new Error('user not found'));
      socket.user = {
        id: user._id.toString(),
        username: user.username,
        name: user.name || user.username,
        profileImage: user.profileImage || '',
        publicKeyJwk: socket.handshake.auth?.publicKeyJwk || null,
        privacySettings: (user.privacySettings || {}) as NonNullable<Socket['user']>['privacySettings'],
      };
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const authUser = socket.user;
    if (!authUser) return;
    const joined = new Set<string>();
    socket.data.joinedRooms = joined;

    socket.join(`user:${authUser.id}`);

    incrementPresence(authUser.id, socket.id).catch(() => {});
    const heartbeatInterval = startHeartbeat(authUser.id, socket.id);

    const hidden = isUserOnlineHidden(authUser);
    if (!hidden) {
      emitFilteredPresenceUpdate(
        io,
        authUser.id,
        { userId: authUser.id, status: 'online', currentRoom: null },
        authUser.privacySettings?.blockedUsers,
      ).catch(() => {});
    }

    registerRoomHandlers(socket, io, { joined });
    registerMessageHandlers(socket, io, { joined });
    registerPresenceHandlers(socket, io, { joined });
    registerKeyHandlers(socket, io, { joined });
    registerWebRTCHandlers(socket, io);

    socket.on('disconnect', async () => {
      try {
        clearInterval(heartbeatInterval);
        cleanupWebRTCOnDisconnect(socket, io);
        for (const roomId of joined) {
          socket.to(roomId).emit('room:user-left', { roomId, userId: authUser.id });
        }
        const remaining = await decrementPresence(authUser.id, socket.id).catch(() => 0);
        if (remaining === 0) {
          if (!hidden) {
            emitFilteredPresenceUpdate(
              io,
              authUser.id,
              { userId: authUser.id, status: 'offline', currentRoom: null },
              authUser.privacySettings?.blockedUsers,
            ).catch(() => {});
          }
        } else if (joined.size > 0) {
          clearUserCurrentRoom(authUser.id).catch(() => {});
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[socket] disconnect error:', msg);
      }
    });
  });

  console.log('[socket] attached');

  const close = () =>
    Promise.all([
      new Promise<void>((resolve) => io.close(() => resolve())),
      pubClient ? pubClient.quit().catch(() => pubClient.disconnect()) : Promise.resolve(),
      subClient ? subClient.quit().catch(() => subClient.disconnect()) : Promise.resolve(),
    ]);

  return { io, close };
}
