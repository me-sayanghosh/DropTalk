import { Router } from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { OAuth2Client } from 'google-auth-library';
import { User } from './user.model';
import { Otp } from './otp.model';
import { requireAuth } from '../../shared/middleware/auth';
import { sendOtpEmail } from '../../shared/utils/mailer';
import { TOKEN_EXPIRY, USERNAME_REGEX, USERNAME_MIN_LENGTH, USERNAME_MAX_LENGTH, JWT_SECRET } from '../../shared/utils/constants';
import { parseExpiry, escapeRegex, generateAutoUsername } from '../../shared/utils/helpers';
import redis from '../../shared/config/redis';
import { getPresence } from '../presence/presence.service';
import { getIO } from '../../shared/socket/index';

const router = Router();
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID || '');

function signAccessToken(user: any) {
  return jwt.sign({ sub: user._id.toString(), username: user.username }, JWT_SECRET, {
    expiresIn: TOKEN_EXPIRY.access as any,
  });
}

function signRefreshToken() {
  return uuidv4();
}

function getRefreshExpiry() {
  return new Date(Date.now() + parseExpiry(TOKEN_EXPIRY.refresh));
}

async function storeRefreshToken(userId, token, family = null) {
  const expiresAt = getRefreshExpiry();
  await User.findByIdAndUpdate(userId, {
    $push: {
      refreshTokens: { token, family, createdAt: new Date(), expiresAt },
      ...(family ? { revokedTokens: { token, revokedAt: new Date(), family } } : {}),
    },
  });
  return expiresAt;
}

async function removeRefreshToken(userId, token) {
  await User.findByIdAndUpdate(userId, {
    $pull: { refreshTokens: { token } },
  });
}

async function revokeAllRefreshTokens(userId) {
  await User.findByIdAndUpdate(userId, {
    $set: { refreshTokens: [] },
  });
}

async function cleanExpiredTokens(userId) {
  await User.findByIdAndUpdate(userId, {
    $pull: { refreshTokens: { expiresAt: { $lt: new Date() } } },
  });
}

// Send Email OTP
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

    // Generate 6-digit OTP code
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Delete any existing OTP for this email and save new OTP
    await Otp.deleteMany({ email: cleanEmail });
    await Otp.create({ email: cleanEmail, otpHash, expiresAt });

    // Dispatch email using Nodemailer
    try {
      await sendOtpEmail(cleanEmail, otp);
    } catch (mailErr) {
      console.error('[Mailer Warning]', mailErr.message);
    }

    return res.json({
      ok: true,
      message: `Verification code sent to ${cleanEmail}`,
    });
  } catch (err: any) {
    console.error('[auth] send-otp error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to send OTP' });
  }
});

// Verify Email OTP and Sign In / Register
router.post('/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || !otp) {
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

    const isValid = await bcrypt.compare(cleanOtp, otpRecord.otpHash);
    if (!isValid) {
      return res.status(400).json({ error: 'Incorrect verification code. Please check and try again.' });
    }

    // Consume OTP once verified
    await Otp.deleteMany({ email: cleanEmail });

    // Find existing user or create a new one
    let user = await User.findOne({ email: cleanEmail });
    if (!user) {
      const autoUsername = generateAutoUsername();
      user = await User.create({
        email: cleanEmail,
        username: autoUsername,
        needsUsername: true,
      });
    }

    await cleanExpiredTokens(user._id);

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken();
    const family = uuidv4();
    await storeRefreshToken(user._id, refreshToken, family);

    return res.json({ accessToken, refreshToken, user: user.toClient() });
  } catch (err: any) {
    console.error('[auth] verify-otp error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to verify OTP' });
  }
});

