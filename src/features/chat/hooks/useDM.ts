import { useState, useEffect, useCallback, useRef } from 'react';
import type { Socket } from 'socket.io-client';
import { useAuth } from '../../../shared/context/AuthContext';
import { api } from '../../../shared/utils/api';
import { getSocket, sendDMMessageHttp, isSocketConnected } from '../../../shared/utils';
import { onSocketChange } from '../../../shared/utils/socket';
import { cacheManager } from '../../../shared/utils/cacheManager';
import { Room, Message, Attachment, Reaction } from '../../../types';
import { toWireAttachment } from '../../../shared/utils/attachmentCrypto';
import { MAX_TYPED_MESSAGE_LENGTH } from '../../../shared/utils/crypto';
import { hasExtras, sealExtras, type MessageExtras } from '../../../shared/utils/sealedExtras';
import {
  decryptDmMessage,
  decryptDmMessages,
  encryptDmText,
  ensureDmKey,
  isEncryptedDM,
  noteDmUpgrade,
  publishOwnIdentityKey,
  startDM,
  upgradeDmToEncrypted,
} from '../../../shared/utils/dmCrypto';

function getId(item: { id?: string; _id?: string } | null | undefined): string {
  return (item?.id || item?._id || '').toString();
}

function extractSenderId(sender: Message['sender'], senderId?: string): string {
  if (senderId) return senderId;
  if (typeof sender === 'object' && sender !== null) return sender.id || sender._id || '';
  return typeof sender === 'string' ? sender : '';
}

