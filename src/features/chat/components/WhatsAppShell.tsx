'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { MessageSquare, Lock } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { Room, User, Message, DMConversation, StatusStory } from '../../../types';
import {
  SECTION_EASE,
  collapseBarVariants,
  directionalSlideVariants,
  drawerSlideVariants,
  mobileSlideVariants,
  type NavigationDirection,
} from '../../../shared/utils/animations';
import WhatsAppHeader from './WhatsAppHeader';
import WhatsAppComposer from './WhatsAppComposer';
import MessageBubble from './MessageBubble';
import ChatItemRow from './ChatItemRow';
import ContactInfoDrawer from './ContactInfoDrawer';
import MediaLightbox from './MediaLightbox';
import StatusViewerModal from './StatusViewerModal';
import ScrollToBottom from './ScrollToBottom';
import ForwardModal from './ForwardModal';
import WhatsAppInviteModal from './WhatsAppInviteModal';
import WhatsAppNewChatModal from './WhatsAppNewChatModal';
import WhatsAppStatusModal from './WhatsAppStatusModal';
import { formatDateSeparator } from '../../../shared/utils/dateUtils';
import { api } from '../../../shared/utils/api';
import { getSocket } from '../../../shared/utils';
import { useToast } from '../../../shared/context/ToastContext';

interface WhatsAppShellProps {
  currentUser: User;
  rooms: Room[];
  conversations: any[];
  activeRoom: Room | null;
  activeDM: any;
  messages: Message[];
  onlineUsers: string[];
  typingUsers: { userId: string; username: string }[];
  onSelectRoom: (room: Room) => void;
  onSelectDM: (dm: DMConversation) => void;
  onSendMessage: (text: string, attachments?: any[], location?: any, isVoiceNote?: boolean, voiceMeta?: any) => void;
  onSendTyping: () => void;
  onDeleteMessage: (messageId: string) => void;
  onDeleteForMe: (messageId: string) => void;
  onReact: (messageId: string, emoji: string) => void;
  onStartCall: (toUserId: string | null, roomId: string, isVideo: boolean) => void;
  activeRoomCall?: { roomId: string; isVideo: boolean; participantCount: number } | null;
  onJoinRoomCall?: (roomId: string) => void;
  canJoinRoomCall?: boolean;
  onForwardMessage?: (target: any, message: Message) => Promise<void>;
  onLeaveRoom?: (roomId: string) => void;
  onBlockUser?: (userId: string) => void;
  onUnblockUser?: (userId: string) => void;
  onUploadFile?: (file: File) => Promise<any>;
}

