import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import jwt from 'jsonwebtoken';
import express from 'express';
import http from 'node:http';
import { EventEmitter } from 'node:events';

process.env.JWT_SECRET = 'test-secret-for-webrtc-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import { CallLog } from '../src/features/calls/callLog.model';
import callsRoutes from '../src/features/calls/calls.routes';
import { JWT_SECRET } from '../src/shared/utils/constants';
import {
  registerWebRTCHandlers,
  cleanupWebRTCOnDisconnect,
  getActiveRoomCall,
  clearActiveRoomCalls,
} from '../src/shared/socket/webrtc.socket';

function createTestIO() {
  const rooms = new Map<string, Set<any>>();
  const allSockets = new Map<string, any>();

  const emitToRooms = (targetRooms: string[], event: string, payload: any, excludeSocketId: string | null = null) => {
    const delivered = new Set<string>();
    for (const roomName of targetRooms) {
      const set = rooms.get(roomName);
      if (!set) continue;
      for (const s of set) {
        if (s.id === excludeSocketId || delivered.has(s.id)) continue;
        delivered.add(s.id);
        s.received.push({ event, payload });
      }
    }
  };

  const io: any = {
    to(roomName: string) {
      return {
        emit(event: string, payload: any) {
          emitToRooms([roomName], event, payload, null);
        },
      };
    },
    in(roomName: string) {
      return {
        async fetchSockets() {
          return [...(rooms.get(roomName) || [])];
        },
      };
    },
    connectSocket(user: any, socketIdOverride?: string) {
      const id = socketIdOverride || `sock_${user._id}_${Math.random().toString(36).slice(2, 7)}`;
      const emitter = new EventEmitter();
      const joinedRooms = new Set<string>();
      const socket: any = {
        id,
        user: {
          id: user._id.toString(),
          username: user.username,
          name: user.name || user.username,
          profileImage: user.profileImage || '',
        },
        received: [] as { event: string; payload: any }[],
        on(event: string, fn: (...args: any[]) => void) {
          emitter.on(event, fn);
        },
        emit(event: string, payload: any) {
          socket.received.push({ event, payload });
        },
        join(roomName: string) {
          joinedRooms.add(roomName);
          if (!rooms.has(roomName)) rooms.set(roomName, new Set());
          rooms.get(roomName)!.add(socket);
        },
        leave(roomName: string) {
          joinedRooms.delete(roomName);
          rooms.get(roomName)?.delete(socket);
        },
        to(roomName: string) {
          return {
            emit(event: string, payload: any) {
              emitToRooms([roomName], event, payload, id);
            },
          };
        },
        trigger(event: string, payload: any): Promise<any> {
          return new Promise((resolve) => {
            const listeners = emitter.listeners(event);
            if (listeners.length === 0) return resolve(undefined);
            let ackVal: any;
            let settled = false;
            const ack = (val: any) => {
              ackVal = val;
              if (!settled) {
                settled = true;
                resolve(ackVal);
              }
            };
            Promise.resolve((listeners[0] as any)(payload, ack)).then(() => {
              if (!settled) {
                settled = true;
                resolve(ackVal);
              }
            });
          });
        },
        disconnect() {
          cleanupWebRTCOnDisconnect(socket, io);
          for (const r of joinedRooms) {
            rooms.get(r)?.delete(socket);
          }
          allSockets.delete(id);
        },
        eventsOf(name: string) {
          return socket.received.filter((m: any) => m.event === name).map((m: any) => m.payload);
        },
      };

      allSockets.set(id, socket);
      socket.join(id);
      socket.join(`user:${socket.user.id}`);
      registerWebRTCHandlers(socket, io);
      return socket;
    },
  };

  return io;
}

const users: any[] = [];
let app: express.Express;
let server: http.Server;
let port: number;

function makeToken(user: any) {
  return jwt.sign(
    { sub: user._id.toString(), username: user.username },
    JWT_SECRET,
    { expiresIn: '15m' }
  );
}

