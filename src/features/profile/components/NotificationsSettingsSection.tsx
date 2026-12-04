'use client';

import React, { useState, useEffect } from 'react';
import type { NotificationSettings, User } from '../../../types';
import { api } from '../../../shared/utils/api';

interface NotificationsSettingsSectionProps {
  user: User | null;
  onUserUpdated: (user: User) => void;
}

export const NotificationsSettingsSection: React.FC<NotificationsSettingsSectionProps> = ({
  user,
  onUserUpdated,
}) => {
  const [groupNotifications, setGroupNotifications] = useState(
    user?.notificationSettings?.groupNotifications ?? true
  );
  const [dmNotifications, setDmNotifications] = useState(
    user?.notificationSettings?.directNotifications ?? true
  );
  const [backgroundSync, setBackgroundSync] = useState(
    user?.notificationSettings?.backgroundSync ?? true
  );

  useEffect(() => {
    if (!user?.notificationSettings) return;
    if (typeof user.notificationSettings.groupNotifications === 'boolean') {
      setGroupNotifications(user.notificationSettings.groupNotifications);
    }
    if (typeof user.notificationSettings.directNotifications === 'boolean') {
      setDmNotifications(user.notificationSettings.directNotifications);
    }
    if (typeof user.notificationSettings.backgroundSync === 'boolean') {
      setBackgroundSync(user.notificationSettings.backgroundSync);
    }
  }, [user?.notificationSettings]);

  async function updateNotifSetting(
    payload: Partial<NotificationSettings>,
    localStorageKey: string,
    next: boolean,
    revert: () => void,
  ) {
    if (typeof window !== 'undefined') {
      localStorage.setItem(localStorageKey, String(next));
    }
    try {
      const { data } = await api.put('/notifications/settings', payload);
      if (data.ok && data.user) {
        onUserUpdated(data.user);
      }
    } catch (err: unknown) {
      revert();
      if (typeof window !== 'undefined') {
        localStorage.setItem(localStorageKey, String(!next));
      }
      console.error('Failed to update notification settings:', err);
    }
  }

  return (
    <div>
      <h2 className="settings-section-title">Notification Preferences</h2>
      <p className="settings-section-desc">
        Manage sound alerts, channel message notifications, and performance sync options.
      </p>

      <div className="settings-toggle-group">
        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Group Conversation Notifications</h3>
            <p>Receive notifications for new messages in public and private channels.</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={groupNotifications}
              onChange={() => {
                const prev = groupNotifications;
                const next = !prev;
                setGroupNotifications(next);
                updateNotifSetting({ groupNotifications: next }, 'settings_groupNotif', next, () => setGroupNotifications(prev));
              }}
            />
            <span className="toggle-slider" />
          </label>
        </div>

        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Direct Message Notifications</h3>
            <p>Receive alerts for incoming 1-on-1 direct messages and requests.</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={dmNotifications}
              onChange={() => {
                const prev = dmNotifications;
                const next = !prev;
                setDmNotifications(next);
                updateNotifSetting({ directNotifications: next }, 'settings_dmNotif', next, () => setDmNotifications(prev));
              }}
            />
            <span className="toggle-slider" />
          </label>
        </div>

        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Background Message Sync</h3>
            <p>Sync messages automatically in the background for faster chat load performance.</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={backgroundSync}
              onChange={() => {
                const prev = backgroundSync;
                const next = !prev;
                setBackgroundSync(next);
                updateNotifSetting({ backgroundSync: next }, 'settings_bgSync', next, () => setBackgroundSync(prev));
              }}
            />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>
    </div>
  );
};

export default NotificationsSettingsSection;
