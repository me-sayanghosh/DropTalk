'use client';

import React, { useState } from 'react';
import type { NotificationSettings, User } from '../../../types';
import { api } from '../../../shared/utils/api';

interface NotificationsSettingsSectionProps {
  onUserUpdated: (user: User) => void;
}

export const NotificationsSettingsSection: React.FC<NotificationsSettingsSectionProps> = ({
  onUserUpdated,
}) => {
  const [groupNotifications, setGroupNotifications] = useState(() =>
    typeof window === 'undefined' ? true : localStorage.getItem('settings_groupNotif') !== 'false'
  );
  const [dmNotifications, setDmNotifications] = useState(() =>
    typeof window === 'undefined' ? true : localStorage.getItem('settings_dmNotif') !== 'false'
  );
  const [backgroundSync, setBackgroundSync] = useState(() =>
    typeof window === 'undefined' ? true : localStorage.getItem('settings_bgSync') !== 'false'
  );

  async function updateNotifSetting(
    payload: Partial<NotificationSettings>,
    localStorageKey: string,
    next: boolean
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
                const next = !groupNotifications;
                setGroupNotifications(next);
                updateNotifSetting({ groupNotifications: next }, 'settings_groupNotif', next);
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
                const next = !dmNotifications;
                setDmNotifications(next);
                updateNotifSetting({ directNotifications: next }, 'settings_dmNotif', next);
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
                const next = !backgroundSync;
                setBackgroundSync(next);
                updateNotifSetting({ backgroundSync: next }, 'settings_bgSync', next);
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
