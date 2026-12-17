'use client';

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import type { Socket } from 'socket.io-client';
import { useRouter } from 'next/navigation';
import { MessageSquare, Lock } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { Attachment, Room, User, Message, StatusStory } from '../../../types';
import {
  SECTION_EASE,
  collapseBarVariants,
  directionalSlideVariants,
  drawerSlideVariants,
  mobileSlideVariants,
  type NavigationDirection,
} from '../../../shared/utils/animations';
import type { ChatLocation, ForwardTarget, VoiceNoteMeta } from '../hooks/useChat';
import WhatsAppHeader from './WhatsAppHeader';
import WhatsAppComposer from './WhatsAppComposer';
import WhatsAppSidebar from './WhatsAppSidebar';
import MessageBubble from './MessageBubble';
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
import { onSocketChange } from '../../../shared/utils/socket';
import { useToast } from '../../../shared/context/ToastContext';
import { sendToConversation, startDM } from '../../../shared/utils/dmCrypto';
import {
  buildChatItems,
  ChatListTab,
  collectLightboxMedia,
  DMConversationEntry,
  getEntityId,
  getErrorText,
  LightboxMediaItem,
} from '../utils/whatsappHelpers';

interface WhatsAppShellProps {
  currentUser: User;
  rooms: Room[];
  conversations: DMConversationEntry[];
  activeRoom: Room | null;
  activeDM: DMConversationEntry | null;
  messages: Message[];
  onlineUsers: string[];
  typingUsers: { userId: string; username: string }[];
  onSelectRoom: (room: Room) => void;
  onSelectDM: (dm: DMConversationEntry) => void;
  onSendMessage: (
    text: string,
    attachments?: Attachment[],
    location?: ChatLocation,
    isVoiceNote?: boolean,
    voiceMeta?: VoiceNoteMeta
  ) => void;
  onSendTyping: () => void;
  onDeleteMessage: (messageId: string) => void;
  onDeleteForMe: (messageId: string) => void;
  onReact: (messageId: string, emoji: string) => void;
  /** Switch an older plain DM to end-to-end encryption. */
  onEncryptDM?: (dm: Room) => Promise<void>;
  onStartCall: (toUserId: string | null, roomId: string, isVideo: boolean) => void;
  activeRoomCall?: { roomId: string; isVideo: boolean; participantCount: number } | null;
  onJoinRoomCall?: (roomId: string) => void;
  canJoinRoomCall?: boolean;
  onForwardMessage?: (target: ForwardTarget, message: Message) => Promise<void>;
  onLeaveRoom?: (roomId: string) => void;
  onBlockUser?: (userId: string) => void;
  onUnblockUser?: (userId: string) => void;
  onUploadFile?: (file: File) => Promise<Attachment | null>;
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
  onEncryptDM,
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
  const { showToast } = useToast();

  const [mobileView, setMobileView] = useState<'sidebar' | 'chat'>('sidebar');
  const [mobileDirection, setMobileDirection] = useState<NavigationDirection>(1);
  const [chatDirection, setChatDirection] = useState<NavigationDirection>(1);
  const [searchFilter, setSearchFilter] = useState('');
  const [activeTabFilter, setActiveTabFilter] = useState<ChatListTab>('all');
  const [showRightDrawer, setShowRightDrawer] = useState(false);
  const [replyMessage, setReplyMessage] = useState<Message | null>(null);

  const [showInChatSearch, setShowInChatSearch] = useState(false);
  const [chatSearchTerm, setChatSearchTerm] = useState('');

  const [statusStories, setStatusStories] = useState<StatusStory[]>([]);
  const [activeStoryIndex, setActiveStoryIndex] = useState<number | null>(null);
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [showStatusViewer, setShowStatusViewer] = useState(false);

  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [forwardingMessage, setForwardingMessage] = useState<Message | null>(null);

