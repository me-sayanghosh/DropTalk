import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../../shared/middleware/auth';
import { Notification } from './notification.model';
import { User } from '../auth/user.model';
import { getErrorMessage } from '../../shared/utils/helpers';

const router = Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
  try {
    const notifications = await Notification.find({ user: req.user.id })
      .populate('actor', 'username profileImage')
      .sort({ createdAt: -1 })
      .limit(50);

    const unreadCount = await Notification.countDocuments({ user: req.user.id, read: false });

    res.json({
      notifications: notifications.map((n) => n.toClient()),
      unreadCount,
    });
  } catch (err) {
    console.error('[notifications] list error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/read-all', async (req, res) => {
  try {
    await Notification.updateMany({ user: req.user.id, read: false }, { $set: { read: true } });
    res.json({ ok: true });
  } catch (err) {
    console.error('[notifications] read-all error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/:id/read', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid notification ID' });
    }
    const notif = await Notification.findOne({ _id: req.params.id, user: req.user.id });
    if (!notif) return res.status(404).json({ error: 'Notification not found' });

    notif.read = true;
    await notif.save();
    res.json({ ok: true, notification: notif.toClient() });
  } catch (err) {
    console.error('[notifications] read error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Declared before /:id so static paths match first
router.delete('/clear-all', async (req, res) => {
  try {
    await Notification.deleteMany({ user: req.user.id });
    res.json({ ok: true });
  } catch (err) {
    console.error('[notifications] clear-all error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/room/:roomId', async (req, res) => {
  try {
    await Notification.deleteMany({ user: req.user.id, roomId: String(req.params.roomId) });
    res.json({ ok: true });
  } catch (err) {
    console.error('[notifications] room-clear error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid notification ID' });
    }
    await Notification.deleteOne({ _id: req.params.id, user: req.user.id });
    res.json({ ok: true });
  } catch (err) {
    console.error('[notifications] delete error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/settings', async (req, res) => {
  try {
    const { groupNotifications, directNotifications, backgroundSync } = req.body || {};

    const updateObj: Record<string, boolean> = {};
    if (typeof groupNotifications === 'boolean') updateObj['notificationSettings.groupNotifications'] = groupNotifications;
    if (typeof directNotifications === 'boolean') updateObj['notificationSettings.directNotifications'] = directNotifications;
    if (typeof backgroundSync === 'boolean') updateObj['notificationSettings.backgroundSync'] = backgroundSync;

    const user =
      Object.keys(updateObj).length > 0
        ? await User.findByIdAndUpdate(
            req.user.id,
            { $set: updateObj },
            { new: true },
          )
        : await User.findById(req.user.id);

    res.json({ ok: true, user: user?.toClient() });
  } catch (err) {
    console.error('[notifications] settings error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
