import { useState, useEffect, useCallback, useRef } from 'react';
import type { Socket } from 'socket.io-client';
import { api } from '../../shared/utils/api';
import { getSocket, onSocketChange } from '../../shared/utils/socket';
import { playNotificationSound, showDesktopNotification } from '../../shared/utils/webNotifications';
import { useToast } from '../../shared/context/ToastContext';
import type { User, NotificationItem } from '../../types';

export function useNotifications(user?: User | null) {
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const notificationsRef = useRef<NotificationItem[]>(notifications);
  useEffect(() => {
    notificationsRef.current = notifications;
  }, [notifications]);
  const [activeSocket, setActiveSocket] = useState<Socket | null>(() => getSocket());
  const { showToast } = useToast();

  useEffect(() => {
    const unsubscribe = onSocketChange((sock) => {
      setActiveSocket(sock);
    });
    setActiveSocket(getSocket());
    return unsubscribe;
  }, []);

  const fetchNotifications = useCallback(async () => {
    if (!user) return;
    try {
      const res = await api.get<{ notifications?: NotificationItem[]; unreadCount?: number }>('/notifications');
      setNotifications(res.data.notifications || []);
      setUnreadCount(res.data.unreadCount || 0);
    } catch (err) {
      console.warn('Failed to fetch notifications:', err);
    }
  }, [user]);

  useEffect(() => {
    fetchNotifications();
  }, [fetchNotifications]);

  useEffect(() => {
    if (!user) return;
    const socket = activeSocket || getSocket();
    if (!socket) return;

    function handleNewNotif(notif: NotificationItem) {
      setNotifications((prev) => [notif, ...prev.filter((n) => n.id !== notif.id)]);
      setUnreadCount((prev) => prev + 1);

      playNotificationSound();

      const category =
        notif.type === 'dm' || notif.type === 'channel' || notif.type === 'mention'
          ? notif.type
          : 'info';
      showToast({
        title: notif.title,
        snippet: notif.message,
        category,
        type: notif.type,
      });

      showDesktopNotification(notif.title, {
        body: notif.message,
        onClick: () => {
          if (typeof window !== 'undefined') {
            window.focus();
          }
        },
      });
    }

    socket.on('notification:new', handleNewNotif);
    return () => {
      socket.off('notification:new', handleNewNotif);
    };
  }, [user, activeSocket, showToast]);

  const markRead = useCallback(async (id: string) => {
    try {
      await api.put(`/notifications/${id}/read`);
      setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
      setUnreadCount((prev) => Math.max(0, prev - 1));
    } catch (err) {
      console.error('Failed to mark read:', err);
    }
  }, []);

  const markAllRead = useCallback(async () => {
    try {
      await api.put('/notifications/read-all');
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      setUnreadCount(0);
    } catch (err) {
      console.error('Failed to mark all read:', err);
    }
  }, []);

  const removeNotificationsForRoom = useCallback(
    async (roomId?: string) => {
      if (!roomId || !user) return;
      try {
        const removedUnread = notificationsRef.current.filter((n) => n.roomId === roomId && !n.read).length;
        setNotifications((prev) => prev.filter((n) => n.roomId !== roomId));
        if (removedUnread > 0) {
          setUnreadCount((count) => Math.max(0, count - removedUnread));
        }
        await api.delete(`/notifications/room/${roomId}`);
      } catch (err) {
        console.warn('Failed to remove room notifications:', err);
      }
    },
    [user],
  );

  const deleteNotification = useCallback(
    async (id: string) => {
      if (!id || !user) return;
      try {
        const target = notificationsRef.current.find((n) => n.id === id);
        setNotifications((prev) => prev.filter((n) => n.id !== id));
        if (target && !target.read) {
          setUnreadCount((count) => Math.max(0, count - 1));
        }
        await api.delete(`/notifications/${id}`);
      } catch (err) {
        console.warn('Failed to delete notification:', err);
      }
    },
    [user],
  );

  const clearAllNotifications = useCallback(async () => {
    if (!user) return;
    try {
      setNotifications([]);
      setUnreadCount(0);
      await api.delete('/notifications/clear-all');
    } catch (err) {
      console.warn('Failed to clear all notifications:', err);
    }
  }, [user]);

  return {
    notifications,
    unreadCount,
    markRead,
    markAllRead,
    removeNotificationsForRoom,
    deleteNotification,
    clearAllNotifications,
    refetchNotifications: fetchNotifications,
  };
}
