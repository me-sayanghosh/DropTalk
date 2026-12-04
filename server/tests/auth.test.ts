import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import express from 'express';

process.env.JWT_SECRET = 'test-secret-for-jest';

import { setupMongo, teardownMongo } from './setup.ts';
import { User } from '../src/features/auth/user.model';
import { Otp } from '../src/features/auth/otp.model';
import authRoutes from '../src/features/auth/auth.routes';
import { JWT_SECRET } from '../src/shared/utils/constants';
import bcrypt from 'bcryptjs';

let app;
let server;

function buildApp() {
  const a = express();
  a.use(express.json());
  a.use('/api/auth', authRoutes);
  return a;
}

beforeAll(async () => {
  await setupMongo();
  app = buildApp();
  server = app.listen(0);
});

afterAll(async () => {
  server?.close();
  await teardownMongo();
});

beforeEach(async () => {
  await User.deleteMany({});
  await Otp.deleteMany({});
});

function makeToken(user) {
  return jwt.sign({ sub: user._id.toString(), username: user.username }, JWT_SECRET, { expiresIn: '15m' });
}

describe('Refresh token reuse detection', () => {
  test('reusing an old refresh token after rotation revokes ALL sessions', async () => {
    const http = await import('node:http');
    const req = (path, body) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
        });
        r.on('error', reject);
        r.write(data);
        r.end();
      });

    // Create test OTP record directly
    const otp = '123456';
    const otpHash = await bcrypt.hash(otp, 10);
    await Otp.create({ email: 'reuse@test.com', otpHash, expiresAt: new Date(Date.now() + 600000) });

    const verifyRes = await req('/api/auth/verify-otp', { email: 'reuse@test.com', otp });
    expect(verifyRes.status).toBe(200);
    const originalRefresh = verifyRes.body.refreshToken;

    const rotate = await req('/api/auth/refresh', { refreshToken: originalRefresh });
    expect(rotate.status).toBe(200);
    const newRefresh = rotate.body.refreshToken;
    expect(newRefresh).not.toBe(originalRefresh);

    const reuse = await req('/api/auth/refresh', { refreshToken: originalRefresh });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error).toMatch(/reuse detected/);

    const user = await User.findById(verifyRes.body.user.id);
    expect(user.refreshTokens.length).toBe(0);
  });

  test('new refresh token from rotation works', async () => {
    const http = await import('node:http');
    const req = (path, body) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
        });
        r.on('error', reject);
        r.write(data);
        r.end();
      });

    const otp = '654321';
    const otpHash = await bcrypt.hash(otp, 10);
    await Otp.create({ email: 'rotate@test.com', otpHash, expiresAt: new Date(Date.now() + 600000) });

    const verifyRes = await req('/api/auth/verify-otp', { email: 'rotate@test.com', otp });
    expect(verifyRes.status).toBe(200);

    const rotate = await req('/api/auth/refresh', { refreshToken: verifyRes.body.refreshToken });
    expect(rotate.status).toBe(200);

    const useNew = await req('/api/auth/refresh', { refreshToken: rotate.body.refreshToken });
    expect(useNew.status).toBe(200);
    expect(useNew.body.accessToken).toBeDefined();
    expect(useNew.body.refreshToken).toBeDefined();
    expect(useNew.body.refreshToken).not.toBe(rotate.body.refreshToken);
  });

  test('totally fake refresh token returns 401 without crashing', async () => {
    const http = await import('node:http');
    const req = (path, body) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
        });
        r.on('error', reject);
        r.write(data);
        r.end();
      });

    const res = await req('/api/auth/refresh', { refreshToken: 'totally-fake-uuid-token' });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalid/);
  });

  test('logout removes only the used refresh token, siblings still work', async () => {
    const http = await import('node:http');
    const req = (path, body, headers = {}) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
        });
        r.on('error', reject);
        r.write(data);
        r.end();
      });

    const otp = '999888';
    const otpHash = await bcrypt.hash(otp, 10);
    await Otp.create({ email: 'logout@test.com', otpHash, expiresAt: new Date(Date.now() + 600000) });

    const verifyRes = await req('/api/auth/verify-otp', { email: 'logout@test.com', otp });
    expect(verifyRes.status).toBe(200);

    const refreshA = uuidv4();
    const refreshB = uuidv4();
    const family = uuidv4();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await User.findByIdAndUpdate(verifyRes.body.user.id, {
      $push: {
        refreshTokens: {
          $each: [
            { token: refreshA, family, createdAt: new Date(), expiresAt },
            { token: refreshB, family, createdAt: new Date(), expiresAt },
          ],
        },
      },
    });

    const token = makeToken(await User.findById(verifyRes.body.user.id));
    const logout = await req('/api/auth/logout', { refreshToken: refreshA }, { Authorization: `Bearer ${token}` });
    const useB = await req('/api/auth/refresh', { refreshToken: refreshB });
    const useA = await req('/api/auth/refresh', { refreshToken: refreshA });
    expect(logout.status).toBe(200);
    expect(useB.status).toBe(200);
    expect(useA.status).toBe(401);
  });
});

