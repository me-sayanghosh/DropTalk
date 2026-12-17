'use client';

import React, { useState, useEffect } from 'react';
import { useRouter, usePathname, useSearchParams } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import useChat from '../hooks/useChat';
import useDM from '../hooks/useDM';
import {
  Channels, TypingIndicator, ThreadPanel,
  MessageList, MessageInput,
  DMPanel, DMChat,
  CallLogsPanel, CallLogsMainView, ChannelMembersPage,
  WhatsAppShell,
} from '../components';
import { api } from '../../../shared/utils/api';
import { useNotifications } from '../../notifications/useNotifications';
import { useCall } from '../../../shared/context/CallContext';
import { useTheme } from '../../../shared/hooks/useTheme';
import { NotificationsPanel } from '../../notifications/components/NotificationsPanel';
import { NotificationsMainView } from '../../notifications/components/NotificationsMainView';
import type { NotificationFilter } from '../../notifications/utils/notificationHelpers';
import { formatBadgeCount } from '../../../shared/utils/dateUtils';
import { useToast } from '../../../shared/context/ToastContext';
import { useAuth } from '../../../shared/context/AuthContext';
import { CallLog, DMConversation, Message, NotificationItem, Room, User } from '../../../types';
import NavRail from '../../../shared/components/NavRail';
import ClassicChatModals from '../components/ClassicChatModals';
import UserProfileCard from '../components/UserProfileCard';
import { uploadAttachment } from '../../../shared/utils/attachmentCrypto';
import { isEncryptedDM } from '../../../shared/utils/dmCrypto';
import KeyRestorePrompt from '../components/KeyRestorePrompt';
import RoomText from '../components/RoomText';
import CreateChannelModal from '../components/CreateChannelModal';
import QuickSwitcherModal from '../components/QuickSwitcherModal';
import KeyboardShortcutsModal from '../components/KeyboardShortcutsModal';
import {
  findDMByTarget,
  getApiErrorMessage,
  getEntityId,
  getInitialMobileView,
  getInitialTab,
  NavRailTab,
  resolveCallTarget,
  TAB_ORDER,
} from '../utils/chatHelpers';
import {
  SECTION_EASE,
  directionalSlideVariants,
  drawerSlideVariants,
  type NavigationDirection,
} from '../../../shared/utils/animations';

