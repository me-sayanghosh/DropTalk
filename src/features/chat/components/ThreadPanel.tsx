import { useState, useEffect, useRef, type FormEvent } from 'react';
import type { Socket } from 'socket.io-client';
import { api, getSocket } from '../../../shared/utils';
import { onSocketChange } from '../../../shared/utils/socket';
import { getRoomKey, isRoomKeyStale, encryptText, decryptRoomText } from '../../../shared/utils/crypto';
import { formatMessageTime } from '../../../shared/utils/dateUtils';
import type { Message, Reaction } from '../../../types';

interface ThreadPanelProps {
  parentMessage: Message | null;
  roomId: string;
  meId?: string;
  isPrivate?: boolean;
  onClose?: () => void;
}

export default function ThreadPanel({ parentMessage, roomId, meId, isPrivate, onClose }: ThreadPanelProps) {
  const [replies, setReplies] = useState<Message[]>([]);
  const [text, setText] = useState('');
  const ref = useRef<HTMLDivElement | null>(null);
  const [decryptedReplies, setDecryptedReplies] = useState<Record<string, string>>({});
  const [decryptedParent, setDecryptedParent] = useState<string | null>(null);
  const [activeSocket, setActiveSocket] = useState<Socket | null>(() => getSocket());

  useEffect(() => {
    const unsubscribe = onSocketChange((sock) => {
      setActiveSocket(sock);
    });
    setActiveSocket(getSocket());
    return unsubscribe;
  }, []);

  async function maybeDecryptReply(msg: Message) {
    if (!isPrivate || !msg.text || msg.deleted) return;
    if (!getRoomKey(roomId)) return;
    try {
      const plain = await decryptRoomText(roomId, msg.text);
      setDecryptedReplies((prev) => ({ ...prev, [msg.id]: plain }));
    } catch {
      setDecryptedReplies((prev) => ({ ...prev, [msg.id]: '[decryption failed]' }));
    }
  }

  useEffect(() => {
    if (!parentMessage) {
      setDecryptedParent(null);
      return;
    }
    setDecryptedReplies({});
    if (isPrivate && parentMessage.text && !parentMessage.deleted) {
      if (getRoomKey(roomId)) {
        decryptRoomText(roomId, parentMessage.text)
          .then((plain) => setDecryptedParent(plain))
          .catch(() => setDecryptedParent(null));
      } else {
        setDecryptedParent(null);
      }
    } else {
      setDecryptedParent(null);
    }

    api
      .get<{ replies?: Message[] }>(`/rooms/${roomId}/messages/${parentMessage.id}/replies`)
      .then((r) => {
        const fetched = r.data.replies || [];
        setReplies(fetched);
        for (const msg of fetched) maybeDecryptReply(msg);
      })
      .catch(() => {});
  }, [parentMessage, roomId, isPrivate]);

  useEffect(() => {
    if (!ref.current) return;
    ref.current.scrollTop = ref.current.scrollHeight;
  }, [replies]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose?.();
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    const socket = activeSocket || getSocket();
    if (!socket) return;

    function onThreadReply({ roomId: evRoomId, parentMessageId, reply }: { roomId?: string; parentMessageId: string; reply: Message }) {
      if (evRoomId && evRoomId !== roomId) return;
      if (parentMessageId === parentMessage?.id) {
        setReplies((prev) => {
          if (prev.some((m) => m.id === reply.id || (reply.clientMsgId && m.clientMsgId === reply.clientMsgId))) {
            return prev;
          }
          return [...prev, reply];
        });
        maybeDecryptReply(reply);
      }
    }
    function onMessageDeleted({ roomId: evRoomId, messageId }: { roomId?: string; messageId: string }) {
      if (evRoomId && evRoomId !== roomId) return;
      setReplies((prev) => prev.map((m) => (m.id === messageId ? { ...m, deleted: true, text: '' } : m)));
    }
    function onMessageEdited({ roomId: evRoomId, messageId, text: newText, edited, editedAt }: { roomId?: string; messageId: string; text: string; edited: boolean; editedAt: string }) {
      if (evRoomId && evRoomId !== roomId) return;
      setReplies((prev) => prev.map((m) => (m.id === messageId ? { ...m, text: newText, edited, editedAt } : m)));
      if (isPrivate && newText) {
        maybeDecryptReply({ id: messageId, text: newText } as Message);
      }
    }
    function onMessageDeletedForMe({ roomId: evRoomId, messageId }: { roomId?: string; messageId: string }) {
      if (evRoomId && evRoomId !== roomId) return;
      setReplies((prev) => prev.filter((m) => m.id !== messageId));
    }
    function onMessageReaction({ roomId: evRoomId, messageId, reactions }: { roomId?: string; messageId: string; reactions: Reaction[] }) {
      if (evRoomId && evRoomId !== roomId) return;
      setReplies((prev) => prev.map((m) => (m.id === messageId ? { ...m, reactions } : m)));
    }

    socket.on('message:thread-reply', onThreadReply);
    socket.on('message:deleted', onMessageDeleted);
    socket.on('message:edited', onMessageEdited);
    socket.on('message:deleted-for-me', onMessageDeletedForMe);
    socket.on('message:reaction', onMessageReaction);
    return () => {
      socket.off('message:thread-reply', onThreadReply);
      socket.off('message:deleted', onMessageDeleted);
      socket.off('message:edited', onMessageEdited);
      socket.off('message:deleted-for-me', onMessageDeletedForMe);
      socket.off('message:reaction', onMessageReaction);
    };
  }, [activeSocket, parentMessage, roomId, isPrivate]);

  async function sendReply(e: FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t || !parentMessage) return;

    let textToSend = t;
    const roomKey = getRoomKey(roomId);
    if (isPrivate) {
      if (!roomKey || isRoomKeyStale(roomId)) {
        console.error('thread encrypt blocked: missing or outdated room key');
        return;
      }
      try {
        textToSend = await encryptText(roomKey, t);
      } catch (err) {
        console.error('thread encrypt failed:', err);
        return;
      }
    }

    const clientMsgId = crypto.randomUUID();
    const socket = getSocket();

    if (socket && socket.connected) {
      socket.emit('message:thread-reply', {
        roomId,
        parentMessageId: parentMessage.id,
        text: textToSend,
        clientMsgId,
      });
    } else {
      try {
        const res = await api.post<{ message?: Message }>(`/rooms/${roomId}/messages`, {
          text: textToSend,
          parentMessage: parentMessage.id,
          parentMessageId: parentMessage.id,
          clientMsgId,
        });
        if (res.data?.message) {
          setReplies((prev) => [...prev, res.data.message!]);
          maybeDecryptReply(res.data.message);
        }
      } catch (err) {
        console.error('Thread HTTP send failed:', err);
      }
    }

    setText('');
  }

  if (!parentMessage) return null;

  const parentSender =
    (typeof parentMessage.sender === 'object' ? parentMessage.sender?.username : parentMessage.senderUsername) ||
    'unknown';

  return (
    <aside className="thread-panel">
      <div className="thread-header">
        <h3>Thread</h3>
        <button className="thread-close" onClick={onClose}>&times;</button>
      </div>
      <div className="thread-parent">
        <div className="thread-parent-who">
          {parentSender}
          <span className="when">{formatMessageTime(parentMessage.createdAt)}</span>
        </div>
        <div className="thread-parent-text">{decryptedParent ?? parentMessage.text}</div>
      </div>
      <div className="thread-replies" ref={ref}>
        {replies.length === 0 && <div className="empty">No replies yet.</div>}
        {replies.map((m) => {
          const senderObjId = typeof m.sender === 'object' ? m.sender?.id || m.sender?._id : m.sender;
          const mine = m.senderId === meId || senderObjId === meId;
          const who = (typeof m.sender === 'object' ? m.sender?.username : m.senderUsername) || 'unknown';
          if (m.deleted) {
            return (
              <div key={m.id} className="msg deleted">
                <div className="msg-text deleted-text">This message was deleted.</div>
              </div>
            );
          }
          return (
            <div key={m.id} className={`msg ${mine ? 'me' : ''}`}>
              <div className="who">
                {who}
                <span className="when">{formatMessageTime(m.createdAt)}</span>
              </div>
              <div className="msg-text">{decryptedReplies[m.id] || m.text}</div>
            </div>
          );
        })}
      </div>
      <form className="thread-composer" onSubmit={sendReply}>
        <input
          placeholder="Reply in thread..."
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoFocus
        />
        <button type="submit">Reply</button>
      </form>
    </aside>
  );
}
