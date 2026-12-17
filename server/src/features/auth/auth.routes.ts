import { Router, type Response } from 'express';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { OAuth2Client } from 'google-auth-library';
import { User } from './user.model';
import { Otp } from './otp.model';
import { requireAuth, markUserRevoked } from '../../shared/middleware/auth';
import { sendOtpEmail } from '../../shared/utils/mailer';
import { TOKEN_EXPIRY, USERNAME_REGEX, USERNAME_MIN_LENGTH, USERNAME_MAX_LENGTH, getRuntimeJwtSecret } from '../../shared/utils/constants';
import { parseExpiry, escapeRegex, generateAutoUsername, getErrorMessage } from '../../shared/utils/helpers';
import redis from '../../shared/config/redis';
import { getPresence } from '../presence/presence.service';
import { getIO } from '../../shared/socket/index';

const router = Router();
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID || '');

interface SessionUser {
  _id: mongoose.Types.ObjectId;
  username: string;
  toClient?: () => Record<string, unknown>;
}

interface BlockedUserRef {
  _id: mongoose.Types.ObjectId | string;
  username?: string;
  name?: string;
  profileImage?: string;
}

function signAccessToken(user: { _id: mongoose.Types.ObjectId; username: string }) {
  return jwt.sign({ sub: user._id.toString(), username: user.username }, getRuntimeJwtSecret(), {
    expiresIn: TOKEN_EXPIRY.access as SignOptions['expiresIn'],
  });
}

function signRefreshToken() {
  return uuidv4();
}

function getRefreshExpiry() {
  return new Date(Date.now() + parseExpiry(TOKEN_EXPIRY.refresh));
}

async function storeRefreshToken(
  userId: mongoose.Types.ObjectId | string,
  token: string,
  family: string | null = null,
) {
  const expiresAt = getRefreshExpiry();
  await User.findByIdAndUpdate(userId, {
    $push: {
      refreshTokens: {
        $each: [{ token, family, createdAt: new Date(), expiresAt }],
        $slice: -20,
      },
    },
  });
  return expiresAt;
}

async function removeRefreshToken(userId: mongoose.Types.ObjectId | string, token: string) {
  await User.findByIdAndUpdate(userId, {
    $pull: { refreshTokens: { token } },
  });
}

async function revokeAllRefreshTokens(userId: mongoose.Types.ObjectId | string) {
  await User.findByIdAndUpdate(userId, {
    $set: { refreshTokens: [] },
  });
}

async function cleanExpiredTokens(userId: mongoose.Types.ObjectId | string) {
  await User.findByIdAndUpdate(userId, {
    $pull: { refreshTokens: { expiresAt: { $lt: new Date() } } },
  });
}

async function issueAuthSession(user: SessionUser) {
  await cleanExpiredTokens(user._id);
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken();
  await storeRefreshToken(user._id, refreshToken, uuidv4());
  return { accessToken, refreshToken, user: user.toClient?.() };
}

async function upsertGoogleUser(params: {
  googleId?: string;
  email: string;
  name?: string;
  picture?: string;
}) {
  const cleanEmail = params.email.trim().toLowerCase();
  const query = params.googleId
    ? { $or: [{ googleId: params.googleId }, { email: cleanEmail }] }
    : { email: cleanEmail };

  const existing = await User.findOne(query);
  if (existing) {
    if (params.googleId && !existing.googleId) existing.googleId = params.googleId;
    if (!existing.profileImage && params.picture) existing.profileImage = params.picture;
    if (params.name && !existing.name) existing.name = params.name;
    await existing.save();
    return existing;
  }

  return User.create({
    googleId: params.googleId || undefined,
    email: cleanEmail,
    name: params.name || '',
    profileImage: params.picture || '',
    username: generateAutoUsername(),
    needsUsername: true,
  });
}

function validateUsernameFormat(clean: string): string | null {
  if (clean.length < USERNAME_MIN_LENGTH || clean.length > USERNAME_MAX_LENGTH) {
    return `username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters`;
  }
  if (!USERNAME_REGEX.test(clean)) {
    return 'username can only contain letters, numbers, underscores, and hyphens';
  }
  return null;
}