export default function Chat() {
  const { setUser } = useAuth();
  const toastCtx = useToast();
  const showToast = toastCtx?.showToast;
  const [notifFilter, setNotifFilter] = useState<NotificationFilter>('all');
  const {
    user, logout, rooms, roomsLoading, currentRoom, clearCurrentRoom, displayMessages, online, members,
    typingUsers, readReceipts, threadMessage, setThreadMessage,
    threadCounts, keyStatus, currentInput, setCurrentInput,
    memberRooms, pendingRooms, replyTo, setReplyTo, replyToData, membersMap,
    messagesContainerRef, isPrivate, unreadCounts, mentionAlerts,
    selectRoom, leaveRoom, handleRequestJoin, createRoom,
    send, handleTyping, deleteMessage, deleteForMe, handleReadReceipt, handleReact, refreshMembers,
    editMessage, editingMessage, setEditingMessage, editLastSentMessage,
    pinMessage, unpinMessage, forwardMessage, loadOlderMessages,
    markRoomAsRead, clearRoomMessages,
  } = useChat();

  const {
    conversations, currentDM, setCurrentDM, dmMessages, loading: dmLoading,
    pendingCount, openDM, sendDMRequest, sendDMMessage, upgradeDM, acceptDM, removeDM, fetchConversations,
  } = useDM();

  const {
    notifications,
    unreadCount,
    markRead,
    markAllRead,
    removeNotificationsForRoom,
    deleteNotification,
    clearAllNotifications,
  } = useNotifications(user);
  const {
    callState,
    activeRoomCalls,
    startCall,
    joinRoomCall,
    setMembersMap: setCallMembersMap,
    callLogs,
    callLogsLoading,
    deleteCallLog,
    clearCallHistory,
  } = useCall();

  useEffect(() => {
    setCallMembersMap(membersMap);
  }, [membersMap, setCallMembersMap]);

  const [selectedCallLog, setSelectedCallLog] = useState<CallLog | null>(null);

  const { theme } = useTheme();

  const router = useRouter();
  const pathname = usePathname() || '';
  const searchParams = useSearchParams();

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [selectedProfileUser, setSelectedProfileUser] = useState<User | null>(null);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [showPinnedModal, setShowPinnedModal] = useState(false);
  const [showChannelSettingsModal, setShowChannelSettingsModal] = useState(false);
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [forwardMsg, setForwardMsg] = useState<Message | null>(null);

  const [navRailTab, setNavRailTab] = useState<NavRailTab>(() => getInitialTab(pathname));
  const [sectionDirection, setSectionDirection] = useState<NavigationDirection>(1);
  const [channelView, setChannelView] = useState<'chat' | 'members'>('chat');
  const [dmRequestToast, setDmRequestToast] = useState<string | null>(null);
  const [mobileActiveView, setMobileActiveView] = useState<'sidebar' | 'chat'>(() =>
    getInitialMobileView(pathname)
  );
  const layoutMode: 'whatsapp' | 'classic' = 'whatsapp';

  const switchNavTab = (nextTab: NavRailTab, explicitDir?: NavigationDirection) => {
    if (nextTab === navRailTab) return;
    const dir: NavigationDirection =
      explicitDir ?? (TAB_ORDER[nextTab] >= TAB_ORDER[navRailTab] ? 1 : -1);
    setSectionDirection(dir);
    setNavRailTab(nextTab);
  };

  // Reset channel view to chat whenever room changes
  useEffect(() => {
    setChannelView('chat');
  }, [currentRoom?.id]);

  // Sync tab & mobile active view with URL location changes and reload
  useEffect(() => {
    const p = pathname;
    if (p.startsWith('/calls')) {
      setNavRailTab('calls');
      setMobileActiveView('chat');
    } else if (p.startsWith('/notifications')) {
      setNavRailTab('notifications');
      setMobileActiveView('chat');
    } else if (p.startsWith('/dm')) {
      setNavRailTab('dm');
      const dmMatch = p.match(/^\/dm\/([^/?#]+)/);
      if (dmMatch && dmMatch[1]) {
        const targetDmId = dmMatch[1];
        const found = findDMByTarget(conversations, targetDmId);
        if (found && currentDM?.id !== found.id) {
          clearCurrentRoom();
          openDM(found);
        }
        setMobileActiveView('chat');
      } else if (!currentDM) {
        setMobileActiveView('sidebar');
      }
    } else if (p.startsWith('/channels') || p === '/chat') {
      setNavRailTab('chat');
      const chMatch = p.match(/^\/channels\/([^/?#]+)/);
      if (chMatch && chMatch[1]) {
        const targetRoomId = chMatch[1];
        const found = rooms.find((r) => getEntityId(r) === targetRoomId);
        if (found && currentRoom?.id !== found.id) {
          setCurrentDM(null);
          selectRoom(found);
        }
        setMobileActiveView('chat');
      } else if (!currentRoom) {
        setMobileActiveView('sidebar');
      }
    }

    const tab = searchParams.get('tab');
    if (tab && (tab === 'calls' || tab === 'notifications' || tab === 'dm' || tab === 'chat')) {
      setNavRailTab(tab);
    }
    if (searchParams.get('openCreate') === 'true') {
      setShowCreateModal(true);
    }
    if (searchParams.get('openSearch') === 'true') {
      setShowQuickSwitcher(true);
    }
  }, [pathname, searchParams, rooms, conversations, currentRoom?.id, currentDM?.id, selectRoom, openDM]);

  // Global Keyboard Shortcuts Listener
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setShowQuickSwitcher((prev) => !prev);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        setShowShortcutsModal((prev) => !prev);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Auto-remove notifications for active channel room
  useEffect(() => {
    if (currentRoom?.id) {
      removeNotificationsForRoom(currentRoom.id);
    }
  }, [currentRoom?.id, removeNotificationsForRoom]);

  // Auto-remove notifications for active DM conversation
  useEffect(() => {
    if (currentDM?.id) {
      removeNotificationsForRoom(currentDM.id);
    }
  }, [currentDM?.id, removeNotificationsForRoom]);

  // Handle clicking a notification: mark read, auto-remove, and redirect to target chat
  async function handleSelectNotification(notif: NotificationItem) {
    if (!notif) return;

    // 1. Mark as read & auto-remove notification from list
    deleteNotification(notif.id);
    if (notif.roomId) {
      removeNotificationsForRoom(notif.roomId);
    }

    // 2. Redirect to chat where the message came from
    const notifRoomId = notif.roomId?.toString();
    const isDM = notif.type === 'dm' || (notifRoomId && notifRoomId.startsWith('dm-'));

    if (isDM) {
      setNavRailTab('dm');
      clearCurrentRoom();
      const freshConvos = await fetchConversations();
      const listToSearch = (freshConvos && freshConvos.length > 0) ? freshConvos : conversations;

      const targetDM = listToSearch.find(
        (c) =>
          getEntityId(c) === notifRoomId ||
          getEntityId(c.partner) === notif.actorId?.toString() ||
          getEntityId(c.partner) === getEntityId(notif.actor)
      );

      if (targetDM) {
        await openDM(targetDM);
        router.replace(`/dm/${getEntityId(targetDM)}`);
      } else if (notifRoomId) {
        const fallbackPartner: User = notif.actor || {
          id: notif.actorId || '',
          username: 'User',
        };
        await openDM({
          id: notifRoomId,
          name: fallbackPartner.username,
          type: 'private',
          isDM: true,
          partner: fallbackPartner,
        });
        router.replace(`/dm/${notifRoomId}`);
      }
    } else {
      setNavRailTab('chat');
      setCurrentDM(null);
      const targetRoom = rooms.find((r) => getEntityId(r) === notifRoomId);
      if (targetRoom) {
        selectRoom(targetRoom);
        router.replace(`/channels/${getEntityId(targetRoom)}`);
      }
    }
  }

  async function handleDMUser(toUserId: string, toUsername?: string) {
    const myId = getEntityId(user);
    if (myId && String(toUserId) === myId) {
      if (showToast) {
        showToast({
          title: 'Direct Message',
          message: 'You cannot start a direct message with yourself.',
          type: 'info',
          category: 'dm',
        });
      } else {
        setDmRequestToast('You cannot start a direct message with yourself.');
        setTimeout(() => setDmRequestToast(null), 3000);
      }
      return;
    }

    try {
      const dmText = `Hi! I want to message you privately.`;
      const room = await sendDMRequest(toUserId, dmText);
      setNavRailTab('dm');
      openDM({ ...room, partner: { id: toUserId, username: toUsername || 'User' } });
      const successMsg = `DM request sent to @${toUsername || 'User'}`;
      if (showToast) {
        showToast({
          title: 'Direct Message',
          message: successMsg,
          type: 'success',
          category: 'dm',
        });
      } else {
        setDmRequestToast(successMsg);
        setTimeout(() => setDmRequestToast(null), 3000);
      }
    } catch (err: unknown) {
      const errMsg = getApiErrorMessage(err, 'Failed to send DM request');
      if (showToast) {
        showToast({
          title: 'Direct Message Failed',
          message: errMsg,
          type: 'error',
          category: 'dm',
        });
      } else {
        setDmRequestToast(`Failed: ${errMsg}`);
        setTimeout(() => setDmRequestToast(null), 3000);
      }
    }
  }

  // Forwarding takes a message out of its conversation. Out of an encrypted DM it would
  // hand the plaintext to somewhere that may not be encrypted, so it is not offered.
  const handleForward: typeof forwardMessage = async (target, message) => {
    if (currentDM && isEncryptedDM(currentDM)) {
      showToast?.({
        title: 'Forward',
        message: "Messages can't be forwarded out of encrypted chats.",
        type: 'error',
      });
      return;
    }
    await forwardMessage(target, message);
  };

  // What the admins of this group let members do. The server enforces it; this only keeps
  // buttons that would be refused out of the way.
  const myRole = members.find((m) => m.user === user?.id)?.role;
  const iAmAdmin = myRole === 'owner' || myRole === 'moderator';
  const memberMay = (key: 'pinMessages' | 'sendMedia', fallback: 'everyone' | 'admins' = 'everyone') =>
    !currentRoom || currentDM || iAmAdmin || (currentRoom.permissions?.[key] ?? fallback) === 'everyone';
  const canPin = memberMay('pinMessages');
  const canSendMedia = memberMay('sendMedia');

  const handleUploadFile = async (f: File) => {
    if (!canSendMedia) {
      showToast?.({
        title: 'Not allowed',
        message: 'Only admins can send files and voice notes in this group.',
        type: 'error',
      });
      return null;
    }
    return uploadAttachment(
      f,
      currentDM
        ? isEncryptedDM(currentDM)
          ? getEntityId(currentDM)
          : null
        : currentRoom?.type === 'private'
          ? currentRoom.id
          : null,
    );
  };

  const handleStartCall = (
    toUserId: string | null,
    roomId: string | null,
    isVideo = false,
    userObj: User | null = null
  ) => {
    const { targetName, targetProfileImage } = resolveCallTarget({
      toUserId,
      roomId,
      userObj,
      currentRoom,
      rooms,
      membersMap,
      conversations,
      callLogs,
      currentDM,
    });
    startCall(toUserId, roomId || undefined, isVideo, targetName, targetProfileImage);
  };

  const handleSelectRoom = (room: Room) => {
    setCurrentDM(null);
    selectRoom(room);
    setMobileActiveView('chat');
    if (pathname !== `/channels/${room.id}`) {
      router.replace(`/channels/${room.id}`);
    }
  };

  const handleOpenDM = async (convo: DMConversation) => {
    clearCurrentRoom();
    await openDM(convo);
    setMobileActiveView('chat');
    if (pathname !== `/dm/${convo.id}`) {
      router.replace(`/dm/${convo.id}`);
    }
  };

  if (user && layoutMode === 'whatsapp' && (navRailTab === 'chat' || navRailTab === 'dm')) {
    return (
      <div className="w-full h-full relative" data-theme={theme}>
        {dmRequestToast && (
          <div className="dm-toast">{dmRequestToast}</div>
        )}
        <WhatsAppShell
          currentUser={user}
          rooms={rooms}
          conversations={conversations}
          activeRoom={currentRoom}
          activeDM={currentDM}
          messages={currentDM ? dmMessages : displayMessages}
          onlineUsers={online.map((o) => o.id)}
          typingUsers={typingUsers}
          onSelectRoom={handleSelectRoom}
          onSelectDM={handleOpenDM}
          onSendMessage={(t, atts, loc, isVoice, vMeta) => {
            if (currentDM) {
              sendDMMessage(t, atts || [], loc, isVoice, vMeta);
            } else {
              send(t, atts || [], loc, isVoice, vMeta);
            }
          }}
          onSendTyping={handleTyping}
          onDeleteMessage={deleteMessage}
          onDeleteForMe={deleteForMe}
          onReact={handleReact}
          onEncryptDM={upgradeDM}
          onStartCall={(toUserId, roomId, isVideo) => {
            handleStartCall(toUserId, roomId, isVideo);
          }}
          activeRoomCall={currentRoom ? activeRoomCalls?.[currentRoom.id] : null}
          onJoinRoomCall={(roomId) => joinRoomCall(roomId)}
          canJoinRoomCall={callState === 'idle'}
          onForwardMessage={handleForward}
          onLeaveRoom={leaveRoom}
          onBlockUser={(targetUserId) => {
            setUser((prev) => {
              if (!prev) return prev;
              const existing = prev.privacySettings?.blockedUsers || [];
              if (existing.some((id) => String(id) === String(targetUserId))) return prev;
              return {
                ...prev,
                privacySettings: {
                  ...prev.privacySettings,
                  blockedUsers: [...existing, targetUserId],
                },
              };
            });
          }}
          onUnblockUser={(targetUserId) => {
            setUser((prev) => {
              if (!prev?.privacySettings?.blockedUsers) return prev;
              return {
                ...prev,
                privacySettings: {
                  ...prev.privacySettings,
                  blockedUsers: prev.privacySettings.blockedUsers.filter(
                    (id) => String(id) !== String(targetUserId)
                  ),
                },
              };
            });
          }}
          onUploadFile={handleUploadFile}
        />

        {/* Global Modals & Overlays */}
        <KeyRestorePrompt />
        {showCreateModal && (
          <CreateChannelModal
            onClose={() => setShowCreateModal(false)}
            onCreate={createRoom}
          />
        )}
        {showQuickSwitcher && (
          <QuickSwitcherModal
            rooms={rooms}
            conversations={conversations}
            onSelectRoom={(r) => {
              handleSelectRoom(r);
              setShowQuickSwitcher(false);
            }}
            onSelectDM={(dm) => {
              handleOpenDM(dm);
              setShowQuickSwitcher(false);
            }}
            onClose={() => setShowQuickSwitcher(false)}
          />
        )}
        <KeyboardShortcutsModal
          isOpen={showShortcutsModal}
          onClose={() => setShowShortcutsModal(false)}
        />
        {selectedProfileUser && (
          <UserProfileCard
            user={selectedProfileUser}
            isOnline={online.some((o) => o.id === selectedProfileUser.id)}
            currentUserId={getEntityId(user)}
            onClose={() => setSelectedProfileUser(null)}
            onStartDM={(toUserId: string) => handleDMUser(toUserId, selectedProfileUser.username)}
            onStartCall={(targetUserId: string, isVideo: boolean, partnerData?: User) =>
              handleStartCall(targetUserId, null, isVideo, partnerData || selectedProfileUser)
            }
            onMention={(username: string) => {
              setCurrentInput((prev) => (prev ? `${prev} @${username} ` : `@${username} `));
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className={`chat-app-shell mobile-view-${mobileActiveView}`}>
      <KeyRestorePrompt />
      {/* Toast */}
      {dmRequestToast && (
        <div className="dm-toast">{dmRequestToast}</div>
      )}

      {/* 1. Left-most Nav Rail */}
      <NavRail
        activeTab={navRailTab}
        unreadCount={unreadCount}
        pendingCount={pendingCount}
        onCreateChannel={() => { setShowCreateModal(true); switchNavTab('chat'); setMobileActiveView('sidebar'); }}
        onNotificationsClick={() => { router.push('/notifications'); switchNavTab('notifications'); setMobileActiveView('chat'); }}
        onCallsClick={() => { router.push('/calls'); switchNavTab('calls'); setMobileActiveView('chat'); }}
        onChannelsClick={() => { router.push('/channels'); switchNavTab('chat'); setMobileActiveView('sidebar'); }}
        onDMClick={() => { router.push('/dm'); switchNavTab('dm'); setMobileActiveView('sidebar'); }}
        onSearchClick={() => setShowQuickSwitcher(true)}
        onSettingsClick={() => router.push('/settings/profile')}
        onLogout={logout}
      />

      {/* 2. Sidebar — Channels, DM panel, Notifications, or Calls panel */}
      <aside className="sidebar overflow-hidden">
        <AnimatePresence mode="wait" custom={sectionDirection} initial={false}>
          <motion.div
            key={`sidebar-${navRailTab}`}
            custom={sectionDirection}
            variants={directionalSlideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="h-full w-full flex flex-col"
          >
            {navRailTab === 'notifications' ? (
              <NotificationsPanel
                notifications={notifications}
                unreadCount={unreadCount}
                activeFilter={notifFilter}
                onSelectFilter={setNotifFilter}
                onMarkAllRead={markAllRead}
                onClearAll={clearAllNotifications}
              />
            ) : navRailTab === 'calls' ? (
              <CallLogsPanel
                logs={callLogs}
                loading={callLogsLoading}
                onSelectLog={(log) => { setSelectedCallLog(log); setMobileActiveView('chat'); }}
                onStartCall={handleStartCall}
                onDeleteLog={deleteCallLog}
                onClearHistory={clearCallHistory}
              />
            ) : navRailTab === 'dm' ? (
              <DMPanel
                conversations={conversations}
                currentDM={currentDM}
                onOpen={handleOpenDM}
                onSendRequest={(toUserId: string) => handleDMUser(toUserId)}
                userId={user?.id}
                loading={dmLoading}
                onOpenSearch={() => setShowQuickSwitcher(true)}
                onOpenNotifications={() => { router.push('/notifications'); switchNavTab('notifications'); setMobileActiveView('chat'); }}
                unreadNotifCount={unreadCount}
              />
            ) : (
              <Channels
                rooms={rooms}
                current={currentRoom}
                onSelect={handleSelectRoom}
                onLeave={leaveRoom}
                onRequestJoin={handleRequestJoin}
                memberRooms={memberRooms}
                pendingRooms={pendingRooms}
                onOpenCreate={() => setShowCreateModal(true)}
                onOpenSearch={() => setShowQuickSwitcher(true)}
                onOpenNotifications={() => { router.push('/notifications'); switchNavTab('notifications'); setMobileActiveView('chat'); }}
                unreadNotifCount={unreadCount}
                unreadCounts={unreadCounts}
                mentionAlerts={mentionAlerts}
                onMarkAsRead={markRoomAsRead}
                onClearChat={clearRoomMessages}
                loading={roomsLoading}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </aside>

      {/* 3. Main Chat Area */}
      <main className="main overflow-hidden">
        <AnimatePresence mode="wait" custom={sectionDirection} initial={false}>
          <motion.div
            key={`main-${navRailTab}`}
            custom={sectionDirection}
            variants={directionalSlideVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="h-full w-full flex flex-col min-h-0"
          >
            {navRailTab === 'notifications' ? (
              /* Notifications Main View */
              <NotificationsMainView
                notifications={notifications}
                unreadCount={unreadCount}
                filter={notifFilter}
                onSelectFilter={setNotifFilter}
                onMarkRead={markRead}
                onDeleteNotif={deleteNotification}
                onMarkAllRead={markAllRead}
                onClearAll={clearAllNotifications}
                onBack={() => { router.push('/channels'); switchNavTab('chat', -1); setMobileActiveView('sidebar'); }}
                onNavigateToRoom={(roomId: string) => {
                  const r = rooms.find((rm: Room) => rm.id === roomId);
                  if (r) {
                    selectRoom(r);
                    switchNavTab('chat', -1);
                  }
                }}
              />
            ) : navRailTab === 'calls' ? (
              /* Call Logs Main View */
              <CallLogsMainView
                logs={callLogs}
                selectedLog={selectedCallLog}
                onStartCall={handleStartCall}
                onDeleteLog={deleteCallLog}
                onClearHistory={clearCallHistory}
                onBack={() => { router.push('/channels'); switchNavTab('chat', -1); setMobileActiveView('sidebar'); }}
              />
            ) : navRailTab === 'dm' ? (
              /* DM Main View */
              <DMChat
                room={currentDM}
                messages={dmMessages}
                userId={user?.id}
                loading={dmLoading}
                onAccept={acceptDM}
                onRemove={removeDM}
                onSend={sendDMMessage}
                onStartCall={handleStartCall}
                onBack={() => setMobileActiveView('sidebar')}
              />
            ) : (
          /* Group Chat View */
          <>
            <header className="chat-header">
              {currentRoom ? (
                <>
                  <div
                    className={`header-left header-clickable ${channelView === 'members' ? 'active' : ''}`}
                    onClick={() => setChannelView(prev => prev === 'members' ? 'chat' : 'members')}
                    title={channelView === 'members' ? 'Click to return to chat' : 'Click to view all channel members'}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setChannelView(prev => prev === 'members' ? 'chat' : 'members');
                      }
                    }}
                  >
                    <button
                      className="mobile-back-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMobileActiveView('sidebar');
                      }}
                      title="Back to Channels"
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="19" y1="12" x2="5" y2="12" />
                        <polyline points="12 19 5 12 12 5" />
                      </svg>
                    </button>
                    <div className="header-avatar-badge">
                      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <circle cx="12" cy="12" r="10" /><path d="M12 8v4l3 3" />
                      </svg>
                    </div>
                    <div className="header-room-info">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <h2 className="header-room-name">
                          {currentRoom.name}{' '}
                          <svg className="verified-badge-svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/>
                          </svg>
                        </h2>
                        <span className="header-members-hint-pill">
                          {channelView === 'members' ? 'Back to Chat' : 'Members'}
                        </span>
                      </div>
                      <div className="header-room-meta">
                        {currentRoom.topic && (
                          <span className="header-topic-tag">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                              <line x1="12" y1="17" x2="12" y2="22"/>
                              <path d="M5 17h14l-1.5-6H6.5L5 17z"/>
                              <path d="M9 11V5a3 3 0 0 1 6 0v6"/>
                            </svg>{' '}
                            <RoomText roomId={currentRoom.id} value={currentRoom.topic} />
                          </span>
                        )}
                        <span className="meta-pill">{currentRoom.category || 'General'}</span>
                        <span className="header-sep">&middot;</span>
                        <span className="dot online"></span>
                        <span>{online.length} online</span>
                        <span className="header-sep">&middot;</span>
                        <span>{members.length} members</span>
                        {currentRoom.slowMode > 0 && (
                          <span className="slowmode-tag">
                            &middot;{' '}
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                              <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                            </svg>{' '}
                            {currentRoom.slowMode}s slow mode
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="header-right">
                    <button
                      className="header-icon-btn"
                      onClick={() => handleStartCall(null, currentRoom.id, false)}
                      title="Voice Call Channel"
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>
                      </svg>
                    </button>
                    <button
                      className="header-icon-btn"
                      onClick={() => handleStartCall(null, currentRoom.id, true)}
                      title="Video Call Channel"
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <polygon points="23 7 16 12 23 17 23 7"/>
                        <rect x="1" y="5" width="15" height="14" rx="2" ry="2"/>
                      </svg>
                    </button>
                    {members.some((m) => m.user === user?.id && (m.role === 'owner' || m.role === 'moderator')) && (
                      <button
                        className="header-icon-btn"
                        onClick={() => setShowChannelSettingsModal(true)}
                        title="Channel settings"
                      >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                          <circle cx="12" cy="12" r="3" />
                          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                        </svg>
                      </button>
                    )}
                    <button
                      className="header-icon-btn"
                      onClick={() => setShowPinnedModal(true)}
                      title="Pinned messages"
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <line x1="12" y1="17" x2="12" y2="22"/>
                        <path d="M5 17h14l-1.5-6H6.5L5 17z"/>
                        <path d="M9 11V5a3 3 0 0 1 6 0v6"/>
                      </svg>
                      {(currentRoom.pinnedMessages?.length || 0) > 0 && (
                        <span className="notif-badge">{formatBadgeCount(currentRoom.pinnedMessages.length)}</span>
                      )}
                    </button>
                    <button
                      className="header-icon-btn"
                      onClick={() => setShowSearchModal(true)}
                      title="Search messages"
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
                      </svg>
                    </button>
                  </div>
                </>
              ) : (
                <div className="header-left">
                  <button
                    className="mobile-back-btn"
                    onClick={() => setMobileActiveView('sidebar')}
                    title="Back to sidebar"
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="19" y1="12" x2="5" y2="12" />
                      <polyline points="12 19 5 12 12 5" />
                    </svg>
                  </button>
                  <h2>Welcome to DropTalk</h2>
                </div>
              )}
            </header>

            <div className="main-content overflow-hidden">
              {currentRoom ? (
                <AnimatePresence mode="wait" custom={channelView === 'members' ? 1 : -1} initial={false}>
                  {channelView === 'members' ? (
                    <motion.div
                      key="channel-members-view"
                      custom={1}
                      variants={directionalSlideVariants}
                      initial="initial"
                      animate="animate"
                      exit="exit"
                      className="flex-1 flex min-h-0 h-full w-full"
                    >
                      <ChannelMembersPage
                        room={currentRoom}
                        members={members}
                        online={online}
                        currentUserId={getEntityId(user)}
                        onBack={() => setChannelView('chat')}
                        onMemberUpdate={refreshMembers}
                        onOpenProfile={(u) => setSelectedProfileUser(u)}
                        onDMUser={handleDMUser}
                      />
                    </motion.div>
                  ) : (
                    <motion.div
                      key="channel-chat-view"
                      custom={-1}
                      variants={directionalSlideVariants}
                      initial="initial"
                      animate="animate"
                      exit="exit"
                      className="flex-1 flex min-h-0 h-full w-full"
                    >
                      <div className="chat-area">
                        {activeRoomCalls?.[currentRoom.id] && callState === 'idle' && (
                          <div className="ongoing-call-banner">
                            <div className="ongoing-call-info">
                              <span className="ongoing-call-dot" />
                              <span>
                                Ongoing {activeRoomCalls[currentRoom.id].isVideo ? 'Video' : 'Audio'} Call &middot;{' '}
                                {activeRoomCalls[currentRoom.id].participantCount} in call
                              </span>
                            </div>
                            <button
                              className="ongoing-call-join-btn"
                              onClick={() => joinRoomCall(currentRoom.id)}
                            >
                              Join Call
                            </button>
                          </div>
                        )}
                        {isPrivate && keyStatus !== 'ready' && keyStatus !== null && (
                          <div className="encryption-notice">
                            {keyStatus === 'waiting' ? 'Exchanging E2EE keys...' : 'Encryption key error'}
                          </div>
                        )}
                        <div
                          className="messages-container"
                          ref={messagesContainerRef}
                          onScroll={(e: React.UIEvent<HTMLDivElement>) => {
                            if (e.currentTarget.scrollTop < 40) {
                              loadOlderMessages();
                            }
                          }}
                        >
                          <MessageList
                            messages={displayMessages}
                            meId={getEntityId(user)}
                            onDelete={deleteMessage}
                            onDeleteForMe={deleteForMe}
                            roomId={currentRoom.id}
                            members={members}
                            onRead={handleReadReceipt}
                            readReceipts={readReceipts}
                            onlineUserIds={online.map((u) => u.id)}
                            onOpenThread={setThreadMessage}
                            onReact={handleReact}
                            threadCounts={threadCounts}
                            onReply={setReplyTo}
                            replyToData={replyToData}
                            membersMap={membersMap}
                            onDMUser={handleDMUser}
                            onEdit={editMessage}
                            onPin={canPin ? pinMessage : undefined}
                            onUnpin={canPin ? unpinMessage : undefined}
                            onOpenForward={setForwardMsg}
                            pinnedMessages={currentRoom.pinnedMessages || []}
                          />

                        </div>
                        <TypingIndicator typingUsers={typingUsers} />
                        <MessageInput
                          value={currentInput}
                          onSend={send}
                          onTyping={handleTyping}
                          onTextChange={setCurrentInput}
                          replyTo={replyTo}
                          onClearReply={() => setReplyTo(null)}
                          membersMap={membersMap}
                          slowMode={currentRoom.slowMode || 0}
                          editingMessage={editingMessage}
                          onSaveEdit={editMessage}
                          onCancelEdit={() => setEditingMessage(null)}
                          onEditLastMessage={editLastSentMessage}
                          encryptRoomId={currentRoom.type === 'private' ? currentRoom.id : null}
                        />
                      </div>
                      <AnimatePresence>
                        {threadMessage && (
                          <motion.div
                            key="thread-panel"
                            custom="right"
                            variants={drawerSlideVariants}
                            initial="initial"
                            animate="animate"
                            exit="exit"
                            className="h-full shrink-0 flex"
                          >
                            <ThreadPanel
                              parentMessage={threadMessage}
                              roomId={currentRoom.id}
                              meId={user?.id}
                              isPrivate={isPrivate}
                              onClose={() => setThreadMessage(null)}
                            />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </motion.div>
                  )}
                </AnimatePresence>
              ) : roomsLoading ? (
                <div className="empty-state">
                  <div className="bauhaus-loading-shapes" style={{ marginBottom: '1.25rem' }}>
                    <span className="shape-circle" />
                    <span className="shape-square" />
                    <span className="shape-triangle" />
                  </div>
                  <h3 style={{ marginTop: '0.5rem' }}>LOADING CHANNELS</h3>
                  <p>CONNECTING TO WORKSPACE</p>
                </div>
              ) : (
                <div className="empty-state">
                  <div className="empty-icon">
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                    </svg>
                  </div>
                  <h3>No conversation selected</h3>
                  <p>Select a conversation from the sidebar or start a new thread to collaborate.</p>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'center', marginTop: '0.5rem' }}>
                    {rooms.length > 0 && (
                      <button className="primary-action-btn" onClick={() => selectRoom(rooms[0])}>
                        Join #{rooms[0].name}
                      </button>
                    )}
                    <button className="secondary-action-btn" onClick={() => setMobileActiveView('sidebar')}>
                      Browse Channels
                    </button>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
          </motion.div>
        </AnimatePresence>
      </main>

      <ClassicChatModals
        showCreateModal={showCreateModal}
        onCloseCreateModal={() => setShowCreateModal(false)}
        onCreateRoom={createRoom}
        selectedProfileUser={selectedProfileUser}
        onCloseProfile={() => setSelectedProfileUser(null)}
        online={online}
        currentUserId={getEntityId(user)}
        onStartDM={(toUserId, username) => handleDMUser(toUserId, username)}
        onStartCall={(targetUserId, isVideo, partnerData) =>
          handleStartCall(targetUserId, null, isVideo, partnerData || selectedProfileUser)
        }
        onMentionUser={(username) => {
          setCurrentInput((prev) => (prev ? `${prev} @${username} ` : `@${username} `));
        }}
        currentRoom={currentRoom}
        showSearchModal={showSearchModal}
        onCloseSearchModal={() => setShowSearchModal(false)}
        showPinnedModal={showPinnedModal}
        onClosePinnedModal={() => setShowPinnedModal(false)}
        displayMessages={displayMessages}
        onUnpinMessage={unpinMessage}
        forwardMsg={forwardMsg}
        onCloseForwardModal={() => setForwardMsg(null)}
        rooms={rooms}
        conversations={conversations}
        onForwardMessage={handleForward}
        showChannelSettingsModal={showChannelSettingsModal}
        onCloseChannelSettingsModal={() => setShowChannelSettingsModal(false)}
        onSelectRoom={selectRoom}
        showQuickSwitcher={showQuickSwitcher}
        onCloseQuickSwitcher={() => setShowQuickSwitcher(false)}
        onSelectQuickChannel={(room) => { setNavRailTab('chat'); setCurrentDM(null); selectRoom(room); }}
        onSelectQuickDM={(convo) => { setNavRailTab('dm'); clearCurrentRoom(); openDM(convo); }}
        showShortcutsModal={showShortcutsModal}
        onCloseShortcutsModal={() => setShowShortcutsModal(false)}
      />
    </div>
  );
}
