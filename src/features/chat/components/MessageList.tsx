import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type TouchEvent } from 'react';
import {
  SmilePlus,
  Reply,
  Copy,
  Check,
  MoreHorizontal,
  MessageSquare,
  MessageCircle,
  Clock,
  AlertTriangle,
} from 'lucide-react';
import { formatDateSeparator, formatMessageTime } from '../../../shared/utils/dateUtils';
import { getMediaUrl } from '../../../shared/utils';
import { MessageSkeleton } from '../../../shared/components/ui/SkeletonLoaders';
import { useAuth } from '../../../shared/context/AuthContext';
import VoiceNoteBubble from './VoiceNoteBubble';
import { useResolvedAttachment } from '../hooks/useResolvedAttachment';
import type { Attachment, Message, RoomMember } from '../../../types';

interface LightboxData {
  url: string;
  filename: string;
}

export interface ReplyToInfo {
  id?: string;
  senderUsername?: string;
  text?: string;
}

export interface MessageListProps {
  /** Room the messages belong to; needed to decrypt encrypted attachments. */
  roomId?: string;
  messages: Message[];
  meId?: string;
  onDelete?: (messageId: string) => void;
  onDeleteForMe?: (messageId: string) => void;
  members?: RoomMember[];
  onRead?: (messageId: string) => void;
  readReceipts?: Record<string, string>;
  onlineUserIds?: string[];
  onOpenThread?: (msg: Message) => void;
  onReact?: (messageId: string, emoji: string) => void;
  threadCounts?: Record<string, number>;
  onReply?: (msg: Message) => void;
  replyToData?: Record<string, ReplyToInfo>;
  membersMap?: Record<string, string>;
  onDMUser?: (userId: string, username?: string) => void;
  onEdit?: (messageId: string, newText: string) => void;
  onPin?: (messageId: string) => void;
  onUnpin?: (messageId: string) => void;
  onOpenForward?: (msg: Message) => void;
  pinnedMessages?: string[];
  loading?: boolean;
}

function renderMentions(text: string, myUsername: string, membersMap: Record<string, string>): ReactNode {
  if (!text) return null;
  const byUsername: Record<string, string> = {};
  for (const [id, uname] of Object.entries(membersMap || {})) {
    byUsername[uname.toLowerCase()] = id;
  }

  return text.split(/(@\w+)/g).map((part, i) => {
    if (part.startsWith('@')) {
      const uname = part.slice(1).toLowerCase();
      if (byUsername[uname] !== undefined || uname === myUsername?.toLowerCase()) {
        const isSelf = uname === myUsername?.toLowerCase();
        return (
          <span key={i} className={`mention-chip ${isSelf ? 'self' : ''}`}>
            {part}
          </span>
        );
      }
    }
    return part;
  });
}

