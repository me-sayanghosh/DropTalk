import type { NotificationItem } from '../../../types';

export type NotificationFilter = 'all' | 'unread' | 'mention' | 'dm' | 'system';

export function getNotificationFilterCounts(notifications: NotificationItem[]) {
  return {
    all: notifications.length,
    unread: notifications.filter((n) => !n.read).length,
    mention: notifications.filter((n) => n.type === 'mention').length,
    dm: notifications.filter((n) => n.type === 'dm').length,
    system: notifications.filter((n) => n.type === 'system' || (n.type as string) === 'info').length,
  };
}

export function filterNotifications(
  notifications: NotificationItem[],
  activeFilter: NotificationFilter,
  search: string,
): NotificationItem[] {
  const q = search.trim().toLowerCase();
  return notifications.filter((n) => {
    if (activeFilter === 'unread' && n.read) return false;
    if (activeFilter === 'mention' && n.type !== 'mention') return false;
    if (activeFilter === 'dm' && n.type !== 'dm') return false;
    if (activeFilter === 'system' && n.type !== 'system' && (n.type as string) !== 'info') return false;

    if (!q) return true;
    return n.title?.toLowerCase().includes(q) || n.message?.toLowerCase().includes(q);
  });
}
