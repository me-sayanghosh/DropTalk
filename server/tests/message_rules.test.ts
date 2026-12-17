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
import {
  MAX_ENCRYPTED_MESSAGE_LENGTH,
  MAX_EXTRAS_LENGTH,
  MAX_MESSAGE_LENGTH,
  consumeSlowMode,
  clearSlowModeState,
  extrasToStore,
  messageLengthError,
  parseReaction,
  reactionKey,
  reactionNotificationTitle,
  sanitizeAttachments,
  sealedContentError,
} from '../src/features/messages/messageRules';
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

describe('encrypted attachments', () => {
  test('sanitizeAttachments hides the real file details of encrypted files', () => {
    const out = sanitizeAttachments([
      { url: '/uploads/abc.enc', filename: 'tax-return.pdf', fileType: 'document', mimeType: 'application/pdf', size: 99, encrypted: true, meta: 'ZW5j' },
    ]);
    expect(out).toEqual([
      { url: '/uploads/abc.enc', filename: 'encrypted', fileType: 'document', mimeType: 'application/octet-stream', size: 0, encrypted: true, meta: 'ZW5j' },
    ]);
    // An encrypted file without its metadata is unusable and rejected
    expect(sanitizeAttachments([{ url: '/uploads/abc.enc', encrypted: true }])).toBeNull();
    expect(sanitizeAttachments([{ url: '/uploads/abc.enc', encrypted: true, meta: 'x'.repeat(5000) }])).toBeNull();
  });

  test('private rooms only accept encrypted files, other rooms only plain ones', async () => {
    const sender = await User.create({ username: 'enc_sender', email: 'enc_s@test.com' });
    const members = [{ user: sender._id, role: 'owner' }];
    const priv = await Room.create({ name: 'enc-private', createdBy: sender._id, type: 'private', members });
    const pub = await Room.create({ name: 'enc-public', createdBy: sender._id, type: 'public', members });
    const plain = { url: '/uploads/pic.png', filename: 'pic.png', fileType: 'image' };
    const encrypted = { url: '/uploads/abc.enc', encrypted: true, meta: 'ZW5j', size: 12 };

    const post = (roomId: any, attachments: any[]) =>
      call('POST', `/api/rooms/${roomId}/messages`, token(sender), { text: '', attachments });

    const plainInPrivate = await post(priv._id, [plain]);
    expect(plainInPrivate.status).toBe(400);
    expect(plainInPrivate.body.error).toMatch(/must be encrypted/);

    const encryptedInPublic = await post(pub._id, [encrypted]);
    expect(encryptedInPublic.status).toBe(400);

    const ok = await post(priv._id, [encrypted]);
    expect(ok.status).toBe(201);
    expect(ok.body.message.attachments[0]).toMatchObject({ encrypted: true, meta: 'ZW5j', filename: 'encrypted' });

    expect((await post(pub._id, [plain])).status).toBe(201);
  });
});

describe('sealed content in encrypted rooms', () => {
  const privateRoom = { type: 'private' };
  const dmRoom = { type: 'private', isDM: true, dmEncrypted: true };
  const legacyDm = { type: 'private', isDM: true, dmEncrypted: false };
  const publicRoom = { type: 'public' };

  test('captions, locations and voice details must be encrypted where the server cannot read them', () => {
    expect(sealedContentError(privateRoom, { caption: 'beach trip' })).toMatch(/encrypted/);
    expect(sealedContentError(privateRoom, { location: { latitude: 1, longitude: 2 } })).toMatch(/encrypted/);
    expect(sealedContentError(privateRoom, { voiceWaveform: [1, 2, 3] })).toMatch(/encrypted/);
    expect(sealedContentError(privateRoom, { voiceDuration: 12 })).toMatch(/encrypted/);
    expect(sealedContentError(dmRoom, { caption: 'x' })).toMatch(/encrypted/);
    expect(sealedContentError(privateRoom, { forwardedFrom: { senderUsername: 'a' } })).toMatch(/forwarding/);
  });

  test('empty readable fields plus an extras blob are fine', () => {
    expect(
      sealedContentError(privateRoom, { caption: '', location: null, voiceWaveform: [], voiceDuration: 0, extras: 'abc' }),
    ).toBeNull();
    expect(sealedContentError(privateRoom, { extras: 'x'.repeat(MAX_EXTRAS_LENGTH + 1) })).toBe('invalid extras');
    expect(sealedContentError(privateRoom, { extras: { a: 1 } })).toBe('invalid extras');
  });

  test('plaintext rooms and legacy DMs keep readable fields and refuse extras', () => {
    expect(sealedContentError(publicRoom, { caption: 'x', location: { latitude: 1 } })).toBeNull();
    expect(sealedContentError(legacyDm, { caption: 'x' })).toBeNull();
    expect(sealedContentError(publicRoom, { extras: 'abc' })).toMatch(/only allowed/);
    expect(extrasToStore(publicRoom, 'abc')).toBe('');
    expect(extrasToStore(privateRoom, 'abc')).toBe('abc');
  });

  test('ciphertext gets a larger cap than typed text', () => {
    const long = 'a'.repeat(MAX_MESSAGE_LENGTH + 1);
    expect(messageLengthError(publicRoom, long)).toMatch(/characters or fewer/);
    expect(messageLengthError(privateRoom, long)).toBeNull();
    expect(messageLengthError(privateRoom, 'a'.repeat(MAX_ENCRYPTED_MESSAGE_LENGTH + 1))).toBe('message is too long');
  });
});

