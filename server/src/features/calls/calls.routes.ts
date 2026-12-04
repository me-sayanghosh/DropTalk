import { Router } from 'express';
import mongoose from 'mongoose';
import { CallLog } from './callLog.model';
import { Room } from '../rooms/room.model';
import { requireAuth } from '../../shared/middleware/auth';
import { createNotification } from '../notifications/notifications.service';

const router = Router();
router.use(requireAuth);

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export function buildIceServers() {
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    } catch (err: any) {
      console.warn('[calls] invalid ICE_SERVERS_JSON:', err.message);
    }
  }

  const servers: any[] = [...DEFAULT_STUN_SERVERS];
  if (process.env.TURN_URLS) {
    const urls = process.env.TURN_URLS.split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      const turnEntry: any = { urls };
      if (process.env.TURN_USERNAME) turnEntry.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turnEntry.credential = process.env.TURN_CREDENTIAL;
      servers.push(turnEntry);
    }
  }

  return servers;
}

/**
 * GET /api/calls/ice-servers
 * Return STUN/TURN ICE server configuration for WebRTC peer connections.
 */
router.get('/ice-servers', (_req, res) => {
  res.json({
    iceServers: buildIceServers(),
    iceCandidatePoolSize: 10,
  });
});

/**
 * GET /api/calls/history
 * Fetch call logs for current user (caller, receiver, or member of group room call).
 */