async function isUsernameTaken(clean: string, excludeUserId: string): Promise<boolean> {
  const usernameRegex = new RegExp(`^${escapeRegex(clean)}$`, 'i');
  const exists = await User.exists({ username: usernameRegex, _id: { $ne: excludeUserId } });
  return Boolean(exists);
}

function formatBlockedUsers(list: unknown[] = []) {
  return list.map((entry) => {
    const u = entry as BlockedUserRef;
    return {
      id: u._id.toString(),
      username: u.username || '',
      name: u.name || '',
      profileImage: u.profileImage || '',
    };
  });
}

function sendRouteError(res: Response, tag: string, err: unknown, fallback: string, status = 500) {
  const message = getErrorMessage(err, fallback);
  console.error(`[auth] ${tag} error:`, message);
  return res.status(status).json({ error: message });
}

router.post('/send-otp', async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'Valid email address is required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return res.status(400).json({ error: 'Invalid email address format' });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await Otp.deleteMany({ email: cleanEmail });
    await Otp.create({ email: cleanEmail, otpHash, expiresAt });

    try {
      await sendOtpEmail(cleanEmail, otp);
    } catch (mailErr) {
      console.error('[Mailer Warning]', getErrorMessage(mailErr));
      if (process.env.NODE_ENV === 'production' && (process.env.SMTP_HOST || process.env.SMTP_USER)) {
        await Otp.deleteMany({ email: cleanEmail });
        return res.status(503).json({ error: 'Unable to deliver verification email. Please try again.' });
      }
    }

    return res.json({
      ok: true,
      message: `Verification code sent to ${cleanEmail}`,
    });
  } catch (err) {
    return sendRouteError(res, 'send-otp', err, 'Failed to send OTP');
  }
});

router.post('/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || typeof email !== 'string' || !otp || (typeof otp !== 'string' && typeof otp !== 'number')) {
      return res.status(400).json({ error: 'Email and verification code are required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = String(otp).trim();

    const otpRecord = await Otp.findOne({ email: cleanEmail });
    if (!otpRecord) {
      return res.status(400).json({ error: 'No OTP requested or code expired. Please request a new code.' });
    }

    if (new Date() > otpRecord.expiresAt) {
      await Otp.deleteMany({ email: cleanEmail });
      return res.status(400).json({ error: 'Verification code has expired. Please request a new one.' });
    }

    // Claim an attempt atomically *before* comparing, so concurrent guesses
    // cannot all slip past the attempt limit while the counter is stale.
    const claimed = await Otp.findOneAndUpdate(
      { _id: otpRecord._id, attempts: { $lt: 5 } },
      { $inc: { attempts: 1 } },
      { new: true },
    );
    if (!claimed) {
      await Otp.deleteMany({ email: cleanEmail });
      return res.status(429).json({ error: 'Too many invalid attempts. Please request a new verification code.' });
    }

    const isValid = await bcrypt.compare(cleanOtp, otpRecord.otpHash);
    if (!isValid) {
      if (claimed.attempts >= 5) {
        await Otp.deleteMany({ email: cleanEmail });
        return res.status(429).json({ error: 'Too many invalid attempts. Please request a new verification code.' });
      }
      return res.status(400).json({ error: 'Incorrect verification code. Please check and try again.' });
    }

    await Otp.deleteMany({ email: cleanEmail });

    let user = await User.findOne({ email: cleanEmail });
    if (!user) {
      user = await User.create({
        email: cleanEmail,
        username: generateAutoUsername(),
        needsUsername: true,
      });
    }

    return res.json(await issueAuthSession(user));
  } catch (err) {
    return sendRouteError(res, 'verify-otp', err, 'Failed to verify OTP');
  }
});

