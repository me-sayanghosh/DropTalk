import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import { Message } from '../src/features/messages/message.model';
import dmRoutes from '../src/features/dm/dm.routes';
import { JWT_SECRET } from '../src/shared/utils/constants';

let app: express.Express;
let server: http.Server;
let port: number;
let alice: any;
let bob: any;

function makeToken(user: any) {
  return jwt.sign({ sub: user._id.toString(), username: user.username }, JWT_SECRET, { expiresIn: '15m' });
}

function request(method: string, path: string, token?: string, body?: any): Promise<{ status: number; body: any }> {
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
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = raw;
          }
          resolve({ status: res.statusCode || 500, body: parsed });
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
  app.use('/api/dm', dmRoutes);

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server.address() as any).port;
      resolve();
    });
  });

  alice = await User.create({ username: 'dm_alice', email: 'alice@test.com' });
  bob = await User.create({ username: 'dm_bob', email: 'bob@test.com' });
});

afterAll(async () => {
  server?.close();
  await teardownMongo();
});

beforeEach(async () => {
  await Room.deleteMany({});
  await Message.deleteMany({});
});

describe('Direct Messages API', () => {
  test('POST /api/dm/send creates pending DM conversation and message', async () => {
    const aliceToken = makeToken(alice);
    const res = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'Hey Bob, how are you?',
    });

    expect(res.status).toBe(201);
    expect(res.body.room.isDM).toBe(true);
    expect(res.body.room.dmStatus).toBe('pending');
    expect(res.body.message.text).toBe('Hey Bob, how are you?');

    // Bob views conversations
    const bobToken = makeToken(bob);
    const convRes = await request('GET', '/api/dm/conversations', bobToken);
    expect(convRes.status).toBe(200);
    expect(convRes.body.conversations.length).toBe(1);
    expect(convRes.body.conversations[0].partner.username).toBe('dm_alice');
  });

  test('POST /api/dm/send succeeds with attachment only (no text provided)', async () => {
    const aliceToken = makeToken(alice);
    const res = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      attachments: [{ url: '/uploads/sample.pdf', filename: 'sample.pdf', fileType: 'document' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.room.isDM).toBe(true);
    expect(res.body.message.attachments.length).toBe(1);
    expect(res.body.message.attachments[0].filename).toBe('sample.pdf');
  });

  test('POST /api/dm/:roomId/accept updates dmStatus to accepted', async () => {
    const aliceToken = makeToken(alice);
    const bobToken = makeToken(bob);

    const sendRes = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'Let us connect!',
    });
    const roomId = sendRes.body.room.id;

    // Bob accepts the DM
    const acceptRes = await request('POST', `/api/dm/${roomId}/accept`, bobToken);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.room.dmStatus).toBe('accepted');

    const updatedRoom = await Room.findById(roomId);
    expect(updatedRoom?.dmStatus).toBe('accepted');
  });

  test('GET /api/dm/:roomId/messages supports pagination with before', async () => {
    const aliceToken = makeToken(alice);
    const bobToken = makeToken(bob);

    const sendRes = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'Msg 1',
    });
    const roomId = sendRes.body.room.id;

    // Accept DM so subsequent messages are allowed
    await request('POST', `/api/dm/${roomId}/accept`, bobToken);

    await request('POST', `/api/dm/${roomId}/messages`, aliceToken, {
      text: 'Msg 2',
    });

    const msgListRes = await request('GET', `/api/dm/${roomId}/messages?limit=1`, aliceToken);
    expect(msgListRes.status).toBe(200);
    expect(msgListRes.body.messages.length).toBe(1);
    expect(msgListRes.body.messages[0].text).toBe('Msg 2');

    // Before pagination
    const beforeRes = await request(
      'GET',
      `/api/dm/${roomId}/messages?limit=1&before=${msgListRes.body.messages[0].id}`,
      aliceToken
    );
    expect(beforeRes.status).toBe(200);
    expect(beforeRes.body.messages.length).toBe(1);
    expect(beforeRes.body.messages[0].text).toBe('Msg 1');
  });

  test('DELETE /api/dm/:roomId removes conversation and messages', async () => {
    const aliceToken = makeToken(alice);
    const sendRes = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'To be removed',
    });
    const roomId = sendRes.body.room.id;

    const delRes = await request('DELETE', `/api/dm/${roomId}`, aliceToken);
    expect(delRes.status).toBe(200);
    expect(delRes.body.ok).toBe(true);

    const roomAfter = await Room.findById(roomId);
    expect(roomAfter).toBeNull();

    const messagesAfter = await Message.countDocuments({ room: roomId });
    expect(messagesAfter).toBe(0);
  });
});

