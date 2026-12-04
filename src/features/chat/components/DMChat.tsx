import { useState, useRef, useEffect } from 'react';
import { FileText, Image as ImageIcon } from 'lucide-react';
import { formatDateSeparator, formatMessageTime } from '../../../shared/utils/dateUtils';
import { getMediaUrl, getSocket } from '../../../shared/utils';
import { api } from '../../../shared/utils/api';
import MessageStatusTick from './MessageStatusTick';
import VoiceNoteBubble from './VoiceNoteBubble';
import type { Attachment, Message, Room, User } from '../../../types';

interface DMChatProps {
  room: Room | null;
  messages: Message[];
  userId?: string;
  onAccept?: (roomId: string) => void;
  onRemove?: (roomId: string) => void;
  onSend: (text: string, attachments?: Attachment[]) => void;
  loading?: boolean;
  onStartCall?: (userId: string | undefined, roomId: string | null, withVideo: boolean, partner?: User) => void;
  onBack?: () => void;
}

interface DMTypingPayload {
  roomId: string;
  userId?: string;
  user?: { id?: string };
}

export default function DMChat({
  room,
  messages,
  userId,
  onAccept,
  onRemove,
  onSend,
  loading,
  onStartCall,
  onBack,
}: DMChatProps) {
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [partnerTyping, setPartnerTyping] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const isTypingRef = useRef(false);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isPending = room?.dmStatus === 'pending';
  const isInitiator = room?.dmInitiator === userId;
  const isRecipient = !isInitiator;
  const canChat = !isPending || !room;

  useEffect(() => {
    if (canChat && typeof window !== 'undefined' && window.matchMedia('(pointer: fine)').matches) {
      inputRef.current?.focus();
    }
  }, [canChat, room?.id]);

  useEffect(() => {
    const socket = getSocket();
    if (!socket || !room?.id) return;

    function onTyping(data: DMTypingPayload) {
      if (data.roomId === room!.id && data.user?.id !== userId && data.userId !== userId) {
        setPartnerTyping(true);
      }
    }
    function onStoppedTyping(data: DMTypingPayload) {
      if (data.roomId === room!.id && data.userId !== userId && data.user?.id !== userId) {
        setPartnerTyping(false);
      }
    }

    socket.on('user:typing', onTyping);
    socket.on('user:stopped-typing', onStoppedTyping);

    return () => {
      socket.off('user:typing', onTyping);
      socket.off('user:stopped-typing', onStoppedTyping);
    };
  }, [room?.id, userId]);

  function handleTyping() {
    if (!room?.id) return;
    const socket = getSocket();
    if (!socket) return;

    if (!isTypingRef.current) {
      isTypingRef.current = true;
      socket.emit('user:typing', { roomId: room.id });
    }

    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => {
      isTypingRef.current = false;
      socket.emit('user:stopped-typing', { roomId: room.id });
    }, 2500);
  }

  useEffect(() => {
    if (containerRef.current) {
      requestAnimationFrame(() => {
        if (containerRef.current) {
          containerRef.current.scrollTop = containerRef.current.scrollHeight;
        }
      });
    }
  }, [messages]);

  async function handleUpload(filesList: FileList | null) {
    if (!filesList || filesList.length === 0) return;
    const files = Array.from(filesList);
    setUploading(true);
    try {
      const formData = new FormData();
      if (files.length === 1) {
        formData.append('file', files[0]);
        const res = await api.post('/upload', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        if (res.data?.attachment) {
          setAttachments((prev) => [...prev, res.data.attachment]);
        }
      } else {
        files.slice(0, 5).forEach((f) => formData.append('files', f));
        const res = await api.post('/upload/multiple', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        if (res.data?.attachments) {
          setAttachments((prev) => [...prev, ...res.data.attachments]);
        }
      }
    } catch (err) {
      console.error('[dm] upload failed:', err);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (imageInputRef.current) imageInputRef.current.value = '';
    }
  }

  function submit(e) {
    e.preventDefault();
    const t = text.trim();
    if ((!t && attachments.length === 0) || !canChat || uploading) return;

    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    if (isTypingRef.current) {
      isTypingRef.current = false;
      const socket = getSocket();
      if (socket && room?.id) {
        socket.emit('user:stopped-typing', { roomId: room.id });
      }
    }

    onSend(t, attachments);
    setText('');
    setAttachments([]);
  }

  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit(e);
    }
  }

  if (!room) {
    return (
      <div className="dm-chat-empty">
        {onBack && (
          <button className="mobile-back-btn mobile-back-btn--empty" onClick={onBack} title="Back to DMs">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="19" y1="12" x2="5" y2="12" />
              <polyline points="12 19 5 12 12 5" />
            </svg>
          </button>
        )}
        <div className="dm-chat-empty-card">
          <div className="dm-empty-icon-wrap">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 0 1-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
            </svg>
          </div>
          <h3>Select a Conversation</h3>
          <p>Choose a DM from the sidebar or message someone privately from any group chat.</p>
        </div>
      </div>
    );
  }

  const partnerMsg = messages.find((m) => {
    const senderObj = typeof m.sender === 'object' && m.sender !== null ? m.sender : null;
    const sId = m.senderId ? String(m.senderId) : senderObj?._id ? String(senderObj._id) : senderObj?.id ? String(senderObj.id) : '';
    return sId && sId !== String(userId);
  });
  const partnerMsgUsername =
    partnerMsg?.senderUsername ||
    (partnerMsg && typeof partnerMsg.sender === 'object' ? partnerMsg.sender?.username : undefined);
  const partnerName = room.partner?.username || partnerMsgUsername || 'User';

  return (
    <div className="dm-chat">
      {/* DM Chat Header */}
      <header className="dm-chat-header">
        <div className="dm-chat-header-left">
          {onBack && (
            <button className="mobile-back-btn" onClick={onBack} title="Back to DMs">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="19" y1="12" x2="5" y2="12" />
                <polyline points="12 19 5 12 12 5" />
              </svg>
            </button>
          )}
          <div className="dm-chat-avatar">
            {room.partner?.profileImage ? (
              <img src={room.partner.profileImage} alt={partnerName} />
            ) : (
              <span>{partnerName[0]?.toUpperCase()}</span>
            )}
          </div>
          <div className="dm-chat-info">
            <h2>{partnerName}</h2>
            <span className={`dm-status-pill ${isPending ? 'pending' : 'accepted'}`}>
              {isPending ? (isInitiator ? 'Pending' : 'Request') : 'Direct Message'}
            </span>
          </div>
        </div>

        {!isPending && (
          <div className="dm-chat-header-actions">
            <button
              className="header-icon-btn"
              onClick={() => onStartCall?.(room.partner?.id || room.partner?._id, room.id, false, room.partner)}
              title="Voice Call"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>
              </svg>
            </button>
            <button
              className="header-icon-btn"
              onClick={() => onStartCall?.(room.partner?.id || room.partner?._id, room.id, true, room.partner)}
              title="Video Call"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="23 7 16 12 23 17 23 7"/>
                <rect x="1" y="5" width="15" height="14" rx="2" ry="2"/>
              </svg>
            </button>
          </div>
        )}
      </header>

      {/* Pending DM Banner */}
      {isPending && isRecipient && (
        <div className="dm-request-banner">
          <div className="dm-request-banner-icon">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </div>
          <div className="dm-request-banner-body">
            <strong>{partnerName}</strong> wants to message you privately.
            <span>You can accept or remove this request.</span>
          </div>
          <div className="dm-request-banner-actions">
            <button className="dm-accept-btn" onClick={() => onAccept(room.id)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M20 6L9 17l-5-5" />
              </svg>
              Accept
            </button>
            <button className="dm-remove-btn" onClick={() => onRemove(room.id)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
              Remove
            </button>
          </div>
        </div>
      )}

      {isPending && isInitiator && (
        <div className="dm-waiting-banner">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" />
          </svg>
          <span>Waiting for <strong>{partnerName}</strong> to accept your request.</span>
        </div>
      )}

      {/* Messages */}
      <div className="dm-messages-container" ref={containerRef}>
        {loading && <div className="dm-loading">Loading messages...</div>}
        {!loading && messages.length === 0 && (
          <div className="dm-messages-empty">
            {isPending && isInitiator
              ? 'Your message has been sent. Waiting for acceptance.'
              : 'Start the conversation.'}
          </div>
        )}
        {(() => {
          let lastDateLabel = null;
          return messages.map((m) => {
            const dateLabel = formatDateSeparator(m.createdAt);
            let showDateSep = false;
            if (dateLabel !== lastDateLabel) {
              lastDateLabel = dateLabel;
              showDateSep = true;
            }
            const myIdStr = userId ? String(userId) : '';
            const senderObj = typeof m.sender === 'object' && m.sender !== null ? m.sender : null;
            const senderIdStr = m.senderId
              ? String(m.senderId)
              : senderObj?._id
              ? String(senderObj._id)
              : senderObj?.id
              ? String(senderObj.id)
              : typeof m.sender === 'string'
              ? m.sender
              : '';
            const mine = !!(myIdStr && senderIdStr && myIdStr === senderIdStr);
            return (
              <div key={m.id || m._id || m.clientMsgId} style={{ display: 'contents' }}>
                {showDateSep && (
                  <div className="date-separator">
                    <span>{dateLabel}</span>
                  </div>
                )}
                <div className={`dm-msg ${mine ? 'mine' : 'theirs'}`}>
              <div className="dm-msg-bubble">
                {m.deleted ? (
                  <span className="dm-msg-deleted">This message was deleted.</span>
                ) : m.isVoiceNote && m.attachments?.[0]?.url ? (
                  <VoiceNoteBubble
                    audioUrl={m.attachments[0].url}
                    duration={m.voiceDuration || 0}
                    waveform={m.voiceWaveform || []}
                    isMe={mine}
                    timestamp={formatMessageTime(m.createdAt)}
                    status={m.deliveryStatus || m.status || 'sent'}
                  />
                ) : (
                  <>
                    {m.text && <span className="dm-msg-text">{m.text}</span>}
                    {m.attachments && m.attachments.length > 0 && (
                      <div className="msg-attachments">
                        {m.attachments.map((att, idx) => {
                          const fullUrl = getMediaUrl(att.url);
                          const attKey = att.url || `att-${idx}`;
                          return att.fileType === 'image' ? (
                            <img key={attKey} src={fullUrl} alt={att.filename || 'attachment'} className="dm-att-img" />
                          ) : (
                            <a key={attKey} href={fullUrl} download={att.filename} target="_blank" rel="noopener noreferrer" className="dm-att-doc" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                              <FileText size={14} /> {att.filename}
                            </a>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </div>
              <span className="dm-msg-time flex items-center gap-1">
                {formatMessageTime(m.createdAt)}
                {mine && (
                  <MessageStatusTick status={m.deliveryStatus || m.status || 'sent'} />
                )}
              </span>
            </div>
          </div>
            );
          });
        })()}
      </div>

      {/* Composer — only if accepted */}
      {partnerTyping && (
        <div className="dm-typing-status">
          <span>{partnerName} is typing...</span>
        </div>
      )}
      {canChat ? (
        <div className="dm-composer-container">
          <input
            type="file"
            ref={fileInputRef}
            onChange={(e) => handleUpload(e.target.files)}
            multiple
            style={{ display: 'none' }}
          />
          <input
            type="file"
            ref={imageInputRef}
            accept="image/*"
            onChange={(e) => handleUpload(e.target.files)}
            multiple
            style={{ display: 'none' }}
          />
          {attachments.length > 0 && (
            <div className="dm-attachments-preview">
              {attachments.map((att, i) => (
                <div key={i} className="dm-att-chip">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    {att.fileType === 'image' ? <ImageIcon size={13} /> : <FileText size={13} />} {att.filename}
                  </span>
                  <button type="button" onClick={() => setAttachments((prev) => prev.filter((_, idx) => idx !== i))}>&times;</button>
                </div>
              ))}
            </div>
          )}
          <form className="dm-composer" onSubmit={submit}>
            <button
              type="button"
              className="dm-attach-btn"
              onClick={() => fileInputRef.current?.click()}
              title="Attach File"
              disabled={uploading}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </button>
            <input
              ref={inputRef}
              placeholder={uploading ? 'Uploading attachment...' : `Message ${partnerName}...`}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                handleTyping();
              }}
              onKeyDown={handleKeyDown}
              disabled={uploading}
            />
            <button type="submit" disabled={(!text.trim() && attachments.length === 0) || uploading} className="dm-send-btn" title="Send">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 10L4 15l5 5" /><path d="M20 4v7a4 4 0 0 1-4 4H4" />
              </svg>
            </button>
          </form>
        </div>
      ) : (
        <div className="dm-composer-locked">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
          Waiting for acceptance before you can reply.
        </div>
      )}
    </div>
  );
}