router.post('/google', async (req, res) => {
  try {
    if (!process.env.GOOGLE_CLIENT_ID) {
      return res.status(503).json({ error: 'Google OAuth is not configured on the server' });
    }
    const { credential, idToken } = req.body || {};
    const token = credential || idToken;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Google token required' });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: token,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();

    if (!payload || payload.email_verified === false) {
      return res.status(401).json({ error: 'Verified Google email is required' });
    }
    const email = typeof payload.email === 'string' ? payload.email : '';
    if (!email) return res.status(400).json({ error: 'Email missing from Google token' });

    const user = await upsertGoogleUser({
      googleId: typeof payload.sub === 'string' ? payload.sub : undefined,
      email,
      name: typeof payload.name === 'string' ? payload.name : undefined,
      picture: typeof payload.picture === 'string' ? payload.picture : undefined,
    });

    return res.json(await issueAuthSession(user));
  } catch (err) {
    console.error('[auth] google error:', getErrorMessage(err));
    return res.status(401).json({ error: 'Google authentication failed' });
  }
});

router.post('/google-direct', async (req, res) => {
  try {
    const { accessToken } = req.body || {};
    if (!accessToken || typeof accessToken !== 'string') {
      return res.status(400).json({ error: 'Google accessToken is required' });
    }

    if (!process.env.GOOGLE_CLIENT_ID) {
      return res.status(503).json({ error: 'Google OAuth is not configured on the server' });
    }

    // An access token minted for ANY Google client would otherwise be accepted
    // (token substitution). Make sure it was issued to this application.
    const tokenInfoRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
    );
    if (!tokenInfoRes.ok) {
      return res.status(401).json({ error: 'Invalid or expired Google access token' });
    }
    const tokenInfo = (await tokenInfoRes.json()) as { aud?: string; azp?: string };
    if (tokenInfo.aud !== process.env.GOOGLE_CLIENT_ID && tokenInfo.azp !== process.env.GOOGLE_CLIENT_ID) {
      return res.status(401).json({ error: 'Google access token was not issued for this application' });
    }

    const googleRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!googleRes.ok) {
      return res.status(401).json({ error: 'Invalid or expired Google access token' });
    }

    const googleUser = (await googleRes.json()) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };

    if (!googleUser?.email || googleUser.email_verified === false) {
      return res.status(401).json({ error: 'Verified Google account email is required' });
    }

    const user = await upsertGoogleUser({
      googleId: typeof googleUser.sub === 'string' ? googleUser.sub : undefined,
      email: googleUser.email,
      name: typeof googleUser.name === 'string' ? googleUser.name : '',
      picture: typeof googleUser.picture === 'string' ? googleUser.picture : '',
    });
    return res.json(await issueAuthSession(user));
  } catch (err) {
    return sendRouteError(res, 'google-direct', err, 'Google sign-in failed');
  }
});

router.post('/refresh', async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (!refreshToken || typeof refreshToken !== 'string') {
      return res.status(400).json({ error: 'refreshToken required' });
    }

    const preUser = await User.findOneAndUpdate(
      { 'refreshTokens.token': refreshToken },
      { $pull: { refreshTokens: { token: refreshToken } } },
      { new: false },
    );

    if (preUser) {
      const stored = preUser.refreshTokens.find((rt) => rt.token === refreshToken);
      if (!stored || new Date() > stored.expiresAt) {
        return res.status(401).json({ error: 'refresh token expired' });
      }

      const family = stored.family || refreshToken.slice(0, 8);
      const newAccessToken = signAccessToken(preUser);
      const newRefreshToken = signRefreshToken();
      const expiresAt = getRefreshExpiry();

      await User.findByIdAndUpdate(preUser._id, {
        $push: {
          refreshTokens: {
            $each: [{ token: newRefreshToken, family, createdAt: new Date(), expiresAt }],
            $slice: -20,
          },
          revokedTokens: {
            $each: [{ token: refreshToken, revokedAt: new Date(), family }],
            $slice: -100,
          },
        },
      });

      return res.json({ accessToken: newAccessToken, refreshToken: newRefreshToken });
    }

    const revokedUser = await User.findOne({ 'revokedTokens.token': refreshToken });
    if (revokedUser) {
      await revokeAllRefreshTokens(revokedUser._id);
      return res.status(401).json({ error: 'refresh token reuse detected — all sessions revoked' });
    }

    return res.status(401).json({ error: 'invalid refresh token' });
  } catch (err) {
    return sendRouteError(res, 'refresh', err, 'Token refresh failed');
  }
});