  const [lightboxMedia, setLightboxMedia] = useState<LightboxMediaItem[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  const [roomOverrides, setRoomOverrides] = useState<
    Record<
      string,
      {
        disappearingTimer?: Room['disappearingTimer'];
        onlyAdminsCanMessage?: boolean;
        permissions?: Room['permissions'];
      }
    >
  >({});
  const [activeSocket, setActiveSocket] = useState<Socket | null>(() => getSocket());

  useEffect(() => {
    const unsubscribe = onSocketChange((sock) => {
      setActiveSocket(sock);
    });
    setActiveSocket(getSocket());
    return unsubscribe;
  }, []);

  // Other admins changing the rules should show up for everyone without a reload.
  useEffect(() => {
    if (!activeSocket) return;
    const onPermissionsUpdated = (data: {
      roomId: string;
      onlyAdminsCanMessage?: boolean;
      permissions?: Room['permissions'];
    }) => {
      setRoomOverrides((prev) => ({
        ...prev,
        [data.roomId]: {
          ...prev[data.roomId],
          onlyAdminsCanMessage: data.onlyAdminsCanMessage,
          permissions: data.permissions,
        },
      }));
    };
    activeSocket.on('room:permissions-updated', onPermissionsUpdated);
    return () => {
      activeSocket.off('room:permissions-updated', onPermissionsUpdated);
    };
  }, [activeSocket]);

  const effectiveActiveRoom = useMemo(() => {
    if (!activeRoom) return null;
    const override = roomOverrides[activeRoom.id];
    return override ? { ...activeRoom, ...override } : activeRoom;
  }, [activeRoom, roomOverrides]);

  const effectiveActiveDM = useMemo(() => {
    if (!activeDM) return null;
    const dmId = activeDM.id || activeDM._id || '';
    const override = dmId ? roomOverrides[dmId] : undefined;
    if (!override) return activeDM;
    return {
      ...activeDM,
      ...override,
      room: activeDM.room ? { ...activeDM.room, ...override } : activeDM.room,
    };
  }, [activeDM, roomOverrides]);

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const myId = getEntityId(currentUser);

  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 768);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  useEffect(() => {
    if (activeRoom || activeDM) {
      setMobileDirection(1);
      setChatDirection(1);
      setMobileView('chat');
    } else {
      setChatDirection(-1);
    }
  }, [activeRoom?.id, activeDM?.id]);

  const fetchStatusFeed = async () => {
    try {
      const res = await api.get('/status/feed');
      if (res.data?.statuses) {
        setStatusStories(res.data.statuses);
      }
    } catch (err: unknown) {
      console.warn('[status] fetch feed error:', getErrorText(err, 'Unknown error'));
    }
  };

  useEffect(() => {
    fetchStatusFeed();
  }, []);

  useEffect(() => {
    const socket = activeSocket || getSocket();
    if (!socket) return;
    const onStatusNew = (newStatus: StatusStory) => {
      setStatusStories((prev) => [newStatus, ...prev.filter((s) => s.id !== newStatus.id)]);
    };
    socket.on('status:new', onStatusNew);
    return () => {
      socket.off('status:new', onStatusNew);
    };
  }, [activeSocket]);

  useEffect(() => {
    if (!messagesContainerRef.current) return;
    requestAnimationFrame(() => {
      if (messagesContainerRef.current) {
        messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
      }
    });
  }, [messages.length]);

  const handleBackToSidebar = () => {
    setMobileDirection(-1);
    setMobileView('sidebar');
    setShowRightDrawer(false);
    setShowInChatSearch(false);
    setChatSearchTerm('');
  };

  const combinedChatItems = useMemo(
    () =>
      buildChatItems({
        conversations,
        rooms,
        searchFilter,
        activeTabFilter,
        myId,
        currentUsername: currentUser.username,
      }),
    [conversations, rooms, searchFilter, activeTabFilter, myId, currentUser.username]
  );

  const currentPartner = activeDM?.partner;
  const currentPartnerId = getEntityId(currentPartner);
  const isCurrentOnline = currentPartnerId ? onlineUsers.includes(currentPartnerId) : false;
  const isCurrentTyping = currentPartnerId
    ? typingUsers.some((u) => u.userId === currentPartnerId)
    : false;

  const currentChatTitle = activeDM
    ? currentPartner?.name || currentPartner?.username || 'User'
    : activeRoom?.name || 'Select a chat';

  const currentChatAvatar = activeDM ? currentPartner?.profileImage : activeRoom?.groupIcon;

  const handleOpenMedia = (mediaItem: LightboxMediaItem) => {
    const { items, initialIndex } = collectLightboxMedia(messages, mediaItem);
    setLightboxMedia(items);
    setLightboxIndex(initialIndex);
    setIsLightboxOpen(true);
  };

  const handleCloseStatusViewer = useCallback(() => {
    setShowStatusViewer(false);
    setActiveStoryIndex(null);
  }, []);