export default function useDM() {
  const { user } = useAuth();
  const [conversations, setConversations] = useState<Room[]>(
    () => cacheManager.getConversationsCache() || [],
  );
  const [currentDM, setCurrentDM] = useState<Room | null>(null);
  const [dmMessages, setDmMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [activeSocket, setActiveSocket] = useState<Socket | null>(() => getSocket());

  useEffect(() => {
    const unsubscribe = onSocketChange((sock) => {
      setActiveSocket(sock);
    });
    setActiveSocket(getSocket());
    return unsubscribe;
  }, []);

  const conversationsRef = useRef<Room[]>(conversations);
  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  const dmMessagesRef = useRef<Message[]>(dmMessages);
  useEffect(() => {
    dmMessagesRef.current = dmMessages;
  }, [dmMessages]);

  const fetchConversations = useCallback(async () => {
    try {
      const { data } = await api.get('/dm/conversations');
      const convos: Room[] = data.conversations || [];
      convos.forEach((c) => noteDmUpgrade(getId(c), c.dmEncryptedAt));
      setConversations(convos);
      cacheManager.setConversationsCache(convos);

      convos.forEach((c) => {
        if (c.partner?.id) {
          cacheManager.setUserProfile(c.partner.id, c.partner);
        }
      });

      setPendingCount(
        convos.filter((c) => c.dmStatus === 'pending' && c.dmInitiator !== user?.id).length
      );
      return convos;
    } catch {
      return [];
    }
  }, [user?.id]);

  const isEncryptedConversation = useCallback((roomId: string, hint?: boolean) => {
    if (hint !== undefined) return hint;
    return isEncryptedDM(conversationsRef.current.find((c) => getId(c) === roomId));
  }, []);

  const fetchDMMessages = useCallback(async (roomId?: string | null, encryptedHint?: boolean) => {
    if (!roomId) return [];
    const roomIdStr = roomId.toString();
    try {
      setLoading(true);
      const { data } = await api.get(`/dm/${roomIdStr}/messages`);
      let msgs: Message[] = data.messages || [];
      if (isEncryptedConversation(roomIdStr, encryptedHint)) {
        // Ciphertext never goes into the local message cache.
        await ensureDmKey(roomIdStr);
        msgs = await decryptDmMessages(roomIdStr, msgs);
        setDmMessages(msgs);
      } else {
        setDmMessages(msgs);
        cacheManager.setRoomMessages(roomIdStr, msgs);
      }
      return msgs;
    } catch (err) {
      console.warn('Failed to fetch DM messages:', err);
      return [];
    } finally {
      setLoading(false);
    }
  }, [isEncryptedConversation]);

  const openDM = useCallback(
    async (room: Room | null) => {
      if (!room) return;
      const roomIdStr = getId(room);
      setCurrentDM(room);

      const socket = getSocket();
      socket?.emit('room:join', { roomId: roomIdStr });

      const msgs = await fetchDMMessages(roomIdStr, isEncryptedDM(room));
      const lastMsg = msgs[msgs.length - 1];
      if (lastMsg?.id) {
        socket?.emit('message:read', { roomId: roomIdStr, lastReadMessageId: lastMsg.id });
      }
    },
    [fetchDMMessages]
  );

  useEffect(() => {
    if (user) void publishOwnIdentityKey();
  }, [user]);

  const sendDMRequest = useCallback(
    async (toUserId: string, initialText: string) => {
      try {
        const { room } = await startDM(toUserId, initialText);
        await fetchConversations();
        return room;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to send DM';
        console.error('[useDM] sendDMRequest error:', msg);
        throw err;
      }
    },
    [fetchConversations]
  );

  const sendDMMessage = useCallback(
    async (
      text: string,
      attachments: Attachment[] = [],
      location?: { latitude: number; longitude: number; name?: string; address?: string },
      isVoiceNote?: boolean,
      voiceMeta?: { voiceDuration?: number; voiceWaveform?: number[] }
    ) => {
      if (!currentDM || (!text.trim() && !location && attachments.length === 0)) return;
      const roomIdStr = getId(currentDM);
      const clientMsgId =
        typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}`;
      const tempId = `temp-${clientMsgId}`;

      const optimisticMsg: Message = {
        id: tempId,
        room: roomIdStr,
        roomId: roomIdStr,
        text: text.trim(),
        sender: {
          id: user?.id || '',
          username: user?.username || 'You',
          email: user?.email || '',
          profileImage: user?.profileImage,
        },
        senderId: user?.id,
        senderUsername: user?.username || 'You',
        attachments,
        clientMsgId,
        status: 'sending',
        createdAt: new Date().toISOString(),
        location,
        isVoiceNote: !!isVoiceNote,
        voiceDuration: voiceMeta?.voiceDuration || 0,
        voiceWaveform: voiceMeta?.voiceWaveform || [],
      };

      setDmMessages((prev) => [...prev, optimisticMsg]);
      setConversations((prev) =>
        prev.map((c) =>
          getId(c) === roomIdStr
            ? {
                ...c,
                lastMessage: {
                  ...c.lastMessage,
                  id: tempId,
                  room: roomIdStr,
                  sender: user?.id || '',
                  text: text.trim() || (attachments.length ? 'Sent an attachment' : ''),
                  createdAt: optimisticMsg.createdAt,
                },
              }
            : c
        )
      );

      const encrypted = isEncryptedDM(currentDM);
      try {
        let wireText = text.trim();
        let sealed: string | undefined;
        if (encrypted) {
          // Never fall back to plaintext in an encrypted conversation.
          if (!(await ensureDmKey(roomIdStr))) throw new Error('encryption key not available');
          if (wireText.length > MAX_TYPED_MESSAGE_LENGTH) throw new Error('message too long');
          const extras: MessageExtras = {
            location,
            ...(isVoiceNote
              ? { voiceDuration: voiceMeta?.voiceDuration || 0, voiceWaveform: voiceMeta?.voiceWaveform || [] }
              : {}),
          };
          if (wireText || hasExtras(extras)) wireText = await encryptDmText(roomIdStr, wireText);
          sealed = await sealExtras(roomIdStr, extras);
        }
        const sent: Message = await sendDMMessageHttp(roomIdStr, {
          text: wireText,
          attachments: attachments.map(toWireAttachment),
          clientMsgId,
          location: sealed ? undefined : location,
          isVoiceNote: !!isVoiceNote,
          voiceDuration: sealed ? 0 : voiceMeta?.voiceDuration || 0,
          voiceWaveform: sealed ? [] : voiceMeta?.voiceWaveform || [],
          ...(sealed ? { extras: sealed } : {}),
        });
        const confirmedMsg = encrypted && sent ? await decryptDmMessage(roomIdStr, sent) : sent;

        if (confirmedMsg) {
          setDmMessages((prev) => {
            if (confirmedMsg.clientMsgId && prev.some((m) => m.clientMsgId === confirmedMsg.clientMsgId)) {
              return prev.map((m) => (m.clientMsgId === confirmedMsg.clientMsgId ? confirmedMsg : m));
            }
            if (prev.some((m) => m.id === tempId)) {
              return prev.map((m) => (m.id === tempId ? confirmedMsg : m));
            }
            if (prev.some((m) => getId(m) === confirmedMsg.id)) return prev;
            return [...prev, confirmedMsg];
          });

          if (!encrypted) cacheManager.appendRoomMessage(roomIdStr, confirmedMsg);

          setConversations((prev) =>
            prev.map((c) =>
              getId(c) === roomIdStr
                ? {
                    ...c,
                    lastMessage: {
                      ...c.lastMessage,
                      id: confirmedMsg.id,
                      room: roomIdStr,
                      sender: confirmedMsg.sender,
                      text: confirmedMsg.text,
                      createdAt: confirmedMsg.createdAt,
                    },
                  }
                : c
            )
          );
        }
      } catch (err) {
        console.error('[useDM] Failed to deliver DM:', err);
        setDmMessages((prev) =>
          prev.map((m) => (m.id === tempId || m.clientMsgId === clientMsgId ? { ...m, status: 'failed' } : m))
        );
      }
    },
    [currentDM, user]
  );

  const upgradeDM = useCallback(
    async (room: Room) => {
      const upgraded = await upgradeDmToEncrypted({ id: getId(room), partner: room.partner });
      const patch = { dmEncrypted: true, dmEncryptedAt: upgraded?.dmEncryptedAt || null };
      conversationsRef.current = conversationsRef.current.map((c) => (getId(c) === getId(room) ? { ...c, ...patch } : c));
      setConversations(conversationsRef.current);
      setCurrentDM((prev) => (prev && getId(prev) === getId(room) ? { ...prev, ...patch } : prev));
      // Reload so the old messages and new ones are shown correctly, and nothing readable is cached.
      await fetchDMMessages(getId(room), true);
    },
    [fetchDMMessages]
  );

  const acceptDM = useCallback(async (roomId: string) => {
    const roomIdStr = roomId.toString();
    const prevConvo = conversationsRef.current.find((c) => getId(c) === roomIdStr);
    const { data } = await api.post(`/dm/${roomIdStr}/accept`);
    setCurrentDM((prev) =>
      prev && getId(prev) === roomIdStr
        ? {
            ...prev,
            ...data.room,
            partner: data.room?.partner || prev.partner || prevConvo?.partner,
            dmStatus: 'accepted',
          }
        : {
            ...data.room,
            partner: data.room?.partner || prevConvo?.partner,
            dmStatus: 'accepted',
          }
    );
    setConversations((prev) =>
      prev.map((c) => (getId(c) === roomIdStr ? { ...c, dmStatus: 'accepted' } : c))
    );
    if (prevConvo && prevConvo.dmStatus === 'pending' && prevConvo.dmInitiator !== user?.id) {
      setPendingCount((n) => Math.max(0, n - 1));
    }
  }, [user?.id]);

  const removeDM = useCallback(
    async (roomId: string) => {
      const roomIdStr = roomId.toString();
      const prevConvo = conversationsRef.current.find((c) => getId(c) === roomIdStr);
      await api.delete(`/dm/${roomIdStr}`);
      setConversations((prev) => prev.filter((c) => getId(c) !== roomIdStr));
      if (getId(currentDM) === roomIdStr) {
        setCurrentDM(null);
        setDmMessages([]);
      }
      if (prevConvo && prevConvo.dmStatus === 'pending' && prevConvo.dmInitiator !== user?.id) {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [currentDM, user?.id]
  );

  useEffect(() => {
    const socket = activeSocket || getSocket();
    if (!socket) return;
    const activeDmId = getId(currentDM);

    async function onMessageNew({ roomId, message: incoming }: { roomId: string; message: Message }) {
      const targetRoomId = roomId?.toString();
      let message = incoming;
      const knownConvo =
        getId(currentDM) === targetRoomId ? currentDM : conversationsRef.current.find((c) => getId(c) === targetRoomId);
      const encrypted = isEncryptedDM(knownConvo);
      if (encrypted) {
        await ensureDmKey(targetRoomId);
        message = await decryptDmMessage(targetRoomId, incoming);
      }
      const senderId = extractSenderId(message.sender, message.senderId);
      const isMine = senderId === user?.id;

      if (!isMine && message.id) {
        socket?.emit('message:ack-received', { roomId: targetRoomId, messageId: message.id });
      }

      setConversations((prev) =>
        prev.map((c) =>
          getId(c) === targetRoomId
            ? {
                ...c,
                lastMessage: {
                  ...c.lastMessage,
                  id: message.id,
                  room: targetRoomId,
                  sender: message.sender,
                  text: message.text,
                  createdAt: message.createdAt,
                  deliveryStatus: message.deliveryStatus || 'sent',
                },
              }
            : c
        )
      );

      if (activeDmId && targetRoomId === activeDmId) {
        if (!isMine && message.id) {
          socket?.emit('message:read', { roomId: targetRoomId, lastReadMessageId: message.id });
        }
        setDmMessages((prev) => {
          if (message.clientMsgId && prev.some((m) => m.clientMsgId === message.clientMsgId)) {
            return prev.map((m) => (m.clientMsgId === message.clientMsgId ? message : m));
          }
          if (prev.some((m) => getId(m) === message.id)) return prev;
          return [...prev, message];
        });
        if (!encrypted) cacheManager.appendRoomMessage(targetRoomId, message);
      }
    }

    function onMessageDelivered({ roomId, messageId }: { roomId: string; messageId: string }) {
      if (activeDmId && roomId?.toString() === activeDmId) {
        setDmMessages((prev) =>
          prev.map((m) =>
            getId(m) === messageId ? { ...m, deliveryStatus: 'delivered', status: 'delivered' } : m
          )
        );
      }
    }

    function onMessageRead({ roomId, userId }: { roomId: string; userId: string }) {
      if (activeDmId && roomId?.toString() === activeDmId && userId !== user?.id) {
        setDmMessages((prev) =>
          prev.map((m) =>
            extractSenderId(m.sender, m.senderId) === user?.id
              ? { ...m, deliveryStatus: 'read', status: 'read' }
              : m
          )
        );
      }
    }

    function onDMNewRequest({ fromUserId }: { fromUserId: string }) {
      if (fromUserId === user?.id) return;
      fetchConversations();
    }

    function onDMAccepted({ roomId, acceptedBy }: { roomId: string; acceptedBy: string }) {
      const roomIdStr = roomId?.toString();
      setConversations((prev) =>
        prev.map((c) => (getId(c) === roomIdStr ? { ...c, dmStatus: 'accepted' } : c))
      );
      if (activeDmId === roomIdStr) {
        setCurrentDM((prev) => (prev ? { ...prev, dmStatus: 'accepted' } : prev));
      }
      if (acceptedBy !== user?.id) {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    }

    async function onDMEncrypted({ roomId, room }: { roomId: string; room?: Partial<Room> }) {
      const roomIdStr = roomId?.toString();
      noteDmUpgrade(roomIdStr, room?.dmEncryptedAt);
      const patch = { dmEncrypted: true, dmEncryptedAt: room?.dmEncryptedAt || null };
      // Newly arriving messages are encrypted from now on, so update the list at once.
      conversationsRef.current = conversationsRef.current.map((c) => (getId(c) === roomIdStr ? { ...c, ...patch } : c));
      setConversations(conversationsRef.current);
      if (activeDmId === roomIdStr) {
        setCurrentDM((prev) => (prev ? { ...prev, ...patch } : prev));
        await ensureDmKey(roomIdStr);
      }
    }

    function onDMRemoved({ roomId }: { roomId: string }) {
      const roomIdStr = roomId?.toString();
      setConversations((prev) => prev.filter((c) => getId(c) !== roomIdStr));
      if (activeDmId === roomIdStr) {
        setCurrentDM(null);
        setDmMessages([]);
      }
    }

    async function onMessageEdited({
      roomId,
      messageId,
      text: rawText,
      edited,
      editedAt,
    }: {
      roomId: string;
      messageId: string;
      text: string;
      edited: boolean;
      editedAt: string;
    }) {
      if (activeDmId && roomId?.toString() === activeDmId) {
        let text = rawText;
        if (isEncryptedDM(currentDM)) {
          text = (await decryptDmMessage(activeDmId, { id: messageId, text: rawText } as Message)).text || '';
        }
        setDmMessages((prev) =>
          prev.map((m) => (getId(m) === messageId ? { ...m, text, edited, editedAt } : m))
        );
      }
    }

    function onMessageDeleted({ roomId, messageId }: { roomId: string; messageId: string }) {
      if (activeDmId && roomId?.toString() === activeDmId) {
        setDmMessages((prev) =>
          prev.map((m) => (getId(m) === messageId ? { ...m, deleted: true, text: '' } : m))
        );
      }
    }

    function onMessageDeletedForMe({ roomId, messageId }: { roomId: string; messageId: string }) {
      if (activeDmId && roomId?.toString() === activeDmId) {
        setDmMessages((prev) => prev.filter((m) => getId(m) !== messageId));
      }
    }

    function onMessageReaction({
      roomId,
      messageId,
      reactions,
    }: {
      roomId: string;
      messageId: string;
      reactions: Reaction[];
    }) {
      if (activeDmId && roomId?.toString() === activeDmId) {
        setDmMessages((prev) =>
          prev.map((m) => (getId(m) === messageId ? { ...m, reactions } : m))
        );
      }
    }

    socket.on('message:new', onMessageNew);
    socket.on('message:delivered', onMessageDelivered);
    socket.on('message:read', onMessageRead);
    socket.on('message:edited', onMessageEdited);
    socket.on('message:deleted', onMessageDeleted);
    socket.on('message:deleted-for-me', onMessageDeletedForMe);
    socket.on('message:reaction', onMessageReaction);
    socket.on('dm:new-request', onDMNewRequest);
    socket.on('dm:accepted', onDMAccepted);
    socket.on('dm:removed', onDMRemoved);
    socket.on('dm:encrypted', onDMEncrypted);

    return () => {
      socket.off('message:new', onMessageNew);
      socket.off('message:delivered', onMessageDelivered);
      socket.off('message:read', onMessageRead);
      socket.off('message:edited', onMessageEdited);
      socket.off('message:deleted', onMessageDeleted);
      socket.off('message:deleted-for-me', onMessageDeletedForMe);
      socket.off('message:reaction', onMessageReaction);
      socket.off('dm:new-request', onDMNewRequest);
      socket.off('dm:accepted', onDMAccepted);
      socket.off('dm:removed', onDMRemoved);
      socket.off('dm:encrypted', onDMEncrypted);
    };
  }, [activeSocket, currentDM, user?.id, fetchConversations]);

  useEffect(() => {
    if (user) fetchConversations();
  }, [user, fetchConversations]);

  // Polling fallback when WebSockets are disconnected (e.g. serverless deployments)
  useEffect(() => {
    const activeDmId = getId(currentDM);
    if (!activeDmId) return;

    const interval = setInterval(async () => {
      if (isSocketConnected()) return;
      try {
        const validMsgs = dmMessagesRef.current.filter((m) => m && !m.id?.startsWith('temp-'));
        const lastMsg = validMsgs[validMsgs.length - 1];
        const afterQuery = lastMsg?.id ? `?after=${lastMsg.id}` : '';
        const { data } = await api.get(`/dm/${activeDmId}/messages${afterQuery}`);
        let incoming: Message[] = data.messages || [];
        if (isEncryptedDM(currentDM) && incoming.length > 0) {
          await ensureDmKey(activeDmId);
          incoming = await decryptDmMessages(activeDmId, incoming);
        }

        if (incoming.length > 0) {
          setDmMessages((prev) => {
            const incomingClientIds = new Set(incoming.map((m) => m.clientMsgId).filter(Boolean));
            const updated = prev.map((m) =>
              m.clientMsgId && incomingClientIds.has(m.clientMsgId)
                ? incoming.find((im) => im.clientMsgId === m.clientMsgId) || m
                : m
            );

            const updatedIds = new Set(updated.map((m) => m.id));
            const newToAdd = incoming.filter((im) => !updatedIds.has(im.id));
            return newToAdd.length === 0 ? updated : [...updated, ...newToAdd];
          });
        }
      } catch {
        // Silent polling fallback
      }
    }, 3500);

    return () => clearInterval(interval);
  }, [currentDM]);

  useEffect(() => {
    if (!user) return;
    const interval = setInterval(() => {
      if (!isSocketConnected()) {
        fetchConversations();
      }
    }, 10000);
    return () => clearInterval(interval);
  }, [user, fetchConversations]);

  return {
    conversations,
    currentDM,
    setCurrentDM,
    dmMessages,
    loading,
    pendingCount,
    openDM,
    sendDMRequest,
    sendDMMessage,
    upgradeDM,
    acceptDM,
    removeDM,
    fetchConversations,
  };
}