router.post('/logout', requireAuth, async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (refreshToken) {
      await removeRefreshToken(req.user.id, refreshToken);
    }
    return res.json({ ok: true });
  } catch (err) {
    return sendRouteError(res, 'logout', err, 'Logout failed');
  }
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'not found' });
    return res.json({ user: user.toClient() });
  } catch (err) {
    return sendRouteError(res, 'me', err, 'Failed to load user profile');
  }
});

router.get('/check-username/:username', requireAuth, async (req, res) => {
  try {
    const clean = String(req.params.username || '').trim();
    if (!clean) return res.status(400).json({ error: 'username required' });
    if (validateUsernameFormat(clean)) return res.json({ available: false });

    const taken = await isUsernameTaken(clean, req.user.id);
    return res.json({ available: !taken });
  } catch (err) {
    return sendRouteError(res, 'check-username', err, 'Failed to check username');
  }
});

router.put('/profile', requireAuth, async (req, res) => {
  try {
    const { name, username, profileImage } = req.body || {};
    const update: Record<string, unknown> = {};

    if (name !== undefined) {
      const cleanName = String(name).trim();
      if (cleanName.length > 80) {
        return res.status(400).json({ error: 'name must be 80 characters or fewer' });
      }
      update.name = cleanName;
    }

    if (username !== undefined) {
      const clean = String(username).trim();
      const formatError = validateUsernameFormat(clean);
      if (formatError) return res.status(400).json({ error: formatError });

      if (await isUsernameTaken(clean, req.user.id)) {
        return res.status(409).json({ error: 'username already taken, try another one' });
      }

      update.username = clean;
      update.needsUsername = false;
    }

    if (profileImage !== undefined) {
      if (typeof profileImage !== 'string' || profileImage.length > 3_500_000) {
        return res.status(400).json({ error: 'profileImage must be a valid image string under 2.5 MB' });
      }
      update.profileImage = profileImage;
    }

    const user = await User.findByIdAndUpdate(req.user.id, update, { new: true });
    if (!user) return res.status(404).json({ error: 'not found' });

    return res.json({ user: user.toClient() });
  } catch (err) {
    return sendRouteError(res, 'profile update', err, 'Failed to update profile');
  }
});

router.put('/username', requireAuth, async (req, res) => {
  try {
    const { username, skip } = req.body || {};
    if (skip === true) {
      const skippedUser = await User.findByIdAndUpdate(
        req.user.id,
        { needsUsername: false },
        { new: true },
      );
      if (!skippedUser) return res.status(404).json({ error: 'not found' });
      return res.json({ user: skippedUser.toClient() });
    }

    const clean = typeof username === 'string' ? username.trim() : '';
    if (!clean) return res.status(400).json({ error: 'username required' });

    const formatError = validateUsernameFormat(clean);
    if (formatError) return res.status(400).json({ error: formatError });

    if (await isUsernameTaken(clean, req.user.id)) {
      return res.status(409).json({ error: 'username already in use' });
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { username: clean, needsUsername: false },
      { new: true },
    );
    if (!user) return res.status(404).json({ error: 'not found' });

    return res.json({ user: user.toClient() });
  } catch (err) {
    return sendRouteError(res, 'username update', err, 'Failed to set username');
  }
});