function apiReq(method: string, path: string, token: string, body?: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          resolve({ status: res.statusCode || 500, body: raw ? JSON.parse(raw) : null });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

beforeAll(async () => {
  await setupMongo();
  app = express();
  app.use(express.json());
  app.use('/api/calls', callsRoutes);

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server.address() as any).port;
      resolve();
    });
  });

  for (let i = 0; i < 20; i++) {
    const u = await User.create({
      username: `webrtc_u_${i}`,
      name: `WebRTC User ${i}`,
      email: `webrtc_u_${i}@test.com`,
      passwordHash: 'x',
    });
    users.push(u);
  }
});

afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await teardownMongo();
});

beforeEach(async () => {
  clearActiveRoomCalls();
  await Room.deleteMany({});
  await CallLog.deleteMany({});
  delete process.env.TURN_URLS;
  delete process.env.TURN_USERNAME;
  delete process.env.TURN_CREDENTIAL;
  delete process.env.ICE_SERVERS_JSON;
});

describe('Group WebRTC signaling (20-member room)', () => {
  test('initiating a group call notifies all 19 other members regardless of active room view', async () => {
    const room = await Room.create({
      name: 'all-hands-20',
      createdBy: users[0]._id,
      type: 'public',
      members: users.map((u, idx) => ({
        user: u._id,
        role: idx === 0 ? 'owner' : 'member',
        joinedAt: new Date(),
        muted: false,
      })),
    });
    const roomId = room._id.toString();

    const io = createTestIO();
    const sockets = users.map((u, idx) => {
      const s = io.connectSocket(u);
      if (idx < 5) s.join(roomId);
      else if (idx < 12) s.join('some-other-room');
      return s;
    });

    const ack = await sockets[0].trigger('webrtc:call-initiate', {
      targetUserId: null,
      roomId,
      isVideo: true,
    });

    expect(ack.ok).toBe(true);
    expect(ack.isGroup).toBe(true);
    expect(ack.notifiedCount).toBe(19);
    expect(sockets[0].eventsOf('webrtc:call-incoming').length).toBe(0);

    for (let i = 1; i < 20; i++) {
      const incoming = sockets[i].eventsOf('webrtc:call-incoming');
      expect(incoming.length).toBe(1);
      expect(incoming[0].roomId).toBe(roomId);
      expect(incoming[0].roomName).toBe('all-hands-20');
      expect(incoming[0].isGroup).toBe(true);
      expect(incoming[0].isVideo).toBe(true);
      expect(incoming[0].fromUserId).toBe(users[0]._id.toString());

      const activeUpdates = sockets[i].eventsOf('webrtc:room-call-active');
      expect(activeUpdates.length).toBeGreaterThanOrEqual(1);
      expect(activeUpdates[0].participantCount).toBe(1);
    }
  });

  test('multi-party accept connects 1st, 2nd, and 3rd joiners via mesh signaling', async () => {
    const room = await Room.create({
      name: 'mesh-room',
      createdBy: users[0]._id,
      type: 'public',
      members: users.slice(0, 5).map((u, idx) => ({
        user: u._id,
        role: idx === 0 ? 'owner' : 'member',
        joinedAt: new Date(),
        muted: false,
      })),
    });
    const roomId = room._id.toString();

    const io = createTestIO();
    const s0 = io.connectSocket(users[0]);
    const s1 = io.connectSocket(users[1]);
    const s2 = io.connectSocket(users[2]);

    const initAck = await s0.trigger('webrtc:call-initiate', { targetUserId: null, roomId, isVideo: true });
    const callId = initAck.callId;

    const acc1 = await s1.trigger('webrtc:call-accept', {
      toUserId: users[0]._id.toString(),
      roomId,
      callId,
    });
    expect(acc1.ok).toBe(true);
    expect(s1.eventsOf('webrtc:call-participants')[0].participants.map((p: any) => p.userId)).toEqual([
      users[0]._id.toString(),
    ]);
    expect(s0.eventsOf('webrtc:participant-joined').map((p: any) => p.participant.userId)).toEqual([
      users[1]._id.toString(),
    ]);

    const acc2 = await s2.trigger('webrtc:call-accept', {
      toUserId: users[0]._id.toString(),
      roomId,
      callId,
    });
    expect(acc2.ok).toBe(true);

    const s2Participants = s2.eventsOf('webrtc:call-participants')[0].participants.map((p: any) => p.userId);
    expect(s2Participants).toHaveLength(2);
    expect(s2Participants).toContain(users[0]._id.toString());
    expect(s2Participants).toContain(users[1]._id.toString());

    expect(s0.eventsOf('webrtc:participant-joined').some((e: any) => e.participant.userId === users[2]._id.toString())).toBe(true);
    expect(s1.eventsOf('webrtc:participant-joined').some((e: any) => e.participant.userId === users[2]._id.toString())).toBe(true);

    await s2.trigger('webrtc:offer', {
      toUserId: users[0]._id.toString(),
      toSocketId: s0.id,
      roomId,
      callId,
      offer: { type: 'offer', sdp: 'v=0...' },
    });
    expect(s0.eventsOf('webrtc:offer').length).toBe(1);
    expect(s0.eventsOf('webrtc:offer')[0].fromUserId).toBe(users[2]._id.toString());

    await s0.trigger('webrtc:answer', {
      toUserId: users[2]._id.toString(),
      toSocketId: s2.id,
      roomId,
      callId,
      answer: { type: 'answer', sdp: 'v=0...' },
    });
    expect(s2.eventsOf('webrtc:answer').length).toBe(1);
    expect(s2.eventsOf('webrtc:answer')[0].fromUserId).toBe(users[0]._id.toString());
  });

  test('one member rejecting does NOT terminate group call; leaving/disconnecting removes only that peer', async () => {
    const room = await Room.create({
      name: 'resilient-room',
      createdBy: users[0]._id,
      type: 'public',
      members: users.slice(0, 4).map((u, idx) => ({
        user: u._id,
        role: idx === 0 ? 'owner' : 'member',
        joinedAt: new Date(),
        muted: false,
      })),
    });
    const roomId = room._id.toString();

    const io = createTestIO();
    const s0 = io.connectSocket(users[0]);
    const s1 = io.connectSocket(users[1]);
    const s2 = io.connectSocket(users[2]);
    const s3Tab1 = io.connectSocket(users[3]);
    const s3Tab2 = io.connectSocket(users[3]);

    const { callId } = await s0.trigger('webrtc:call-initiate', { targetUserId: null, roomId, isVideo: false });
    await s1.trigger('webrtc:call-accept', { toUserId: users[0]._id.toString(), roomId, callId });
    await s2.trigger('webrtc:call-join', { roomId });

    await s3Tab1.trigger('webrtc:call-reject', {
      toUserId: users[0]._id.toString(),
      roomId,
      callId,
      isGroup: true,
    });
    expect(s3Tab2.eventsOf('webrtc:call-handled').length).toBe(1);
    expect(getActiveRoomCall(roomId)?.participants.size).toBe(3);
    expect(s0.eventsOf('webrtc:room-call-ended').length).toBe(0);

    await s1.trigger('webrtc:call-end', { roomId, callId });
    expect(getActiveRoomCall(roomId)?.participants.size).toBe(2);
    expect(s0.eventsOf('webrtc:participant-left').some((e: any) => e.userId === users[1]._id.toString())).toBe(true);
    expect(s2.eventsOf('webrtc:participant-left').some((e: any) => e.userId === users[1]._id.toString())).toBe(true);
    expect(s0.eventsOf('webrtc:room-call-ended').length).toBe(0);

    s2.disconnect();
    expect(getActiveRoomCall(roomId)?.participants.size).toBe(1);
    expect(s0.eventsOf('webrtc:participant-left').some((e: any) => e.userId === users[2]._id.toString())).toBe(true);

    await s0.trigger('webrtc:call-end', { roomId, callId });
    expect(getActiveRoomCall(roomId)).toBeNull();
    expect(s3Tab1.eventsOf('webrtc:room-call-ended').length).toBe(1);
  });

  test('1-on-1 direct call handles multi-tab dismissal', async () => {
    const io = createTestIO();
    const caller = io.connectSocket(users[0]);
    const calleeTab1 = io.connectSocket(users[1]);
    const calleeTab2 = io.connectSocket(users[1]);

    const { callId } = await caller.trigger('webrtc:call-initiate', {
      targetUserId: users[1]._id.toString(),
      roomId: null,
      isVideo: true,
    });

    expect(calleeTab1.eventsOf('webrtc:call-incoming').length).toBe(1);
    expect(calleeTab2.eventsOf('webrtc:call-incoming').length).toBe(1);

    await calleeTab1.trigger('webrtc:call-accept', {
      toUserId: users[0]._id.toString(),
      roomId: null,
      callId,
    });

    expect(caller.eventsOf('webrtc:call-accepted').length).toBe(1);
    expect(calleeTab2.eventsOf('webrtc:call-handled').length).toBe(1);
  });

  test('blocks non-members from accepting private room calls or relaying signaling', async () => {
    const privateRoom = await Room.create({
      name: 'secret-war-room',
      createdBy: users[0]._id,
      type: 'private',
      members: [
        { user: users[0]._id, role: 'owner', joinedAt: new Date(), muted: false },
        { user: users[1]._id, role: 'member', joinedAt: new Date(), muted: false },
      ],
    });
    const roomId = privateRoom._id.toString();

    const io = createTestIO();
    const s0 = io.connectSocket(users[0]);
    const outsider = io.connectSocket(users[9]);

    const { callId } = await s0.trigger('webrtc:call-initiate', { targetUserId: null, roomId, isVideo: true });

    const outsiderAccept = await outsider.trigger('webrtc:call-accept', {
      toUserId: users[0]._id.toString(),
      roomId,
      callId,
    });
    expect(outsiderAccept.ok).toBe(false);

    const outsiderOffer = await outsider.trigger('webrtc:offer', {
      toUserId: users[0]._id.toString(),
      toSocketId: s0.id,
      roomId,
      callId,
      offer: { type: 'offer', sdp: 'fake' },
    });
    expect(outsiderOffer.ok).toBe(false);
    expect(s0.eventsOf('webrtc:offer').length).toBe(0);
  });
});