router.post('/google', async (req, res) => {
  try {
    const { credential, idToken } = req.body || {};
    const token = credential || idToken;
    if (!token) return res.status(400).json({ error: 'Google token required' });

    let payload;
    if (process.env.GOOGLE_CLIENT_ID) {
      const ticket = await googleClient.verifyIdToken({
        idToken: token,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      payload = ticket.getPayload();
    } else {
      const decoded: any = jwt.decode(token);
      if (!decoded || !decoded.email) throw new Error('Invalid Google Token');
      payload = decoded;
    }

    const { sub: googleId, email, name, picture } = payload;
    if (!email) return res.status(400).json({ error: 'Email missing from Google token' });

    const cleanEmail = email.trim().toLowerCase();
    let user = await User.findOne({ $or: [{ googleId }, { email: cleanEmail }] });

    if (user) {
      if (!user.googleId) user.googleId = googleId;
      if (!user.profileImage && picture) user.profileImage = picture;
      if (name && !user.name) user.name = name;
      await user.save();
    } else {
      const autoUsername = generateAutoUsername();
      user = await User.create({
        googleId,
        email: cleanEmail,
        name: name || '',
        profileImage: picture || '',
        username: autoUsername,
        needsUsername: true,
      });
    }

    await cleanExpiredTokens(user._id);

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken();
    const family = uuidv4();
    await storeRefreshToken(user._id, refreshToken, family);

    return res.json({ accessToken, refreshToken, user: user.toClient() });
  } catch (err) {
    console.error('[auth] google error:', err.message);
    res.status(401).json({ error: 'Google authentication failed' });
  }
});

// Direct Google Userinfo Sign In / Registration
router.post('/google-direct', async (req, res) => {
  try {
    const { email, name, picture, googleId } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email is required from Google account' });

    const cleanEmail = email.trim().toLowerCase();
    let user = await User.findOne({ $or: [{ googleId }, { email: cleanEmail }] });

    if (user) {
      if (googleId && !user.googleId) user.googleId = googleId;
      if (!user.profileImage && picture) user.profileImage = picture;
      if (name && !user.name) user.name = name;
      await user.save();
    } else {
      const autoUsername = generateAutoUsername();
      user = await User.create({
        googleId: googleId || undefined,
        email: cleanEmail,
        name: name || '',
        profileImage: picture || '',
        username: autoUsername,
        needsUsername: true,
      });
    }

    await cleanExpiredTokens(user._id);

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken();
    const family = uuidv4();
    await storeRefreshToken(user._id, refreshToken, family);

    return res.json({ accessToken, refreshToken, user: user.toClient() });
  } catch (err: any) {
    console.error('[auth] google-direct error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Google sign-in internal server error' });
  }
});

router.post('/refresh', async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (!refreshToken) return res.status(400).json({ error: 'refreshToken required' });

    let user = await User.findOne({ 'refreshTokens.token': refreshToken });

    if (user) {
      const stored = user.refreshTokens.find((rt) => rt.token === refreshToken);
      if (!stored || new Date() > stored.expiresAt) {
        await removeRefreshToken(user._id, refreshToken);
        return res.status(401).json({ error: 'refresh token expired' });
      }

      const family = stored.family || refreshToken.slice(0, 8);
      await removeRefreshToken(user._id, refreshToken);

      const newAccessToken = signAccessToken(user);
      const newRefreshToken = signRefreshToken();
      await storeRefreshToken(user._id, newRefreshToken, family);

      return res.json({ accessToken: newAccessToken, refreshToken: newRefreshToken });
    }

    const revokedUser = await User.findOne({ 'revokedTokens.token': refreshToken });
    if (revokedUser) {
      await revokeAllRefreshTokens(revokedUser._id);
      return res.status(401).json({ error: 'refresh token reuse detected — all sessions revoked' });
    }

    return res.status(401).json({ error: 'invalid refresh token' });
  } catch (err: any) {
    console.error('[auth] refresh error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Token refresh failed' });
  }
});

router.post('/logout', requireAuth, async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (refreshToken) {
      await removeRefreshToken(req.user.id, refreshToken);
    }
    return res.json({ ok: true });
  } catch (err: any) {
    console.error('[auth] logout error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Logout failed' });
  }
});

router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'not found' });
    return res.json({ user: user.toClient() });
  } catch (err: any) {
    console.error('[auth] me error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to load user profile' });
  }
});

router.get('/check-username/:username', requireAuth, async (req, res) => {
  try {
    const clean = String(req.params.username || '').trim();
    if (!clean) return res.status(400).json({ error: 'username required' });
    if (clean.length < USERNAME_MIN_LENGTH || clean.length > USERNAME_MAX_LENGTH) return res.json({ available: false });
    if (!USERNAME_REGEX.test(clean)) return res.json({ available: false });

    const usernameRegex = new RegExp(`^${escapeRegex(clean)}$`, 'i');
    const exists = await User.findOne({ username: usernameRegex, _id: { $ne: req.user.id } });
    return res.json({ available: !exists });
  } catch (err: any) {
    console.error('[auth] check-username error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to check username' });
  }
});