router.get('/users/search', requireAuth, async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) {
      return res.json({ users: [] });
    }

    const reg = new RegExp(escapeRegex(q), 'i');
    const requesterId = req.user.id;
    const users = await User.find({
      _id: { $ne: requesterId },
      $or: [{ username: reg }, { name: reg }],
    })
      .select('username name profileImage customStatus privacySettings createdAt')
      .limit(20);

    const { Room } = await import('../rooms/room.model');
    const acceptedDMs = await Room.find({
      isDM: true,
      dmStatus: 'accepted',
      'members.user': requesterId,
    })
      .select('members.user')
      .lean();
    const contactIds = new Set<string>();
    for (const dm of acceptedDMs) {
      for (const m of dm.members || []) {
        const uid = m.user?.toString();
        if (uid && uid !== requesterId) contactIds.add(uid);
      }
    }

    const sanitizedUsers = users.map((u) => {
      const uid = u._id.toString();
      const blockedMe = (u.privacySettings?.blockedUsers || []).some(
        (id) => id.toString() === requesterId,
      );
      const isContact = contactIds.has(uid);
      const photoSetting = u.privacySettings?.profilePhoto || 'everyone';
      const aboutSetting = u.privacySettings?.about || 'everyone';
      const hideDP =
        u.privacySettings?.showProfilePicture === false ||
        photoSetting === 'nobody' ||
        (photoSetting === 'contacts' && !isContact) ||
        blockedMe;
      const hideAbout =
        aboutSetting === 'nobody' ||
        (aboutSetting === 'contacts' && !isContact) ||
        blockedMe;

      return {
        id: uid,
        username: u.username,
        name: u.name || '',
        profileImage: hideDP ? '' : u.profileImage || '',
        customStatus: hideAbout ? { emoji: '', text: '' } : u.customStatus || { emoji: '', text: '' },
        createdAt: u.createdAt,
      };
    });

    return res.json({ users: sanitizedUsers });
  } catch (err) {
    return sendRouteError(res, 'user-search', err, 'User search failed');
  }
});

router.put('/custom-status', requireAuth, async (req, res) => {
  try {
    const { emoji = '', text = '' } = req.body || {};

    const user = await User.findByIdAndUpdate(
      req.user.id,
      {
        customStatus: {
          emoji: String(emoji).trim().substring(0, 10),
          text: String(text).trim().substring(0, 80),
        },
      },
      { new: true },
    );

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const currentPresence = await getPresence(req.user.id).catch(() => null);
    if (currentPresence) {
      currentPresence.customStatus = user.customStatus;
      await redis.hset('presence', req.user.id, JSON.stringify(currentPresence)).catch(() => {});
    }

    const io = getIO();
    if (io) {
      io.emit('presence:update', {
        userId: req.user.id,
        status: currentPresence?.status || 'online',
        currentRoom: currentPresence?.currentRoom || null,
        customStatus: user.customStatus,
      });
    }

    return res.json({ ok: true, user: user.toClient() });
  } catch (err) {
    return sendRouteError(res, 'custom-status', err, 'Failed to update custom status');
  }
});

router.put('/privacy-settings', requireAuth, async (req, res) => {
  try {
    const {
      showOnlineStatus,
      showProfilePicture,
      readReceipts,
      lastSeen,
      online,
      profilePhoto,
      about,
      disappearingTimer,
      blockedUsers,
    } = req.body || {};
    const update: Record<string, unknown> = {};

    if (showOnlineStatus !== undefined) {
      update['privacySettings.showOnlineStatus'] = Boolean(showOnlineStatus);
    }
    if (showProfilePicture !== undefined) {
      update['privacySettings.showProfilePicture'] = Boolean(showProfilePicture);
    }
    if (readReceipts !== undefined) {
      update['privacySettings.readReceipts'] = Boolean(readReceipts);
    }
    if (['everyone', 'contacts', 'nobody'].includes(lastSeen)) {
      update['privacySettings.lastSeen'] = lastSeen;
    }
    if (['everyone', 'same_as_last_seen'].includes(online)) {
      update['privacySettings.online'] = online;
    }
    if (['everyone', 'contacts', 'nobody'].includes(profilePhoto)) {
      update['privacySettings.profilePhoto'] = profilePhoto;
    }
    if (['everyone', 'contacts', 'nobody'].includes(about)) {
      update['privacySettings.about'] = about;
    }
    if (['off', '24h', '7d', '90d'].includes(disappearingTimer)) {
      update['privacySettings.disappearingTimer'] = disappearingTimer;
    }
    if (Array.isArray(blockedUsers)) {
      const uniqueIds = new Set(
        blockedUsers.filter(
          (id): id is string =>
            typeof id === 'string' &&
            mongoose.Types.ObjectId.isValid(id) &&
            id !== req.user.id,
        ),
      );
      update['privacySettings.blockedUsers'] = [...uniqueIds];
    }

    const user = await User.findByIdAndUpdate(req.user.id, { $set: update }, { new: true });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.json({ ok: true, user: user.toClient() });
  } catch (err) {
    return sendRouteError(res, 'privacy-settings', err, 'Failed to update privacy settings');
  }
});

