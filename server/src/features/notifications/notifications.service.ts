import type mongoose from 'mongoose';
import { Notification } from './notification.model';
import { User } from '../auth/user.model';
import { getIO } from '../../shared/socket/index';
import { getErrorMessage } from '../../shared/utils/helpers';

export interface CreateNotificationInput {
  userId: mongoose.Types.ObjectId | string;
  actorId?: mongoose.Types.ObjectId | string | null;
  type: 'mention' | 'dm' | 'reaction' | 'system' | 'channel';
  title: string;
  message?: string;
  link?: string;
  roomId?: mongoose.Types.ObjectId | string | null;
  messageId?: mongoose.Types.ObjectId | string | null;
}

export async function createNotification({
  userId,
  actorId = null,
  type,
  title,
  message = '',
  link = '',
  roomId = null,
  messageId = null,
}: CreateNotificationInput) {
  try {
    if (!userId || userId.toString() === actorId?.toString()) return null;

    const recipient = await User.findById(userId).select('notificationSettings privacySettings.blockedUsers').lean();
    if (recipient?.notificationSettings) {
      const { groupNotifications = true, directNotifications = true } = recipient.notificationSettings;
      if ((type === 'mention' || type === 'channel' || type === 'reaction') && !groupNotifications) {
        return null;
      }
      if (type === 'dm' && !directNotifications) return null;
    }
    if (actorId) {
      const recipientBlockedActor = (recipient?.privacySettings?.blockedUsers || []).some(
        (id: { toString(): string }) => id.toString() === String(actorId),
      );
      if (recipientBlockedActor) return null;
      const actor = await User.findById(actorId).select('privacySettings.blockedUsers').lean();
      const actorBlockedRecipient = (actor?.privacySettings?.blockedUsers || []).some(
        (id: { toString(): string }) => id.toString() === String(userId),
      );
      if (actorBlockedRecipient) return null;
    }

    const doc = await Notification.create({
      user: userId,
      actor: actorId,
      type,
      title,
      message,
      link,
      roomId: roomId ? roomId.toString() : null,
      messageId: messageId ? messageId.toString() : null,
    });

    const populated = await Notification.findById(doc._id).populate('actor', 'username profileImage');
    const clientPayload = populated ? populated.toClient() : doc.toClient();

    getIO()?.to(`user:${userId.toString()}`).emit('notification:new', clientPayload);
    return clientPayload;
  } catch (err) {
    console.error('[notifications] create error:', getErrorMessage(err));
    return null;
  }
}
