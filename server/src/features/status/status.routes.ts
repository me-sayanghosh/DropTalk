import { Router, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../../shared/middleware/auth';
import { Status } from './status.model';
import { User } from '../auth/user.model';
import { getIO } from '../../shared/socket/index';
import { getErrorMessage } from '../../shared/utils/helpers';

export const statusRouter = Router();

interface BlockedListUser {
  privacySettings?: { blockedUsers?: { toString(): string }[] };
}

// Inline data: URLs are stored in the status document; keep well under Mongo's 16 MB limit.
const MAX_STATUS_MEDIA_URL_LENGTH = 10_000_000;

function isSafeStatusMediaUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/^\/uploads\/[a-zA-Z0-9._-]+$/.test(trimmed)) return true;
  if (/^https?:\/\/[^\s"'<>]+$/i.test(trimmed)) return true;
  if (/^data:(image\/(png|jpe?g|gif|webp)|video\/(mp4|webm));base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

statusRouter.post('/create', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = req.user.id;
    const { mediaUrl, mediaType = 'image', caption = '' } = req.body || {};
    if (!mediaUrl || typeof mediaUrl !== 'string' || mediaUrl.length > MAX_STATUS_MEDIA_URL_LENGTH || !isSafeStatusMediaUrl(mediaUrl)) {
      return res.status(400).json({ error: 'Valid mediaUrl is required' });
    }
    const normalizedMediaType = mediaType === 'video' ? 'video' : 'image';

    const newStatus = await Status.create({
      user: currentUserId,
      mediaUrl: mediaUrl.trim(),
      mediaType: normalizedMediaType,
      caption: String(caption).slice(0, 500),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const populated = await Status.findById(newStatus._id).populate('user', 'username name profileImage');
    const clientPayload = populated ? populated.toClient(currentUserId) : newStatus.toClient(currentUserId);
    const publicPayload = populated ? populated.toClient() : newStatus.toClient();

    try {
      const io = getIO();
      if (io) {
        const [authorUser, usersWhoBlockedMe] = await Promise.all([
          User.findById(currentUserId).select('privacySettings.blockedUsers').lean<BlockedListUser | null>(),
          User.find({ 'privacySettings.blockedUsers': currentUserId }).select('_id').lean(),
        ]);
        const blockedIds = new Set<string>([
          ...(authorUser?.privacySettings?.blockedUsers || []).map((id) => id.toString()),
          ...usersWhoBlockedMe.map((u) => u._id.toString()),
        ]);

        if (blockedIds.size === 0) {
          io.emit('status:new', publicPayload);
        } else {
          const sockets = await io.fetchSockets();
          for (const s of sockets) {
            const uid = s.user?.id;
            if (uid && !blockedIds.has(uid)) {
              s.emit('status:new', publicPayload);
            }
          }
        }
      }
    } catch {
      // Socket broadcast is best-effort if server is not attached
    }

    return res.status(201).json({ status: clientPayload });
  } catch (err) {
    return res.status(500).json({ error: getErrorMessage(err, 'Failed to create status') });
  }
});

statusRouter.get('/feed', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = req.user.id;
    const currentUser = await User.findById(currentUserId);
    const blockedList = (currentUser?.privacySettings?.blockedUsers || []).map((id) => id.toString());

    const usersWhoBlockedMe = await User.find({
      'privacySettings.blockedUsers': currentUserId,
    }).select('_id');
    const allBlockedIds = new Set([...blockedList, ...usersWhoBlockedMe.map((u) => u._id.toString())]);

    const activeStatuses = await Status.find({
      expiresAt: { $gt: new Date() },
    })
      .sort({ createdAt: -1 })
      .populate('user', 'username name profileImage')
      .populate('viewers.user', 'username name profileImage');

    const filtered = activeStatuses.filter((s) => {
      const userRef = s.user as { _id?: { toString(): string }; toString(): string } | null;
      const userId = userRef?._id?.toString() || userRef?.toString() || '';
      return !allBlockedIds.has(userId);
    });

    return res.json({
      statuses: filtered.map((s) => s.toClient(currentUserId)),
    });
  } catch (err) {
    return res.status(500).json({ error: getErrorMessage(err, 'Failed to fetch status feed') });
  }
});

statusRouter.post('/:id/view', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = req.user.id;
    const statusId = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(statusId)) {
      return res.status(400).json({ error: 'Invalid status ID' });
    }
    const status = await Status.findById(statusId);
    if (!status || (status.expiresAt && status.expiresAt <= new Date())) {
      return res.status(404).json({ error: 'Status not found' });
    }

    const statusUserRef = status.user as { _id?: { toString(): string }; toString(): string };
    const statusAuthorId = (statusUserRef._id || statusUserRef).toString();

    if (statusAuthorId !== currentUserId) {
      const [authorUser, currentUser] = await Promise.all([
        User.findById(statusAuthorId).select('privacySettings'),
        User.findById(currentUserId).select('privacySettings'),
      ]);

      const authorBlockedMe = (authorUser?.privacySettings?.blockedUsers || []).some(
        (id) => id.toString() === currentUserId,
      );
      const meBlockedAuthor = (currentUser?.privacySettings?.blockedUsers || []).some(
        (id) => id.toString() === statusAuthorId,
      );

      if (authorBlockedMe || meBlockedAuthor) {
        return res.status(403).json({ error: 'Cannot view status of blocked user' });
      }
    }

    let viewersCount = status.viewers.length;
    if (statusAuthorId !== currentUserId) {
      // Atomic add-if-absent: two concurrent view requests (or a double-fired
      // client effect) could previously both push and double count the viewer.
      const viewerObjectId = new mongoose.Types.ObjectId(currentUserId);
      const updated = await Status.findOneAndUpdate(
        { _id: statusId, 'viewers.user': { $ne: viewerObjectId } },
        { $push: { viewers: { user: viewerObjectId, viewedAt: new Date() } } },
        { new: true },
      );
      if (updated) viewersCount = updated.viewers.length;
    }

    return res.json({ success: true, viewersCount });
  } catch (err) {
    return res.status(500).json({ error: getErrorMessage(err, 'Failed to record view') });
  }
});

statusRouter.delete('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = req.user.id;
    const statusId = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(statusId)) {
      return res.status(400).json({ error: 'Invalid status ID' });
    }
    const status = await Status.findById(statusId);
    if (!status) {
      return res.status(404).json({ error: 'Status not found' });
    }

    if (status.user.toString() !== currentUserId) {
      return res.status(403).json({ error: 'You can only delete your own status' });
    }

    await status.deleteOne();
    return res.json({ success: true, message: 'Status deleted' });
  } catch (err) {
    return res.status(500).json({ error: getErrorMessage(err, 'Failed to delete status') });
  }
});