router.post('/block-user', requireAuth, async (req, res) => {
  try {
    const { targetUserId, targetUsername } = req.body || {};
    let targetUser: { _id: mongoose.Types.ObjectId; username: string } | null = null;
    if (targetUserId) {
      if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
        return res.status(400).json({ error: 'Invalid user ID' });
      }
      targetUser = await User.findById(targetUserId);
    } else if (targetUsername) {
      const cleanName = String(targetUsername).trim().replace(/^@/, '');
      if (cleanName) {
        targetUser = await User.findOne({ username: new RegExp(`^${escapeRegex(cleanName)}$`, 'i') });
      }
    }

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (targetUser._id.toString() === req.user.id) {
      return res.status(400).json({ error: 'You cannot block yourself' });
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user.id,
      { $addToSet: { 'privacySettings.blockedUsers': targetUser._id } },
      { new: true },
    ).populate('privacySettings.blockedUsers', 'username name profileImage');

    return res.json({
      ok: true,
      message: `Blocked @${targetUser.username}`,
      blockedUsers: formatBlockedUsers(updatedUser?.privacySettings?.blockedUsers),
    });
  } catch (err) {
    return sendRouteError(res, 'block-user', err, 'Failed to block user');
  }
});

router.post('/unblock-user', requireAuth, async (req, res) => {
  try {
    const { targetUserId, targetUsername } = req.body || {};
    let targetId = targetUserId;
    if (!targetId && targetUsername) {
      const cleanName = String(targetUsername).trim().replace(/^@/, '');
      if (cleanName) {
        const u = await User.findOne({ username: new RegExp(`^${escapeRegex(cleanName)}$`, 'i') });
        if (u) targetId = u._id.toString();
      }
    }

    if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
      return res.status(400).json({ error: 'Valid targetUserId required' });
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user.id,
      { $pull: { 'privacySettings.blockedUsers': new mongoose.Types.ObjectId(targetId) } },
      { new: true },
    ).populate('privacySettings.blockedUsers', 'username name profileImage');

    return res.json({
      ok: true,
      message: 'User unblocked',
      blockedUsers: formatBlockedUsers(updatedUser?.privacySettings?.blockedUsers),
    });
  } catch (err) {
    return sendRouteError(res, 'unblock-user', err, 'Failed to unblock user');
  }
});

router.get('/blocked-users', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).populate(
      'privacySettings.blockedUsers',
      'username name profileImage',
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    return res.json({ ok: true, blockedUsers: formatBlockedUsers(user.privacySettings?.blockedUsers) });
  } catch (err) {
    return sendRouteError(res, 'get-blocked-users', err, 'Failed to fetch blocked users');
  }
});