describe('End-to-end encrypted DMs', () => {
  const enc = { selfKey: 'self-envelope', partnerKey: 'partner-envelope' };
  const encryptedFile = { url: '/uploads/x.enc', filename: 'encrypted', fileType: 'document', encrypted: true, meta: 'meta' };

  test('a new encrypted DM stores both key envelopes and never exposes the text in lists or notifications', async () => {
    const aliceToken = makeToken(alice);
    const bobToken = makeToken(bob);
    const res = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'Y2lwaGVydGV4dA==',
      encryption: enc,
    });
    expect(res.status).toBe(201);
    expect(res.body.room.dmEncrypted).toBe(true);

    const room: any = await Room.findById(res.body.room.id);
    expect(room.dmEncrypted).toBe(true);
    const byUser = Object.fromEntries(room.encryptedKeys.map((k: any) => [k.user.toString(), k.key]));
    expect(byUser[alice._id.toString()]).toBe('self-envelope');
    expect(byUser[bob._id.toString()]).toBe('partner-envelope');

    const convos = await request('GET', '/api/dm/conversations', bobToken);
    expect(convos.body.conversations[0].lastMessage.text).toBe('Encrypted message');
    expect(JSON.stringify(convos.body)).not.toContain('envelope');

    const { Notification } = await import('../src/features/notifications/notification.model');
    await new Promise((r) => setTimeout(r, 100));
    // the earlier plaintext tests also notified bob; look at the notification for this room

    const notif: any = await Notification.findOne({ user: bob._id, roomId: res.body.room.id });
    expect(notif?.message).toBe('Encrypted message');
  });

  test('rejects malformed or oversized key envelopes', async () => {
    const aliceToken = makeToken(alice);
    const bad = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'x',
      encryption: { selfKey: 'a', partnerKey: 'b'.repeat(5000) },
    });
    expect(bad.status).toBe(400);
    const missing = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'x',
      encryption: { selfKey: 'a' },
    });
    expect(missing.status).toBe(400);
    expect(await Room.countDocuments({ isDM: true })).toBe(0);
  });

  test('an existing encrypted conversation cannot be re-keyed or sent plaintext through /send', async () => {
    const aliceToken = makeToken(alice);
    await request('POST', '/api/dm/send', aliceToken, { toUserId: bob._id.toString(), text: 'Y2lw', encryption: enc });
    const again = await request('POST', '/api/dm/send', aliceToken, { toUserId: bob._id.toString(), text: 'Y2lw', encryption: { selfKey: 'x', partnerKey: 'y' } });
    expect(again.status).toBe(409);
    const plain = await request('POST', '/api/dm/send', aliceToken, { toUserId: bob._id.toString(), text: 'plaintext into encrypted' });
    expect(plain.status).toBe(409);
    const room: any = await Room.findOne({ isDM: true });
    expect(room.encryptedKeys.map((k: any) => k.key).sort()).toEqual(['partner-envelope', 'self-envelope']);
  });

  test('refuses to mix encrypted and plaintext in an existing conversation', async () => {
    const aliceToken = makeToken(alice);
    await request('POST', '/api/dm/send', aliceToken, { toUserId: bob._id.toString(), text: 'plain hello' });
    const res = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'Y2lwaGVy',
      encryption: enc,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('dm_exists');
  });

  test('encrypted DMs require encrypted files, plaintext DMs reject them', async () => {
    const aliceToken = makeToken(alice);
    const encRoom = await request('POST', '/api/dm/send', aliceToken, {
      toUserId: bob._id.toString(),
      text: 'Y2lwaGVy',
      encryption: enc,
    });
    const plainFile = { url: '/uploads/x.png', filename: 'x.png', fileType: 'image' };
    await request('POST', `/api/dm/${encRoom.body.room.id}/accept`, makeToken(bob));
    const bad = await request('POST', `/api/dm/${encRoom.body.room.id}/messages`, aliceToken, {
      text: 'Y2lwaGVy',
      attachments: [plainFile],
    });
    expect(bad.status).toBe(400);
    const ok = await request('POST', `/api/dm/${encRoom.body.room.id}/messages`, aliceToken, {
      text: 'Y2lwaGVy',
      attachments: [encryptedFile],
    });
    expect(ok.status).toBe(201);

    await Room.deleteMany({});
    const plainRoom = await request('POST', '/api/dm/send', aliceToken, { toUserId: bob._id.toString(), text: 'hello' });
    await request('POST', `/api/dm/${plainRoom.body.room.id}/accept`, makeToken(bob));
    const rejected = await request('POST', `/api/dm/${plainRoom.body.room.id}/messages`, aliceToken, {
      text: 'x',
      attachments: [encryptedFile],
    });
    expect(rejected.status).toBe(400);
    const accepted = await request('POST', `/api/dm/${plainRoom.body.room.id}/messages`, aliceToken, {
      text: 'see file',
      attachments: [plainFile],
    });
    expect(accepted.status).toBe(201);
  });

  test('legacy plaintext DMs keep readable previews', async () => {
    const aliceToken = makeToken(alice);
    const bobToken = makeToken(bob);
    await request('POST', '/api/dm/send', aliceToken, { toUserId: bob._id.toString(), text: 'plain hello' });
    const convos = await request('GET', '/api/dm/conversations', bobToken);
    expect(convos.body.conversations[0].lastMessage.text).toBe('plain hello');
    expect(convos.body.conversations[0].dmEncrypted).toBe(false);
  });
});

