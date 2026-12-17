import { io, Socket } from 'socket.io-client';
import { SERVER_URL, STORAGE_KEYS } from './constants';
import { api, refreshAuthTokens } from './api';
import type { Message } from '../../types';

interface SocketAckResponse<T = Message> {
  ok?: boolean;
  error?: string;
  message?: T;
}

interface OutgoingMessagePayload {
  roomId?: string;
  text?: string;
  [key: string]: unknown;
}

interface SocketAuthData {
  token?: string;
}

let socket: Socket | null = null;
const reconnectCallbacks = new Set<() => void>();
const socketChangeListeners = new Set<(sock: Socket | null) => void>();

function notifySocketChange(): void {
  socketChangeListeners.forEach((cb) => {
    try {
      cb(socket);
    } catch {
      // ignore subscriber errors
    }
  });
}

export function onSocketChange(callback: (sock: Socket | null) => void): () => void {
  socketChangeListeners.add(callback);
  return () => {
    socketChangeListeners.delete(callback);
  };
}

interface OfflineQueueItem {
  event: string;
  data: OutgoingMessagePayload;
  timestamp: number;
}

function getOfflineQueue(): OfflineQueueItem[] {
  if (typeof window === 'undefined') return [];
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.OFFLINE_QUEUE) || '[]');
  } catch {
    return [];
  }
}

function setOfflineQueue(queue: OfflineQueueItem[]): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STORAGE_KEYS.OFFLINE_QUEUE, JSON.stringify(queue));
}

function enqueueOffline(event: string, data: OutgoingMessagePayload): void {
  const queue = getOfflineQueue();
  queue.push({ event, data, timestamp: Date.now() });
  setOfflineQueue(queue);
}

export function isSocketConnected(): boolean {
  return Boolean(socket && socket.connected);
}

let isFlushingOfflineQueue = false;

function offlineItemKey(item: OfflineQueueItem): string {
  return `${item.timestamp}|${item.event}|${String(item.data?.clientMsgId ?? '')}`;
}

async function flushOfflineQueue(): Promise<void> {
  // Overlapping flushes (rapid reconnects) would replay the same items twice.
  if (isFlushingOfflineQueue) return;
  const queue = getOfflineQueue();
  if (queue.length === 0) return;
  isFlushingOfflineQueue = true;
  try {
    await flushQueueItems(queue);
  } finally {
    isFlushingOfflineQueue = false;
  }
}

async function flushQueueItems(queue: OfflineQueueItem[]): Promise<void> {

  const sorted = queue.sort((a, b) => a.timestamp - b.timestamp);
  const remaining: OfflineQueueItem[] = [];
  const httpPromises: Promise<void>[] = [];

  for (const item of sorted) {
    if (socket && socket.connected) {
      socket.emit(item.event, item.data, (resp: SocketAckResponse) => {
        if (!resp?.ok) console.warn('offline queue send failed:', item.event, resp?.error);
      });
    } else if (item.event === 'message:send' && item.data?.roomId) {
      httpPromises.push(
        api
          .post(`/rooms/${item.data.roomId}/messages`, item.data)
          .then(() => undefined)
          .catch((err: unknown) => {
            console.warn('HTTP offline queue flush failed:', err instanceof Error ? err.message : err);
            remaining.push(item);
          }),
      );
    } else {
      remaining.push(item);
    }
  }

  if (httpPromises.length > 0) {
    await Promise.allSettled(httpPromises);
  }

  // Messages may have been queued while the HTTP flush was awaiting. Re-read the
  // stored queue and only drop the items we actually delivered, instead of
  // overwriting it with a stale snapshot (which silently lost those messages).
  const attemptedKeys = new Set(sorted.map(offlineItemKey));
  const retainedKeys = new Set(remaining.map(offlineItemKey));
  const latest = getOfflineQueue();
  setOfflineQueue(
    latest.filter((item) => {
      const key = offlineItemKey(item);
      return !attemptedKeys.has(key) || retainedKeys.has(key);
    }),
  );
}

