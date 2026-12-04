import type http from 'node:http';
import { Server, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { createAdapter } from '@socket.io/redis-adapter';
import type Redis from 'ioredis';
import { User } from '../../features/auth/user.model';
import redis, { usingFallback as redisUsingFallback } from '../config/redis';
import {
  setPresence,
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
import { CORS_ORIGINS, JWT_SECRET } from '../utils/constants';

let ioInstance: Server | null = null;

export function getIO(): Server | null {
  return ioInstance;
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
      const payload = jwt.verify(token, JWT_SECRET) as { sub: string };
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

    socket.join(`user:${authUser.id}`);

    setPresence(authUser.id, { status: 'online', currentRoom: null }).catch(() => {});
    incrementPresence(authUser.id, socket.id).catch(() => {});
    const heartbeatInterval = startHeartbeat(authUser.id, socket.id);

    const showOnline = authUser.privacySettings?.showOnlineStatus !== false;
    const onlineRule = authUser.privacySettings?.online || 'everyone';
    const lastSeenRule = authUser.privacySettings?.lastSeen || 'everyone';
    const isOnlineHidden = !showOnline || (onlineRule === 'same_as_last_seen' && lastSeenRule === 'nobody');

    if (!isOnlineHidden) {
      io.emit('presence:update', { userId: authUser.id, status: 'online', currentRoom: null });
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
          if (!isOnlineHidden) {
            io.emit('presence:update', { userId: authUser.id, status: 'offline', currentRoom: null });
          }
        } else {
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
