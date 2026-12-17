import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import roomRoutes from '../src/features/rooms/rooms.routes';
import messageRoutes from '../src/features/messages/messages.routes';
import { memberCan, mediaPermissionError, parsePermissionUpdate, resolvePermissions } from '../src/features/rooms/permissions';
import { JWT_SECRET } from '../src/shared/utils/constants';

let server: http.Server;
let port: number;
let owner: any;
let mod: any;
let member: any;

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

async function makeRoom(permissions?: Record<string, string>) {
  return Room.create({
    name: `perm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdBy: owner._id,
    type: 'private',
    ...(permissions ? { permissions } : {}),
    members: [
      { user: owner._id, role: 'owner' },
      { user: mod._id, role: 'moderator' },
      { user: member._id, role: 'member' },
    ],
  });
}

beforeAll(async () => {
  await setupMongo();
  const app = express();
  app.use(express.json());
  app.use('/api/rooms', roomRoutes);
  app.use('/api/rooms', messageRoutes);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server.address() as any).port;
      resolve();
    });
  });
  const mk = (n: string) => User.create({ username: `perm_${n}`, email: `perm_${n}@example.com`, passwordHash: 'x' });
  owner = await mk('owner');
  mod = await mk('mod');
  member = await mk('member');
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownMongo();
});

describe('permission rules', () => {
  test('rooms with nothing stored keep their old behaviour', () => {
    expect(resolvePermissions({})).toEqual({
      pinMessages: 'everyone',
      sendMedia: 'everyone',
      editInfo: 'admins',
      shareInvite: 'admins',
    });
  });

  test('admins can always, members only when allowed, DMs always', () => {
    const room = { permissions: { pinMessages: 'admins', editInfo: 'everyone' } };
    expect(memberCan(room, 'owner', 'pinMessages')).toBe(true);
    expect(memberCan(room, 'moderator', 'pinMessages')).toBe(true);
    expect(memberCan(room, 'member', 'pinMessages')).toBe(false);
    expect(memberCan(room, 'member', 'editInfo')).toBe(true);
    expect(memberCan({ isDM: true }, 'member', 'pinMessages')).toBe(true);
  });

  test('parsePermissionUpdate accepts known keys and levels only', () => {
    expect(parsePermissionUpdate({ pinMessages: 'admins' })).toEqual({ value: { pinMessages: 'admins' } });
    expect('error' in parsePermissionUpdate({ pinMessages: 'nobody' })).toBe(true);
    expect('error' in parsePermissionUpdate({ ownerOnly: 'admins' })).toBe(true);
    expect('error' in parsePermissionUpdate([])).toBe(true);
  });

  test('mediaPermissionError only blocks media from non-admins when restricted', () => {
    const restricted = { permissions: { sendMedia: 'admins' } };
    expect(mediaPermissionError(restricted, 'member', { attachments: [{}] })).toMatch(/Only admins/);
    expect(mediaPermissionError(restricted, 'member', { isVoiceNote: true })).toMatch(/Only admins/);
    expect(mediaPermissionError(restricted, 'member', { location: { latitude: 1 } })).toMatch(/Only admins/);
    expect(mediaPermissionError(restricted, 'member', { attachments: [] })).toBeNull();
    expect(mediaPermissionError(restricted, 'moderator', { attachments: [{}] })).toBeNull();
    expect(mediaPermissionError({}, 'member', { attachments: [{}] })).toBeNull();
  });
});

describe('changing permissions', () => {
  test('only admins can change them, values are validated, and they are returned to clients', async () => {
    const room = await makeRoom();
    expect((await call('PUT', `/api/rooms/${room._id}/permissions`, member, { permissions: { pinMessages: 'admins' } })).status).toBe(403);
    expect((await call('PUT', `/api/rooms/${room._id}/permissions`, mod, { permissions: { pinMessages: 'maybe' } })).status).toBe(400);

    const ok = await call('PUT', `/api/rooms/${room._id}/permissions`, mod, { permissions: { sendMedia: 'admins' } });
    expect(ok.status).toBe(200);
    expect(ok.body.room.permissions.sendMedia).toBe('admins');
    expect(ok.body.room.permissions.pinMessages).toBe('everyone'); // untouched legacy default
  });

  test('new groups start with pinning restricted to admins', async () => {
    const res = await call('POST', '/api/rooms/create-group', owner, {
      name: `perm-group-${Date.now()}`,
      memberIds: [member._id.toString()],
    });
    expect(res.status).toBe(201);
    const room = await Room.findById(res.body.room?.id || res.body.room?._id);
    expect(resolvePermissions(room as any).pinMessages).toBe('admins');
  });
});

describe('enforcement', () => {
  test('pinning and unpinning follow the pinMessages setting', async () => {
    const room = await makeRoom({ pinMessages: 'admins' });
    const sent = await call('POST', `/api/rooms/${room._id}/messages`, member, { text: 'pin me' });
    const id = sent.body.message.id;

    expect((await call('POST', `/api/rooms/${room._id}/messages/${id}/pin`, member)).status).toBe(403);
    expect((await call('POST', `/api/rooms/${room._id}/messages/${id}/pin`, mod)).status).toBe(200);
    expect((await call('POST', `/api/rooms/${room._id}/messages/${id}/unpin`, member)).status).toBe(403);

    await call('PUT', `/api/rooms/${room._id}/permissions`, owner, { permissions: { pinMessages: 'everyone' } });
    expect((await call('POST', `/api/rooms/${room._id}/messages/${id}/unpin`, member)).status).toBe(200);
  });

  test('members cannot send files when sendMedia is admins-only, text still works', async () => {
    const room = await makeRoom({ sendMedia: 'admins' });
    const file = { url: '/uploads/a.enc', filename: 'encrypted', fileType: 'document', encrypted: true, meta: 'm' };
    expect((await call('POST', `/api/rooms/${room._id}/messages`, member, { text: 'x', attachments: [file] })).status).toBe(403);
    expect((await call('POST', `/api/rooms/${room._id}/messages`, member, { text: 'hello' })).status).toBe(201);
    expect((await call('POST', `/api/rooms/${room._id}/messages`, mod, { text: 'x', attachments: [file] })).status).toBe(201);
  });

  test('members edit group info only when editInfo allows it, and never slow mode', async () => {
    const room = await makeRoom();
    expect((await call('PUT', `/api/rooms/${room._id}/group-info`, member, { groupDescription: 'enc:v1:aGk=' })).status).toBe(403);
    await call('PUT', `/api/rooms/${room._id}/permissions`, owner, { permissions: { editInfo: 'everyone' } });
    expect((await call('PUT', `/api/rooms/${room._id}/group-info`, member, { groupDescription: 'enc:v1:aGk=' })).status).toBe(200);
    expect((await call('PUT', `/api/rooms/${room._id}/settings`, member, { topic: 'enc:v1:dG9waWM=' })).status).toBe(200);
    expect((await call('PUT', `/api/rooms/${room._id}/settings`, member, { slowMode: 30 })).status).toBe(403);
  });

  test('members see and can share the invite link only when shareInvite allows it', async () => {
    const room = await makeRoom();
    await call('POST', `/api/rooms/${room._id}/invite-code`, owner, {});
    expect((await call('GET', `/api/rooms/${room._id}/invite-code`, member)).status).toBe(403);
    expect((await call('GET', `/api/rooms/${room._id}`, member)).body.room?.inviteCode ?? (await call('GET', `/api/rooms/${room._id}`, member)).body.inviteCode).toBeUndefined();

    await call('PUT', `/api/rooms/${room._id}/permissions`, owner, { permissions: { shareInvite: 'everyone' } });
    const view = await call('GET', `/api/rooms/${room._id}/invite-code`, member);
    expect(view.status).toBe(200);
    expect(view.body.code ?? view.body.inviteCode).toBeTruthy();
    expect(view.body.canManage).toBe(false);
    // Viewing is allowed, changing is not
    expect((await call('DELETE', `/api/rooms/${room._id}/invite-code`, member)).status).toBe(403);
    expect((await call('POST', `/api/rooms/${room._id}/invite-code`, member, { regenerate: true })).status).toBe(403);
  });
});

describe('sealed topic and description', () => {
  test('encrypted groups only accept sealed topics and descriptions, and keep them intact', async () => {
    const room = await makeRoom();
    const sealed = 'enc:v1:' + 'QUJD'.repeat(300); // longer than the old plaintext limits, must not be cut
    expect((await call('PUT', `/api/rooms/${room._id}/group-info`, owner, { groupDescription: 'plain text' })).status).toBe(400);
    expect((await call('PUT', `/api/rooms/${room._id}/settings`, owner, { topic: 'plain topic' })).status).toBe(400);

    expect((await call('PUT', `/api/rooms/${room._id}/group-info`, owner, { groupDescription: sealed })).status).toBe(200);
    expect((await call('PUT', `/api/rooms/${room._id}/settings`, owner, { topic: sealed })).status).toBe(200);
    const stored: any = await Room.findById(room._id);
    expect(stored.groupDescription).toBe(sealed);
    expect(stored.topic).toBe(sealed);

    expect((await call('PUT', `/api/rooms/${room._id}/group-info`, owner, { groupDescription: 'enc:v1:' + 'x'.repeat(3000) })).status).toBe(400);
    // Clearing is always allowed
    expect((await call('PUT', `/api/rooms/${room._id}/group-info`, owner, { groupDescription: '' })).status).toBe(200);
  });

  test('a new group cannot be created with a readable description', async () => {
    const res = await call('POST', '/api/rooms/create-group', owner, { name: `sealed-${Date.now()}`, groupDescription: 'about hiking' });
    expect(res.status).toBe(400);
  });

  test('the invite preview never shows a sealed description', async () => {
    const room = await makeRoom();
    await call('PUT', `/api/rooms/${room._id}/group-info`, owner, { groupDescription: 'enc:v1:c2VjcmV0' });
    const link = await call('POST', `/api/rooms/${room._id}/invite-code`, owner, {});
    const preview = await call('GET', `/api/rooms/invite/${link.body.inviteCode}`, member);
    expect(preview.status).toBe(200);
    expect(preview.body.groupDescription).toBe('');
  });
});
