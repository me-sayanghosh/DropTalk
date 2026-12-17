import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import keyBackupRoutes from '../src/features/keys/keyBackup.routes';
import { JWT_SECRET } from '../src/shared/utils/constants';

let server: http.Server;
let port: number;
let alice: any;
let bob: any;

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

const validBackup = {
  version: 1,
  salt: 'c2FsdHNhbHRzYWx0c2FsdA==',
  iterations: 600000,
  data: 'A'.repeat(200),
  fingerprint: 'a'.repeat(64),
};

beforeAll(async () => {
  await setupMongo();
  const app = express();
  app.use(express.json());
  app.use('/api/key-backup', keyBackupRoutes);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server.address() as any).port;
      resolve();
    });
  });
  alice = await User.create({ username: 'kb_alice', email: 'kb_alice@example.com', passwordHash: 'x' });
  bob = await User.create({ username: 'kb_bob', email: 'kb_bob@example.com', passwordHash: 'x' });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownMongo();
});

describe('key backup', () => {
  test('starts empty, stores an opaque blob and returns it to its owner only', async () => {
    expect((await call('GET', '/api/key-backup/status', alice)).body).toEqual({ exists: false });
    expect((await call('GET', '/api/key-backup', alice)).status).toBe(404);

    const put = await call('PUT', '/api/key-backup', alice, validBackup);
    expect(put.status).toBe(200);

    const status = await call('GET', '/api/key-backup/status', alice);
    expect(status.body.exists).toBe(true);
    expect(status.body.fingerprint).toBe(validBackup.fingerprint);
    expect(status.body.data).toBeUndefined(); // status never carries the blob

    const got = await call('GET', '/api/key-backup', alice);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ version: 1, salt: validBackup.salt, iterations: 600000, data: validBackup.data });

    // Someone else has no backup and cannot see Alice's
    expect((await call('GET', '/api/key-backup/status', bob)).body.exists).toBe(false);
    expect((await call('GET', '/api/key-backup', bob)).status).toBe(404);
  });

  test('the backup is never part of a normal user query', async () => {
    const plain = await User.findById(alice._id).lean();
    expect((plain as any).keyBackup).toBeUndefined();
  });

  test('rejects weak or malformed backups', async () => {
    const bad = async (patch: Record<string, unknown>) => (await call('PUT', '/api/key-backup', bob, { ...validBackup, ...patch })).status;
    expect(await bad({ iterations: 1000 })).toBe(400);
    expect(await bad({ iterations: 600000.5 })).toBe(400);
    expect(await bad({ version: 2 })).toBe(400);
    expect(await bad({ salt: 'not base64!!' })).toBe(400);
    expect(await bad({ data: 'short' })).toBe(400);
    expect(await bad({ data: 'A'.repeat(30000) })).toBe(400);
    expect(await bad({ fingerprint: 'xyz' })).toBe(400);
    expect((await call('GET', '/api/key-backup/status', bob)).body.exists).toBe(false);
  });

  test('can be replaced and deleted', async () => {
    await call('PUT', '/api/key-backup', alice, { ...validBackup, fingerprint: 'b'.repeat(64) });
    expect((await call('GET', '/api/key-backup/status', alice)).body.fingerprint).toBe('b'.repeat(64));
    expect((await call('DELETE', '/api/key-backup', alice)).status).toBe(200);
    expect((await call('GET', '/api/key-backup/status', alice)).body.exists).toBe(false);
  });

  test('requires authentication', async () => {
    const res = await new Promise<number>((resolve) => {
      http.get({ hostname: '127.0.0.1', port, path: '/api/key-backup/status' }, (r) => resolve(r.statusCode || 0));
    });
    expect(res).toBe(401);
  });
});
