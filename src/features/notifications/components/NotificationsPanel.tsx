import {
  getNotificationFilterCounts,
  type NotificationFilter,
} from '../utils/notificationHelpers';
import type { NotificationItem } from '../../../types';

interface NotificationsPanelProps {
  notifications?: NotificationItem[];
  unreadCount?: number;
  activeFilter?: NotificationFilter;
  onSelectFilter: (filter: NotificationFilter) => void;
  onMarkAllRead?: () => void;
  onClearAll?: () => void;
}

const FILTER_OPTIONS: Array<{ key: NotificationFilter; label: string }> = [
  { key: 'all', label: 'All Activity' },
  { key: 'unread', label: 'Unread' },
  { key: 'mention', label: 'Mentions (@)' },
  { key: 'dm', label: 'Direct Messages' },
  { key: 'system', label: 'System & Alerts' },
];

export function NotificationsPanel({
  notifications = [],
  unreadCount = 0,
  activeFilter = 'all',
  onSelectFilter,
  onMarkAllRead,
  onClearAll,
}: NotificationsPanelProps) {
  const filterCounts = getNotificationFilterCounts(notifications);

  return (
    <div className="notif-panel">
      <div className="notif-panel-header">
        <div className="notif-header-title">
          <h2>Notifications</h2>
          {unreadCount > 0 && <span className="notif-unread-badge">{unreadCount}</span>}
        </div>
        <div className="notif-header-actions">
          {unreadCount > 0 && (
            <button className="notif-action-btn" onClick={onMarkAllRead} title="Mark all as read">
              Check Read
            </button>
          )}
          {notifications.length > 0 && (
            <button className="notif-action-btn danger" onClick={onClearAll} title="Clear all notifications">
              Clear All
            </button>
          )}
        </div>
      </div>

      <div className="notif-filter-list">
        {FILTER_OPTIONS.map(({ key, label }) => (
          <button
            key={key}
            className={`notif-filter-item ${activeFilter === key ? 'active' : ''}`}
            onClick={() => onSelectFilter(key)}
          >
            <span className="filter-label">{label}</span>
            <span className={`filter-count ${key === 'unread' && unreadCount > 0 ? 'unread' : ''}`}>
              {filterCounts[key]}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
