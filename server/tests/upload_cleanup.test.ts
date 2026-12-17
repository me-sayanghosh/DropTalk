import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import { Message } from '../src/features/messages/message.model';
import {
  UPLOADS_DIR,
  attachmentUrls,
  deleteUnreferencedUploads,
  sweepExpiredMessages,
} from '../src/features/upload/uploadCleanup';

let user: any;
let room: any;
const created: string[] = [];

function makeFile(name: string) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOADS_DIR, name), 'x');
  created.push(name);
  return `/uploads/${name}`;
}
const exists = (url: string) => fs.existsSync(path.join(UPLOADS_DIR, url.replace('/uploads/', '')));
const att = (url: string) => ({ url, filename: 'f', fileType: 'document' as const });

beforeAll(async () => {
  await setupMongo();
  user = await User.create({ username: 'cleanup_user', email: 'cleanup@example.com', passwordHash: 'x' });
  room = await Room.create({ name: 'cleanup-room', createdBy: user._id, type: 'private', members: [{ user: user._id, role: 'owner' }] });
});

afterAll(async () => {
  for (const f of created) fs.rmSync(path.join(UPLOADS_DIR, f), { force: true });
  await teardownMongo();
});

beforeEach(async () => {
  await Message.deleteMany({});
});

describe('upload cleanup', () => {
  test('attachmentUrls only returns files from our uploads folder', () => {
    expect(attachmentUrls([{ url: '/uploads/a.png' }, { url: 'https://evil.example/x.png' }, { url: '/uploads/../etc' }, {}])).toEqual(['/uploads/a.png']);
  });

  test('deletes an orphaned file but keeps one that another message still uses', async () => {
    const shared = makeFile('cleanup-shared.png');
    const orphan = makeFile('cleanup-orphan.png');
    await Message.create({ room: room._id, sender: user._id, text: '', attachments: [att(shared)] });

    expect(await deleteUnreferencedUploads([shared, orphan])).toBe(1);
    expect(exists(shared)).toBe(true);
    expect(exists(orphan)).toBe(false);
  });

  test('never touches paths outside the uploads folder', async () => {
    expect(await deleteUnreferencedUploads(['/uploads/../package.json', '/etc/passwd', 'uploads/x'])).toBe(0);
    expect(fs.existsSync(path.join(process.cwd(), 'package.json'))).toBe(true);
  });

  test('a missing file is not an error', async () => {
    expect(await deleteUnreferencedUploads(['/uploads/cleanup-never-existed.png'])).toBe(0);
  });

  test('the sweeper removes expired messages and their files, and leaves live ones alone', async () => {
    const expiredFile = makeFile('cleanup-expired.enc');
    const liveFile = makeFile('cleanup-live.enc');
    const forwardedFile = makeFile('cleanup-forwarded.enc');
    const past = new Date(Date.now() - 1000);
    const future = new Date(Date.now() + 3600_000);

    await Message.create({ room: room._id, sender: user._id, text: 'old', attachments: [att(expiredFile), att(forwardedFile)], expiresAt: past });
    await Message.create({ room: room._id, sender: user._id, text: 'live', attachments: [att(liveFile)], expiresAt: future });
    // A forwarded copy that has not expired still points at one of the expired message's files
    await Message.create({ room: room._id, sender: user._id, text: 'fwd', attachments: [att(forwardedFile)] });

    expect(await sweepExpiredMessages()).toBe(1);
    expect(await Message.countDocuments({ text: 'old' })).toBe(0);
    expect(exists(expiredFile)).toBe(false);
    expect(exists(liveFile)).toBe(true);
    expect(exists(forwardedFile)).toBe(true);
    expect(await Message.countDocuments({ text: 'live' })).toBe(1);
  });

  test('messages with a timer get a TTL backstop an hour after they expire', async () => {
    const expiresAt = new Date(Date.now() + 1000);
    const msg = await Message.create({ room: room._id, sender: user._id, text: 'timer', expiresAt });
    expect(msg.deleteAfter!.getTime() - expiresAt.getTime()).toBe(3600_000);
    const plain = await Message.create({ room: room._id, sender: user._id, text: 'no timer' });
    expect(plain.deleteAfter).toBeNull();
  });
});