  const handleRecordStatusView = useCallback((statusId: string) => {
    api.post(`/status/${statusId}/view`).catch(() => {});
  }, []);

  const handleReplyToStatus = useCallback(async (partnerId: string, text: string) => {
    if (!partnerId || !text.trim()) return;
    try {
      const existingDM = conversations.find((c) => getEntityId(c.partner) === partnerId);
      if (existingDM) {
        await sendToConversation({ id: getEntityId(existingDM), dmEncrypted: existingDM.dmEncrypted }, text);
        onSelectDM(existingDM);
        return;
      }
      const { room } = await startDM(partnerId, text);
      if (room) onSelectDM(room);
    } catch (err: unknown) {
      showToast(getErrorText(err, 'Failed to reply to status'), 'error');
    }
  }, [conversations, onSelectDM, showToast]);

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
          roomId={activeDM ? (activeDM.dmEncrypted ? getEntityId(activeDM) : undefined) : activeRoom?.id}
        />
      );
    });

    return elements;
  };

  const activeChatKey = activeDM?.id ? `dm-${activeDM.id}` : activeRoom?.id ? `room-${activeRoom.id}` : 'empty';

  const sidebarNode = (
    <WhatsAppSidebar
      currentUser={currentUser}
      chatItems={combinedChatItems}
      activeRoom={activeRoom}
      activeDM={activeDM}
      statusStories={statusStories}
      searchFilter={searchFilter}
      activeTabFilter={activeTabFilter}
      onSearchFilterChange={setSearchFilter}
      onTabFilterChange={setActiveTabFilter}
      onOpenSettings={() => router.push('/settings')}
      onOpenStatusModal={() => setShowStatusModal(true)}
      onOpenNewChatModal={() => setShowNewChatModal(true)}
      onSelectDM={onSelectDM}
      onSelectRoom={onSelectRoom}
      onOpenStoryIndex={(idx) => {
        setActiveStoryIndex(idx);
        setShowStatusViewer(true);
      }}
    />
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
          <WhatsAppHeader
            title={currentChatTitle}
            subtitle={effectiveActiveDM ? `${isCurrentOnline ? 'online' : 'offline'} · ${effectiveActiveDM.dmEncrypted ? '🔒 end-to-end encrypted' : 'not end-to-end encrypted'}` : `${effectiveActiveRoom?.members?.length || 0} participants`}
            avatar={currentChatAvatar}
            isOnline={isCurrentOnline}
            isTyping={isCurrentTyping}
            hasDisappearingTimer={((effectiveActiveDM?.disappearingTimer || effectiveActiveRoom?.disappearingTimer) || 'off') !== 'off'}
            onBackMobile={handleBackToSidebar}
            onVoiceCall={() => onStartCall(getEntityId(currentPartner) || null, (effectiveActiveDM?.id || effectiveActiveRoom?.id)!, false)}
            onVideoCall={() => onStartCall(getEntityId(currentPartner) || null, (effectiveActiveDM?.id || effectiveActiveRoom?.id)!, true)}
            onSearchClick={() => setShowInChatSearch((prev) => !prev)}
            onOpenInfo={() => setShowRightDrawer((prev) => !prev)}
          />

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

          <div
            ref={messagesContainerRef}
            className="flex-1 overflow-y-auto px-4 py-3 flex flex-col wa-doodle-bg relative"
          >
            {renderMessagesWithDatePills()}
            <ScrollToBottom containerRef={messagesContainerRef} />
          </div>

          <WhatsAppComposer
            onSendMessage={onSendMessage}
            onTyping={onSendTyping}
            replyToMessage={replyMessage}
            onClearReply={() => setReplyMessage(null)}
            disabled={effectiveActiveRoom?.onlyAdminsCanMessage && !effectiveActiveDM}
            onUploadFile={onUploadFile}
          />
        </motion.div>
      ) : (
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
              {sidebarNode}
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
          <div className="wa-sidebar">{sidebarNode}</div>
          <div className="wa-main-area">{mainAreaContent}</div>
        </>
      )}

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
              // An open DM wins over a channel that is still selected in the background.
              room={
                effectiveActiveDM
                  ? ({
                      ...(effectiveActiveDM.room || effectiveActiveDM),
                      isDM: true,
                      dmEncrypted: effectiveActiveDM.dmEncrypted,
                      dmEncryptedAt: effectiveActiveDM.dmEncryptedAt,
                    } as Room)
                  : effectiveActiveRoom
              }
              partner={currentPartner}
              currentUserId={myId}
              onClose={() => setShowRightDrawer(false)}
              isBlocked={(currentUser.privacySettings?.blockedUsers || []).some(
                (id) => String(id) === currentPartnerId
              )}
              onBlockUser={async (targetId) => {
                try {
                  await api.post('/auth/block-user', { targetUserId: targetId });
                  onBlockUser?.(targetId);
                } catch (err: unknown) {
                  showToast(getErrorText(err, 'Failed to block user'), 'error');
                }
              }}
              onUnblockUser={async (targetId) => {
                try {
                  await api.post('/auth/unblock-user', { targetUserId: targetId });
                  onUnblockUser?.(targetId);
                } catch (err: unknown) {
                  showToast(getErrorText(err, 'Failed to unblock user'), 'error');
                }
              }}
              onLeaveRoom={() => {
                if (!effectiveActiveDM && effectiveActiveRoom?.id) {
                  onLeaveRoom?.(effectiveActiveRoom.id);
                  setShowRightDrawer(false);
                }
              }}
              onInviteLinkClick={() => setShowInviteModal(true)}
              onEnableEncryption={
                activeDM && !activeDM.dmEncrypted && onEncryptDM
                  ? async () => {
                      try {
                        await onEncryptDM(activeDM as Room);
                        showToast('This chat is now end-to-end encrypted. Earlier messages stay as they were.', 'success');
                      } catch (err: unknown) {
                        showToast(getErrorText(err, 'Could not turn on encryption'), 'error');
                      }
                    }
                  : undefined
              }
              onChangePermission={async (key, level) => {
                if (effectiveActiveDM || !effectiveActiveRoom?.id) return;
                const roomId = effectiveActiveRoom.id;
                try {
                  const res = await api.put<{ room?: Room }>(`/rooms/${roomId}/permissions`, {
                    permissions: { [key]: level },
                  });
                  setRoomOverrides((prev) => ({
                    ...prev,
                    [roomId]: { ...prev[roomId], permissions: res.data.room?.permissions },
                  }));
                } catch (err: unknown) {
                  showToast(getErrorText(err, 'Failed to update group permissions'), 'error');
                }
              }}
              onUpdateDisappearingTimer={async (timer) => {
                const roomId = effectiveActiveDM?.id || effectiveActiveRoom?.id;
                if (!roomId) return;
                try {
                  await api.put(`/rooms/${roomId}/disappearing-timer`, { disappearingTimer: timer });
                  setRoomOverrides((prev) => ({
                    ...prev,
                    [roomId]: { ...prev[roomId], disappearingTimer: timer },
                  }));
                } catch (err: unknown) {
                  showToast(getErrorText(err, 'Failed to update disappearing messages'), 'error');
                }
              }}
              onToggleAdminOnly={async (enabled) => {
                if (!effectiveActiveRoom?.id) return;
                const roomId = effectiveActiveRoom.id;
                try {
                  await api.put(`/rooms/${roomId}/permissions`, { onlyAdminsCanMessage: enabled });
                  setRoomOverrides((prev) => ({
                    ...prev,
                    [roomId]: { ...prev[roomId], onlyAdminsCanMessage: enabled },
                  }));
                } catch (err: unknown) {
                  showToast(getErrorText(err, 'Failed to update room permissions'), 'error');
                }
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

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
              onClose={handleCloseStatusViewer}
              onRecordView={handleRecordStatusView}
              onReplyToStatus={handleReplyToStatus}
              onDeleteStatus={async (statusId) => {
                try {
                  await api.delete(`/status/${statusId}`);
                  await fetchStatusFeed();
                  setShowStatusViewer(false);
                } catch (err: unknown) {
                  showToast(getErrorText(err, 'Failed to delete status'), 'error');
                }
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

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
                const found = conversations.find((c) => getEntityId(c.partner) === targetUserId);
                if (found) {
                  onSelectDM(found);
                  return;
                }
                startDM(targetUserId, 'Hi! Started a new chat.')
                  .then(({ room }) => {
                    if (room) onSelectDM(room);
                  })
                  .catch((err: unknown) => {
                    showToast(getErrorText(err, 'Failed to start direct message'), 'error');
                  });
              }}
              onGroupCreated={(newRoom) => onSelectRoom(newRoom)}
            />
          </motion.div>
        )}
      </AnimatePresence>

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
