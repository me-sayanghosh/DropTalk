import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import jwt from 'jsonwebtoken';
import http from 'http';
import { webcrypto } from 'crypto';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup';
import { User } from '../src/features/auth/user.model';
import { Room } from '../src/features/rooms/room.model';
import identityRoutes, { sanitizePublicKeyJwk } from '../src/features/keys/identity.routes';
import keyRoutes from '../src/features/keys/keys.routes';
import { JWT_SECRET } from '../src/shared/utils/constants';

let server: http.Server;
let port: number;
let alice: any;
let bob: any;
let outsider: any;
let room: any;
let aliceJwk: any;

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

beforeAll(async () => {
  await setupMongo();
  const app = express();
  app.use(express.json());
  app.use('/api/identity-key', identityRoutes);
  app.use('/api/rooms', keyRoutes);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      port = (server.address() as any).port;
      resolve();
    });
  });
  const mk = (n: string) => User.create({ username: `id_${n}`, email: `id_${n}@example.com`, passwordHash: 'x' });
  alice = await mk('alice');
  bob = await mk('bob');
  outsider = await mk('outsider');
  room = await Room.create({
    name: 'identity-room',
    createdBy: alice._id,
    type: 'private',
    members: [
      { user: alice._id, role: 'owner' },
      { user: bob._id, role: 'member' },
    ],
  });
  const pair = await webcrypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  );
  aliceJwk = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await teardownMongo();
});

describe('identity keys', () => {
  test('sanitizePublicKeyJwk keeps only RSA public parameters', () => {
    const clean = sanitizePublicKeyJwk({ ...aliceJwk, d: 'PRIVATE', key_ops: ['encrypt'] });
    expect(clean).toEqual({ kty: 'RSA', n: aliceJwk.n, e: aliceJwk.e });
    expect(sanitizePublicKeyJwk({ kty: 'EC', n: aliceJwk.n, e: 'AQAB' })).toBeNull();
    expect(sanitizePublicKeyJwk({ kty: 'RSA', n: 'short', e: 'AQAB' })).toBeNull();
    expect(sanitizePublicKeyJwk({ kty: 'RSA', n: 'x'.repeat(2000), e: 'AQAB' })).toBeNull();
    expect(sanitizePublicKeyJwk('nope')).toBeNull();
  });

  test('a user publishes a key and room members can read it, outsiders cannot', async () => {
    expect((await call('PUT', '/api/identity-key', alice, { publicKeyJwk: { kty: 'RSA', n: 'bad', e: 'AQAB' } })).status).toBe(400);
    expect((await call('PUT', '/api/identity-key', alice, { publicKeyJwk: aliceJwk })).status).toBe(200);

    const asBob = await call('GET', `/api/rooms/${room._id}/identity-keys`, bob);
    expect(asBob.status).toBe(200);
    const entryA = asBob.body.keys.find((k: any) => k.userId === alice._id.toString());
    const entryB = asBob.body.keys.find((k: any) => k.userId === bob._id.toString());
    expect(entryA.publicKeyJwk).toEqual({ kty: 'RSA', n: aliceJwk.n, e: aliceJwk.e });
    expect(entryB.publicKeyJwk).toBeNull(); // bob never published one

    expect((await call('GET', `/api/rooms/${room._id}/identity-keys`, outsider)).status).toBe(403);
  });

  test('the public key is not part of a normal user query', async () => {
    const plain = await User.findById(alice._id).lean();
    expect((plain as any).publicKeyJwk).toBeUndefined();
  });
});

describe('identity key lookup', () => {
  test('any signed-in user can read another user\'s public key, and gets null if none was published', async () => {
    const found = await call('GET', `/api/identity-key/${alice._id}`, outsider);
    expect(found.status).toBe(200);
    expect(found.body.publicKeyJwk).toEqual({ kty: 'RSA', n: aliceJwk.n, e: aliceJwk.e });
    const none = await call('GET', `/api/identity-key/${bob._id}`, outsider);
    expect(none.body.publicKeyJwk).toBeNull();
    expect((await call('GET', '/api/identity-key/not-an-id', outsider)).status).toBe(400);
  });
});