export function sendOffline(event: string, data: OutgoingMessagePayload): void {
  if (socket && socket.connected) {
    socket.emit(event, data, (resp: SocketAckResponse) => {
      if (!resp?.ok) {
        console.warn('send failed, queuing offline:', event, resp?.error);
        enqueueOffline(event, data);
      }
    });
  } else if (event === 'message:send' && data?.roomId) {
    api.post(`/rooms/${data.roomId}/messages`, data).catch((err: unknown) => {
      console.warn('HTTP fallback send failed, queuing offline:', err instanceof Error ? err.message : err);
      enqueueOffline(event, data);
    });
  } else {
    enqueueOffline(event, data);
  }
}

async function sendWithHttpFallback<T = Message>(
  httpEndpoint: string,
  httpBody: OutgoingMessagePayload,
  socketPayload: OutgoingMessagePayload,
): Promise<T> {
  const postViaHttp = async () => {
    const res = await api.post<{ message?: T } & T>(httpEndpoint, httpBody);
    return res.data?.message || (res.data as T);
  };

  const currentSocket = getSocket();
  if (currentSocket && currentSocket.connected) {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          postViaHttp().then(resolve).catch(reject);
        }
      }, 2500);

      currentSocket.emit('message:send', socketPayload, (resp: SocketAckResponse<T>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (resp?.ok && resp.message) {
          resolve(resp.message);
        } else if (resp?.error) {
          reject(new Error(resp.error));
        } else {
          postViaHttp().then(resolve).catch(reject);
        }
      });
    });
  }

  return postViaHttp();
}

export async function sendRoomMessage(payload: OutgoingMessagePayload): Promise<Message> {
  return sendWithHttpFallback<Message>(`/rooms/${payload.roomId}/messages`, payload, payload);
}

export async function sendDMMessageHttp(roomId: string, payload: OutgoingMessagePayload): Promise<Message> {
  return sendWithHttpFallback<Message>(`/dm/${roomId}/messages`, payload, { roomId, ...payload });
}

function getLastSeenMap(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.LAST_SEEN) || '{}');
  } catch {
    return {};
  }
}

function saveLastSeenMap(map: Record<string, string>): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STORAGE_KEYS.LAST_SEEN, JSON.stringify(map));
}

export function setLastSeenMessage(roomId: string, messageId: string): void {
  const map = getLastSeenMap();
  map[roomId] = messageId;
  saveLastSeenMap(map);
}

export function getLastSeenMessages(): Record<string, string> {
  return getLastSeenMap();
}

export function onReconnect(callback: () => void): () => void {
  reconnectCallbacks.add(callback);
  return () => {
    reconnectCallbacks.delete(callback);
  };
}

export function connectSocket(accessToken: string): Socket | null {
  if (typeof window === 'undefined') return null;

  if (socket && (socket.auth as SocketAuthData | undefined)?.token === accessToken) {
    if (socket.connected || socket.active) return socket;
  }
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }

  socket = io(SERVER_URL, {
    auth: { token: accessToken },
    transports: ['websocket', 'polling'],
    reconnection: true,
    // Keep retrying: giving up after a few attempts left clients permanently
    // offline after a brief server restart or network outage until a page reload.
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });

  socket.on('connect', () => {
    flushOfflineQueue();
    notifySocketChange();
    reconnectCallbacks.forEach((cb) => {
      try {
        cb();
      } catch (err) {
        console.error('[socket] reconnect callback error:', err);
      }
    });
  });

  socket.on('connect_error', async (err: Error) => {
    if (err.message === 'unauthorized' || err.message === 'user not found') {
      try {
        const { accessToken } = await refreshAuthTokens();
        if (socket) {
          (socket.auth as SocketAuthData).token = accessToken;
          socket.disconnect().connect();
        }
      } catch {
        socket?.disconnect();
      }
    }
  });

  notifySocketChange();
  return socket;
}

export function updateSocketToken(newToken: string): void {
  if (!socket) return;
  (socket.auth as SocketAuthData).token = newToken;
  if (!socket.connected) {
    socket.connect();
  }
}

export function getSocket(): Socket | null {
  return socket;
}

export function disconnectSocket(): void {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
  reconnectCallbacks.clear();
  notifySocketChange();
}

if (typeof window !== 'undefined') {
  window.addEventListener('app:hard-logout', () => {
    disconnectSocket();
  });
}