describe('Calls REST API extensions (ICE/TURN & group call history)', () => {
  test('GET /api/calls/ice-servers returns STUN defaults and configured TURN servers', async () => {
    const token = makeToken(users[0]);

    const defaultRes = await apiReq('GET', '/api/calls/ice-servers', token);
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.body.iceServers.length).toBeGreaterThanOrEqual(2);
    expect(defaultRes.body.iceCandidatePoolSize).toBe(10);

    process.env.TURN_URLS = 'turn:turn.example.com:3478,turns:turn.example.com:5349';
    process.env.TURN_USERNAME = 'turnuser';
    process.env.TURN_CREDENTIAL = 'turnpass';

    const turnRes = await apiReq('GET', '/api/calls/ice-servers', token);
    expect(turnRes.status).toBe(200);
    const turnEntry = turnRes.body.iceServers.find((s: any) => Array.isArray(s.urls));
    expect(turnEntry).toEqual({
      urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
      username: 'turnuser',
      credential: 'turnpass',
    });
  });

  test('group call logs appear in history for room members', async () => {
    const room = await Room.create({
      name: 'eng-standup',
      createdBy: users[0]._id,
      type: 'public',
      members: [
        { user: users[0]._id, role: 'owner', joinedAt: new Date(), muted: false },
        { user: users[5]._id, role: 'member', joinedAt: new Date(), muted: false },
      ],
    });

    const token0 = makeToken(users[0]);
    const token5 = makeToken(users[5]);

    const createRes = await apiReq('POST', '/api/calls/log', token0, {
      receiverId: null,
      roomId: room._id.toString(),
      type: 'video',
      status: 'completed',
      durationSeconds: 125,
    });

    expect(createRes.status).toBe(201);
    expect(createRes.body.log.roomId).toBe(room._id.toString());

    const hist5 = await apiReq('GET', '/api/calls/history', token5);
    expect(hist5.status).toBe(200);
    expect(hist5.body.logs.some((l: any) => l.roomId === room._id.toString())).toBe(true);
  });
});