export const WhatsAppShell: React.FC<WhatsAppShellProps> = ({
  currentUser,
  rooms,
  conversations,
  activeRoom,
  activeDM,
  messages,
  onlineUsers,
  typingUsers,
  onSelectRoom,
  onSelectDM,
  onSendMessage,
  onSendTyping,
  onDeleteMessage,
  onDeleteForMe,
  onReact,
  onStartCall,
  activeRoomCall,
  onJoinRoomCall,
  canJoinRoomCall = true,
  onForwardMessage,
  onLeaveRoom,
  onBlockUser,
  onUnblockUser,
  onUploadFile,
}) => {
  const router = useRouter();
  const pathname = usePathname();
  const { showToast } = useToast();

  // Mobile navigation state
  const [mobileView, setMobileView] = useState<'sidebar' | 'chat'>('sidebar');
  const [mobileDirection, setMobileDirection] = useState<NavigationDirection>(1);
  const [chatDirection, setChatDirection] = useState<NavigationDirection>(1);
  const [searchFilter, setSearchFilter] = useState('');
  const [activeTabFilter, setActiveTabFilter] = useState<'all' | 'unread' | 'groups' | 'contacts'>('all');
  const [showRightDrawer, setShowRightDrawer] = useState(false);
  const [replyMessage, setReplyMessage] = useState<Message | null>(null);

  // In-chat message search
  const [showInChatSearch, setShowInChatSearch] = useState(false);
  const [chatSearchTerm, setChatSearchTerm] = useState('');

  // Status stories state
  const [statusStories, setStatusStories] = useState<StatusStory[]>([]);
  const [activeStoryIndex, setActiveStoryIndex] = useState<number | null>(null);
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [showStatusViewer, setShowStatusViewer] = useState(false);

  // Modals state
  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [forwardingMessage, setForwardingMessage] = useState<Message | null>(null);

  // Lightbox state
  const [lightboxMedia, setLightboxMedia] = useState<any[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const myId = currentUser?.id || (currentUser as any)?._id;

  // Viewport breakpoint detection
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 768);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  // Sync mobile view with active room/DM selection
  useEffect(() => {
    if (activeRoom || activeDM) {
      setMobileDirection(1);
      setChatDirection(1);
      setMobileView('chat');
    } else {
      setChatDirection(-1);
    }
  }, [activeRoom?.id, activeDM?.id]);

  // Fetch status feed
  const fetchStatusFeed = async () => {
    try {
      const res = await api.get('/status/feed');
      if (res.data?.statuses) {
        setStatusStories(res.data.statuses);
      }
    } catch (err: any) {
      console.warn('[status] fetch feed error:', err.message);
    }
  };

  useEffect(() => {
    fetchStatusFeed();
    const socket = getSocket();
    if (socket) {
      socket.on('status:new', (newStatus: StatusStory) => {
        setStatusStories((prev) => [newStatus, ...prev.filter((s) => s.id !== newStatus.id)]);
      });
      return () => {
        socket.off('status:new');
      };
    }
  }, []);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    if (messagesContainerRef.current) {
      requestAnimationFrame(() => {
        if (messagesContainerRef.current) {
          messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
        }
      });
    }
  }, [messages.length]);

  // Handle mobile back to chat list
  const handleBackToSidebar = () => {
    setMobileDirection(-1);
    setMobileView('sidebar');
    setShowRightDrawer(false);
    setShowInChatSearch(false);
    setChatSearchTerm('');
  };

  // Combine and sort chat items (DMs + Group Channels)
  const combinedChatItems = useMemo(() => {
    const list: any[] = [];

    // Add DM conversations
    for (const c of conversations) {
      const partnerUser = c.partner;
      const lastMsg = c.lastMessage || c.room?.lastMessage;
      const senderId = lastMsg?.senderId || (typeof lastMsg?.sender === 'object' ? lastMsg.sender?.id || lastMsg.sender?._id : lastMsg?.sender);
      const isLastMsgMe = senderId ? String(senderId) === String(myId) : false;
      const lastMsgStatus = lastMsg?.deliveryStatus || lastMsg?.status || 'sent';

      list.push({
        type: 'dm',
        id: c.id,
        name: partnerUser?.name || partnerUser?.username || 'User',
        avatar: partnerUser?.profileImage,
        lastMessage: lastMsg?.text || (lastMsg?.attachments?.length ? 'Attachment' : ''),
        lastMessageTime: lastMsg?.createdAt ? new Date(lastMsg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
        unreadCount: c.unreadCount || 0,
        rawTime: lastMsg?.createdAt ? new Date(lastMsg.createdAt).getTime() : 0,
        isLastMsgMe,
        lastMsgStatus,
        partner: partnerUser,
        room: c.room,
        dm: c,
      });
    }

    // Add group channels
    for (const r of rooms) {
      if (r.isDM) continue;
      const lastMsg = r.lastMessage;
      const senderId = lastMsg?.senderId || (typeof lastMsg?.sender === 'object' ? lastMsg.sender?.id || lastMsg.sender?._id : lastMsg?.sender);
      const isLastMsgMe = senderId
        ? String(senderId) === String(myId)
        : (lastMsg?.senderUsername && lastMsg.senderUsername === currentUser.username);
      const lastMsgStatus = lastMsg?.deliveryStatus || lastMsg?.status || 'sent';

      list.push({
        type: 'group',
        id: r.id,
        name: r.name,
        avatar: r.groupIcon,
        lastMessage: lastMsg?.text || (lastMsg?.attachments?.length ? 'Attachment' : ''),
        lastMessageTime: lastMsg?.createdAt ? new Date(lastMsg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
        unreadCount: r.unreadCount || 0,
        rawTime: lastMsg?.createdAt ? new Date(lastMsg.createdAt).getTime() : 0,
        isLastMsgMe: !!isLastMsgMe,
        lastMsgStatus,
        room: r,
      });
    }

    // Sort newest message first
    list.sort((a, b) => b.rawTime - a.rawTime);

    // Apply search filter and tab filter
    return list.filter((item) => {
      if (searchFilter && !item.name.toLowerCase().includes(searchFilter.toLowerCase())) {
        return false;
      }
      if (activeTabFilter === 'unread' && item.unreadCount === 0) return false;
      if (activeTabFilter === 'groups' && item.type !== 'group') return false;
      if (activeTabFilter === 'contacts' && item.type !== 'dm') return false;
      return true;
    });
  }, [conversations, rooms, searchFilter, activeTabFilter, myId, currentUser.username]);

  // Active chat details
  const currentPartner = activeDM?.partner;
  const isCurrentOnline = currentPartner ? onlineUsers.includes(currentPartner.id || (currentPartner as any)._id) : false;
  const isCurrentTyping = currentPartner
    ? typingUsers.some((u) => u.userId === currentPartner.id || u.userId === (currentPartner as any)._id)
    : false;

  const currentChatTitle = activeDM
    ? (currentPartner?.name || currentPartner?.username || 'User')
    : (activeRoom?.name || 'Select a chat');

  const currentChatAvatar = activeDM ? currentPartner?.profileImage : activeRoom?.groupIcon;

  // Media lightbox trigger
  const handleOpenMedia = (mediaItem: any) => {
    const allMedia: any[] = [];
    messages.forEach((m) => {
      (m.attachments || []).forEach((att) => {
        allMedia.push({
          url: att.url,
          filename: att.filename,
          fileType: att.fileType,
          senderUsername: m.senderUsername,
          createdAt: m.createdAt,
        });
      });
    });

    const foundIdx = allMedia.findIndex((item) => item.url === mediaItem.url);
    setLightboxMedia(allMedia.length > 0 ? allMedia : [mediaItem]);
    setLightboxIndex(foundIdx >= 0 ? foundIdx : 0);
    setIsLightboxOpen(true);
  };

  // Filter messages by in-chat keyword search
  const filteredMessages = useMemo(() => {
    if (!chatSearchTerm.trim()) return messages;
    const term = chatSearchTerm.toLowerCase();
    return messages.filter(
      (m) =>
        m.text?.toLowerCase().includes(term) ||
        m.senderUsername?.toLowerCase().includes(term) ||
        m.caption?.toLowerCase().includes(term)
    );
  }, [messages, chatSearchTerm]);

  // Group messages by date with sticky pills
  const renderMessagesWithDatePills = () => {
    const elements: React.ReactNode[] = [];
    let lastDateStr = '';

    filteredMessages.forEach((msg, idx) => {
      const msgDate = msg.createdAt ? formatDateSeparator(msg.createdAt) : '';
      if (msgDate && msgDate !== lastDateStr) {
        elements.push(
          <div key={`date-${msgDate}-${idx}`} className="wa-date-pill">
            {msgDate}
          </div>
        );
        lastDateStr = msgDate;
      }

      elements.push(
        <MessageBubble
          key={msg.id || idx}
          message={msg}
          meId={myId}
          isGroup={!activeDM}
          readReceiptsEnabled={currentUser.privacySettings?.readReceipts !== false}
          onReply={(m) => setReplyMessage(m)}
          onForward={(m) => setForwardingMessage(m)}
          onReact={onReact}
          onDelete={onDeleteMessage}
          onDeleteForMe={onDeleteForMe}
          onMediaClick={handleOpenMedia}
        />
      );
    });

    return elements;
  };

  const activeChatKey = activeDM?.id ? `dm-${activeDM.id}` : activeRoom?.id ? `room-${activeRoom.id}` : 'empty';

  const sidebarContent = (
    <>
      {/* Sidebar Header */}
      <div className="wa-header">
          <div className="flex items-center gap-3">
            {currentUser.profileImage ? (
              <img
                src={currentUser.profileImage}
                alt={currentUser.username}
                className="wa-header-avatar cursor-pointer"
                title="Profile Settings"
                onClick={() => router.push('/settings')}
              />
            ) : (
              <div
                className="wa-header-avatar flex items-center justify-center font-bold text-sm text-[var(--wa-green-primary)] cursor-pointer"
                onClick={() => router.push('/settings')}
              >
                {currentUser.username.slice(0, 2).toUpperCase()}
              </div>
            )}
            <span className="font-bold text-sm text-[var(--wa-text-primary)]">
              DropTalk
            </span>
          </div>

          <div className="wa-header-actions">
            {/* Status Story Ring Trigger */}
            <button
              onClick={() => setShowStatusModal(true)}
              className="wa-icon-btn relative"
              title="Status updates"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <path d="M12 2a10 10 0 0 1 10 10" />
              </svg>
              {statusStories.length > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2.5 h-2.5 bg-[var(--wa-green-primary)] rounded-full ring-2 ring-[var(--wa-panel-header)]" />
              )}
            </button>

            {/* New Chat / New Group */}
            <button
              onClick={() => setShowNewChatModal(true)}
              className="wa-icon-btn"
              title="New chat or group"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <line x1="19" y1="8" x2="19" y2="14" />
                <line x1="22" y1="11" x2="16" y2="11" />
              </svg>
            </button>

            {/* Settings */}
            <button
              onClick={() => router.push('/settings')}
              className="wa-icon-btn"
              title="Settings"
            >
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
          </div>
        </div>

        {/* Search Bar & Filter Tabs */}
        <div className="p-2 border-b border-[var(--wa-border)] bg-[var(--wa-panel-bg)] space-y-2">
          <div className="flex items-center gap-2 bg-[var(--wa-panel-search)] px-3 py-1.5 rounded-lg border border-[var(--wa-border)]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-[var(--wa-text-secondary)]">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="text"
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              placeholder="Search or start new chat"
              className="w-full bg-transparent border-none outline-none text-xs text-[var(--wa-text-primary)]"
            />
            {searchFilter && (
              <button onClick={() => setSearchFilter('')} className="text-xs text-[var(--wa-text-secondary)]">
                ✕
              </button>
            )}
          </div>

          {/* Filter Pills */}
          <div className="flex items-center gap-1.5 text-xs overflow-x-auto">
            {(['all', 'unread', 'groups', 'contacts'] as const).map((tab) => (
              <button
                key={tab}
                onClick={() => setActiveTabFilter(tab)}
                className={`wa-tab-pill ${activeTabFilter === tab ? 'active' : ''}`}
              >
                {tab === 'all' && 'All'}
                {tab === 'unread' && 'Unread'}
                {tab === 'groups' && 'Groups'}
                {tab === 'contacts' && 'Contacts'}
              </button>
            ))}
          </div>
        </div>

        {/* Conversations Scrollable List */}
        <div className="wa-chat-list">
          {combinedChatItems.length === 0 ? (
            <div className="p-8 text-center text-xs text-[var(--wa-text-secondary)]">
              No conversations found.
            </div>
          ) : (
            combinedChatItems.map((item) => (
              <ChatItemRow
                key={item.id}
                id={item.id}
                name={item.name}
                avatar={item.avatar}
                lastMessage={item.lastMessage}
                lastMessageTime={item.lastMessageTime}
                unreadCount={item.unreadCount}
                isLastMsgMe={item.isLastMsgMe}
                lastMsgStatus={item.lastMsgStatus}
                isActive={
                  item.type === 'dm'
                    ? activeDM?.id === item.id
                    : activeRoom?.id === item.id
                }
                isDM={item.type === 'dm'}
                hasActiveStatus={statusStories.some(
                  (s) => (s.user?.id || (s.user as any)?._id)?.toString() === item.partner?.id?.toString()
                )}
                onClick={() => {
                  if (item.type === 'dm') onSelectDM(item.dm);
                  else onSelectRoom(item.room);
                }}
                onStatusClick={() => {
                  const idx = statusStories.findIndex(
                    (s) => (s.user?.id || (s.user as any)?._id)?.toString() === item.partner?.id?.toString()
                  );
                  if (idx >= 0) {
                    setActiveStoryIndex(idx);
                    setShowStatusViewer(true);
                  }
                }}
              />
            ))
          )}
        </div>
    </>
  );

  const mainAreaContent = (
    <AnimatePresence mode="wait" custom={chatDirection} initial={false}>
      {activeRoom || activeDM ? (
        <motion.div
          key={activeChatKey}
          custom={chatDirection}
          variants={directionalSlideVariants}
          initial="initial"
          animate="animate"
          exit="exit"
          className="flex flex-col flex-1 min-h-0 h-full w-full"
        >
          {/* WhatsApp Top Chat Header */}
          <WhatsAppHeader
            title={currentChatTitle}
            subtitle={activeDM ? (isCurrentOnline ? 'online' : 'offline') : `${activeRoom?.members?.length || 0} participants`}
            avatar={currentChatAvatar}
            isOnline={isCurrentOnline}
            isTyping={isCurrentTyping}
            hasDisappearingTimer={(activeRoom?.disappearingTimer || 'off') !== 'off'}
            onBackMobile={handleBackToSidebar}
            onVoiceCall={() => onStartCall(currentPartner?.id || null, (activeDM?.id || activeRoom?.id)!, false)}
            onVideoCall={() => onStartCall(currentPartner?.id || null, (activeDM?.id || activeRoom?.id)!, true)}
            onSearchClick={() => setShowInChatSearch((prev) => !prev)}
            onOpenInfo={() => setShowRightDrawer((prev) => !prev)}
          />

          {/* Ongoing Group Call Join Banner */}
          {!activeDM && activeRoom && activeRoomCall && canJoinRoomCall && (
            <div className="ongoing-call-banner">
              <div className="ongoing-call-info">
                <span className="ongoing-call-dot" />
                <span>
                  Ongoing {activeRoomCall.isVideo ? 'Video' : 'Audio'} Call &middot;{' '}
                  {activeRoomCall.participantCount} in call
                </span>
              </div>
              <button
                className="ongoing-call-join-btn"
                onClick={() => onJoinRoomCall?.(activeRoom.id)}
              >
                Join Call
              </button>
            </div>
          )}

          {/* In-chat search bar toggle */}
          <AnimatePresence>
            {showInChatSearch && (
              <motion.div
                variants={collapseBarVariants}
                initial="initial"
                animate="animate"
                exit="exit"
                style={{ overflow: 'hidden' }}
                className="flex items-center gap-2 px-4 py-2 bg-[var(--wa-panel-search)] border-b border-[var(--wa-border)]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-[var(--wa-text-secondary)]">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
                <input
                  type="text"
                  placeholder="Search in conversation..."
                  value={chatSearchTerm}
                  onChange={(e) => setChatSearchTerm(e.target.value)}
                  autoFocus
                  className="w-full bg-transparent border-none outline-none text-xs text-[var(--wa-text-primary)]"
                />
                {chatSearchTerm && (
                  <button onClick={() => setChatSearchTerm('')} className="text-xs text-[var(--wa-text-secondary)]">
                    ✕
                  </button>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          {/* WhatsApp Doodle Wallpaper Messages Container */}
          <div
            ref={messagesContainerRef}
            className="flex-1 overflow-y-auto px-4 py-3 flex flex-col wa-doodle-bg relative"
          >
            {renderMessagesWithDatePills()}
            <ScrollToBottom containerRef={messagesContainerRef} />
          </div>

          {/* WhatsApp Composer */}
          <WhatsAppComposer
            onSendMessage={onSendMessage}
            onTyping={onSendTyping}
            replyToMessage={replyMessage}
            onClearReply={() => setReplyMessage(null)}
            disabled={activeRoom?.onlyAdminsCanMessage && !activeDM}
            onUploadFile={onUploadFile}
          />
        </motion.div>
      ) : (
        /* Empty Chat Splash */
        <motion.div
          key="empty-splash"
          custom={chatDirection}
          variants={directionalSlideVariants}
          initial="initial"
          animate="animate"
          exit="exit"
          className="flex-1 flex flex-col items-center justify-center p-8 text-center text-[var(--wa-text-secondary)] wa-doodle-bg select-none"
        >
          <div className="w-16 h-16 rounded-full bg-[var(--wa-panel-bg)] border border-[var(--wa-border)] flex items-center justify-center text-[var(--wa-green-primary)] mb-4 shadow-sm">
            <MessageSquare size={28} />
          </div>
          <h2 className="text-xl font-bold text-[var(--wa-text-primary)] mb-2">DropTalk for Web</h2>
          <p className="text-xs max-w-sm leading-relaxed mb-6">
            Send and receive messages without keeping your phone online. Use DropTalk on your browser with zero-knowledge encryption.
          </p>
          <div className="flex items-center gap-1.5 text-xs text-[var(--wa-text-secondary)]">
            <Lock size={13} />
            <span>End-to-end encrypted</span>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return (
    <div className="wa-shell select-none relative overflow-hidden">
      {isMobile ? (
        <AnimatePresence mode="popLayout" custom={mobileDirection} initial={false}>
          {mobileView === 'sidebar' ? (
            <motion.div
              key="mobile-sidebar"
              custom={mobileDirection}
              variants={mobileSlideVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="wa-sidebar"
            >
              {sidebarContent}
            </motion.div>
          ) : (
            <motion.div
              key="mobile-chat"
              custom={mobileDirection}
              variants={mobileSlideVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="wa-main-area"
            >
              {mainAreaContent}
            </motion.div>
          )}
        </AnimatePresence>
      ) : (
        <>
          {/* ── 1. LEFT SIDEBAR (Chats List & Navigation) ── */}
          <div className="wa-sidebar">
            {sidebarContent}
          </div>

          {/* ── 2. MAIN CHAT VIEW (Active Conversation) ── */}
          <div className="wa-main-area">
            {mainAreaContent}
          </div>
        </>
      )}

      {/* ── 3. RIGHT CONTACT / GROUP INFO DRAWER ── */}
      <AnimatePresence>
        {showRightDrawer && (activeRoom || activeDM) && (
          <motion.div
            key="contact-info-drawer"
            custom="right"
            variants={drawerSlideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="h-full shrink-0"
          >
            <ContactInfoDrawer
              room={activeRoom || activeDM?.room}
              partner={currentPartner}
              currentUserId={myId}
              onClose={() => setShowRightDrawer(false)}
              isBlocked={(currentUser.privacySettings?.blockedUsers || []).some(
                (id: any) => id?.toString() === currentPartner?.id?.toString()
              )}
              onBlockUser={async (targetId) => {
                try {
                  await api.post('/auth/block-user', { targetUserId: targetId });
                  onBlockUser?.(targetId);
                } catch (err: any) {
                  showToast(err.response?.data?.error || 'Failed to block user', 'error');
                }
              }}
              onUnblockUser={async (targetId) => {
                try {
                  await api.post('/auth/unblock-user', { targetUserId: targetId });
                  onUnblockUser?.(targetId);
                } catch (err: any) {
                  showToast(err.response?.data?.error || 'Failed to unblock user', 'error');
                }
              }}
              onLeaveRoom={() => {
                if (activeRoom?.id) {
                  onLeaveRoom?.(activeRoom.id);
                  setShowRightDrawer(false);
                }
              }}
              onInviteLinkClick={() => setShowInviteModal(true)}
              onUpdateDisappearingTimer={async (timer) => {
                const roomId = activeDM?.id || activeRoom?.id;
                if (roomId) {
                  await api.put(`/rooms/${roomId}/disappearing-timer`, { disappearingTimer: timer });
                  if (activeRoom) activeRoom.disappearingTimer = timer;
                  if (activeDM?.room) activeDM.room.disappearingTimer = timer;
                }
              }}
              onToggleAdminOnly={async (enabled) => {
                if (activeRoom?.id) {
                  await api.put(`/rooms/${activeRoom.id}/permissions`, { onlyAdminsCanMessage: enabled });
                  activeRoom.onlyAdminsCanMessage = enabled;
                }
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── 4. STATUS UPDATES MODAL (List + Create + Delete) ── */}
      <AnimatePresence>
        {showStatusModal && (
          <motion.div
            key="wa-status-modal"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: SECTION_EASE }}
          >
            <WhatsAppStatusModal
              currentUser={currentUser}
              statusStories={statusStories}
              onClose={() => setShowStatusModal(false)}
              onOpenStoryIndex={(idx) => {
                setActiveStoryIndex(idx);
                setShowStatusViewer(true);
              }}
              onRefreshFeed={fetchStatusFeed}
              onUploadFile={onUploadFile}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── 5. FULLSCREEN STATUS STORY VIEWER ── */}
      <AnimatePresence>
        {showStatusViewer && statusStories.length > 0 && activeStoryIndex !== null && (
          <motion.div
            key="wa-status-viewer"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.22, ease: SECTION_EASE }}
          >
            <StatusViewerModal
              isOpen={showStatusViewer}
              statuses={statusStories}
              initialIndex={activeStoryIndex}
              currentUserId={myId}
              onClose={() => {
                setShowStatusViewer(false);
                setActiveStoryIndex(null);
              }}
              onRecordView={(statusId) => api.post(`/status/${statusId}/view`)}
              onReplyToStatus={(partnerId, text) => {
                onSendMessage(text);
              }}
              onDeleteStatus={async (statusId) => {
                await api.delete(`/status/${statusId}`);
                await fetchStatusFeed();
                setShowStatusViewer(false);
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── 6. NEW CONVERSATION & GROUP MODAL ── */}
      <AnimatePresence>
        {showNewChatModal && (
          <motion.div
            key="wa-new-chat-modal"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: SECTION_EASE }}
          >
            <WhatsAppNewChatModal
              currentUserId={myId}
              onClose={() => setShowNewChatModal(false)}
              onStartDM={(targetUserId) => {
                const found = conversations.find(
                  (c: any) => c.partner?.id === targetUserId || c.partner?._id === targetUserId
                );
                if (found) {
                  onSelectDM(found);
                } else {
                  api
                    .post('/dm/send', { toUserId: targetUserId, text: 'Hi! Started a new chat.' })
                    .then((res) => {
                      if (res.data?.room) {
                        onSelectDM(res.data.room);
                      }
                    })
                    .catch((err) => {
                      showToast(err.response?.data?.error || 'Failed to start direct message', 'error');
                    });
                }
              }}
              onGroupCreated={(newRoom) => {
                onSelectRoom(newRoom);
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── 7. GROUP INVITE LINK MODAL ── */}
      <AnimatePresence>
        {showInviteModal && activeRoom && (
          <motion.div
            key="wa-invite-modal"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: SECTION_EASE }}
          >
            <WhatsAppInviteModal
              roomId={activeRoom.id}
              roomName={activeRoom.name}
              initialCode={activeRoom.inviteCode || ''}
              onClose={() => setShowInviteModal(false)}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── 8. FORWARD MESSAGE MODAL ── */}
      <AnimatePresence>
        {forwardingMessage && (
          <motion.div
            key="wa-forward-modal"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: SECTION_EASE }}
          >
            <ForwardModal
              message={forwardingMessage}
              rooms={rooms}
              conversations={conversations}
              onClose={() => setForwardingMessage(null)}
              onForward={async (target, msg) => {
                if (onForwardMessage) {
                  await onForwardMessage(target, msg);
                }
                setForwardingMessage(null);
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── 9. FULLSCREEN MEDIA LIGHTBOX ── */}
      <AnimatePresence>
        {isLightboxOpen && (
          <motion.div
            key="wa-media-lightbox"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.22, ease: SECTION_EASE }}
          >
            <MediaLightbox
              isOpen={isLightboxOpen}
              mediaList={lightboxMedia}
              initialIndex={lightboxIndex}
              onClose={() => setIsLightboxOpen(false)}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default WhatsAppShell;
