import { useState } from 'react';
import { MessageSquare, Phone, Bell, ArrowLeft, Search } from 'lucide-react';
import { formatCardTime } from '../../../shared/utils/dateUtils';
import {
  filterNotifications,
  getNotificationFilterCounts,
  type NotificationFilter,
} from '../utils/notificationHelpers';
import type { NotificationItem } from '../../../types';

interface NotificationsMainViewProps {
  notifications?: NotificationItem[];
  unreadCount?: number;
  filter?: NotificationFilter;
  onSelectFilter?: (filter: NotificationFilter) => void;
  onMarkRead?: (id: string) => void;
  onDeleteNotif?: (id: string) => void;
  onMarkAllRead?: () => void;
  onClearAll?: () => void;
  onNavigateToRoom?: (roomId: string) => void;
  onBack?: () => void;
}

const FILTER_TABS: Array<{ key: NotificationFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'unread', label: 'Unread' },
  { key: 'mention', label: 'Mentions' },
  { key: 'dm', label: 'DMs' },
  { key: 'system', label: 'System' },
];

function TypeBadge({ type }: { type: string }) {
  switch (type) {
    case 'mention':
      return <span className="notif-icon-badge mention">@</span>;
    case 'dm':
      return (
        <span className="notif-icon-badge dm">
          <MessageSquare size={14} />
        </span>
      );
    case 'call':
      return (
        <span className="notif-icon-badge call">
          <Phone size={14} />
        </span>
      );
    default:
      return (
        <span className="notif-icon-badge info">
          <Bell size={14} />
        </span>
      );
  }
}

export function NotificationsMainView({
  notifications = [],
  unreadCount = 0,
  filter = 'all',
  onSelectFilter,
  onMarkRead,
  onDeleteNotif,
  onMarkAllRead,
  onClearAll,
  onNavigateToRoom,
  onBack,
}: NotificationsMainViewProps) {
  const [search, setSearch] = useState('');
  const [localFilter, setLocalFilter] = useState<NotificationFilter>(filter);

  const activeFilter = onSelectFilter ? filter : localFilter;
  const handleSelectFilter = (newFilter: NotificationFilter) => {
    if (onSelectFilter) onSelectFilter(newFilter);
    else setLocalFilter(newFilter);
  };

  const filterCounts = getNotificationFilterCounts(notifications);
  const filtered = filterNotifications(notifications, activeFilter, search);
  const effectiveUnread = unreadCount || filterCounts.unread;

  return (
    <div className="notif-main-view">
      <header className="chat-header">
        <div className="header-left">
          {onBack && (
            <button className="mobile-back-btn" onClick={onBack} title="Back to Channels">
              <ArrowLeft size={20} strokeWidth={2.5} />
            </button>
          )}
          <div
            className="header-avatar-badge"
            style={{ background: 'var(--color-yellow)', color: 'var(--color-black)' }}
          >
            <Bell size={20} strokeWidth={2.2} />
          </div>
          <div className="header-room-info">
            <h2 className="header-room-name">Notifications</h2>
            {effectiveUnread > 0 && (
              <span className="notif-header-unread-tag">{effectiveUnread} unread</span>
            )}
          </div>
        </div>

        <div className="header-right">
          {effectiveUnread > 0 && onMarkAllRead && (
            <button
              className="button-secondary-pill"
              onClick={onMarkAllRead}
              title="Mark all notifications as read"
            >
              Check Read
            </button>
          )}
          {notifications.length > 0 && onClearAll && (
            <button
              className="button-secondary-pill notif-clear-btn"
              onClick={onClearAll}
              title="Clear all notifications"
            >
              Clear All
            </button>
          )}
        </div>
      </header>

      <div className="notif-controls-wrapper">
        <div className="notif-search-bar">
          <Search size={14} strokeWidth={2} />
          <input
            placeholder="Search notifications..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button className="notif-search-clear" onClick={() => setSearch('')}>
              &times;
            </button>
          )}
        </div>

        <div className="notif-tabs">
          {FILTER_TABS.map(({ key, label }) => {
            const count = filterCounts[key];
            return (
              <button
                key={key}
                className={`notif-tab ${activeFilter === key ? 'active' : ''}`}
                onClick={() => handleSelectFilter(key)}
              >
                <span>{label}</span>
                {key === 'unread' ? (
                  count > 0 && <span className="notif-tab-count unread">{count}</span>
                ) : (
                  <span className="notif-tab-count">{count}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="notif-feed-list">
        {filtered.length === 0 ? (
          <div className="notif-empty-card">
            <div className="notif-empty-icon-wrap">
              <Bell size={36} strokeWidth={2} />
            </div>
            <h4>No Notifications Found</h4>
            <p>You&apos;re all caught up! New mentions, direct messages, and call alerts will appear here.</p>
          </div>
        ) : (
          filtered.map((item) => {
            const timeStr = formatCardTime(item.createdAt);

            return (
              <div
                key={item.id}
                className={`notif-card-item ${!item.read ? 'unread' : ''}`}
                onClick={() => {
                  if (!item.read) onMarkRead?.(item.id);
                  if (item.roomId) onNavigateToRoom?.(item.roomId);
                }}
              >
                <div className="notif-card-left">
                  <TypeBadge type={item.type} />
                </div>

                <div className="notif-card-content">
                  <div className="notif-card-header">
                    <span className="notif-item-title">{item.title}</span>
                    <span className="notif-item-time">{timeStr}</span>
                  </div>

                  <p className="notif-item-body">{item.message}</p>

                  <div className="notif-card-footer">
                    {!item.read && <span className="notif-unread-dot">● New</span>}

                    <div className="notif-card-actions">
                      {!item.read && (
                        <button
                          className="notif-btn-action"
                          onClick={(e) => {
                            e.stopPropagation();
                            onMarkRead?.(item.id);
                          }}
                        >
                          Mark as read
                        </button>
                      )}
                      <button
                        className="notif-btn-action delete"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteNotif?.(item.id);
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

