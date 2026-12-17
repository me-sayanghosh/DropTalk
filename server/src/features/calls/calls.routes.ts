import { Router } from 'express';
import mongoose from 'mongoose';
import { CallLog } from './callLog.model';
import { Room } from '../rooms/room.model';
import { User } from '../auth/user.model';
import { requireAuth } from '../../shared/middleware/auth';
import { createNotification } from '../notifications/notifications.service';
import { getErrorMessage } from '../../shared/utils/helpers';

const router = Router();
router.use(requireAuth);

interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_STUN_SERVERS: IceServerConfig[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export function buildIceServers(): IceServerConfig[] {
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as IceServerConfig[];
      }
    } catch (err) {
      console.warn('[calls] invalid ICE_SERVERS_JSON:', getErrorMessage(err));
    }
  }

  const servers: IceServerConfig[] = [...DEFAULT_STUN_SERVERS];
  if (process.env.TURN_URLS) {
    const urls = process.env.TURN_URLS.split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      const turnEntry: IceServerConfig = { urls };
      if (process.env.TURN_USERNAME) turnEntry.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turnEntry.credential = process.env.TURN_CREDENTIAL;
      servers.push(turnEntry);
    }
  }

  return servers;
}

async function getMemberCallFilter(userId: string) {
  const memberRooms = await Room.find({ 'members.user': userId }).select('_id').lean();
  const memberRoomIds = memberRooms.map((r) => r._id);
  return {
    $or: [
      { caller: userId },
      { receiver: userId },
      ...(memberRoomIds.length > 0 ? [{ room: { $in: memberRoomIds }, receiver: null }] : []),
    ],
  };
}

function dispatchMissedCallNotification(
  receiverId: mongoose.Types.ObjectId | string,
  callerId: mongoose.Types.ObjectId | string,
  callerUsername: string | undefined,
  type: string,
  status: string,
  logContext: string,
) {
  if (status !== 'missed' && status !== 'rejected') return;
  const callTypeLabel = type === 'video' ? 'video call' : 'voice call';
  const callerName = callerUsername || 'Someone';
  const title = status === 'missed' ? `Missed ${callTypeLabel}` : `${callTypeLabel} declined`;

  createNotification({
    userId: receiverId,
    actorId: callerId,
    type: 'system',
    title,
    message: `${callerName} called you (${callTypeLabel}).`,
    link: '/calls',
  }).catch((e) => console.error(`[calls] ${logContext}:`, getErrorMessage(e)));
}

router.get('/ice-servers', (_req, res) => {
  res.json({
    iceServers: buildIceServers(),
    iceCandidatePoolSize: 10,
  });
});

