import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import { Message } from '../src/features/messages/message.model';
import { Notification } from '../src/features/notifications/notification.model';
import messagesRoutes from '../src/features/messages/messages.routes';
import { parseMentions } from '../src/features/messages/mentions';
import { JWT_SECRET } from '../src/shared/utils/constants';

let server: http.Server;
let port: number;

function makeToken(user: any) {
  return jwt.sign({ sub: user._id.toString(), username: user.username }, JWT_SECRET, { expiresIn: '15m' });
}

function post(path: string, token: string, body: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Content-Length': Buffer.byteLength(data),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode || 500, body: JSON.parse(raw) }));
      },
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

beforeAll(async () => {
  await setupMongo();
  const app = express();
  app.use(express.json());
  app.use('/api/rooms', messagesRoutes);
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

describe('mention parsing', () => {
  test('supports hyphenated usernames and de-duplicates case-insensitively', () => {
    expect(parseMentions('hi @Alice-Smith and @alice-smith, also @bob_1!')).toEqual(['alice-smith', 'bob_1']);
  });
});

describe('mention resolution', () => {
  test('matches mixed-case usernames but only notifies room members', async () => {
    const sender = await User.create({ username: 'mention_sender', email: 'ms@test.com' });
    const member = await User.create({ username: 'MixedCaseMember', email: 'mm@test.com' });
    const outsider = await User.create({ username: 'OutsiderUser', email: 'ou@test.com' });
    const room = await Room.create({
      name: 'mention-room',
      createdBy: sender._id,
      type: 'public',
      members: [
        { user: sender._id, role: 'owner' },
        { user: member._id, role: 'member' },
      ],
    });

    const res = await post(`/api/rooms/${room._id}/messages`, makeToken(sender), {
      text: 'hello @mixedcasemember and @outsideruser',
    });
    expect(res.status).toBe(201);

    const msg = await Message.findById(res.body.message.id);
    const mentioned = (msg!.mentions || []).map((id: any) => id.toString());
    expect(mentioned).toEqual([member._id.toString()]);

    // Give the fire-and-forget notification a moment to land.
    await new Promise((r) => setTimeout(r, 200));
    expect(await Notification.countDocuments({ user: outsider._id, type: 'mention' })).toBe(0);
    expect(await Notification.countDocuments({ user: member._id, type: 'mention' })).toBe(1);
  });
});

describe('notifications in private rooms', () => {
  test('never store ciphertext in the notification, public rooms keep the snippet', async () => {
    const sender = await User.create({ username: 'np_sender', email: 'nps@test.com' });
    const member = await User.create({ username: 'np_member', email: 'npm@test.com' });
    const members = [
      { user: sender._id, role: 'owner' },
      { user: member._id, role: 'member' },
    ];
    const priv = await Room.create({ name: 'np-private', createdBy: sender._id, type: 'private', members });
    const pub = await Room.create({ name: 'np-public', createdBy: sender._id, type: 'public', members });

    const cipher = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4v';
    expect((await post(`/api/rooms/${priv._id}/messages`, makeToken(sender), { text: cipher })).status).toBe(201);
    expect((await post(`/api/rooms/${pub._id}/messages`, makeToken(sender), { text: 'plain hello' })).status).toBe(201);
    await new Promise((r) => setTimeout(r, 200));

    const privNote = await Notification.findOne({ user: member._id, roomId: priv._id.toString() });
    expect(privNote!.message).toBe('Encrypted message');
    expect(privNote!.message).not.toContain(cipher.slice(0, 10));
    const pubNote = await Notification.findOne({ user: member._id, roomId: pub._id.toString() });
    expect(pubNote!.message).toBe('plain hello');
  });
});

describe('mentions and search in encrypted rooms', () => {
  async function setup() {
    const sender = await User.create({ username: `enc_s_${Date.now()}`, email: `encs${Date.now()}@test.com` });
    const member = await User.create({ username: `enc_m_${Date.now()}`, email: `encm${Date.now()}@test.com` });
    const outsider = await User.create({ username: `enc_o_${Date.now()}`, email: `enco${Date.now()}@test.com` });
    const room = await Room.create({
      name: `enc-room-${Date.now()}`,
      createdBy: sender._id,
      type: 'private',
      members: [
        { user: sender._id, role: 'owner' },
        { user: member._id, role: 'member' },
      ],
    });
    return { sender, member, outsider, room };
  }

  test('mentions come from the ids the client lists, limited to other members', async () => {
    const { sender, member, outsider, room } = await setup();
    const cipher = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4v';
    const res = await post(`/api/rooms/${room._id}/messages`, makeToken(sender), {
      text: cipher,
      mentions: [member._id.toString(), outsider._id.toString(), sender._id.toString(), 'not-an-id', member._id.toString()],
    });
    expect(res.status).toBe(201);
    const msg = await Message.findById(res.body.message.id);
    expect((msg!.mentions || []).map((id: any) => id.toString())).toEqual([member._id.toString()]);

    await new Promise((r) => setTimeout(r, 200));
    expect(await Notification.countDocuments({ user: member._id, type: 'mention', roomId: room._id.toString() })).toBe(1);
    expect(await Notification.countDocuments({ user: outsider._id, type: 'mention' })).toBe(0);
  });

  test('a client-supplied mention list is ignored in rooms that are not encrypted', async () => {
    const { sender, member, room } = await setup();
    const pub = await Room.create({
      name: `enc-pub-${Date.now()}`,
      createdBy: sender._id,
      type: 'public',
      members: room.members,
    });
    const res = await post(`/api/rooms/${pub._id}/messages`, makeToken(sender), {
      text: 'no names here',
      mentions: [member._id.toString()],
    });
    const msg = await Message.findById(res.body.message.id);
    expect(msg!.mentions || []).toHaveLength(0);
  });

  test('server-side search tells the client to search locally instead of matching ciphertext', async () => {
    const { sender, room } = await setup();
    const get = (path: string, token: string): Promise<{ status: number; body: any }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path, method: 'GET', headers: { Authorization: `Bearer ${token}` } },
          (res) => {
            let raw = '';
            res.on('data', (c) => (raw += c));
            res.on('end', () => resolve({ status: res.statusCode || 500, body: JSON.parse(raw) }));
          },
        );
        req.on('error', reject);
        req.end();
      });
    await post(`/api/rooms/${room._id}/messages`, makeToken(sender), { text: 'c2VjcmV0LXdvcmQtaGVyZQ==' });
    const res = await get(`/api/rooms/${room._id}/messages/search?q=secret`, makeToken(sender));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ messages: [], encrypted: true });
  });
});