router.put('/profile', requireAuth, async (req, res) => {
  try {
    const { name, username, profileImage } = req.body || {};
    const update: Record<string, any> = {};

    if (name !== undefined) {
      update.name = name.trim();
    }

    if (username !== undefined) {
      const clean = username.trim();
      if (clean.length < USERNAME_MIN_LENGTH || clean.length > USERNAME_MAX_LENGTH) return res.status(400).json({ error: `username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters` });
      if (!USERNAME_REGEX.test(clean)) return res.status(400).json({ error: 'username can only contain letters, numbers, underscores, and hyphens' });

      const usernameRegex = new RegExp(`^${escapeRegex(clean)}$`, 'i');
      const exists = await User.findOne({ username: usernameRegex, _id: { $ne: req.user.id } });
      if (exists) return res.status(409).json({ error: 'username already taken, try another one' });

      update.username = clean;
      update.needsUsername = false;
    }

    if (profileImage !== undefined) {
      update.profileImage = profileImage;
    }

    const user = await User.findByIdAndUpdate(req.user.id, update, { new: true });
    if (!user) return res.status(404).json({ error: 'not found' });

    return res.json({ user: user.toClient() });
  } catch (err: any) {
    console.error('[auth] profile update error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to update profile' });
  }
});

router.put('/username', requireAuth, async (req, res) => {
  try {
    const { username } = req.body || {};
    if (!username || !username.trim()) return res.status(400).json({ error: 'username required' });

    const clean = username.trim();
    if (clean.length < USERNAME_MIN_LENGTH || clean.length > USERNAME_MAX_LENGTH) return res.status(400).json({ error: `username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters` });
    if (!USERNAME_REGEX.test(clean)) return res.status(400).json({ error: 'username can only contain letters, numbers, underscores, and hyphens' });

    const usernameRegex = new RegExp(`^${escapeRegex(clean)}$`, 'i');
    const exists = await User.findOne({ username: usernameRegex, _id: { $ne: req.user.id } });
    if (exists) return res.status(409).json({ error: 'username already in use' });

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { username: clean, needsUsername: false },
      { new: true },
    );
    if (!user) return res.status(404).json({ error: 'not found' });

    return res.json({ user: user.toClient() });
  } catch (err: any) {
    console.error('[auth] username update error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to set username' });
  }
});

// GET /api/auth/users/search?q=query - Discover & search users
router.get('/users/search', requireAuth, async (req, res) => {
  try {
    const q = (req.query.q as string)?.trim();
    if (!q) {
      return res.json({ users: [] });
    }

    const reg = new RegExp(escapeRegex(q), 'i');
    const users = await User.find({
      _id: { $ne: req.user.id },
      $or: [{ username: reg }, { name: reg }, { email: reg }],
    })
      .select('username name profileImage customStatus privacySettings createdAt')
      .limit(20);

    const requesterId = req.user.id;
    const sanitizedUsers = users.map((u: any) => {
      const client = u.toClient();
      const blockedMe = (u.privacySettings?.blockedUsers || []).some(
        (id: any) => id.toString() === requesterId
      );
      const hideDP = !u.privacySettings?.showProfilePicture || u.privacySettings?.profilePhoto === 'nobody' || blockedMe;
      const hideAbout = u.privacySettings?.about === 'nobody' || blockedMe;

      return {
        ...client,
        profileImage: hideDP ? '' : client.profileImage,
        customStatus: hideAbout ? { emoji: '', text: '' } : client.customStatus,
      };
    });

    return res.json({
      users: sanitizedUsers,
    });
  } catch (err: any) {
    console.error('[auth] user-search error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'User search failed' });
  }
});

// PUT /api/auth/custom-status - Update custom status emoji and text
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
      { new: true }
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
  } catch (err: any) {
    console.error('[auth] custom-status error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to update custom status' });
  }
});

// PUT /api/auth/privacy-settings - Update privacy & visibility settings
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
    const update: any = {};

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
      update['privacySettings.blockedUsers'] = blockedUsers.filter((id: any) =>
        mongoose.Types.ObjectId.isValid(id)
      );
    }

    const user = await User.findByIdAndUpdate(req.user.id, { $set: update }, { new: true });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.json({ ok: true, user: user.toClient() });
  } catch (err: any) {
    console.error('[auth] privacy-settings error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to update privacy settings' });
  }
});

