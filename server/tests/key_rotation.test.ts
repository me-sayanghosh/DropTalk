import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';
import { EventEmitter } from 'events';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import roomRoutes from '../src/features/rooms/rooms.routes';
import moderationRoutes from '../src/features/moderation/moderation.routes';
import { registerKeyHandlers } from '../src/features/keys/keys.socket';
import { JWT_SECRET } from '../src/shared/utils/constants';

let server: http.Server;
let port: number;
let owner: any;
let admin: any;
let alice: any;
let bob: any;
let outsider: any;

function makeToken(user: any) {
  return jwt.sign({ sub: user._id.toString(), username: user.username }, JWT_SECRET, { expiresIn: '15m' });
}

function request(method: string, path: string, token: string, body?: any): Promise<{ status: number; body: any }> {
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
          try {
            resolve({ status: res.statusCode || 500, body: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode || 500, body: raw });
          }
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// Minimal fake of the socket.io pieces the key handlers use.
function createFakeIO() {
  const rooms = new Map<string, Set<any>>();
  const io: any = {
    to(name: string) {
      return {
        emit(event: string, payload: any) {
          for (const s of rooms.get(name) || []) s.received.push({ event, payload });
        },
      };
    },
    in(name: string) {
      return { fetchSockets: async () => [...(rooms.get(name) || [])] };
    },
    connect(user: any, roomId: string) {
      const emitter = new EventEmitter();
      const socket: any = {
        user: { id: user._id.toString(), username: user.username, publicKeyJwk: { kty: 'RSA', n: user.username } },
        received: [] as Array<{ event: string; payload: any }>,
        on: (event: string, fn: any) => emitter.on(event, fn),
        emit: (event: string, payload: any) => socket.received.push({ event, payload }),
        trigger(event: string, payload: any): Promise<any> {
          return new Promise((resolve) => {
            const fn = emitter.listeners(event)[0] as any;
            fn(payload, (val: any) => resolve(val));
          });
        },
        eventsOf: (name: string) => socket.received.filter((m: any) => m.event === name).map((m: any) => m.payload),
      };
      const join = (name: string) => {
        if (!rooms.has(name)) rooms.set(name, new Set());
        rooms.get(name)!.add(socket);
      };
      join(roomId);
      join(`user:${socket.user.id}`);
      registerKeyHandlers(socket, io, { joined: new Set([roomId]) });
      return socket;
    },
  };
  return io;
}

async function makeRoom(extra: Record<string, unknown> = {}) {
  return Room.create({
    name: `rot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdBy: owner._id,
    type: 'private',
    members: [
      { user: owner._id, role: 'owner' },
      { user: admin._id, role: 'moderator' },
      { user: alice._id, role: 'member' },
      { user: bob._id, role: 'member' },
    ],
    encryptedKeys: [owner, admin, alice, bob].map((u) => ({ user: u._id, key: `k1-${u.username}`, epoch: 1 })),
    ...extra,
  });
}

beforeAll(async () => {
  await setupMongo();
  const app = express();
  app.use(express.json());
  app.use('/api/rooms', roomRoutes);
  app.use('/api/rooms', moderationRoutes);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server.address() as any).port;
      resolve();
    });
  });
  const mk = (n: string) => User.create({ username: `rot_${n}`, email: `rot_${n}@example.com`, passwordHash: 'x' });
  owner = await mk('owner');
  admin = await mk('admin');
  alice = await mk('alice');
  bob = await mk('bob');
  outsider = await mk('outsider');
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownMongo();
});

beforeEach(async () => {
  await Room.deleteMany({});
});

describe('room key epoch bumps on member removal', () => {
  test('kick bumps keyEpoch and drops only the removed member key', async () => {
    const room = await makeRoom();
    const res = await request('POST', `/api/rooms/${room._id}/members/${bob._id}/kick`, makeToken(owner), {});
    expect(res.status).toBe(200);

    const after = await Room.findById(room._id);
    expect(after!.keyEpoch).toBe(2);
    expect(after!.encryptedKeys.some((k) => k.user.toString() === bob._id.toString())).toBe(false);
    // Remaining members keep their epoch-1 envelope so history stays readable
    expect(after!.encryptedKeys.filter((k) => k.epoch === 1)).toHaveLength(3);
  });

  test('ban bumps keyEpoch', async () => {
    const room = await makeRoom();
    const res = await request('POST', `/api/rooms/${room._id}/ban/${bob._id}`, makeToken(owner));
    expect(res.status).toBe(200);
    expect((await Room.findById(room._id))!.keyEpoch).toBe(2);
  });

  test('leaving bumps keyEpoch', async () => {
    const room = await makeRoom();
    const res = await request('POST', `/api/rooms/${room._id}/leave`, makeToken(alice));
    expect(res.status).toBe(200);
    expect((await Room.findById(room._id))!.keyEpoch).toBe(2);
  });

  test('public rooms do not rotate', async () => {
    const room = await makeRoom({ type: 'public', encryptedKeys: [] });
    await request('POST', `/api/rooms/${room._id}/members/${bob._id}/kick`, makeToken(owner), {});
    expect((await Room.findById(room._id))!.keyEpoch).toBe(1);
  });
});

describe('room:key-request after a removal', () => {
  test('reports rotationNeeded and does not ask peers for a key nobody has', async () => {
    const room = await makeRoom({ keyEpoch: 2 });
    const io = createFakeIO();
    const rid = room._id.toString();
    const adminSock = io.connect(admin, rid);
    const aliceSock = io.connect(alice, rid);

    const resp = await aliceSock.trigger('room:key-request', { roomId: rid });
    expect(resp.ok).toBe(true);
    expect(resp.hasKey).toBe(false);
    expect(resp.rotationNeeded).toBe(true);
    expect(resp.epoch).toBe(2);
    // Old-epoch envelope is still returned so history can be read
    expect(resp.encryptedKeys).toEqual([expect.objectContaining({ key: 'k1-rot_alice', epoch: 1 })]);
    expect(adminSock.eventsOf('room:key-share-request')).toHaveLength(0);
  });

  test('a member with the latest epoch gets hasKey', async () => {
    const room = await makeRoom({ keyEpoch: 2 });
    await Room.updateOne({ _id: room._id }, { $push: { encryptedKeys: { user: alice._id, key: 'k2-alice', epoch: 2 } } });
    const io = createFakeIO();
    const rid = room._id.toString();
    const aliceSock = io.connect(alice, rid);
    const resp = await aliceSock.trigger('room:key-request', { roomId: rid });
    expect(resp.hasKey).toBe(true);
    expect(resp.rotationNeeded).toBe(false);
    expect(resp.encryptedKeys.map((k: any) => k.epoch).sort()).toEqual([1, 2]);
  });
});

describe('room:key-rotate', () => {
  async function rotationFixture() {
    const room = await makeRoom({ keyEpoch: 2 });
    const io = createFakeIO();
    const rid = room._id.toString();
    return {
      room,
      rid,
      io,
      adminSock: io.connect(admin, rid),
      aliceSock: io.connect(alice, rid),
      ownerSock: io.connect(owner, rid),
    };
  }
  const keysFor = (users: any[]) => users.map((u) => ({ userId: u._id.toString(), encryptedKey: `k2-${u.username}` }));

  test('admin distributes the new key; members receive it and old envelopes stay', async () => {
    const { room, rid, adminSock, aliceSock } = await rotationFixture();
    const resp = await adminSock.trigger('room:key-rotate', {
      roomId: rid,
      epoch: 2,
      keys: keysFor([admin, alice, owner]),
    });
    expect(resp).toEqual({ ok: true, epoch: 2 });

    const received = aliceSock.eventsOf('room:key-receive');
    expect(received.some((p: any) => p.encryptedKey === 'k2-rot_alice' && p.epoch === 2)).toBe(true);
    expect(aliceSock.eventsOf('room:key-rotated')).toEqual([{ roomId: rid, epoch: 2 }]);

    const after = await Room.findById(room._id);
    expect(after!.encryptedKeys.filter((k) => k.epoch === 2)).toHaveLength(3);
    expect(after!.encryptedKeys.filter((k) => k.epoch === 1)).toHaveLength(4);
  });

  test('a second rotation for the same epoch is rejected', async () => {
    const { rid, adminSock, ownerSock } = await rotationFixture();
    await adminSock.trigger('room:key-rotate', { roomId: rid, epoch: 2, keys: keysFor([admin, alice]) });
    const second = await ownerSock.trigger('room:key-rotate', { roomId: rid, epoch: 2, keys: keysFor([owner, alice]) });
    expect(second.ok).toBe(false);
  });

  test('regular members cannot rotate', async () => {
    const { rid, aliceSock } = await rotationFixture();
    const resp = await aliceSock.trigger('room:key-rotate', { roomId: rid, epoch: 2, keys: keysFor([alice]) });
    expect(resp.ok).toBe(false);
    expect(resp.error).toMatch(/admin/);
  });

  test('rejects non-members, duplicates, stale epochs and a missing self entry', async () => {
    const { rid, adminSock } = await rotationFixture();
    const bad = async (epoch: number, keys: any[]) =>
      (await adminSock.trigger('room:key-rotate', { roomId: rid, epoch, keys })).ok;

    expect(await bad(2, keysFor([admin, outsider]))).toBe(false); // outsider is not a member
    expect(await bad(2, [...keysFor([admin]), ...keysFor([admin])])).toBe(false); // duplicate
    expect(await bad(1, keysFor([admin, alice]))).toBe(false); // stale epoch
    expect(await bad(3, keysFor([admin, alice]))).toBe(false); // epoch from the future
    expect(await bad(2, keysFor([alice]))).toBe(false); // admin left themselves out
    expect(await bad(2, keysFor([admin, alice]))).toBe(true);
  });
});

describe('room:key-public-keys', () => {
  test('admins get the public keys of online members only', async () => {
    const room = await makeRoom({ keyEpoch: 2 });
    const io = createFakeIO();
    const rid = room._id.toString();
    const adminSock = io.connect(admin, rid);
    io.connect(alice, rid);
    // bob is a member but offline; outsider is online but not a member
    const resp = await adminSock.trigger('room:key-public-keys', { roomId: rid });
    expect(resp.ok).toBe(true);
    expect(resp.epoch).toBe(2);
    expect(resp.keys.map((k: any) => k.userId).sort()).toEqual([admin._id.toString(), alice._id.toString()].sort());
  });

  test('regular members cannot list public keys', async () => {
    const room = await makeRoom({ keyEpoch: 2 });
    const io = createFakeIO();
    const rid = room._id.toString();
    const aliceSock = io.connect(alice, rid);
    const resp = await aliceSock.trigger('room:key-public-keys', { roomId: rid });
    expect(resp.ok).toBe(false);
  });
});

describe('room:key-share across epochs', () => {
  test('a member can hand a catching-up member every epoch it holds', async () => {
    const room = await makeRoom({ keyEpoch: 2 });
    await Room.updateOne({ _id: room._id }, { $pull: { encryptedKeys: { user: bob._id } } });
    await Room.updateOne({ _id: room._id }, { $push: { encryptedKeys: { user: alice._id, key: 'k2-alice', epoch: 2 } } });
    const io = createFakeIO();
    const rid = room._id.toString();
    const aliceSock = io.connect(alice, rid);
    const bobSock = io.connect(bob, rid);

    const resp = await aliceSock.trigger('room:key-share', {
      roomId: rid,
      targetUserId: bob._id.toString(),
      keys: [
        { epoch: 1, encryptedKey: 'k1-for-bob' },
        { epoch: 2, encryptedKey: 'k2-for-bob' },
      ],
    });
    expect(resp.ok).toBe(true);
    expect(bobSock.eventsOf('room:key-receive').map((p: any) => p.epoch).sort()).toContain(2);

    const after = await Room.findById(room._id);
    const bobKeys = after!.encryptedKeys.filter((k) => k.user.toString() === bob._id.toString());
    expect(bobKeys.map((k) => k.epoch).sort()).toEqual([1, 2]);
  });

  test('non-admins still cannot overwrite an existing envelope at the same epoch', async () => {
    const room = await makeRoom();
    const io = createFakeIO();
    const rid = room._id.toString();
    const aliceSock = io.connect(alice, rid);
    const resp = await aliceSock.trigger('room:key-share', {
      roomId: rid,
      targetUserId: bob._id.toString(),
      encryptedKey: 'evil',
    });
    expect(resp.ok).toBe(false);
  });

  test('rejects an epoch beyond the room epoch', async () => {
    const room = await makeRoom();
    const io = createFakeIO();
    const rid = room._id.toString();
    const adminSock = io.connect(admin, rid);
    const resp = await adminSock.trigger('room:key-share', {
      roomId: rid,
      targetUserId: bob._id.toString(),
      keys: [{ epoch: 9, encryptedKey: 'x' }],
    });
    expect(resp.ok).toBe(false);
  });
});