describe('sealed extras over the REST send path', () => {
  test('an encrypted room stores extras, refuses readable captions and locations, and allows long ciphertext', async () => {
    const sender = await User.create({ username: `ex_s_${Date.now()}`, email: `exs${Date.now()}@test.com` });
    const priv = await Room.create({
      name: `ex-priv-${Date.now()}`,
      createdBy: sender._id,
      type: 'private',
      members: [{ user: sender._id, role: 'owner' }],
    });
    const pub = await Room.create({
      name: `ex-pub-${Date.now()}`,
      createdBy: sender._id,
      type: 'public',
      members: [{ user: sender._id, role: 'owner' }],
    });
    const t = makeToken(sender);

    const ok = await post(`/api/rooms/${priv._id}/messages`, t, { text: 'Y2lwaGVy'.repeat(900), extras: 'c2VhbGVk' });
    expect(ok.status).toBe(201);
    expect(ok.body.message.extras).toBe('c2VhbGVk');
    expect((await Message.findById(ok.body.message.id))!.extras).toBe('c2VhbGVk');

    expect((await post(`/api/rooms/${priv._id}/messages`, t, { text: 'Y2lw', caption: 'beach' })).status).toBe(400);
    expect((await post(`/api/rooms/${priv._id}/messages`, t, { text: 'Y2lw', location: { latitude: 1, longitude: 2 } })).status).toBe(400);

    expect((await post(`/api/rooms/${pub._id}/messages`, t, { text: 'hi', extras: 'c2VhbGVk' })).status).toBe(400);
    expect((await post(`/api/rooms/${pub._id}/messages`, t, { text: 'a'.repeat(4001) })).status).toBe(400);
    const plain = await post(`/api/rooms/${pub._id}/messages`, t, { text: 'hi', caption: 'visible' });
    expect(plain.status).toBe(201);
    expect(plain.body.message.extras).toBe('');
  });
});