router.get('/export-data', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const { Room } = await import('../rooms/room.model');
    const { CallLog } = await import('../calls/callLog.model');
    const { Message } = await import('../messages/message.model');

    const rooms = await Room.find({ 'members.user': user._id }).select('name type isDM topic createdAt');
    const callsCount = await CallLog.countDocuments({ $or: [{ caller: user._id }, { receiver: user._id }] });
    const messagesCount = await Message.countDocuments({ sender: user._id });

    const exportData = {
      exportDate: new Date().toISOString(),
      platform: 'DropTalk Secure Messenger',
      compliance: 'GDPR / CCPA Data Subject Access Request',
      user: {
        id: user._id.toString(),
        username: user.username,
        name: user.name || '',
        email: user.email,
        createdAt: user.createdAt,
        notificationSettings: user.notificationSettings,
        privacySettings: user.toClient().privacySettings,
        customStatus: user.customStatus,
      },
      activityMetrics: {
        totalRoomsJoined: rooms.length,
        totalMessagesSent: messagesCount,
        totalCallsLogged: callsCount,
      },
      rooms: rooms.map((r) => ({
        id: r._id.toString(),
        name: r.name,
        type: r.type,
        isDM: !!r.isDM,
        topic: r.topic || '',
        createdAt: r.createdAt,
      })),
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=droptalk_export_${user.username}.json`);
    return res.json(exportData);
  } catch (err) {
    return sendRouteError(res, 'export-data', err, 'Failed to export account data');
  }
});

router.delete('/delete-account', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const { Room } = await import('../rooms/room.model');
    const { Message } = await import('../messages/message.model');
    const { Notification } = await import('../notifications/notification.model');
    const { Status } = await import('../status/status.model');

    const dmRooms = await Room.find({ isDM: true, 'members.user': userObjectId }).select('_id').lean();
    const dmRoomIds = dmRooms.map((r) => r._id);
    if (dmRoomIds.length > 0) {
      const withFiles = await Message.find({ room: { $in: dmRoomIds }, 'attachments.0': { $exists: true } })
        .select('attachments.url')
        .lean();
      await Message.deleteMany({ room: { $in: dmRoomIds } });
      await Room.deleteMany({ _id: { $in: dmRoomIds } });
      const { attachmentUrls, purgeUploadsInBackground } = await import('../upload/uploadCleanup');
      purgeUploadsInBackground(withFiles.flatMap((m) => attachmentUrls(m.attachments)));
    }

    // Encrypted rooms the user belonged to need a fresh key once they are gone.
    await Room.updateMany(
      { type: 'private', isDM: { $ne: true }, 'members.user': userObjectId },
      // Pipeline form so rooms created before keyEpoch existed go from 1 to 2, not to 1.
      [{ $set: { keyEpoch: { $add: [{ $ifNull: ['$keyEpoch', 1] }, 1] } } }],
    );

    await Room.updateMany(
      {
        $or: [
          { 'members.user': userObjectId },
          { 'bannedUsers.user': userObjectId },
          { 'pendingRequests.user': userObjectId },
        ],
      },
      {
        $pull: {
          members: { user: userObjectId },
          encryptedKeys: { user: userObjectId },
          pendingRequests: { user: userObjectId },
          bannedUsers: { user: userObjectId },
        },
      },
    );

    const remainingRooms = await Room.find({
      isDM: { $ne: true },
      'members.0': { $exists: true },
      'members.role': { $ne: 'owner' },
    });
    for (const r of remainingRooms) {
      const nextOwner = r.members.find((m) => m.role === 'moderator') || r.members[0];
      if (nextOwner) {
        nextOwner.role = 'owner';
        await r.save();
      }
    }

    await Notification.deleteMany({
      $or: [{ user: userObjectId }, { actor: userObjectId }],
    });

    // Remove the user's statuses and their view records; otherwise orphaned
    // statuses with no author kept appearing in everyone's status feed.
    await Status.deleteMany({ user: userObjectId });
    await Status.updateMany({ 'viewers.user': userObjectId }, { $pull: { viewers: { user: userObjectId } } });

    await User.updateMany(
      { 'privacySettings.blockedUsers': userObjectId },
      { $pull: { 'privacySettings.blockedUsers': userObjectId } },
    );

    const user = await User.findById(userId);
    if (user?.email) {
      await Otp.deleteMany({ email: user.email });
    }

    await User.findByIdAndDelete(userId);
    markUserRevoked(userId);

    const io = getIO();
    if (io) {
      io.in(`user:${userId}`).disconnectSockets(true);
    }

    try {
      const { decrementPresence } = await import('../presence/presence.service');
      await decrementPresence(userId);
    } catch {
      // Redis presence cleanup is best-effort after account deletion.
    }

    return res.json({ ok: true, message: 'Account and associated credentials successfully deleted' });
  } catch (err) {
    return sendRouteError(res, 'delete-account', err, 'Failed to delete account');
  }
});

export default router;