describe('sealed reactions', () => {
  const tagA = 'A'.repeat(22);
  const tagB = 'B'.repeat(22);
  const sealedA1 = `rx1.${tagA}.${'Zm9v'.repeat(8)}`;
  const sealedA2 = `rx1.${tagA}.${'YmFy'.repeat(8)}`;
  const sealedB = `rx1.${tagB}.${'Zm9v'.repeat(8)}`;
  const privateRoom = { type: 'private', isDM: false };
  const publicRoom = { type: 'public' };

  test('encrypted rooms accept only sealed reactions and key them by tag', () => {
    expect(parseReaction(privateRoom, '👍').ok).toBe(false);
    const parsed = parseReaction(privateRoom, sealedA1);
    expect(parsed.ok).toBe(true);
    expect(parsed.key).toBe(tagA);
    expect(reactionKey(sealedA1)).toBe(reactionKey(sealedA2));
    expect(reactionKey(sealedA1)).not.toBe(reactionKey(sealedB));
    expect(parseReaction(privateRoom, `rx1.short.${'Zm9v'.repeat(8)}`).ok).toBe(false);
  });

  test('plaintext rooms keep plain emoji and cannot smuggle the sealed format', () => {
    expect(parseReaction(publicRoom, '👍')).toMatchObject({ ok: true, key: '👍' });
    expect(parseReaction(publicRoom, sealedA1).ok).toBe(false);
    expect(parseReaction(publicRoom, 'x'.repeat(33)).ok).toBe(false);
    expect(reactionKey('👍')).toBe('👍');
  });

  test('notifications never name the emoji in encrypted rooms', () => {
    expect(reactionNotificationTitle(privateRoom, 'sam', sealedA1)).toBe('@sam reacted to your message');
    expect(reactionNotificationTitle(publicRoom, 'sam', '👍')).toBe('@sam reacted with 👍');
  });

  test('toggling over REST groups by tag and stores only sealed values', async () => {
    const a = await User.create({ username: 'seal_rx_a', email: 'seal_rx_a@test.com' });
    const b = await User.create({ username: 'seal_rx_b', email: 'seal_rx_b@test.com' });
    const room = await Room.create({
      name: 'seal-rx-room',
      createdBy: a._id,
      type: 'private',
      members: [{ user: a._id, role: 'owner' }, { user: b._id, role: 'member' }],
    });
    const sent = await call('POST', `/api/rooms/${room._id}/messages`, token(a), { text: 'Zm9vYmFy' });
    expect(sent.status).toBe(201);
    const url = `/api/rooms/${room._id}/messages/${sent.body.message.id}/react`;

    expect((await call('POST', url, token(b), { emoji: '👍' })).status).toBe(400);

    const first = await call('POST', url, token(a), { emoji: sealedA1 });
    expect(first.status).toBe(200);
    // A different ciphertext of the same emoji (same tag) joins the existing reaction.
    const second = await call('POST', url, token(b), { emoji: sealedA2 });
    expect(second.body.reactions).toHaveLength(1);
    expect(second.body.reactions[0].users).toHaveLength(2);
    const other = await call('POST', url, token(b), { emoji: sealedB });
    expect(other.body.reactions).toHaveLength(2);

    // Same tag again removes that user's reaction.
    const removed = await call('POST', url, token(b), { emoji: sealedA2 });
    expect(removed.body.reactions.find((r: any) => reactionKey(r.emoji) === tagA).users).toHaveLength(1);
  });
});
