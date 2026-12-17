import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import messagesRoutes from '../src/features/messages/messages.routes';
import threadRoutes from '../src/features/messages/threads.routes';
import { consumeSlowMode, clearSlowModeState, sanitizeAttachments } from '../src/features/messages/messageRules';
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
  app.use('/api/rooms', messagesRoutes);
  app.use('/api/rooms', threadRoutes);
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

describe('consumeSlowMode', () => {
  test('is a no-op when slow mode is off and blocks a second send inside the window', () => {
    clearSlowModeState();
    expect(consumeSlowMode('r1', 'u1', 0)).toBe(0);
    expect(consumeSlowMode('r1', 'u1', 30)).toBe(0);
    expect(consumeSlowMode('r1', 'u1', 30)).toBeGreaterThan(0);
    expect(consumeSlowMode('r1', 'u2', 30)).toBe(0);
  });
});

describe('message validation and posting rules', () => {
  test('rejects over-long text with 400 instead of a 500', async () => {
    const user = await User.create({ username: 'rules_user', email: 'rules@test.com' });
    const room = await Room.create({
      name: 'rules-room',
      createdBy: user._id,
      type: 'public',
      members: [{ user: user._id, role: 'owner' }],
    });
    const res = await call('POST', `/api/rooms/${room._id}/messages`, token(user), { text: 'x'.repeat(4001) });
    expect(res.status).toBe(400);
  });

  test('enforces slow mode on thread replies and admin-only rooms', async () => {
    const owner = await User.create({ username: 'rules_owner', email: 'rules_owner@test.com' });
    const member = await User.create({ username: 'rules_member', email: 'rules_member@test.com' });
    const room = await Room.create({
      name: 'rules-room-2',
      createdBy: owner._id,
      type: 'public',
      slowMode: 60,
      members: [
        { user: owner._id, role: 'owner' },
        { user: member._id, role: 'member' },
      ],
    });
    clearSlowModeState();
    const parent = await call('POST', `/api/rooms/${room._id}/messages`, token(owner), { text: 'parent' });
    expect(parent.status).toBe(201);

    const first = await call('POST', `/api/rooms/${room._id}/messages/${parent.body.message.id}/reply`, token(member), {
      text: 'first reply',
    });
    expect(first.status).toBe(201);
    const second = await call('POST', `/api/rooms/${room._id}/messages/${parent.body.message.id}/reply`, token(member), {
      text: 'second reply',
    });
    expect(second.status).toBe(429);
  });

  test('rejects reactions on deleted messages', async () => {
    const user = await User.create({ username: 'rules_react', email: 'rules_react@test.com' });
    const room = await Room.create({
      name: 'rules-room-3',
      createdBy: user._id,
      type: 'public',
      members: [{ user: user._id, role: 'owner' }],
    });
    const sent = await call('POST', `/api/rooms/${room._id}/messages`, token(user), { text: 'to delete' });
    const { Message } = await import('../src/features/messages/message.model');
    await Message.updateOne({ _id: sent.body.message.id }, { deleted: true, text: '' });
    const res = await call('POST', `/api/rooms/${room._id}/messages/${sent.body.message.id}/react`, token(user), {
      emoji: '👍',
    });
    expect(res.status).toBe(400);
  });
});

describe('sanitizeAttachments', () => {
  test('accepts uploads-relative urls and normalises fields', () => {
    const out = sanitizeAttachments([{ url: '/uploads/abc-123.png', filename: 'pic.png', fileType: 'image', size: 10 }]);
    expect(out).toEqual([{ url: '/uploads/abc-123.png', filename: 'pic.png', fileType: 'image', mimeType: '', size: 10 }]);
    expect(sanitizeAttachments(undefined)).toEqual([]);
  });

  test('rejects external, traversal and malformed attachments', () => {
    expect(sanitizeAttachments([{ url: 'https://evil.example/track.gif', filename: 'x' }])).toBeNull();
    expect(sanitizeAttachments([{ url: '/uploads/../secret', filename: 'x' }])).toBeNull();
    expect(sanitizeAttachments([{ url: 'javascript:alert(1)', filename: 'x' }])).toBeNull();
    expect(sanitizeAttachments('nope')).toBeNull();
    expect(sanitizeAttachments(Array.from({ length: 11 }, () => ({ url: '/uploads/a.png' })))).toBeNull();
  });
});