router.get('/history', async (req, res) => {
  try {
    const userId = req.user.id;
    const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
    const accessFilter = await getMemberCallFilter(userId);

    const logs = await CallLog.find({
      ...accessFilter,
      deletedFor: { $nin: [userObjId, userId] },
    })
      .sort({ createdAt: -1 })
      .populate('caller', 'username name profileImage privacySettings')
      .populate('receiver', 'username name profileImage privacySettings')
      .populate('room', 'name')
      .limit(100);

    res.json({ logs: logs.map((l) => l.toClient(userId)) });
  } catch (err) {
    console.error('[calls] history error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/log', async (req, res) => {
  try {
    const { receiverId, roomId, type = 'voice', status = 'completed', durationSeconds = 0 } = req.body || {};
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

    const validReceiver =
      receiverId && mongoose.Types.ObjectId.isValid(receiverId) ? String(receiverId) : null;
    const validRoom = roomId && mongoose.Types.ObjectId.isValid(roomId) ? String(roomId) : null;

    if (!validReceiver && !validRoom) {
      return res.status(400).json({ error: 'Valid receiverId or roomId is required' });
    }

    let effectiveReceiverId = validReceiver;
    if (validRoom) {
      const room = await Room.findById(validRoom);
      if (!room) {
        return res.status(404).json({ error: 'Room not found' });
      }
      const isMember = (room.members || []).some((m) => m.user.toString() === callerId);
      const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === callerId);
      if (!isMember || isBanned) {
        return res.status(403).json({ error: 'Not a member of this room' });
      }
      if (!effectiveReceiverId && room.isDM) {
        const partner = (room.members || []).find((m) => m.user.toString() !== callerId);
        if (partner) {
          effectiveReceiverId = partner.user.toString();
        }
      }
    }

    if (effectiveReceiverId) {
      const [receiverUser, callerUser] = await Promise.all([
        User.findById(effectiveReceiverId),
        User.findById(callerId),
      ]);
      if ((receiverUser?.privacySettings?.blockedUsers || []).some((id) => id.toString() === callerId)) {
        return res.status(403).json({ error: 'You cannot call this user' });
      }
      if ((callerUser?.privacySettings?.blockedUsers || []).some((id) => id.toString() === effectiveReceiverId)) {
        return res.status(400).json({ error: 'You have blocked this user' });
      }
    }

    const log = await CallLog.create({
      caller: callerId,
      receiver: effectiveReceiverId,
      room: validRoom,
      type: type === 'video' ? 'video' : 'voice',
      status: status || 'completed',
      durationSeconds: parsedDuration,
    });

    const populated = await CallLog.findById(log._id)
      .populate('caller', 'username name profileImage privacySettings')
      .populate('receiver', 'username name profileImage privacySettings')
      .populate('room', 'name');

    if (effectiveReceiverId) {
      dispatchMissedCallNotification(
        effectiveReceiverId,
        callerId,
        req.user.username,
        log.type,
        log.status,
        'notification error',
      );
    }

    res.status(201).json({ log: populated?.toClient(callerId) });
  } catch (err) {
    console.error('[calls] log error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/log/:logId', async (req, res) => {
  try {
    const userId = req.user.id;
    const logId = String(req.params.logId);
    const { durationSeconds, status } = req.body || {};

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

    const previousStatus = log.status;
    if (status && ['completed', 'missed', 'rejected', 'cancelled'].includes(status)) {
      log.status = status;
    }

    log.endedAt = new Date();
    await log.save();

    const populated = await CallLog.findById(log._id)
      .populate('caller', 'username name profileImage privacySettings')
      .populate('receiver', 'username name profileImage privacySettings')
      .populate('room', 'name');

    // Only notify when the status actually changed; repeated PUTs used to send a
    // duplicate "missed call" notification every time.
    if (log.receiver && log.caller.toString() === userId && log.status !== previousStatus) {
      const callerObj = populated?.caller as { username?: string } | undefined;
      dispatchMissedCallNotification(
        log.receiver,
        log.caller,
        callerObj?.username || req.user.username,
        log.type,
        log.status,
        'notification update error',
      );
    }

    res.json({ log: populated?.toClient(userId) });
  } catch (err) {
    console.error('[calls] update error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/history', async (req, res) => {
  try {
    const userId = req.user.id;
    const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
    const accessFilter = await getMemberCallFilter(userId);
    await CallLog.updateMany(accessFilter, { $addToSet: { deletedFor: userObjId } });
    res.json({ ok: true });
  } catch (err) {
    console.error('[calls] clear error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/history/:logId', async (req, res) => {
  try {
    const userId = req.user.id;
    const logId = String(req.params.logId);
    if (!mongoose.Types.ObjectId.isValid(logId)) {
      return res.status(400).json({ error: 'Invalid log ID' });
    }

    const accessFilter = await getMemberCallFilter(userId);
    const log = await CallLog.findOne({ _id: logId, ...accessFilter });
    if (!log) {
      return res.status(404).json({ error: 'Call log not found' });
    }

    const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
    await CallLog.findByIdAndUpdate(logId, { $addToSet: { deletedFor: userObjId } });

    res.json({ ok: true, logId });
  } catch (err) {
    console.error('[calls] single delete error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