router.get('/history', async (req, res) => {
  try {
    const userId = req.user.id;
    const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
    const memberRooms = await Room.find({ 'members.user': userId }).select('_id').lean();
    const memberRoomIds = memberRooms.map((r: any) => r._id);

    const logs = await CallLog.find({
      $or: [
        { caller: userId },
        { receiver: userId },
        ...(memberRoomIds.length > 0 ? [{ room: { $in: memberRoomIds }, receiver: null }] : []),
      ],
      deletedFor: { $nin: [userObjId, userId] },
    })
      .sort({ createdAt: -1 })
      .populate('caller', 'username name profileImage')
      .populate('receiver', 'username name profileImage')
      .populate('room', 'name')
      .limit(100);

    const clientLogs = logs.map((l) => l.toClient(userId));
    res.json({ logs: clientLogs });
  } catch (err) {
    console.error('[calls] history error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/calls/log
 * Create a new call log entry.
 */
router.post('/log', async (req, res) => {
  try {
    const { receiverId, roomId, type = 'voice', status = 'completed', durationSeconds = 0 } = req.body;
    const callerId = req.user.id;

    if (type && !['voice', 'video'].includes(type)) {
      return res.status(400).json({ error: "Invalid call type. Must be 'voice' or 'video'" });
    }

    if (status && !['completed', 'missed', 'rejected', 'cancelled'].includes(status)) {
      return res.status(400).json({ error: 'Invalid call status' });
    }

    const parsedDuration = parseInt(durationSeconds, 10);
    if (isNaN(parsedDuration) || parsedDuration < 0) {
      return res.status(400).json({ error: 'durationSeconds must be a non-negative number' });
    }

    let validReceiver = null;
    if (receiverId && receiverId !== 'null' && receiverId !== 'undefined') {
      if (mongoose.Types.ObjectId.isValid(receiverId)) {
        validReceiver = receiverId;
      }
    }

    let validRoom = null;
    if (roomId && roomId !== 'null' && roomId !== 'undefined') {
      if (mongoose.Types.ObjectId.isValid(roomId)) {
        validRoom = roomId;
      }
    }

    if (!validReceiver && !validRoom) {
      return res.status(400).json({ error: 'Valid receiverId or roomId is required' });
    }

    let effectiveReceiverId = validReceiver;
    if (!effectiveReceiverId && validRoom) {
      const { Room } = await import('../rooms/room.model');
      const room = await Room.findById(validRoom);
      if (room?.isDM) {
        const partner = (room.members || []).find((m) => m.user.toString() !== callerId);
        if (partner) {
          effectiveReceiverId = partner.user.toString();
        }
      }
    }

    if (effectiveReceiverId) {
      const { User } = await import('../auth/user.model');
      const receiverUser = await User.findById(effectiveReceiverId);
      const callerUser = await User.findById(callerId);
      if (
        receiverUser &&
        (receiverUser.privacySettings?.blockedUsers || []).some((id: any) => id.toString() === callerId)
      ) {
        return res.status(403).json({ error: 'You cannot call this user' });
      }
      if (
        callerUser &&
        (callerUser.privacySettings?.blockedUsers || []).some((id: any) => id.toString() === effectiveReceiverId)
      ) {
        return res.status(400).json({ error: 'You have blocked this user' });
      }
    }

    const log = await CallLog.create({
      caller: callerId,
      receiver: validReceiver,
      room: validRoom,
      type: type === 'video' ? 'video' : 'voice',
      status: status || 'completed',
      durationSeconds: parsedDuration,
    });

    const populated = await CallLog.findById(log._id)
      .populate('caller', 'username name profileImage')
      .populate('receiver', 'username name profileImage')
      .populate('room', 'name');

    if (validReceiver && (log.status === 'missed' || log.status === 'rejected')) {
      const callTypeLabel = log.type === 'video' ? 'video call' : 'voice call';
      const callerName = req.user.username || 'Someone';
      const title = log.status === 'missed' ? `Missed ${callTypeLabel}` : `${callTypeLabel} declined`;
      const message = `${callerName} called you (${callTypeLabel}).`;

      createNotification({
        userId: validReceiver,
        actorId: callerId,
        type: 'system',
        title,
        message,
        link: '/calls',
      }).catch((e) => console.error('[calls] notification error:', e.message));
    }

    res.status(201).json({ log: populated.toClient(callerId) });
  } catch (err) {
    console.error('[calls] log error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * PUT /api/calls/log/:logId
 * Update call duration and status on call end.
 */
router.put('/log/:logId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { logId } = req.params;
    const { durationSeconds, status } = req.body;

    if (!mongoose.Types.ObjectId.isValid(logId)) {
      return res.status(400).json({ error: 'Invalid log ID' });
    }

    const log = await CallLog.findOne({
      _id: logId,
      $or: [{ caller: userId }, { receiver: userId }],
    });

    if (!log) {
      return res.status(404).json({ error: 'Call log not found' });
    }

    if (durationSeconds !== undefined) {
      const parsed = parseInt(durationSeconds, 10);
      if (!isNaN(parsed) && parsed >= 0) {
        log.durationSeconds = parsed;
      }
    }

    if (status && ['completed', 'missed', 'rejected', 'cancelled'].includes(status)) {
      log.status = status;
    }

    log.endedAt = new Date();
    await log.save();

    const populated = await CallLog.findById(log._id)
      .populate('caller', 'username name profileImage')
      .populate('receiver', 'username name profileImage')
      .populate('room', 'name');

    if (log.receiver && (log.status === 'missed' || log.status === 'rejected')) {
      const callTypeLabel = log.type === 'video' ? 'video call' : 'voice call';
      const callerName = req.user.username || 'Someone';
      const title = log.status === 'missed' ? `Missed ${callTypeLabel}` : `${callTypeLabel} declined`;
      const message = `${callerName} called you (${callTypeLabel}).`;
      const receiverId = (log.receiver as any)?._id || log.receiver;
      const callerId = (log.caller as any)?._id || log.caller;

      createNotification({
        userId: receiverId,
        actorId: callerId,
        type: 'system',
        title,
        message,
        link: '/calls',
      }).catch((e) => console.error('[calls] notification update error:', e.message));
    }

    res.json({ log: populated.toClient(userId) });
  } catch (err) {
    console.error('[calls] update error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * DELETE /api/calls/history
 * Clear call history for current user.
 */
router.delete('/history', async (req, res) => {
  try {
    const userId = req.user.id;
    const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
    const memberRooms = await Room.find({ 'members.user': userId }).select('_id').lean();
    const memberRoomIds = memberRooms.map((r: any) => r._id);
    await CallLog.updateMany(
      {
        $or: [
          { caller: userId },
          { receiver: userId },
          ...(memberRoomIds.length > 0 ? [{ room: { $in: memberRoomIds }, receiver: null }] : []),
        ],
      },
      { $addToSet: { deletedFor: userObjId } }
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[calls] clear error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * DELETE /api/calls/history/:logId
 * Soft-delete a single call log entry for the current user.
 */
router.delete('/history/:logId', async (req, res) => {
  try {
    const userId = req.user.id;
    const { logId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(logId)) {
      return res.status(400).json({ error: 'Invalid log ID' });
    }

    const memberRooms = await Room.find({ 'members.user': userId }).select('_id').lean();
    const memberRoomIds = memberRooms.map((r: any) => r._id);

    const log = await CallLog.findOne({
      _id: logId,
      $or: [
        { caller: userId },
        { receiver: userId },
        ...(memberRoomIds.length > 0 ? [{ room: { $in: memberRoomIds }, receiver: null }] : []),
      ],
    });

    if (!log) {
      return res.status(404).json({ error: 'Call log not found' });
    }

    const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
    await CallLog.findByIdAndUpdate(logId, {
      $addToSet: { deletedFor: userObjId },
    });

    res.json({ ok: true, logId });
  } catch (err) {
    console.error('[calls] single delete error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