// POST /api/auth/block-user - Block a user by userId or username
router.post('/block-user', requireAuth, async (req, res) => {
  try {
    const { targetUserId, targetUsername } = req.body || {};
    let targetUser: any = null;
    if (targetUserId) {
      if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
        return res.status(400).json({ error: 'Invalid user ID' });
      }
      targetUser = await User.findById(targetUserId);
    } else if (targetUsername) {
      targetUser = await User.findOne({ username: targetUsername.trim().replace(/^@/, '') });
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
      { new: true }
    ).populate('privacySettings.blockedUsers', 'username name profileImage');

    return res.json({
      ok: true,
      message: `Blocked @${targetUser.username}`,
      blockedUsers: (updatedUser?.privacySettings?.blockedUsers || []).map((u: any) => ({
        id: u._id.toString(),
        username: u.username,
        name: u.name || '',
        profileImage: u.profileImage || '',
      })),
    });
  } catch (err: any) {
    console.error('[auth] block-user error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to block user' });
  }
});

// POST /api/auth/unblock-user - Unblock a user by targetUserId or targetUsername
router.post('/unblock-user', requireAuth, async (req, res) => {
  try {
    const { targetUserId, targetUsername } = req.body || {};
    let targetId = targetUserId;
    if (!targetId && targetUsername) {
      const u = await User.findOne({ username: targetUsername.trim().replace(/^@/, '') });
      if (u) targetId = u._id.toString();
    }

    if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
      return res.status(400).json({ error: 'Valid targetUserId required' });
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user.id,
      { $pull: { 'privacySettings.blockedUsers': new mongoose.Types.ObjectId(targetId) } },
      { new: true }
    ).populate('privacySettings.blockedUsers', 'username name profileImage');

    return res.json({
      ok: true,
      message: 'User unblocked',
      blockedUsers: (updatedUser?.privacySettings?.blockedUsers || []).map((u: any) => ({
        id: u._id.toString(),
        username: u.username,
        name: u.name || '',
        profileImage: u.profileImage || '',
      })),
    });
  } catch (err: any) {
    console.error('[auth] unblock-user error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to unblock user' });
  }
});

// GET /api/auth/blocked-users - Get populated list of blocked users
router.get('/blocked-users', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).populate(
      'privacySettings.blockedUsers',
      'username name profileImage'
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    const blockedList = (user.privacySettings?.blockedUsers || []).map((u: any) => ({
      id: u._id.toString(),
      username: u.username,
      name: u.name || '',
      profileImage: u.profileImage || '',
    }));

    return res.json({ ok: true, blockedUsers: blockedList });
  } catch (err: any) {
    console.error('[auth] get-blocked-users error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to fetch blocked users' });
  }
});

// GET /api/auth/export-data - GDPR/CCPA Data Subject Access Request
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
  } catch (err: any) {
    console.error('[auth] export-data error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to export account data' });
  }
});

// DELETE /api/auth/delete-account - Account Erasure (Right to be Forgotten)
router.delete('/delete-account', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const { Room } = await import('../rooms/room.model');
    const { Notification } = await import('../notifications/notification.model');

    // Delete direct message rooms involving this user first
    await Room.deleteMany({
      isDM: true,
      'members.user': userObjectId,
    });

    // Remove user from remaining room memberships, encrypted keys & pending requests
    await Room.updateMany(
      { 'members.user': userObjectId },
      {
        $pull: {
          members: { user: userObjectId },
          encryptedKeys: { user: userObjectId },
          pendingRequests: { user: userObjectId },
        },
      }
    );

    // Clean up notifications for or by this user
    await Notification.deleteMany({
      $or: [{ user: userObjectId }, { actor: userObjectId }],
    });

    // Remove this user's ID from other users' blocked list
    await User.updateMany(
      { 'privacySettings.blockedUsers': userObjectId },
      { $pull: { 'privacySettings.blockedUsers': userObjectId } }
    );

    // Delete user OTPs
    const user = await User.findById(userId);
    if (user?.email) {
      await Otp.deleteMany({ email: user.email });
    }

    // Delete User record
    await User.findByIdAndDelete(userId);

    // Clean up presence in Redis
    try {
      const { decrementPresence } = await import('../presence/presence.service');
      await decrementPresence(userId);
    } catch {
      // ignore redis cleanup error
    }

    return res.json({ ok: true, message: 'Account and associated credentials successfully deleted' });
  } catch (err: any) {
    console.error('[auth] delete-account error:', err?.message || err);
    res.status(500).json({ error: err?.message || 'Failed to delete account' });
  }
});

export default router;