describe('Upgrading an older DM to end-to-end encryption', () => {
  const enc = { selfKey: 'self-envelope', partnerKey: 'partner-envelope' };

  async function plainDm() {
    const first = await request('POST', '/api/dm/send', makeToken(alice), { toUserId: bob._id.toString(), text: 'old plain message' });
    await request('POST', `/api/dm/${first.body.room.id}/accept`, makeToken(bob));
    return first.body.room.id as string;
  }

  test('either person can switch it on; it stores both keys and keeps old messages untouched', async () => {
    const roomId = await plainDm();
    const res = await request('POST', `/api/dm/${roomId}/encrypt`, makeToken(bob), { encryption: enc });
    expect(res.status).toBe(200);
    expect(res.body.room.dmEncrypted).toBe(true);
    expect(res.body.room.dmEncryptedAt).toBeTruthy();

    const room: any = await Room.findById(roomId);
    const byUser = Object.fromEntries(room.encryptedKeys.map((k: any) => [k.user.toString(), k.key]));
    expect(byUser[bob._id.toString()]).toBe('self-envelope');
    expect(byUser[alice._id.toString()]).toBe('partner-envelope');
    expect((await Message.findOne({ room: roomId }))?.text).toBe('old plain message');
  });

  test('afterwards the room is encrypted: previews are hidden and plain files are refused', async () => {
    const roomId = await plainDm();
    await request('POST', `/api/dm/${roomId}/encrypt`, makeToken(alice), { encryption: enc });
    const convos = await request('GET', '/api/dm/conversations', makeToken(bob));
    expect(convos.body.conversations[0].lastMessage.text).toBe('Encrypted message');
    const plainFile = await request('POST', `/api/dm/${roomId}/messages`, makeToken(alice), {
      text: 'x',
      attachments: [{ url: '/uploads/a.png', filename: 'a.png', fileType: 'image' }],
    });
    expect(plainFile.status).toBe(400);
  });

  test('it cannot be done twice, undone, or by someone outside the chat, and needs valid keys', async () => {
    const roomId = await plainDm();
    const { User } = await import('../src/features/auth/user.model');
    const outsider = await User.create({ username: 'outsider_dm', email: 'outsider_dm@test.com' });
    expect((await request('POST', `/api/dm/${roomId}/encrypt`, makeToken(outsider), { encryption: enc })).status).toBe(404);
    expect((await request('POST', `/api/dm/${roomId}/encrypt`, makeToken(alice), { encryption: { selfKey: 'a' } })).status).toBe(400);
    expect((await request('POST', `/api/dm/${roomId}/encrypt`, makeToken(alice), { encryption: { selfKey: 'a', partnerKey: 'b'.repeat(5000) } })).status).toBe(400);
    expect((await request('POST', `/api/dm/${roomId}/encrypt`, makeToken(alice), { encryption: enc })).status).toBe(200);
    const again = await request('POST', `/api/dm/${roomId}/encrypt`, makeToken(bob), { encryption: { selfKey: 'x', partnerKey: 'y' } });
    expect(again.status).toBe(409);
    const room: any = await Room.findById(roomId);
    expect(room.encryptedKeys.map((k: any) => k.key).sort()).toEqual(['partner-envelope', 'self-envelope']);
  });
});
