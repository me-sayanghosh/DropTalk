import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import roomRoutes from '../src/features/rooms/rooms.routes';
import { inviteStatus, parseInviteOptions } from '../src/features/rooms/invites';
import { JWT_SECRET } from '../src/shared/utils/constants';

let server: http.Server;
let port: number;
let owner: any;
let member: any;
let guest: any;
let guest2: any;

const token = (u: any) => jwt.sign({ sub: u._id.toString(), username: u.username }, JWT_SECRET, { expiresIn: '15m' });

function call(method: string, path: string, u: any, body?: any): Promise<{ status: number; body: any }> {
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
          Authorization: `Bearer ${token(u)}`,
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

async function makeRoom(type: 'private' | 'public' = 'private') {
  return Room.create({
    name: `inv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdBy: owner._id,
    type,
    members: [
      { user: owner._id, role: 'owner' },
      { user: member._id, role: 'member' },
    ],
  });
}

beforeAll(async () => {
  await setupMongo();
  const app = express();
  app.use(express.json());
  app.use('/api/rooms', roomRoutes);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server.address() as any).port;
      resolve();
    });
  });
  const mk = (n: string) => User.create({ username: `inv_${n}`, email: `inv_${n}@example.com`, passwordHash: 'x' });
  owner = await mk('owner');
  member = await mk('member');
  guest = await mk('guest');
  guest2 = await mk('guest2');
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownMongo();
});

beforeEach(async () => {
  await Room.deleteMany({});
});

describe('invite option parsing', () => {
  test('defaults to a 7 day link, unlimited uses and approval for private rooms', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const parsed = parseInviteOptions({}, 'private', now) as any;
    expect(parsed.options.expiresAt).toEqual(new Date('2026-01-08T00:00:00Z'));
    expect(parsed.options.maxUses).toBeNull();
    expect(parsed.options.requiresApproval).toBe(true);
    expect((parseInviteOptions({}, 'public', now) as any).options.requiresApproval).toBe(false);
  });

  test('rejects nonsense values', () => {
    expect(parseInviteOptions({ expiresInHours: 0 }, 'private')).toHaveProperty('error');
    expect(parseInviteOptions({ expiresInHours: 1.5 }, 'private')).toHaveProperty('error');
    expect(parseInviteOptions({ maxUses: 0 }, 'private')).toHaveProperty('error');
    expect(parseInviteOptions({ maxUses: 'many' }, 'private')).toHaveProperty('error');
    expect(parseInviteOptions({ requiresApproval: 'yes' }, 'private')).toHaveProperty('error');
    expect((parseInviteOptions({ expiresInHours: null }, 'private') as any).options.expiresAt).toBeNull();
  });

  test('inviteStatus reports expired and exhausted links', () => {
    expect(inviteStatus({ inviteExpiresAt: new Date(Date.now() - 1000) })).toBe('expired');
    expect(inviteStatus({ inviteMaxUses: 2, inviteUses: 2 })).toBe('exhausted');
    expect(inviteStatus({ inviteMaxUses: 2, inviteUses: 1 })).toBe('ok');
    expect(inviteStatus({})).toBe('ok');
  });
});

describe('managing the invite link', () => {
  test('only admins can see, create or delete the link; GET never creates one', async () => {
    const room = await makeRoom();
    expect((await call('GET', `/api/rooms/${room._id}/invite-code`, member)).status).toBe(403);
    expect((await call('POST', `/api/rooms/${room._id}/invite-code`, member, {})).status).toBe(403);
    expect((await call('DELETE', `/api/rooms/${room._id}/invite-code`, member)).status).toBe(403);

    const empty = await call('GET', `/api/rooms/${room._id}/invite-code`, owner);
    expect(empty.status).toBe(200);
    expect(empty.body.inviteCode).toBeNull();
    expect((await Room.findById(room._id))!.inviteCode).toBeUndefined();
  });

  test('a new link gets safe defaults and regular members cannot see its code', async () => {
    const room = await makeRoom();
    const created = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, {});
    expect(created.status).toBe(201);
    expect(created.body.requiresApproval).toBe(true);
    expect(created.body.maxUses).toBeNull();
    expect(new Date(created.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);

    const asMember = await call('GET', '/api/rooms', member);
    const listed = asMember.body.rooms.find((r: any) => r.id === room._id.toString());
    expect(listed.inviteCode).toBeUndefined();
    const single = await call('GET', `/api/rooms/${room._id}`, member);
    expect(single.body.room.inviteCode).toBeUndefined();

    const asOwner = await call('GET', '/api/rooms', owner);
    expect(asOwner.body.rooms.find((r: any) => r.id === room._id.toString()).inviteCode).toBe(created.body.inviteCode);
  });

  test('creating again keeps the link unless regenerating, which retires the old one', async () => {
    const room = await makeRoom();
    const first = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, {});
    const again = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, {});
    expect(again.body.inviteCode).toBe(first.body.inviteCode);

    const second = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, { regenerate: true, maxUses: 3 });
    expect(second.body.inviteCode).not.toBe(first.body.inviteCode);
    expect(second.body.maxUses).toBe(3);
    expect((await call('GET', `/api/rooms/invite/${first.body.inviteCode}`, guest)).status).toBe(404);
    expect((await call('GET', `/api/rooms/invite/${second.body.inviteCode}`, guest)).status).toBe(200);
  });

  test('deleting the link makes it stop working', async () => {
    const room = await makeRoom();
    const link = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, {});
    expect((await call('DELETE', `/api/rooms/${room._id}/invite-code`, owner)).status).toBe(200);
    expect((await call('GET', `/api/rooms/invite/${link.body.inviteCode}`, guest)).status).toBe(404);
    expect((await call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest)).status).toBe(404);
  });
});

describe('redeeming an invite link', () => {
  test('approval-gated links add a join request instead of a member', async () => {
    const room = await makeRoom();
    const link = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, {});

    const preview = await call('GET', `/api/rooms/invite/${link.body.inviteCode}`, guest);
    expect(preview.body.requiresApproval).toBe(true);

    const joined = await call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest);
    expect(joined.status).toBe(200);
    expect(joined.body.pending).toBe(true);
    expect(joined.body.joined).toBeUndefined();

    const after = await Room.findById(room._id);
    expect(after!.members.some((m) => m.user.toString() === guest._id.toString())).toBe(false);
    expect(after!.pendingRequests.some((r) => r.user.toString() === guest._id.toString())).toBe(true);

    // Redeeming again while pending does not burn another use
    await call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest);
    expect((await Room.findById(room._id))!.inviteUses).toBe(1);

    // The admin can approve through the existing flow
    const grant = await call('POST', `/api/rooms/${room._id}/pending-requests/${guest._id}/grant`, owner);
    expect(grant.status).toBe(200);
  });

  test('links without approval still add the member straight away', async () => {
    const room = await makeRoom();
    const link = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, { requiresApproval: false });
    const joined = await call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest);
    expect(joined.body.joined).toBe(true);
    expect(joined.body.room.inviteCode).toBeUndefined();
  });

  test('a single-use link works once and then stops', async () => {
    const room = await makeRoom();
    const link = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, { maxUses: 1, requiresApproval: false });

    expect((await call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest)).body.joined).toBe(true);
    const second = await call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest2);
    expect(second.status).toBe(410);
    expect((await call('GET', `/api/rooms/invite/${link.body.inviteCode}`, guest2)).status).toBe(410);
  });

  test('concurrent redemptions cannot exceed the use limit', async () => {
    const room = await makeRoom();
    const link = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, { maxUses: 1, requiresApproval: false });
    const results = await Promise.all([
      call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest),
      call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest2),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 410]);
    expect((await Room.findById(room._id))!.inviteUses).toBe(1);
  });

  test('an expired link is refused for preview and join', async () => {
    const room = await makeRoom();
    const link = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, { requiresApproval: false });
    await Room.updateOne({ _id: room._id }, { $set: { inviteExpiresAt: new Date(Date.now() - 1000) } });
    expect((await call('GET', `/api/rooms/invite/${link.body.inviteCode}`, guest)).status).toBe(410);
    expect((await call('POST', `/api/rooms/join/${link.body.inviteCode}`, guest)).status).toBe(410);
    expect((await Room.findById(room._id))!.members).toHaveLength(2);
  });

  test('banned users cannot use a link and legacy links without settings keep working', async () => {
    const room = await makeRoom('public');
    await Room.updateOne({ _id: room._id }, { $set: { inviteCode: 'legacycode123' } });
    // Legacy link on a public room: unlimited, instant, never expires
    expect((await call('POST', '/api/rooms/join/legacycode123', guest)).body.joined).toBe(true);

    await Room.updateOne({ _id: room._id }, { $push: { bannedUsers: { user: guest2._id } } });
    expect((await call('POST', '/api/rooms/join/legacycode123', guest2)).status).toBe(403);
  });
});
