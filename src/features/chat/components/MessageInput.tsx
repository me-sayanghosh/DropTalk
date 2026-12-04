import { useState, useRef, useEffect } from 'react';
import { Clock, Film, Music, FileText } from 'lucide-react';
import { api, getMediaUrl } from '../../../shared/utils';
import type { Attachment, Message } from '../../../types';
import type { ReplyToInfo } from './MessageList';

interface MessageInputProps {
  value?: string;
  onSend: (text: string, attachments?: Attachment[]) => void;
  onTyping?: () => void;
  onTextChange?: (text: string) => void;
  replyTo?: ReplyToInfo | Message | null;
  onClearReply?: () => void;
  membersMap?: Record<string, string>;
  slowMode?: number;
  editingMessage?: Message | null;
  onSaveEdit?: (id: string, text: string) => void;
  onCancelEdit?: () => void;
  onEditLastMessage?: () => void;
}

export default function MessageInput({
  value,
  onSend,
  onTyping,
  onTextChange,
  replyTo,
  onClearReply,
  membersMap,
  slowMode = 0,
  editingMessage = null,
  onSaveEdit,
  onCancelEdit,
  onEditLastMessage,
}: MessageInputProps) {
  const [text, setText] = useState(value || '');
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState('');
  const [coolDown, setCoolDown] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const membersList = Object.entries(membersMap || {}).map(([id, username]) => ({
    id,
    username,
  }));

  // Filtered members matching the current @query
  const mentionMatches = mentionQuery !== null
    ? membersList.filter((m) => m.username.toLowerCase().startsWith(mentionQuery.toLowerCase())).slice(0, 8)
    : [];

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (value !== undefined && value !== text) {
      setText(value);
      detectMention(value);
      inputRef.current?.focus();
    }
  }, [value]);

  useEffect(() => {
    if (replyTo) inputRef.current?.focus();
  }, [replyTo]);

  useEffect(() => {
    if (editingMessage) {
      setText(editingMessage.text || '');
      inputRef.current?.focus();
    }
  }, [editingMessage]);

  useEffect(() => {
    if (coolDown <= 0) return;
    const interval = setInterval(() => {
      setCoolDown((c) => {
        if (c <= 1) {
          clearInterval(interval);
          return 0;
        }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [coolDown]);

  function detectMention(value) {
    const cursor = inputRef.current?.selectionStart ?? value.length;
    const before = value.slice(0, cursor);
    const match = before.match(/@(\w*)$/);
    if (match) {
      setMentionQuery(match[1]);
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  }

  function insertMention(username) {
    const cursor = inputRef.current?.selectionStart ?? text.length;
    const before = text.slice(0, cursor);
    const after = text.slice(cursor);
    const replaced = before.replace(/@(\w*)$/, `@${username} `);
    const newText = replaced + after;
    setText(newText);
    setMentionQuery(null);
    onTextChange?.(newText);
    setTimeout(() => {
      inputRef.current?.focus();
      const pos = replaced.length;
      inputRef.current?.setSelectionRange(pos, pos);
    }, 0);
  }

  async function uploadFilesList(filesList) {
    const files = Array.from(filesList || []) as File[];
    if (files.length === 0) return;

    setUploading(true);
    setUploadErr('');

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
      setUploadErr(err.response?.data?.error || err.message || 'File upload failed');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (imageInputRef.current) imageInputRef.current.value = '';
    }
  }

  function handleFileSelect(e) {
    uploadFilesList(e.target.files);
  }

  function handleDragOver(e) {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  }

  function handleDragLeave(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setIsDragging(false);
  }

  function handleDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      uploadFilesList(e.dataTransfer.files);
    }
  }

  function removeAttachment(index) {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  }

  function submit(e) {
    e.preventDefault();
    const t = text.trim();
    if (!t && attachments.length === 0) return;
    if (uploading) return;
    if (coolDown > 0 && !editingMessage) return;

    if (editingMessage) {
      onSaveEdit?.(editingMessage.id, t);
      setText('');
      onCancelEdit?.();
      return;
    }

    onSend(t, attachments);
    if (slowMode > 0) {
      setCoolDown(slowMode);
    }
    setText('');
    setAttachments([]);
    onTextChange?.('');
    setMentionQuery(null);
  }

  function handleChange(e) {
    const val = e.target.value;
    setText(val);
    detectMention(val);
    onTyping?.();
    onTextChange?.(val);
  }

  function handleKeyDown(e) {
    if (mentionQuery !== null && mentionMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insertMention(mentionMatches[mentionIndex].username);
        return;
      }
      if (e.key === 'Escape') {
        setMentionQuery(null);
        return;
      }
    }

    if (e.key === 'ArrowUp' && text === '' && attachments.length === 0) {
      e.preventDefault();
      onEditLastMessage?.();
      return;
    }

    if (e.key === 'Escape' && editingMessage) {
      e.preventDefault();
      onCancelEdit?.();
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit(e);
    }
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  const canSubmit = (text.trim().length > 0 || attachments.length > 0) && !uploading && (coolDown === 0 || !!editingMessage);

  return (
    <div
      className={`composer-wrapper ${isDragging ? 'drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag & Drop Visual Overlay */}
      {isDragging && (
        <div className="composer-drag-overlay">
          <div className="composer-drag-box">
            <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            <span>Drop image or files here to attach</span>
          </div>
        </div>
      )}

      {/* Hidden File Inputs */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileSelect}
        multiple
        style={{ display: 'none' }}
      />
      <input
        type="file"
        ref={imageInputRef}
        accept="image/*"
        onChange={handleFileSelect}
        multiple
        style={{ display: 'none' }}
      />

      {/* Slow Mode Indicator */}
      {coolDown > 0 && (
        <div className="slowmode-active-bar" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <Clock size={14} /> Slow mode active: please wait <strong>{coolDown}s</strong> before sending another message.
        </div>
      )}

      {/* Editing Mode Bar */}
      {editingMessage && (
        <div className="composer-reply-quote" style={{ borderLeftColor: 'var(--color-accent, #6366f1)' }}>
          <div className="composer-reply-info">
            <span className="composer-reply-label">Editing message</span>
            <span className="composer-reply-name">(Press Escape to cancel, Enter to save)</span>
          </div>
          <span className="composer-reply-text">{editingMessage.text?.substring(0, 80) || '...'}</span>
          <button type="button" className="composer-reply-close" onClick={onCancelEdit} title="Cancel editing">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* Reply quote bar */}
      {replyTo && (
        <div className="composer-reply-quote">
          <div className="composer-reply-info">
            <span className="composer-reply-label">Replying to</span>
            <span className="composer-reply-name">
              {('senderId' in replyTo && replyTo.senderId && membersMap?.[replyTo.senderId]) ||
                ('sender' in replyTo && typeof replyTo.sender === 'object' && replyTo.sender?.username) ||
                ('senderUsername' in replyTo && replyTo.senderUsername) ||
                'unknown'}
            </span>
          </div>
          <span className="composer-reply-text">{replyTo.text?.substring(0, 80) || '...'}</span>
          <button type="button" className="composer-reply-close" onClick={onClearReply} title="Cancel reply">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* Attachments Preview Bar */}
      {attachments.length > 0 && (
        <div className="composer-attachments-bar">
          {attachments.map((att, i) => (
            <div key={i} className="attachment-preview-chip">
              {att.fileType === 'image' ? (
                <img src={getMediaUrl(att.url)} alt={att.filename} className="att-thumb" />
              ) : (
                <div className="att-file-icon">
                  {att.fileType === 'video' ? <Film size={16} /> : att.fileType === 'audio' ? <Music size={16} /> : <FileText size={16} />}
                </div>
              )}
              <div className="att-info">
                <span className="att-filename">{att.filename}</span>
                <span className="att-size">{formatBytes(att.size)}</span>
              </div>
              <button
                type="button"
                className="att-remove-btn"
                onClick={() => removeAttachment(i)}
                title="Remove attachment"
              >
                &times;
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Uploading indicator */}
      {uploading && (
        <div className="composer-uploading-bar">
          <span className="spinner" />
          <span>Uploading attachment(s)...</span>
        </div>
      )}

      {uploadErr && <div className="composer-upload-error">{uploadErr}</div>}

      {/* @Mention autocomplete dropdown */}
      {mentionQuery !== null && mentionMatches.length > 0 && (
        <div className="mention-dropdown">
          <div className="mention-dropdown-header">
            <span>@Mentions</span>
          </div>
          {mentionMatches.map((m, i) => (
            <button
              key={m.id}
              type="button"
              className={`mention-dropdown-item ${i === mentionIndex ? 'active' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); insertMention(m.username); }}
            >
              <span className="mention-avatar">{m.username[0]?.toUpperCase()}</span>
              <span className="mention-username">@{m.username}</span>
            </button>
          ))}
        </div>
      )}

      <form className="composer-card" onSubmit={submit}>
        <div className="composer-top-row">
          <span className="mic-icon">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="23" />
              <line x1="8" y1="23" x2="16" y2="23" />
            </svg>
          </span>
          <input
            ref={inputRef}
            placeholder={
              coolDown > 0 && !editingMessage
                ? `Slow mode active: wait ${coolDown}s...`
                : 'Send a message... (@ to mention or drop files here)'
            }
            value={text}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            disabled={coolDown > 0 && !editingMessage}
            autoFocus
          />
          <button type="submit" disabled={!canSubmit} className="send-navy-btn" title="Send message">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 10L4 15l5 5" /><path d="M20 4v7a4 4 0 0 1-4 4H4" />
            </svg>
          </button>
        </div>

        <div className="composer-bottom-actions">
          <div className="attach-group">
            <button
              type="button"
              className="attach-btn"
              title="Upload File"
              onClick={() => fileInputRef.current?.click()}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </button>
            <button
              type="button"
              className="attach-btn"
              title="Attach Image"
              onClick={() => imageInputRef.current?.click()}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
            </button>
            <button
              type="button"
              className="attach-btn"
              title="Take Photo"
              onClick={() => imageInputRef.current?.click()}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
            </button>
          </div>
          <div className="at-hint">
            <span>Drag & Drop files supported</span>
          </div>
        </div>
      </form>
    </div>
  );
}
