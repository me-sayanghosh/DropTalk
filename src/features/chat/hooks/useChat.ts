import { useEffect, useRef, useState, useCallback } from 'react';
import type { Socket } from 'socket.io-client';
import { useAuth } from '../../../shared/context/AuthContext';
import {
  getSocket,
  sendRoomMessage,
  isSocketConnected,
  setLastSeenMessage,
  getLastSeenMessages,
  onReconnect,
  api,
  playNotificationSound,
  showDesktopNotification,
  STORAGE_KEYS,
} from '../../../shared/utils';
import { onSocketChange } from '../../../shared/utils/socket';
import {
  getPublicKeyJwk,
  encryptRoomKey,
  decryptRoomKey,
  generateRoomKey,
  MAX_TYPED_MESSAGE_LENGTH,
  encryptText,
  decryptRoomText,
  storeRoomKey,
  getRoomKey,
  getRoomKeyEpoch,
  getRoomKeyring,
  noteRoomEpoch,
  isRoomKeyStale,
  clearRoomKey,
} from '../../../shared/utils/crypto';
import { toWireAttachment } from '../../../shared/utils/attachmentCrypto';
import { loadMemberIdentities, publishIdentityKey } from '../../../shared/utils/safetyNumber';
import { startDM } from '../../../shared/utils/dmCrypto';
import { sealReaction, useOpenedReactions } from '../../../shared/utils/sealedReactions';
import { applyExtras, hasExtras, openExtras, sealExtras, type MessageExtras } from '../../../shared/utils/sealedExtras';
import { extractMentionIds } from '../../../shared/utils/mentionIds';
import { cacheManager } from '../../../shared/utils/cacheManager';
import type {
  Room,
  Message,
  RoomMember,
  PresenceEntry,
  TypingUser,
  RoomType,
  Attachment,
  Reaction,
} from '../../../types';

export interface MentionAlert {
  roomId: string;
  roomName: string;
  fromUsername: string;
  text: string;
  messageId?: string;
}

export interface OnlineUser {
  id: string;
  username: string;
}

export interface ReplyToSummary {
  id?: string;
  senderUsername?: string;
  text?: string;
}

export interface ChatLocation {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

export interface VoiceNoteMeta {
  voiceDuration?: number;
  voiceWaveform?: number[];
}

export interface ForwardTarget {
  type: 'channel' | 'dm' | string;
  id: string;
}

type PresenceMapRecord = PresenceEntry & { username?: string };

function extractMessageSenderId(m: Message): string | null {
  if (m.senderId) return m.senderId;
  if (typeof m.sender === 'object' && m.sender !== null) {
    return m.sender.id || m.sender._id || null;
  }
  return typeof m.sender === 'string' ? m.sender : null;
}

const ENCRYPTED_PREVIEW = 'Encrypted message';

interface KeyRequestResponse {
  ok?: boolean;
  hasKey?: boolean;
  epoch?: number;
  rotationNeeded?: boolean;
  encryptedKeys?: Array<{ key: string; epoch?: number }>;
}

function emitWithAck<T extends Record<string, unknown>>(
  socket: { emit: (event: string, ...args: unknown[]) => unknown },
  event: string,
  payload: unknown,
  timeoutMs = 5000,
): Promise<({ ok?: boolean; error?: string } & T) | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    socket.emit(event, payload, (resp: ({ ok?: boolean; error?: string } & T) | undefined) => {
      clearTimeout(timer);
      resolve(resp || null);
    });
  });
}

async function importStoredRsaPrivateKey(): Promise<CryptoKey | null> {
  if (typeof window === 'undefined') return null;
  const stored = localStorage.getItem(STORAGE_KEYS.RSA_KEYS);
  if (!stored) return null;
  const { privateKeyJwk } = JSON.parse(stored) as { privateKeyJwk?: JsonWebKey };
  if (!privateKeyJwk) return null;
  return window.crypto.subtle.importKey(
    'jwk',
    privateKeyJwk,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );
}