describe('Google OAuth verification hardening', () => {
  test('google-direct rejects raw email payloads without a verified accessToken', async () => {
    const http = await import('node:http');
    const postJson = (path, body) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
        });
        r.on('error', reject);
        r.write(data);
        r.end();
      });

    const spoofRes = await postJson('/api/auth/google-direct', {
      email: 'victim@example.com',
      name: 'Attacker',
      googleId: 'fake-sub',
    });
    expect(spoofRes.status).toBe(400);
    expect(spoofRes.body.accessToken).toBeUndefined();
    expect(await User.findOne({ email: 'victim@example.com' })).toBeNull();
  });

  test('google rejects unverified unsigned JWT when GOOGLE_CLIENT_ID is unset', async () => {
    const prevClientId = process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    try {
      const http = await import('node:http');
      const postJson = (path, body) =>
        new Promise((resolve, reject) => {
          const data = JSON.stringify(body);
          const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
          }, (res) => {
            let buf = '';
            res.on('data', (c) => (buf += c));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
          });
          r.on('error', reject);
          r.write(data);
          r.end();
        });

      const forgedJwt = jwt.sign({ email: 'victim2@example.com', sub: '123' }, 'wrong-secret');
      const res = await postJson('/api/auth/google', { credential: forgedJwt });
      expect(res.status).toBe(503);
      expect(await User.findOne({ email: 'victim2@example.com' })).toBeNull();
    } finally {
      if (prevClientId !== undefined) process.env.GOOGLE_CLIENT_ID = prevClientId;
    }
  });
});

describe('Concurrent refresh atomicity, expired tokens & OTP lockout', () => {
  test('concurrent refresh requests mint at most one new token pair', async () => {
    const http = await import('node:http');
    const postJson = (path, body) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
        });
        r.on('error', reject);
        r.write(data);
        r.end();
      });

    const otp = '314159';
    const otpHash = await bcrypt.hash(otp, 10);
    await Otp.create({ email: 'race@test.com', otpHash, expiresAt: new Date(Date.now() + 600000) });

    const verifyRes = await postJson('/api/auth/verify-otp', { email: 'race@test.com', otp });
    expect(verifyRes.status).toBe(200);
    const token = verifyRes.body.refreshToken;

    const [r1, r2] = await Promise.all([
      postJson('/api/auth/refresh', { refreshToken: token }),
      postJson('/api/auth/refresh', { refreshToken: token }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 401]);
  });

  test('verify-otp locks out after 5 invalid attempts and prevents further brute force', async () => {
    const http = await import('node:http');
    const postJson = (path, body) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const r = http.default.request(`http://127.0.0.1:${server.address().port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
        });
        r.on('error', reject);
        r.write(data);
        r.end();
      });

    const otpHash = await bcrypt.hash('112233', 10);
    await Otp.create({ email: 'lockout@test.com', otpHash, expiresAt: new Date(Date.now() + 600000) });

    for (let i = 0; i < 4; i++) {
      const attempt = await postJson('/api/auth/verify-otp', { email: 'lockout@test.com', otp: '000000' });
      expect(attempt.status).toBe(400);
    }

    const fifth = await postJson('/api/auth/verify-otp', { email: 'lockout@test.com', otp: '000000' });
    expect(fifth.status).toBe(429);

    const validAfterLockout = await postJson('/api/auth/verify-otp', { email: 'lockout@test.com', otp: '112233' });
    expect(validAfterLockout.status).toBe(400);
  });
});