function formatFileSize(bytes?: number): string {
  if (!bytes) return '';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

function getDocExtension(filename?: string): string {
  if (!filename) return 'FILE';
  const ext = (filename.split('.').pop() || 'FILE').toUpperCase();
  return ext.length <= 4 ? ext : 'FILE';
}

function AttachmentItem({ att: rawAtt, roomId, children }: { att: Attachment; roomId?: string; children: (att: Attachment) => ReactNode }) {
  const state = useResolvedAttachment(rawAtt, roomId);
  if (state.status === 'loading') return <div className="doc-size">🔒 Decrypting…</div>;
  if (state.status === 'error') return <div className="doc-size">🔒 Encrypted file (waiting for room key)</div>;
  return <>{children(state.attachment)}</>;
}

function renderAttachments(attachments: Attachment[] | undefined, setLightboxData: (data: LightboxData) => void, roomId?: string) {
  if (!attachments || attachments.length === 0) return null;

  return (
    <div className="msg-attachments">
      {attachments.map((rawAtt, i) => (
        <AttachmentItem key={i} att={rawAtt} roomId={roomId}>
        {(att) => {
        const fullUrl = getMediaUrl(att.url);
        const fileName = att.filename || 'attachment';

        if (att.fileType === 'image') {
          return (
            <div
              key={i}
              className="msg-att-image-card"
              onClick={() => setLightboxData({ url: fullUrl, filename: fileName })}
            >
              <img src={fullUrl} alt={fileName} loading="lazy" />
              <div className="img-hover-overlay">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
                  <line x1="11" y1="8" x2="11" y2="14" /><line x1="8" y1="11" x2="14" y2="11" />
                </svg>
              </div>
            </div>
          );
        }
        if (att.fileType === 'video') {
          return (
            <div key={i} className="msg-att-video-card">
              <video controls src={fullUrl} preload="metadata" />
            </div>
          );
        }
        if (att.fileType === 'audio') {
          return (
            <div key={i} className="msg-att-audio-card max-w-sm">
              <VoiceNoteBubble
                audioUrl={fullUrl}
                duration={att.size ? Math.round(att.size / 16000) : 0}
                senderUsername={fileName}
              />
            </div>
          );
        }

        const extTag = getDocExtension(fileName);
        return (
          <a
            key={i}
            href={fullUrl}
            download={fileName}
            target="_blank"
            rel="noopener noreferrer"
            className="msg-att-doc-card"
          >
            <div className={`doc-badge ext-${extTag.toLowerCase()}`}>{extTag}</div>
            <div className="doc-info">
              <span className="doc-name" title={fileName}>{fileName}</span>
              <span className="doc-size">{formatFileSize(att.size)}</span>
            </div>
            <div className="doc-download-icon" title="Download File">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </div>
          </a>
        );
        }}
        </AttachmentItem>
      ))}
    </div>
  );
}

export default function MessageList({
  roomId, messages, meId, onDelete, onDeleteForMe, members, onRead, readReceipts,
  onlineUserIds, onOpenThread, onReact, threadCounts, onReply, replyToData, membersMap, onDMUser,
  onEdit, onPin, onUnpin, onOpenForward, pinnedMessages = [], loading = false,
}: MessageListProps) {
  const { user } = useAuth();
  const lastReadRef = useRef<string | null>(null);
  const [contextMenuFor, setContextMenuFor] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState({ x: 0, y: 0 });
  const [toast, setToast] = useState<string | null>(null);
  const [lightboxData, setLightboxData] = useState<LightboxData | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [activeReactionTrayId, setActiveReactionTrayId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function showToast(text: string) {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(text);
    toastTimerRef.current = setTimeout(() => setToast(null), 2000);
  }

  useEffect(() => {
    if (messages.length > 0 && onRead) {
      const lastMsg = messages[messages.length - 1];
      const lastSenderId =
        lastMsg.senderId ||
        (typeof lastMsg.sender === 'object' && lastMsg.sender !== null
          ? lastMsg.sender.id || lastMsg.sender._id
          : lastMsg.sender);
      if (
        lastMsg.id &&
        !lastMsg.id.startsWith('temp-') &&
        lastSenderId !== meId &&
        lastReadRef.current !== lastMsg.id
      ) {
        lastReadRef.current = lastMsg.id;
        onRead(lastMsg.id);
      }
    }
  }, [messages, meId, onRead]);

  useEffect(() => {
    if (!contextMenuFor) return;
    function handleGlobalClick(e: globalThis.MouseEvent) {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target as Node)) {
        setContextMenuFor(null);
      }
    }
    function handleEscape(e: KeyboardEvent) {
      if (e.key === 'Escape') setContextMenuFor(null);
    }
    document.addEventListener('mousedown', handleGlobalClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleGlobalClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [contextMenuFor]);

  useEffect(() => {
    if (!activeReactionTrayId) return;
    function handleTrayOutside(e: globalThis.MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.msg-hover-reaction-tray') && !target?.closest('.msg-hover-btn--react-toggle')) {
        setActiveReactionTrayId(null);
      }
    }
    function handleTrayEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') setActiveReactionTrayId(null);
    }
    document.addEventListener('mousedown', handleTrayOutside);
    document.addEventListener('keydown', handleTrayEsc);
    return () => {
      document.removeEventListener('mousedown', handleTrayOutside);
      document.removeEventListener('keydown', handleTrayEsc);
    };
  }, [activeReactionTrayId]);

  function getMemberRole(userId?: string) {
    if (!members || !userId) return null;
    const m = members.find((mem) => mem.user === userId);
    return m?.role || null;
  }

  function getReadStatus(msg: Message) {
    if (msg.senderId !== meId) return null;
    if (!readReceipts || !onlineUserIds) return 'sent';
    const onlineOthers = onlineUserIds.filter((id) => id !== meId);
    if (onlineOthers.length === 0) return 'sent';
    let readCount = 0;
    for (const userId of onlineOthers) {
      const lastRead = readReceipts[userId];
      if (lastRead) {
        const readIdx = messages.findIndex((m) => m.id === lastRead);
        const msgIdx = messages.findIndex((m) => m.id === msg.id);
        if (readIdx >= msgIdx) readCount++;
      }
    }
    const myReadReceiptsEnabled = user?.privacySettings?.readReceipts !== false;
    if (readCount === onlineOthers.length) {
      return myReadReceiptsEnabled ? 'read' : 'delivered';
    }
    if (readCount > 0) return 'delivered';
    return 'sent';
  }

  function getSenderName(msg: Message) {
    if (msg.senderUsername) return msg.senderUsername;
    if (typeof msg.sender === 'object' && msg.sender?.username) return msg.sender.username;
    if (membersMap && msg.senderId && membersMap[msg.senderId]) return membersMap[msg.senderId];
    return 'Unknown';
  }

  function getReplyToSender(msg: Message) {
    if (!msg.replyTo) return '';
    return replyToData?.[msg.replyTo]?.senderUsername || 'Unknown';
  }

  function getReplyToText(msg: Message) {
    if (!msg.replyTo) return '';
    const text = replyToData?.[msg.replyTo]?.text;
    if (!text) return 'Original message unavailable';
    return text.length > 80 ? `${text.substring(0, 80)}…` : text;
  }

  function openContextMenu(e: MouseEvent<HTMLElement> | TouchEvent<HTMLElement>, msg: Message) {
    e.preventDefault();
    e.stopPropagation();

    let rawX = 'clientX' in e ? e.clientX : 0;
    let rawY = 'clientY' in e ? e.clientY : 0;
    if ('touches' in e && e.touches.length > 0) {
      rawX = e.touches[0].clientX;
      rawY = e.touches[0].clientY;
    }
    if (!rawX || rawX === 0) {
      const rect = e.currentTarget?.getBoundingClientRect();
      if (rect) {
        rawX = rect.left;
        rawY = rect.bottom;
      } else {
        rawX = window.innerWidth / 2 - 110;
        rawY = window.innerHeight / 2 - 150;
      }
    }

    const isMobile = window.innerWidth <= 768;
    const menuWidth = isMobile ? Math.min(250, window.innerWidth - 32) : 230;
    const menuHeight = 360;

    setMenuPos({
      x: Math.max(12, Math.min(rawX, window.innerWidth - menuWidth - 12)),
      y: Math.max(12, Math.min(rawY, window.innerHeight - menuHeight - 12)),
    });
    setContextMenuFor(msg.id);
  }

  const topLevel = messages.filter((m) => !m.parentMessage);
  let lastDateLabel: string | null = null;

  return (
    <div className="messages">
      {toast && <div className="msg-toast">{toast}</div>}
      {loading ? (
        <MessageSkeleton count={6} />
      ) : (
        <>
          {topLevel.length === 0 && <div className="empty">No messages yet. Say hi!</div>}
          {topLevel.map((m) => {
        const dateLabel = formatDateSeparator(m.createdAt);
        let showDateSep = false;
        if (dateLabel !== lastDateLabel) {
          lastDateLabel = dateLabel;
          showDateSep = true;
        }

        const myIdStr = meId ? String(meId) : '';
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
        const who = getSenderName(m);
        const senderRole = getMemberRole(m.senderId);
        const readStatus = getReadStatus(m);
        const replyCount = threadCounts?.[m.id] || 0;
        const isMod = senderRole === 'owner' || senderRole === 'moderator';

        function handleQuickReact(emoji: string) {
          onReact?.(m.id, emoji);
          setContextMenuFor(null);
        }

        function handleReply() {
          onReply?.(m);
          setContextMenuFor(null);
        }

        function handleForward() {
          onOpenForward?.(m);
          setContextMenuFor(null);
        }

        function handleCopy() {
          if (m.text) {
            navigator.clipboard.writeText(m.text).catch(() => {});
          }
          showToast('Copied');
          setContextMenuFor(null);
        }

        function handleDeleteForMe() {
          onDeleteForMe?.(m.id);
          setContextMenuFor(null);
        }

        function handleDeleteForEveryone() {
          onDelete?.(m.id);
          setContextMenuFor(null);
        }

        return (
          <div key={m.id} style={{ display: 'contents' }}>
            {showDateSep && (
              <div className="date-separator">
                <span>{dateLabel}</span>
              </div>
            )}
            <div
              id={`msg-${m.id}`}
              className={`msg ${mine ? 'me' : ''} ${m.deleted ? 'deleted' : ''}`}
              onContextMenu={!m.deleted ? (e) => openContextMenu(e, m) : undefined}
            >
            {m.replyTo && (
              <div className="reply-quote">
                <span className="reply-quote-name">
                  {getReplyToSender(m)}
                </span>
                <span className="reply-quote-text">
                  {getReplyToText(m)}
                </span>
              </div>
            )}

            {m.forwardedFrom && (
              <div className="msg-forwarded-header">
                <span>↩ Forwarded from @{m.forwardedFrom.senderUsername}</span>
              </div>
            )}

            {!mine && !m.deleted && (
              <div className="msg-sender">
                <span className="msg-sender-name">{who}</span>
                {senderRole === 'owner' && <span className="role-badge owner">Owner</span>}
                {senderRole === 'moderator' && <span className="role-badge mod">Mod</span>}
              </div>
            )}

            {m.deleted ? (
              <div className="msg-text deleted-text">This message was deleted.</div>
            ) : editingId === m.id ? (
              <div className="msg-inline-edit-box">
                <input
                  type="text"
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      onEdit?.(m.id, editText);
                      setEditingId(null);
                    } else if (e.key === 'Escape') {
                      setEditingId(null);
                    }
                  }}
                  autoFocus
                />
                <div className="edit-box-actions">
                  <button
                    className="edit-save-btn"
                    onClick={() => {
                      onEdit?.(m.id, editText);
                      setEditingId(null);
                    }}
                  >
                    Save
                  </button>
                  <button className="edit-cancel-btn" onClick={() => setEditingId(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
                {m.text && (
                  <div className="msg-text">
                    {renderMentions(m.text, members?.find?.(mb => mb.user === meId)?.username, membersMap)}
                    {m.edited && <span className="edited-tag">(edited)</span>}
                  </div>
                )}
                {renderAttachments(m.attachments, setLightboxData, roomId)}
              </>
            )}

            {m.reactions && m.reactions.length > 0 && (
              <div className="msg-reactions">
                {m.reactions.map((r) => (
                  <button
                    key={r.emoji}
                    className={`reaction-badge ${r.users.includes(meId) ? 'reacted' : ''}`}
                    onClick={() => onReact?.(m.id, r.emoji)}
                    title={`${r.users.length} reaction${r.users.length > 1 ? 's' : ''}`}
                    aria-label={`React ${r.emoji}, ${r.users.length} count`}
                  >
                    {r.emoji} {r.users.length}
                  </button>
                ))}
              </div>
            )}

            <div className="msg-footer">
              <span className="msg-time">{formatMessageTime(m.createdAt)}</span>
              {m.reported && <span className="msg-reported">{'\u26A0'} reported</span>}
              {mine && m.status === 'sending' && (
                <span className="read-receipt sending" title="Sending..." style={{ opacity: 0.7, display: 'inline-flex', alignItems: 'center' }}>
                  <Clock size={12} />
                </span>
              )}
              {mine && m.status === 'failed' && (
                <span className="read-receipt failed text-red-500 font-bold" title="Failed to deliver" style={{ display: 'inline-flex', alignItems: 'center' }}>
                  <AlertTriangle size={12} />
                </span>
              )}
              {mine && (!m.status || m.status === 'sent') && readStatus && (
                <span className={`read-receipt ${readStatus}`} title={readStatus}>
                  {readStatus === 'sent' && (
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <path d="M3 8l3 3 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  )}
                  {readStatus === 'delivered' && (
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <path d="M1 8l3 3 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                      <path d="M5 8l3 3 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  )}
                  {readStatus === 'read' && (
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                      <path d="M1 8l3 3 7-7" stroke="#53bdeb" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                      <path d="M5 8l3 3 7-7" stroke="#53bdeb" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  )}
                </span>
              )}
            </div>

            {!m.deleted && (
              <div
                className={`msg-hover-actions ${activeReactionTrayId === m.id ? 'has-active-tray' : ''}`}
                onClick={(e) => e.stopPropagation()}
              >
                {/* Floating Quick Reaction Tray */}
                {activeReactionTrayId === m.id && (
                  <div className="msg-hover-reaction-tray" onClick={(e) => e.stopPropagation()}>
                    {['👍', '❤️', '🔥', '😂', '🎉', '🚀', '👀', '💯'].map((emoji) => (
                      <button
                        key={emoji}
                        className="msg-tray-emoji-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onReact?.(m.id, emoji);
                          setActiveReactionTrayId(null);
                        }}
                        title={`React with ${emoji}`}
                        type="button"
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                )}

                {/* Quick React 1: 👍 */}
                <button
                  className={`msg-hover-btn msg-hover-btn--emoji ${m.reactions?.find((r) => r.emoji === '👍')?.users?.includes(meId) ? 'reacted' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onReact?.(m.id, '👍');
                  }}
                  title="React with 👍"
                  type="button"
                >
                  <span className="hover-emoji">👍</span>
                </button>

                {/* Quick React 2: ❤️ */}
                <button
                  className={`msg-hover-btn msg-hover-btn--emoji ${m.reactions?.find((r) => r.emoji === '❤️')?.users?.includes(meId) ? 'reacted' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onReact?.(m.id, '❤️');
                  }}
                  title="React with ❤️"
                  type="button"
                >
                  <span className="hover-emoji">❤️</span>
                </button>

                {/* Emoji Tray Toggle (SmilePlus) */}
                <button
                  className={`msg-hover-btn msg-hover-btn--react-toggle ${activeReactionTrayId === m.id ? 'active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveReactionTrayId((prev) => (prev === m.id ? null : m.id));
                  }}
                  title="More reactions"
                  type="button"
                >
                  <SmilePlus size={15} strokeWidth={2.2} />
                </button>

                <div className="msg-hover-divider" />

                {/* Reply Button */}
                <button
                  className="msg-hover-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onReply?.(m);
                  }}
                  title="Reply"
                  type="button"
                >
                  <Reply size={15} strokeWidth={2.2} />
                </button>

                {/* Thread Reply Button */}
                {onOpenThread && (
                  <button
                    className="msg-hover-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenThread(m);
                    }}
                    title="Reply in thread"
                    type="button"
                  >
                    <MessageSquare size={15} strokeWidth={2} />
                  </button>
                )}

                {/* Copy Text Button */}
                {m.text && (
                  <button
                    className={`msg-hover-btn ${copiedMsgId === m.id ? 'msg-hover-btn--check' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      navigator.clipboard.writeText(m.text).catch(() => {});
                      setCopiedMsgId(m.id);
                      showToast('Copied');
                      setTimeout(() => setCopiedMsgId((prev) => (prev === m.id ? null : prev)), 1400);
                    }}
                    title={copiedMsgId === m.id ? 'Copied!' : 'Copy text'}
                    type="button"
                  >
                    {copiedMsgId === m.id ? (
                      <Check size={14} strokeWidth={2.5} />
                    ) : (
                      <Copy size={14} strokeWidth={2} />
                    )}
                  </button>
                )}

                {/* Private Message Button */}
                {!mine && onDMUser && senderIdStr && senderIdStr !== myIdStr && (
                  <button
                    className="msg-hover-btn msg-hover-btn--dm"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDMUser(senderIdStr, getSenderName(m));
                    }}
                    title={`Message @${getSenderName(m)} privately`}
                    type="button"
                  >
                    <MessageCircle size={15} strokeWidth={2} />
                  </button>
                )}

                {/* More Options Button */}
                <button
                  className="msg-hover-btn"
                  onClick={(e) => openContextMenu(e, m)}
                  title="More options"
                  type="button"
                >
                  <MoreHorizontal size={16} strokeWidth={2.2} />
                </button>
              </div>
            )}
            {/* Thread Reply Badge */}
            {replyCount > 0 && (
              <button
                className="msg-thread-badge"
                onClick={() => onOpenThread?.(m)}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
                {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
              </button>
            )}

            {/* Context Menu Popup */}
            {contextMenuFor === m.id && (
              <>
                <div
                  className="ctx-backdrop"
                  onClick={() => setContextMenuFor(null)}
                  onTouchStart={() => setContextMenuFor(null)}
                />
                <div
                  className="msg-context-menu"
                  ref={ctxMenuRef}
                  style={{ left: menuPos.x + 'px', top: menuPos.y + 'px' }}
                  onClick={(e) => e.stopPropagation()}
                >
                <div className="ctx-quick-reactions">
                  {['👍', '❤️', '🔥', '😂', '🎉', '🚀'].map((emoji) => (
                    <button
                      key={emoji}
                      className="ctx-react-btn"
                      onClick={() => handleQuickReact(emoji)}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
                <div className="ctx-divider" />
                <button className="ctx-menu-item" onClick={handleReply}>
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <path d="M6 3L2 7l4 4M2 7h9a3 3 0 013 3v2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                  Reply
                </button>
                <button
                  className="ctx-menu-item"
                  onClick={() => {
                    onOpenThread?.(m);
                    setContextMenuFor(null);
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <path d="M14 10a2 2 0 01-2 2H4l-2 2V4a2 2 0 012-2h8a2 2 0 012 2v6z" stroke="currentColor" strokeWidth="1.4"/>
                  </svg>
                  Reply in Thread
                </button>
                <button className="ctx-menu-item" onClick={handleForward}>
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <path d="M10 3l4 4-4 4M14 7H5a3 3 0 00-3 3v2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                  Forward Message
                </button>
                {mine && !m.deleted && (
                  <button
                    className="ctx-menu-item"
                    onClick={() => {
                      setEditingId(m.id);
                      setEditText(m.text || '');
                      setContextMenuFor(null);
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                    </svg>
                    Edit message
                  </button>
                )}
                <button className="ctx-menu-item" onClick={handleCopy}>
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <rect x="5" y="5" width="8" height="9" rx="1" stroke="currentColor" strokeWidth="1.4"/>
                    <path d="M3 11V3a1 1 0 011-1h6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
                  </svg>
                  Copy
                </button>
                <div className="ctx-divider" />
                <button className="ctx-menu-item ctx-danger" onClick={handleDeleteForMe}>
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <path d="M3 4h10M6 4V3a1 1 0 011-1h2a1 1 0 011 1v1M5 4v8.5a1 1 0 001 1h4a1 1 0 001-1V4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
                    <path d="M7 7v4M9 7v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
                  </svg>
                  Delete for me
                </button>
                {(mine || isMod) && (
                  <button className="ctx-menu-item ctx-danger" onClick={handleDeleteForEveryone}>
                    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                      <path d="M3 4h10M6 4V3a1 1 0 011-1h2a1 1 0 011 1v1M5 4v8.5a1 1 0 001 1h4a1 1 0 001-1V4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
                      <path d="M7 7v4M9 7v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
                    </svg>
                    Delete for everyone
                  </button>
                )}
              </div>
            </>
          )}
          </div>
        </div>
        );
      })}
      </>
      )}

      {/* Lightbox Fullscreen Image Preview Modal */}
      {lightboxData && (
        <div className="lightbox-backdrop" onClick={() => setLightboxData(null)}>
          <div className="lightbox-modal" onClick={(e) => e.stopPropagation()}>
            <div className="lightbox-modal-header">
              <span className="lightbox-modal-title">{lightboxData.filename}</span>
              <div className="lightbox-modal-actions">
                <a
                  href={lightboxData.url}
                  download={lightboxData.filename}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="lightbox-download-link"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                  Download
                </a>
                <button className="lightbox-modal-close" onClick={() => setLightboxData(null)} title="Close (Esc)">
                  &times;
                </button>
              </div>
            </div>

            <div className="lightbox-modal-body">
              <img src={lightboxData.url} alt={lightboxData.filename} className="lightbox-img" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