export default function useChat() {
  const { user, logout } = useAuth();
  const [rooms, setRooms] = useState<Room[]>(() => cacheManager.getRoomsCache() || []);
  const [roomsLoading, setRoomsLoading] = useState<boolean>(
    () => (cacheManager.getRoomsCache() || []).length === 0,
  );
  const [currentRoom, setCurrentRoom] = useState<Room | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [online, setOnline] = useState<OnlineUser[]>([]);
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [showMembers, setShowMembers] = useState(false);
  const [showPresence, setShowPresence] = useState(false);
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);
  const [presenceMap, setPresenceMap] = useState<Record<string, PresenceMapRecord>>({});
  const [readReceipts, setReadReceipts] = useState<Record<string, string>>({});
  const [threadMessage, setThreadMessage] = useState<Message | null>(null);
  const [threadCounts, setThreadCounts] = useState<Record<string, number>>({});
  const [decryptedMessages, setDecryptedMessages] = useState<Record<string, string>>({});
  const [decryptedExtras, setDecryptedExtras] = useState<Record<string, MessageExtras>>({});
  const openedReactions = useOpenedReactions(currentRoom?.type === 'private' ? currentRoom.id : null, messages);
  const [keyStatus, setKeyStatus] = useState<string | null>(null);
  const [editingMessage, setEditingMessage] = useState<Message | null>(null);
  const [currentInput, setCurrentInput] = useState('');
  const [memberRooms, setMemberRooms] = useState<Set<string>>(new Set());
  const memberRoomsRef = useRef<Set<string>>(new Set());
  const [pendingRooms, setPendingRooms] = useState<Set<string>>(new Set());
  const [replyTo, setReplyTo] = useState<ReplyToSummary | null>(null);
  const [replyToData, setReplyToData] = useState<Record<string, ReplyToSummary>>({});
  const [membersMap, setMembersMap] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<string | null>(null);
  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({});
  const [mentionAlerts, setMentionAlerts] = useState<MentionAlert[]>([]);

  const socketRef = useRef<Socket | null>(null);
  const [activeSocket, setActiveSocket] = useState<Socket | null>(() => getSocket());
  useEffect(() => {
    const unsubscribe = onSocketChange((sock) => {
      socketRef.current = sock;
      setActiveSocket(sock);
    });
    const current = getSocket();
    socketRef.current = current;
    setActiveSocket(current);
    return unsubscribe;
  }, []);
  const roomsRef = useRef<Room[]>(rooms);
  useEffect(() => {
    roomsRef.current = rooms;
  }, [rooms]);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isTypingRef = useRef(false);
  const userRef = useRef(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);
  const decryptedMessagesRef = useRef(decryptedMessages);
  useEffect(() => {
    decryptedMessagesRef.current = decryptedMessages;
  }, [decryptedMessages]);
  const currentRoomRef = useRef<string | null>(null);
  useEffect(() => {
    currentRoomRef.current = currentRoom?.id || null;
  }, [currentRoom]);

  const rotatingRoomsRef = useRef<Set<string>>(new Set());
  const membersRef = useRef<RoomMember[]>(members);
  useEffect(() => {
    membersRef.current = members;
  }, [members]);

  const messagesRef = useRef<Message[]>(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const isPrivate = currentRoom?.type === 'private';
  const hasKey = isPrivate && currentRoom?.id ? !!getRoomKey(currentRoom.id) && !isRoomKeyStale(currentRoom.id) : false;

  useEffect(() => {
    const map: Record<string, string> = {};
    for (const m of members) {
      if (m.username) {
        map[m.user] = m.username;
      }
    }
    setMembersMap(map);
  }, [members]);

  useEffect(() => {
    const map: Record<string, ReplyToSummary> = {};
    for (const m of messages) {
      if (m.replyTo && m.replyToData) {
        map[m.replyTo] = m.replyToData;
      }
    }
    setReplyToData(map);
  }, [messages]);

  const fetchRooms = useCallback(() => {
    api
      .get<{ rooms?: Room[]; memberships?: string[]; pending?: string[] }>('/rooms')
      .then((r) => {
        const fetchedRooms = r.data.rooms || [];
        setRooms(fetchedRooms);
        cacheManager.setRoomsCache(fetchedRooms);
        const nextMemberSet = new Set(r.data.memberships || []);
        memberRoomsRef.current = nextMemberSet;
        setMemberRooms(nextMemberSet);
        setPendingRooms(new Set(r.data.pending || []));
        if (fetchedRooms.length > 0 && !currentRoomRef.current) {
          let targetRoom: Room | undefined;
          if (typeof window !== 'undefined') {
            const match = window.location.pathname.match(/\/channels\/([^/?#]+)/);
            if (match?.[1]) {
              targetRoom = fetchedRooms.find((room) => room.id === match[1] || room._id === match[1]);
            }
          }
          if (!targetRoom) {
            targetRoom =
              fetchedRooms.find((room) => (r.data.memberships || []).includes(room.id)) ||
              fetchedRooms[0];
          }
          if (targetRoom) {
            selectRoom(targetRoom);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        setRoomsLoading(false);
      });
  }, []);

  useEffect(() => {
    fetchRooms();
  }, [fetchRooms]);

  async function maybeDecrypt(roomId: string, message: Message) {
    if (!getRoomKey(roomId) || (!message.text && !message.extras) || message.deleted) return;
    if (message.extras) {
      const opened = await openExtras(roomId, message.extras);
      if (opened) setDecryptedExtras((prev) => ({ ...prev, [message.id]: opened }));
    }
    if (!message.text) return;
    try {
      const text = await decryptRoomText(roomId, message.text);
      setDecryptedMessages((prev) => ({ ...prev, [message.id]: text }));
    } catch {
      setDecryptedMessages((prev) => ({ ...prev, [message.id]: '[decryption failed]' }));
    }
  }

  function decryptLoadedMessages(roomId: string, loaded: Message[]) {
    for (const msg of loaded) {
      if (!msg.deleted && (msg.text || msg.extras)) {
        maybeDecrypt(roomId, msg);
      }
    }
  }

  /** Tell the user when a member's key differs from the one they saw before. */
  async function warnAboutChangedKeys(roomId: string) {
    try {
      const changed = (await loadMemberIdentities(roomId)).filter(
        (m) => m.trust === 'changed' && m.userId !== userRef.current?.id,
      );
      if (changed.length > 0) {
        setToast(
          `${changed.map((m) => `@${m.username}`).join(', ')}'s encryption key changed. Check their safety number in the members list.`,
        );
      }
    } catch {
      // not a member, offline, or no keys published yet
    }
  }

  async function initiateKeyExchange(roomId: string): Promise<void> {
    const socket = getSocket();
    if (!socket) return;

    const publicKeyJwk = await getPublicKeyJwk();
    if (publicKeyJwk) void publishIdentityKey(publicKeyJwk);
    void warnAboutChangedKeys(roomId);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const timer = setTimeout(done, 2000);

      socket.emit(
        'room:key-request',
        { roomId, publicKeyJwk },
        async (resp: KeyRequestResponse) => {
          clearTimeout(timer);
          if (!resp?.ok) {
            done();
            return;
          }
          noteRoomEpoch(roomId, resp.epoch);
          try {
            const privKey = await importStoredRsaPrivateKey();
            if (!privKey) {
              done();
              return;
            }
            // One envelope per epoch: older ones keep history readable, the newest is
            // the key for new messages.
            let stored = 0;
            for (const enc of resp.encryptedKeys || []) {
              try {
                storeRoomKey(roomId, await decryptRoomKey(privKey, enc.key), enc.epoch || 1);
                stored++;
              } catch {
                // Envelope was wrapped for a key pair we no longer have; skip it.
              }
            }
            if (stored > 0) decryptLoadedMessages(roomId, messagesRef.current);

            if (getRoomKeyEpoch(roomId) >= (resp.epoch || 1)) {
              setKeyStatus('ready');
            } else if (resp.hasKey) {
              setKeyStatus('error');
            } else {
              setKeyStatus('waiting');
            }
          } catch (err) {
            console.error('key decrypt failed:', err);
            setKeyStatus('error');
          }
          if (resp.rotationNeeded) {
            void rotateRoomKeyRef.current(roomId);
          }
          done();
        },
      );
    });
  }

  async function handleKeyReceive({ roomId, encryptedKey, epoch }: { roomId: string; encryptedKey: string; epoch?: number }) {
    try {
      const privateKey = await importStoredRsaPrivateKey();
      if (!privateKey) return;
      const aesKey = await decryptRoomKey(privateKey, encryptedKey);
      storeRoomKey(roomId, aesKey, epoch || 1);

      if (roomId === currentRoomRef.current) {
        setKeyStatus(isRoomKeyStale(roomId) ? 'waiting' : 'ready');
        decryptLoadedMessages(roomId, messagesRef.current);
      }
      // The server already stored this envelope for us when it was shared.
    } catch (err) {
      console.error('key receive decrypt failed:', err);
    }
  }

  const handleKeyReceiveRef = useRef(handleKeyReceive);
  handleKeyReceiveRef.current = handleKeyReceive;

  function isRoomAdmin(roomId: string): boolean {
    const myId = userRef.current?.id;
    if (!myId) return false;
    const fromRooms = (roomsRef.current.find((r) => r.id === roomId)?.members as RoomMember[] | undefined) ?? [];
    const list = roomId === currentRoomRef.current && membersRef.current.length > 0 ? membersRef.current : fromRooms;
    const role = list.find((m) => m.user === myId)?.role;
    return role === 'owner' || role === 'moderator';
  }

  /**
   * After a member was removed, an admin generates the next room key and wraps it for
   * every member who is online. Members who were offline get it through the usual
   * key-share flow when they next open the room.
   */
  async function rotateRoomKey(roomId: string): Promise<void> {
    const socket = getSocket();
    if (!socket || rotatingRoomsRef.current.has(roomId)) return;
    if (!isRoomAdmin(roomId)) return;
    rotatingRoomsRef.current.add(roomId);
    try {
      const pub = await emitWithAck<{ keys?: Array<{ userId: string; publicKeyJwk: JsonWebKey }>; epoch?: number }>(
        socket,
        'room:key-public-keys',
        { roomId },
      );
      if (!pub?.ok || !pub.epoch) return;

      const targets = new Map<string, JsonWebKey>();
      for (const k of pub.keys || []) targets.set(k.userId, k.publicKeyJwk);
      const myId = userRef.current?.id;
      const myPublic = await getPublicKeyJwk();
      if (myId && myPublic) targets.set(myId, myPublic);

      const aesKey = await generateRoomKey();
      const keys: Array<{ userId: string; encryptedKey: string }> = [];
      for (const [userId, jwk] of targets) {
        try {
          keys.push({ userId, encryptedKey: await encryptRoomKey(jwk, aesKey) });
        } catch {
          // A member with an unusable public key gets the key via key-share later.
        }
      }

      const res = await emitWithAck<{ epoch?: number }>(socket, 'room:key-rotate', {
        roomId,
        epoch: pub.epoch,
        keys,
      });
      if (res?.ok && res.epoch) {
        storeRoomKey(roomId, aesKey, res.epoch);
        if (roomId === currentRoomRef.current) {
          setKeyStatus('ready');
          decryptLoadedMessages(roomId, messagesRef.current);
        }
      }
    } catch (err) {
      console.error('[crypto] key rotation failed:', err);
    } finally {
      rotatingRoomsRef.current.delete(roomId);
    }
  }

  const rotateRoomKeyRef = useRef(rotateRoomKey);
  rotateRoomKeyRef.current = rotateRoomKey;

  async function setupPrivateRoom(room: Room) {
    const roomId = room.id;
    noteRoomEpoch(roomId, room.keyEpoch);
    if (getRoomKey(roomId) && !isRoomKeyStale(roomId)) {
      setKeyStatus('ready');
      // Still register our public key with the server (admins need it to rotate the
      // room key) and pick up any newer envelopes, without making the room wait.
      void initiateKeyExchange(roomId);
      return;
    }
    await initiateKeyExchange(roomId);
  }

  useEffect(() => {
    const socket = activeSocket || getSocket();
    if (!socket) return;
    socketRef.current = socket;

    if (currentRoomRef.current) {
      socket.emit('room:join', { roomId: currentRoomRef.current });
    }

    const unsubReconnect = onReconnect(() => {
      if (currentRoomRef.current) {
        getSocket()?.emit('room:join', { roomId: currentRoomRef.current });
      }
    });

    socket.emit('presence:request-map', (map: Record<string, PresenceMapRecord>) => {
      if (map) {
        const enriched: Record<string, PresenceMapRecord> = {};
        for (const [uid, pres] of Object.entries(map)) {
          enriched[uid] = { ...pres, username: pres.username || uid.slice(0, 8) };
        }
        setPresenceMap(enriched);
      }
    });

    const onMessageNew = ({ roomId, message }: { roomId: string; message: Message }) => {
      const senderId = extractMessageSenderId(message);
      const isMine = senderId === userRef.current?.id;
      // In a private room message.text is ciphertext: never show it in OS notifications
      // or room previews, and don't put decrypted text on the OS notification either.
      const isEncryptedRoom = roomsRef.current.find((r) => r.id === roomId)?.type === 'private';
      const previewText = message.text
        ? isEncryptedRoom
          ? ENCRYPTED_PREVIEW
          : message.text
        : message.attachments?.length
          ? 'Sent an attachment'
          : '';

      if (!isMine) {
        playNotificationSound();
        const username = typeof message.sender === 'object' ? message.sender.username : message.senderUsername;
        showDesktopNotification(username ? `@${username}` : 'New message', {
          body: previewText || 'Sent an attachment',
        });
        // Acknowledge receipt to server -> marks delivered (double grey tick)
        if (message.id) {
          socket.emit('message:ack-received', { roomId, messageId: message.id });
        }
      }

      // Update lastMessage preview for room card
      setRooms((prev) =>
        prev.map((r) =>
          r.id === roomId
            ? {
                ...r,
                lastMessage: {
                  ...message,
                  text: previewText,
                  senderUsername: (typeof message.sender === 'object' ? message.sender.username : message.senderUsername) || 'User',
                  createdAt: message.createdAt || new Date().toISOString(),
                },
              }
            : r
        )
      );

      if (roomId === currentRoomRef.current) {
        if (!isMine && message.id) {
          // Immediately mark read if currently in this room
          socket.emit('message:read', { roomId, lastReadMessageId: message.id });
        }
        if (message.parentMessage) {
          const parentId = typeof message.parentMessage === 'string' ? message.parentMessage : message.parentMessage.id;
          setThreadCounts((prev) => ({
            ...prev,
            [parentId]: (prev[parentId] || 0) + 1,
          }));
        } else {
          setMessages((prev) => {
            const hasClientMatch = message.clientMsgId && prev.some((m) => m.clientMsgId === message.clientMsgId);
            if (hasClientMatch) {
              return prev.map((m) => (m.clientMsgId === message.clientMsgId ? message : m));
            }
            if (prev.some((m) => m.id === message.id)) return prev;
            return [...prev, message];
          });
          cacheManager.appendRoomMessage(roomId, message);
          if (currentRoomRef.current && getRoomKey(currentRoomRef.current) && (message.text || message.extras)) {
            maybeDecrypt(currentRoomRef.current, message);
          }
        }
        setLastSeenMessage(roomId, message.id);
      } else {
        // Increment unread count for rooms not currently open
        setUnreadCounts((prev) => ({ ...prev, [roomId]: (prev[roomId] || 0) + 1 }));
      }
    };

    // @mention notifications
    const onMessageMention = (alert: MentionAlert) => {
      setMentionAlerts((prev) => [alert, ...prev].slice(0, 50));
      // The unread counter is already bumped by the accompanying `message:new`
      // event; incrementing here as well double counted every mention.
    };

    const applyPinnedState = ({ roomId, pinnedMessages }: { roomId: string; pinnedMessages: string[] }) => {
      setRooms((prev) => prev.map((r) => (r.id === roomId ? { ...r, pinnedMessages } : r)));
      if (roomId === currentRoomRef.current) {
        setCurrentRoom((prev) => (prev && prev.id === roomId ? { ...prev, pinnedMessages } : prev));
      }
    };

    const onRoomOnline = ({ roomId, online: onlineUsers, members: roomMembers }: { roomId: string; online: OnlineUser[]; members?: RoomMember[] }) => {
      if (roomId === currentRoomRef.current) {
        setOnline(onlineUsers);
        if (roomMembers) setMembers(roomMembers);
      }
    };

    const onMessageEdited = async ({ roomId, messageId, text, edited, editedAt }: { roomId: string; messageId: string; text: string; edited: boolean; editedAt: string }) => {
      if (roomId === currentRoomRef.current) {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, text, edited, editedAt } : m)),
        );
        if (getRoomKey(roomId) && text) {
          try {
            const plain = await decryptRoomText(roomId, text);
            setDecryptedMessages((prev) => ({ ...prev, [messageId]: plain }));
          } catch {
            setDecryptedMessages((prev) => {
              const n = { ...prev };
              delete n[messageId];
              return n;
            });
          }
        } else {
          setDecryptedMessages((prev) => {
            if (!(messageId in prev)) return prev;
            const n = { ...prev };
            delete n[messageId];
            return n;
          });
        }
      }
    };

    const onMessageDeleted = ({ roomId, messageId }: { roomId: string; messageId: string }) => {
      if (roomId === currentRoomRef.current) {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, deleted: true, text: '' } : m)),
        );
        setDecryptedMessages((prev) => {
          const n = { ...prev };
          delete n[messageId];
          return n;
        });
      }
    };

    const onMessageDeletedForMe = ({ roomId, messageId }: { roomId: string; messageId: string }) => {
      if (roomId === currentRoomRef.current) {
        setMessages((prev) => prev.filter((m) => m.id !== messageId));
      }
    };

    const onMessageReaction = ({ roomId, messageId, reactions }: { roomId: string; messageId: string; reactions: Reaction[] }) => {
      if (roomId === currentRoomRef.current) {
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, reactions } : m)),
        );
      }
    };

    const onRoomUserKicked = ({ roomId, userId }: { roomId: string; userId: string }) => {
      if (roomId === currentRoomRef.current) {
        setMembers((prev) => prev.filter((m) => m.user !== userId));
      }
    };

    const onPermissionsUpdated = ({
      roomId,
      onlyAdminsCanMessage,
      permissions,
    }: {
      roomId: string;
      onlyAdminsCanMessage?: boolean;
      permissions?: Room['permissions'];
    }) => {
      const patch = (r: Room): Room =>
        r.id === roomId
          ? {
              ...r,
              ...(onlyAdminsCanMessage !== undefined ? { onlyAdminsCanMessage } : {}),
              ...(permissions ? { permissions } : {}),
            }
          : r;
      setRooms((prev) => prev.map(patch));
      setCurrentRoom((prev) => (prev ? patch(prev) : prev));
    };

    const onRoomKicked = ({ roomId }: { roomId: string }) => {
      if (roomId === currentRoomRef.current) {
        setCurrentRoom(null);
        setMessages([]);
        setOnline([]);
        setMembers([]);
        setTypingUsers([]);
        setThreadMessage(null);
        setThreadCounts({});
        setDecryptedMessages({});
        setKeyStatus(null);
        setReplyTo(null);
        clearRoomKey(roomId);
        fetchRooms();
      }
    };

    const onUserTyping = ({ roomId, user: typingUser }: { roomId: string; user: { id: string; username: string } }) => {
      if (roomId === currentRoomRef.current && typingUser.id !== userRef.current?.id) {
        setTypingUsers((prev) => {
          if (prev.find((u) => u.userId === typingUser.id)) return prev;
          return [...prev, { userId: typingUser.id, username: typingUser.username }];
        });
      }
    };

    const onUserStoppedTyping = ({ roomId, userId }: { roomId: string; userId: string }) => {
      if (roomId === currentRoomRef.current) {
        setTypingUsers((prev) => prev.filter((u) => u.userId !== userId));
      }
    };

    const onMessageDelivered = ({ roomId, messageId }: { roomId: string; messageId: string }) => {
      if (roomId === currentRoomRef.current) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId || m._id === messageId
              ? { ...m, deliveryStatus: 'delivered', status: 'delivered' }
              : m,
          ),
        );
      }
    };

    const onMessageRead = ({ roomId, userId, lastReadMessageId }: { roomId: string; userId: string; lastReadMessageId: string }) => {
      if (roomId === currentRoomRef.current) {
        setReadReceipts((prev) => ({ ...prev, [userId]: lastReadMessageId }));
        if (userId === userRef.current?.id) {
          setLastSeenMessage(roomId, lastReadMessageId);
        } else {
          // Only messages up to the reader's last-read message are read; marking every
          // message of mine as read showed blue ticks for messages they had not seen.
          // (ObjectIds are fixed-width hex, so string comparison orders them.)
          setMessages((prev) =>
            prev.map((m) =>
              extractMessageSenderId(m) === userRef.current?.id &&
              !m.id.startsWith('temp-') &&
              (!lastReadMessageId || m.id <= lastReadMessageId)
                ? { ...m, deliveryStatus: 'read', status: 'read' }
                : m,
            ),
          );
        }
      }
    };

    const onPresenceUpdate = ({ userId, status, currentRoom: room, customStatus }: { userId: string; status: PresenceEntry['status']; currentRoom?: string; customStatus?: PresenceEntry['customStatus'] }) => {
      setPresenceMap((prev) => ({
        ...prev,
        [userId]: {
          ...prev[userId],
          status,
          currentRoom: room,
          username: prev[userId]?.username || userId.slice(0, 8),
          customStatus: customStatus !== undefined ? customStatus : prev[userId]?.customStatus,
        },
      }));
    };

    const onKeyShareRequest = async ({ roomId, requesterId, requesterPublicKeyJwk }: { roomId: string; requesterId: string; requesterPublicKeyJwk?: JsonWebKey }) => {
      const ring = getRoomKeyring(roomId);
      if (ring.length === 0 || !requesterPublicKeyJwk) return;
      try {
        // Hand over every epoch we hold so the requester can read the history too.
        const keys = [];
        for (const { epoch, key } of ring) {
          keys.push({ epoch, encryptedKey: await encryptRoomKey(requesterPublicKeyJwk, key) });
        }
        socket.emit('room:key-share', { roomId, targetUserId: requesterId, keys });
      } catch (err) {
        console.error('[crypto] key share failed:', err);
      }
    };

    const onKeyReceive = (payload: { roomId: string; encryptedKey: string; epoch?: number }) => {
      handleKeyReceiveRef.current(payload);
    };

    // A member was removed: stop encrypting with the old key until the new one arrives.
    const onKeyRotationNeeded = ({ roomId, epoch }: { roomId: string; epoch: number }) => {
      noteRoomEpoch(roomId, epoch);
      if (roomId === currentRoomRef.current) setKeyStatus('waiting');
      void rotateRoomKeyRef.current(roomId);
    };

    const onKeyRotated = ({ roomId, epoch }: { roomId: string; epoch: number }) => {
      noteRoomEpoch(roomId, epoch);
    };

    const onRequestGranted = ({ roomId, userId }: { roomId: string; userId: string }) => {
      if (userId === userRef.current?.id) {
        setMemberRooms((prev) => new Set([...prev, roomId]));
        setPendingRooms((prev) => {
          const next = new Set(prev);
          next.delete(roomId);
          return next;
        });
        fetchRooms();
      }
    };

    const onRequestDenied = ({ roomId, userId }: { roomId: string; userId: string }) => {
      if (userId === userRef.current?.id) {
        setPendingRooms((prev) => {
          const next = new Set(prev);
          next.delete(roomId);
          return next;
        });
      }
    };

    const onAutoJoin = ({ roomId }: { roomId: string }) => {
      const room = roomsRef.current.find((r) => r.id === roomId);
      if (room) selectRoom(room);
    };

    socket.on('message:new', onMessageNew);
    socket.on('message:mention', onMessageMention);
    socket.on('room:online', onRoomOnline);
    socket.on('message:edited', onMessageEdited);
    socket.on('message:pinned', applyPinnedState);
    socket.on('message:unpinned', applyPinnedState);
    socket.on('message:deleted', onMessageDeleted);
    socket.on('message:deleted-for-me', onMessageDeletedForMe);
    socket.on('message:reaction', onMessageReaction);
    socket.on('room:user-kicked', onRoomUserKicked);
    socket.on('room:kicked', onRoomKicked);
    socket.on('room:permissions-updated', onPermissionsUpdated);
    socket.on('user:typing', onUserTyping);
    socket.on('user:stopped-typing', onUserStoppedTyping);
    socket.on('message:delivered', onMessageDelivered);
    socket.on('message:read', onMessageRead);
    socket.on('presence:update', onPresenceUpdate);
    socket.on('room:key-share-request', onKeyShareRequest);
    socket.on('room:key-receive', onKeyReceive);
    socket.on('room:key-rotation-needed', onKeyRotationNeeded);
    socket.on('room:key-rotated', onKeyRotated);
    socket.on('room:request-granted', onRequestGranted);
    socket.on('room:request-denied', onRequestDenied);
    socket.on('room:auto-join', onAutoJoin);

    return () => {
      unsubReconnect();
      socket.off('message:new', onMessageNew);
      socket.off('message:mention', onMessageMention);
      socket.off('room:online', onRoomOnline);
      socket.off('message:edited', onMessageEdited);
      socket.off('message:pinned', applyPinnedState);
      socket.off('message:unpinned', applyPinnedState);
      socket.off('message:deleted', onMessageDeleted);
      socket.off('message:deleted-for-me', onMessageDeletedForMe);
      socket.off('message:reaction', onMessageReaction);
      socket.off('room:user-kicked', onRoomUserKicked);
      socket.off('room:kicked', onRoomKicked);
      socket.off('room:permissions-updated', onPermissionsUpdated);
      socket.off('user:typing', onUserTyping);
      socket.off('user:stopped-typing', onUserStoppedTyping);
      socket.off('message:delivered', onMessageDelivered);
      socket.off('message:read', onMessageRead);
      socket.off('presence:update', onPresenceUpdate);
      socket.off('room:key-share-request', onKeyShareRequest);
      socket.off('room:key-receive', onKeyReceive);
      socket.off('room:key-rotation-needed', onKeyRotationNeeded);
      socket.off('room:key-rotated', onKeyRotated);
      socket.off('room:request-granted', onRequestGranted);
      socket.off('room:request-denied', onRequestDenied);
      socket.off('room:auto-join', onAutoJoin);
    };
  }, [user?.id, activeSocket]);

  useEffect(() => {
    const unsub = onReconnect(async () => {
      const lastSeen = getLastSeenMessages();
      const roomsToBackfill = Object.entries(lastSeen)
        .filter(([, msgId]) => msgId)
        .map(([roomId, after]) => ({ roomId, after }));

      if (roomsToBackfill.length === 0) return;

      try {
        const res = await api.post<{ backfill?: Record<string, Message[]> }>('/rooms/backfill', {
          rooms: roomsToBackfill,
        });
        const backfill = res.data.backfill || {};

        for (const [roomId, newMsgs] of Object.entries(backfill)) {
          if (!newMsgs || newMsgs.length === 0) continue;

          if (roomId === currentRoomRef.current) {
            setMessages((prev) => {
              const existingIds = new Set(prev.map((m) => m.id));
              const unique = newMsgs.filter((m) => !existingIds.has(m.id));
              return [...prev, ...unique];
            });

            for (const msg of newMsgs) {
              if (getRoomKey(roomId) && !msg.deleted && (msg.text || msg.extras)) {
                maybeDecrypt(roomId, msg);
              }
            }
          }

          const lastNew = newMsgs[newMsgs.length - 1];
          setLastSeenMessage(roomId, lastNew.id);
        }
      } catch {
        // backfill failed, will retry on next reconnect
      }
    });

    return () => {
      unsub();
    };
  }, []);

  const selectRoom = useCallback(async (room: Room | null) => {
    if (!room) return;
    const prevRoomId = currentRoomRef.current;
    const socket = socketRef.current || getSocket();
    if (prevRoomId && prevRoomId !== room.id && socket) {
      socket.emit('room:leave', { roomId: prevRoomId });
    }
    currentRoomRef.current = room.id;
    setCurrentRoom(room);

    const cachedMsgs = cacheManager.getRoomMessages(room.id);
    if (cachedMsgs && cachedMsgs.length > 0) {
      setMessages(cachedMsgs);
    } else {
      setMessages([]);
    }

    setOnline([]);
    setMembers([]);
    setTypingUsers([]);
    setReadReceipts({});
    setThreadMessage(null);
    setThreadCounts({});
    setDecryptedMessages({});
    setKeyStatus(null);
    setReplyTo(null);
    setUnreadCounts((prev) => {
      const n = { ...prev };
      delete n[room.id];
      return n;
    });

    const isMember = memberRoomsRef.current.has(room.id);
    if (room.type === 'private' && !isMember) return;

    try {
      const res = await api.get(`/rooms/${room.id}/messages`);
      const msgs = res.data.messages || [];

      cacheManager.setRoomMessages(room.id, msgs);
      setMessages(msgs);

      if (msgs.length > 0) {
        setLastSeenMessage(room.id, msgs[msgs.length - 1].id);
      }

      if (socket) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          socket.emit('room:join', { roomId: room.id }, (resp: { ok?: boolean; online?: OnlineUser[]; members?: RoomMember[] }) => {
            clearTimeout(timer);
            if (resp?.ok) {
              if (resp.online) setOnline(resp.online);
              if (resp.members) setMembers(resp.members);
            }
            resolve();
          });
        });
      }

      if (room.type === 'private') {
        await setupPrivateRoom(room);
        if (getRoomKey(room.id)) {
          decryptLoadedMessages(room.id, msgs);
        }
      }

      api
        .get(`/rooms/${room.id}/members`)
        .then((resp) => {
          if (resp.data?.members) {
            setMembers(resp.data.members);
          }
        })
        .catch(() => {});
    } catch (e) {
      console.warn('Failed to load room messages:', e);
    }
  }, []);

  function leaveRoom(roomOrId: Room | string) {
    const roomId = typeof roomOrId === 'string' ? roomOrId : roomOrId?.id;
    if (!roomId) return;
    const socket = socketRef.current;
    if (socket) socket.emit('room:leave', { roomId });
    api.post(`/rooms/${roomId}/leave`).catch(() => {});
    if (currentRoom?.id === roomId) {
      setCurrentRoom(null);
      setMessages([]);
      setOnline([]);
      setMembers([]);
      setTypingUsers([]);
      setThreadMessage(null);
      setDecryptedMessages({});
      setKeyStatus(null);
      setReplyTo(null);
    }
  }

  function handleRequestJoin(room: Room) {
    const socket = getSocket();
    if (!socket) return;
    socket.emit('room:request-join', { roomId: room.id }, (resp: { ok?: boolean }) => {
      if (resp?.ok) {
        setPendingRooms((prev) => new Set([...prev, room.id]));
      }
    });
  }

  async function createRoom(name: string, type: RoomType, inactivityMinutes?: number) {
    const body: { name: string; type: RoomType; inactivityMinutes?: number } = { name, type };
    if (type === 'ephemeral' && inactivityMinutes) body.inactivityMinutes = inactivityMinutes;
    const res = await api.post<{ room: Room }>('/rooms', body);
    const data = res.data;
    setRooms((prev) => (prev.find((r) => r.id === data.room.id) ? prev : [...prev, data.room]));
    memberRoomsRef.current = new Set([...memberRoomsRef.current, data.room.id]);
    setMemberRooms(new Set(memberRoomsRef.current));

    let encryptedForStore: string | null = null;
    if (type === 'private') {
      try {
        const aesKey = await generateRoomKey();
        storeRoomKey(data.room.id, aesKey);
        const pubJwk = await getPublicKeyJwk();
        if (pubJwk) {
          encryptedForStore = await encryptRoomKey(pubJwk, aesKey);
        }
        setKeyStatus('ready');
      } catch (err) {
        console.error('key generation failed:', err);
      }
    }

    await selectRoom(data.room);

    if (encryptedForStore) {
      const socket = getSocket();
      if (socket?.connected) {
        socket.emit('room:key-store', { roomId: data.room.id, encryptedKey: encryptedForStore });
      }
      api.post(`/rooms/${data.room.id}/keys`, { encryptedKey: encryptedForStore }).catch(() => {});
    }
  }

  async function send(
    text?: string,
    attachments: Attachment[] = [],
    location?: ChatLocation | null,
    isVoiceNote?: boolean,
    voiceMeta?: VoiceNoteMeta,
  ) {
    if (!currentRoom) return;
    let textToSend = text || '';
    if (textToSend.length > MAX_TYPED_MESSAGE_LENGTH) {
      setToast(`Message is too long (${MAX_TYPED_MESSAGE_LENGTH} characters at most).`);
      return;
    }
    // Read before encryption: the server can't see @names in ciphertext.
    const mentionIds =
      currentRoom.type === 'private'
        ? extractMentionIds(textToSend, membersRef.current, userRef.current?.id)
        : [];

    // Details that would reveal what a message contains travel sealed in encrypted rooms.
    const extrasToSeal: MessageExtras =
      currentRoom.type === 'private'
        ? {
            location: location || undefined,
            ...(isVoiceNote
              ? { voiceDuration: voiceMeta?.voiceDuration || 0, voiceWaveform: voiceMeta?.voiceWaveform || [] }
              : {}),
          }
        : {};
    let sealedExtras: string | undefined;

    if (currentRoom.type === 'private' && (textToSend || hasExtras(extrasToSeal))) {
      // Never fall back to plaintext in an end-to-end encrypted room: if the room
      // key has not arrived yet, refuse to send instead of leaking the message.
      const aesKey = getRoomKey(currentRoom.id);
      if (!aesKey || isRoomKeyStale(currentRoom.id)) {
        setToast(
          aesKey
            ? 'Room key is being renewed after a member was removed. Please try again in a moment.'
            : 'Encryption key not ready yet. Please wait a moment and try again.',
        );
        return;
      }
      try {
        textToSend = await encryptText(aesKey, textToSend);
        sealedExtras = await sealExtras(currentRoom.id, extrasToSeal);
      } catch (err) {
        console.error('encrypt failed:', err);
        return;
      }
    }

    const clientMsgId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}`;
    const payload: Record<string, unknown> = {
      roomId: currentRoom.id,
      text: textToSend,
      attachments: (attachments || []).map(toWireAttachment),
      clientMsgId,
      // In encrypted rooms these travel inside `extras`; the server refuses them in the clear.
      location: sealedExtras ? undefined : location || undefined,
      isVoiceNote: !!isVoiceNote,
      voiceDuration: sealedExtras ? 0 : voiceMeta?.voiceDuration || 0,
      voiceWaveform: sealedExtras ? [] : voiceMeta?.voiceWaveform || [],
      ...(sealedExtras ? { extras: sealedExtras } : {}),
      ...(replyTo?.id ? { replyTo: replyTo.id } : {}),
      ...(mentionIds.length > 0 ? { mentions: mentionIds } : {}),
    };
    const socket = getSocket();
    if (socket && socket.connected) {
      socket.emit('room:join', { roomId: currentRoom.id });
    }

    const tempId = `temp-${clientMsgId}`;
    const optimisticMsg: Message = {
      id: tempId,
      room: currentRoom.id,
      roomId: currentRoom.id,
      text: textToSend,
      sender: {
        id: userRef.current?.id || '',
        username: userRef.current?.username || 'You',
        profileImage: userRef.current?.profileImage,
      },
      senderId: userRef.current?.id,
      senderUsername: userRef.current?.username || 'You',
      attachments: attachments || [],
      clientMsgId,
      status: 'sending',
      createdAt: new Date().toISOString(),
      reactions: [],
      location: location || undefined,
      isVoiceNote: !!isVoiceNote,
      voiceDuration: voiceMeta?.voiceDuration || 0,
      voiceWaveform: voiceMeta?.voiceWaveform || [],
    };
    if (replyTo) {
      optimisticMsg.replyTo = replyTo.id;
      optimisticMsg.replyToData = replyTo;
    }

    setMessages((prev) => [...prev, optimisticMsg]);

    if (text && textToSend !== text) {
      setDecryptedMessages((prev) => ({ ...prev, [tempId]: text }));
    }

    setReplyTo(null);
    if (isTypingRef.current) {
      const s = getSocket();
      if (s) s.emit('user:stopped-typing', { roomId: currentRoom.id });
      isTypingRef.current = false;
    }

    // 2. Dual-transport delivery (Socket.IO with timeout -> HTTP REST API)
    try {
      const confirmedMsg = await sendRoomMessage(payload);
      if (confirmedMsg) {
        setMessages((prev) => {
          const hasClientMatch = confirmedMsg.clientMsgId && prev.some((m) => m.clientMsgId === confirmedMsg.clientMsgId);
          if (hasClientMatch) {
            return prev.map((m) => (m.clientMsgId === confirmedMsg.clientMsgId ? confirmedMsg : m));
          }
          const hasTempMatch = prev.some((m) => m.id === tempId);
          if (hasTempMatch) {
            return prev.map((m) => (m.id === tempId ? confirmedMsg : m));
          }
          if (prev.some((m) => m.id === confirmedMsg.id)) return prev;
          return [...prev, confirmedMsg];
        });
        cacheManager.appendRoomMessage(currentRoom.id, confirmedMsg);
        if (text && textToSend !== text) {
          setDecryptedMessages((prev) => ({ ...prev, [confirmedMsg.id]: text }));
        }
        setLastSeenMessage(currentRoom.id, confirmedMsg.id);
      }
    } catch (err) {
      console.error('[useChat] Failed to deliver message:', err);
      setMessages((prev) =>
        prev.map((m) => (m.id === tempId || m.clientMsgId === clientMsgId ? { ...m, status: 'failed' } : m))
      );
    }
  }

  // Polling fallback when WebSockets are disconnected or unavailable (e.g. Vercel serverless)
  useEffect(() => {
    if (!currentRoom) return;
    const roomId = currentRoom.id;

    const interval = setInterval(async () => {
      // If socket is actively connected, real-time events handle messages
      if (isSocketConnected()) return;

      try {
        const currentMsgs = messagesRef.current;
        const validMsgs = currentMsgs.filter((m) => m && !m.id?.startsWith('temp-'));
        const lastMsg = validMsgs[validMsgs.length - 1];
        const afterQuery = lastMsg?.id ? `?after=${lastMsg.id}` : '';
        const res = await api.get(`/rooms/${roomId}/messages${afterQuery}`);
        const incoming: Message[] = res.data.messages || [];

        if (incoming.length > 0) {
          setMessages((prev) => {
            const incomingClientIds = new Set(incoming.map((m) => m.clientMsgId).filter(Boolean));
            // Replace any optimistic messages
            const updated = prev.map((m) => {
              if (m.clientMsgId && incomingClientIds.has(m.clientMsgId)) {
                return incoming.find((im) => im.clientMsgId === m.clientMsgId) || m;
              }
              return m;
            });

            const updatedIds = new Set(updated.map((m) => m.id));
            const newToAdd = incoming.filter((im) => !updatedIds.has(im.id));
            if (newToAdd.length === 0) return updated;
            return [...updated, ...newToAdd];
          });

          // Decrypt if private room
          if (getRoomKey(roomId)) {
            for (const msg of incoming) {
              if (!msg.deleted && (msg.text || msg.extras)) {
                maybeDecrypt(roomId, msg);
              }
            }
          }

          const newest = incoming[incoming.length - 1];
          if (newest) {
            setLastSeenMessage(roomId, newest.id);
          }
        }
      } catch {
        // Polling silent fallback
      }
    }, 3500);

    return () => clearInterval(interval);
  }, [currentRoom?.id]);

  function handleTyping() {
    if (!currentRoom) return;
    const socket = getSocket();
    if (!socket) return;

    if (!isTypingRef.current) {
      isTypingRef.current = true;
      socket.emit('user:typing', { roomId: currentRoom.id });
    }

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      socket.emit('user:stopped-typing', { roomId: currentRoom.id });
      isTypingRef.current = false;
    }, 3000);
  }

  function deleteMessage(messageId: string) {
    if (!currentRoom) return;
    const socket = socketRef.current;
    if (socket && socket.connected) {
      socket.emit('message:delete', { roomId: currentRoom.id, messageId });
    } else {
      api.delete(`/rooms/${currentRoom.id}/messages/${messageId}`)
        .then(() => {
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, deleted: true, text: '' } : m))
          );
        })
        .catch((err) => console.error('REST deleteMessage error:', err));
    }
  }

  function deleteForMe(messageId: string) {
    if (!currentRoom) return;
    const socket = socketRef.current;
    if (socket && socket.connected) {
      socket.emit('message:delete-for-me', { roomId: currentRoom.id, messageId });
    } else {
      api.delete(`/rooms/${currentRoom.id}/messages/${messageId}/me`)
        .then(() => {
          setMessages((prev) => prev.filter((m) => m.id !== messageId));
        })
        .catch((err) => console.error('REST deleteForMe error:', err));
    }
  }

  function handleReadReceipt(messageId: string) {
    if (!currentRoom) return;
    const socket = socketRef.current;
    if (!socket) return;
    socket.emit('message:read', { roomId: currentRoom.id, lastReadMessageId: messageId });
  }

  async function handleReact(messageId: string, plainEmoji: string) {
    if (!currentRoom) return;
    let emoji = plainEmoji;
    if (currentRoom.type === 'private') {
      // Sealed in encrypted rooms. Clicking an existing reaction reuses its stored form,
      // which keeps toggling it off working even after the room key has changed.
      try {
        emoji =
          openedReactions.storedFor(
            messages.find((m) => m.id === messageId),
            plainEmoji,
          ) || (await sealReaction(currentRoom.id, plainEmoji));
      } catch (err) {
        console.error('seal reaction failed:', err);
        return;
      }
    }
    const socket = socketRef.current;
    if (socket && socket.connected) {
      socket.emit('message:react', { roomId: currentRoom.id, messageId, emoji });
    } else {
      api.post(`/rooms/${currentRoom.id}/messages/${messageId}/react`, { emoji })
        .then((res) => {
          if (res.data?.reactions) {
            setMessages((prev) =>
              prev.map((m) => (m.id === messageId ? { ...m, reactions: res.data.reactions } : m))
            );
          }
        })
        .catch((err) => console.error('REST react error:', err));
    }
  }

  async function editMessage(messageId: string, newText: string) {
    if (!currentRoom || !messageId || !newText?.trim()) return;
    const trimmed = newText.trim();
    const roomId = currentRoom.id;
    let payloadText = trimmed;
    const aesKey = currentRoom.type === 'private' ? getRoomKey(roomId) : undefined;
    if (currentRoom.type === 'private' && (!aesKey || isRoomKeyStale(roomId))) {
      setToast('Encryption key not ready yet. Please wait a moment and try again.');
      return;
    }
    if (aesKey) {
      payloadText = await encryptText(aesKey, trimmed);
    }

    const socket = getSocket();
    if (socket && socket.connected) {
      socket.emit('message:edit', { roomId, messageId, text: payloadText });
      if (aesKey) {
        setDecryptedMessages((prev) => ({ ...prev, [messageId]: trimmed }));
      }
    } else {
      api
        .patch(`/rooms/${roomId}/messages/${messageId}`, { text: payloadText })
        .then((res) => {
          if (res.data?.message) {
            const { text, edited, editedAt } = res.data.message;
            setMessages((prev) =>
              prev.map((m) => (m.id === messageId ? { ...m, text, edited, editedAt } : m)),
            );
            if (aesKey) {
              setDecryptedMessages((prev) => ({ ...prev, [messageId]: trimmed }));
            }
          }
        })
        .catch((err) => console.error('REST editMessage error:', err));
    }
  }

  function editLastSentMessage() {
    const myId = userRef.current?.id;
    if (!myId) return null;
    const myMsgs = messagesRef.current.filter(
      (m) => extractMessageSenderId(m) === myId && !m.deleted,
    );
    const last = myMsgs[myMsgs.length - 1];
    if (last) {
      setEditingMessage(last);
      return last;
    }
    return null;
  }

  function pinMessage(messageId: string) {
    if (!currentRoom || !messageId) return;
    const socket = getSocket();
    if (socket && socket.connected) {
      socket.emit('message:pin', { roomId: currentRoom.id, messageId });
    } else {
      api.post(`/rooms/${currentRoom.id}/messages/${messageId}/pin`)
        .then((res) => {
          if (res.data?.pinnedMessages) {
            setRooms((prev) =>
              prev.map((r) => (r.id === currentRoom.id ? { ...r, pinnedMessages: res.data.pinnedMessages } : r))
            );
            setCurrentRoom((prev) => (prev ? { ...prev, pinnedMessages: res.data.pinnedMessages } : prev));
          }
        })
        .catch((err) => console.error('REST pinMessage error:', err));
    }
  }

  function unpinMessage(messageId: string) {
    if (!currentRoom || !messageId) return;
    const socket = getSocket();
    if (socket && socket.connected) {
      socket.emit('message:unpin', { roomId: currentRoom.id, messageId });
    } else {
      api.delete(`/rooms/${currentRoom.id}/messages/${messageId}/pin`)
        .then((res) => {
          if (res.data?.pinnedMessages) {
            setRooms((prev) =>
              prev.map((r) => (r.id === currentRoom.id ? { ...r, pinnedMessages: res.data.pinnedMessages } : r))
            );
            setCurrentRoom((prev) => (prev ? { ...prev, pinnedMessages: res.data.pinnedMessages } : prev));
          }
        })
        .catch((err) => console.error('REST unpinMessage error:', err));
    }
  }

  async function forwardMessage(target: ForwardTarget, message: Message) {
    const socket = getSocket();
    if (!socket || !target || !message) return;

    // Forwarding would move ciphertext into a room that cannot read it, or plaintext into
    // an encrypted room, so it is not offered for encrypted rooms.
    const sourceEncrypted = currentRoom?.type === 'private';
    const targetEncrypted =
      target.type === 'channel' && roomsRef.current.find((r) => r.id === target.id)?.type === 'private';
    if (sourceEncrypted || targetEncrypted) {
      setToast("Messages can't be forwarded to or from encrypted rooms.");
      return;
    }

    const username = typeof message.sender === 'object' ? message.sender.username : message.senderUsername;
    const senderId = extractMessageSenderId(message) || '';
    const forwardedFrom = {
      senderUsername: username || membersMap?.[senderId] || 'User',
      roomName: currentRoom?.name || 'chat',
    };

    const nextForwardCount = (message.forwardedCount || 0) + 1;

    if (target.type === 'channel') {
      socket.emit('message:send', {
        roomId: target.id,
        text: message.text || '',
        attachments: message.attachments || [],
        isForwarded: true,
        forwardedCount: nextForwardCount,
        forwardedFrom,
      });
    } else {
      try {
        await startDM(target.id, message.text || '', {
          attachments: message.attachments || [],
          isForwarded: true,
          forwardedCount: nextForwardCount,
        });
      } catch (err) {
        const detail = (err as { response?: { data?: { error?: string } } }).response?.data?.error;
        setToast(
          detail?.includes('must be encrypted')
            ? "Files can't be forwarded into an encrypted chat."
            : detail || 'Could not forward the message.',
        );
      }
    }
  }

  async function loadOlderMessages() {
    if (!currentRoom || messages.length === 0) return;
    const oldestId = messages[0].id;
    try {
      const res = await api.get(`/rooms/${currentRoom.id}/messages?before=${oldestId}&limit=50`);
      const older = res.data.messages || [];
      if (older.length > 0) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const fresh = older.filter((m: Message) => !existingIds.has(m.id));
          return fresh.length > 0 ? [...fresh, ...prev] : prev;
        });
        // Older pages of a private room arrive encrypted; decrypt them like the first page.
        if (getRoomKey(currentRoom.id)) {
          decryptLoadedMessages(currentRoom.id, older);
        }
      }
    } catch (err) {
      console.error('Failed to load older messages:', err);
    }
  }

  function refreshMembers() {
    if (!currentRoom) return;
    api.get(`/rooms/${currentRoom.id}/members`).then((r) => setMembers(r.data.members || []));
  }

  const displayMessages = messages.map((original) => {
    const m = openedReactions.apply(original);
    const withExtras = decryptedExtras[m.id] ? applyExtras(m, decryptedExtras[m.id]) : m;
    if (decryptedMessages[m.id]) {
      return { ...withExtras, text: decryptedMessages[m.id] };
    }
    return withExtras;
  });

  const markRoomAsRead = useCallback((roomId: string) => {
    setUnreadCounts((prev) => ({ ...prev, [roomId]: 0 }));
    setMentionAlerts((prev) => prev.filter((a) => a.roomId !== roomId));
  }, []);

  const clearRoomMessages = useCallback((roomId: string) => {
    if (currentRoomRef.current === roomId) {
      setMessages([]);
    }
  }, []);

  const clearCurrentRoom = useCallback(() => {
    const prevRoomId = currentRoomRef.current;
    const socket = socketRef.current || getSocket();
    if (prevRoomId && socket) {
      socket.emit('room:leave', { roomId: prevRoomId });
    }
    currentRoomRef.current = null;
    setCurrentRoom(null);
    setMessages([]);
    setOnline([]);
    setMembers([]);
    setTypingUsers([]);
    setThreadMessage(null);
    setThreadCounts({});
    setDecryptedMessages({});
    setKeyStatus(null);
    setReplyTo(null);
  }, []);

  return {
    user,
    logout,
    rooms,
    roomsLoading,
    setRooms,
    currentRoom,
    clearCurrentRoom,
    messages,
    displayMessages,
    online,
    members,
    showMembers,
    setShowMembers,
    showPresence,
    setShowPresence,
    typingUsers,
    presenceMap,
    readReceipts,
    threadMessage,
    setThreadMessage,
    threadCounts,
    decryptedMessages,
    keyStatus,
    currentInput,
    setCurrentInput,
    memberRooms,
    pendingRooms,
    replyTo,
    setReplyTo,
    replyToData,
    membersMap,
    toast,
    setToast,
    unreadCounts,
    mentionAlerts,
    setMentionAlerts,
    messagesContainerRef,
    isPrivate: currentRoom?.type === 'private',
    hasKey: currentRoom?.id ? !!getRoomKey(currentRoom.id) : false,
    selectRoom,
    leaveRoom,
    handleRequestJoin,
    createRoom,
    send,
    handleTyping,
    deleteMessage,
    deleteForMe,
    handleReadReceipt,
    handleReact,
    refreshMembers,
    editMessage,
    editingMessage,
    setEditingMessage,
    editLastSentMessage,
    pinMessage,
    unpinMessage,
    forwardMessage,
    loadOlderMessages,
    markRoomAsRead,
    clearRoomMessages,
  };
}
