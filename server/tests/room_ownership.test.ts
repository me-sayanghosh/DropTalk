import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import roomRoutes from '../src/features/rooms/rooms.routes';
import moderationRoutes from '../src/features/moderation/moderation.routes';
import { JWT_SECRET } from '../src/shared/utils/constants';

let server: http.Server;
let port: number;

const token = (u: any) => jwt.sign({ sub: u._id.toString(), username: u.username }, JWT_SECRET, { expiresIn: '15m' });

function call(method: string, path: string, tk: string, body?: any): Promise<{ status: number; body: any }> {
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
          Authorization: `Bearer ${tk}`,
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode || 500, body: JSON.parse(raw) }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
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
});

afterAll(async () => {
  server?.close();
  await teardownMongo();
});

describe('ownership transfer and room deletion', () => {
  test('owner can transfer ownership, then leave; ex-owner creator cannot delete', async () => {
    const creator = await User.create({ username: 'own_creator', email: 'own_creator@test.com' });
    const heir = await User.create({ username: 'own_heir', email: 'own_heir@test.com' });
    const room = await Room.create({
      name: 'ownership-room',
      createdBy: creator._id,
      type: 'public',
      members: [
        { user: creator._id, role: 'owner' },
        { user: heir._id, role: 'member' },
      ],
    });

    const blockedLeave = await call('POST', `/api/rooms/${room._id}/leave`, token(creator));
    expect(blockedLeave.status).toBe(400);

    const transfer = await call('POST', `/api/rooms/${room._id}/members/${heir._id}/role`, token(creator), {
      role: 'owner',
    });
    expect(transfer.status).toBe(200);

    const reloaded = await Room.findById(room._id);
    const roles = Object.fromEntries(reloaded!.members.map((m: any) => [m.user.toString(), m.role]));
    expect(roles[heir._id.toString()]).toBe('owner');
    expect(roles[creator._id.toString()]).toBe('moderator');

    // The original creator is no longer an owner: deleting must be refused.
    const del = await call('DELETE', `/api/rooms/${room._id}`, token(creator));
    expect(del.status).toBe(403);

    const leave = await call('POST', `/api/rooms/${room._id}/leave`, token(creator));
    expect(leave.status).toBe(200);
    // Even after leaving (no longer a member) the creator cannot delete.
    const delAfterLeave = await call('DELETE', `/api/rooms/${room._id}`, token(creator));
    expect(delAfterLeave.status).toBe(403);

    const heirDelete = await call('DELETE', `/api/rooms/${room._id}`, token(heir));
    expect(heirDelete.status).toBe(200);
  });

  test('create-group ignores unknown users and users who blocked the creator', async () => {
    const creator = await User.create({ username: 'grp_creator', email: 'grp_creator@test.com' });
    const friendly = await User.create({ username: 'grp_friend', email: 'grp_friend@test.com' });
    const blocker = await User.create({
      username: 'grp_blocker',
      email: 'grp_blocker@test.com',
      privacySettings: { blockedUsers: [creator._id] },
    });
    const ghostId = '64b64b64b64b64b64b64b64b';

    const res = await call('POST', '/api/rooms/create-group', token(creator), {
      name: 'safe-group',
      participantIds: [friendly._id.toString(), blocker._id.toString(), ghostId],
    });
    expect(res.status).toBe(201);
    const memberIds = res.body.room.members.map((m: any) => m.user).sort();
    expect(memberIds).toEqual([creator._id.toString(), friendly._id.toString()].sort());
  });
});
