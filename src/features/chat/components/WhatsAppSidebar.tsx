'use client';

import React from 'react';
import { DMConversation, Room, StatusStory, User } from '../../../types';
import ChatItemRow from './ChatItemRow';
import {
  ChatListItem,
  ChatListTab,
  findPartnerStatusIndex,
  getEntityId,
} from '../utils/whatsappHelpers';

interface WhatsAppSidebarProps {
  currentUser: User;
  chatItems: ChatListItem[];
  activeRoom: Room | null;
  activeDM: DMConversation | null;
  statusStories: StatusStory[];
  searchFilter: string;
  activeTabFilter: ChatListTab;
  onSearchFilterChange: (value: string) => void;
  onTabFilterChange: (tab: ChatListTab) => void;
  onOpenSettings: () => void;
  onOpenStatusModal: () => void;
  onOpenNewChatModal: () => void;
  onSelectDM: (dm: DMConversation) => void;
  onSelectRoom: (room: Room) => void;
  onOpenStoryIndex: (index: number) => void;
}

const FILTER_TABS: ReadonlyArray<{ id: ChatListTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'groups', label: 'Groups' },
  { id: 'contacts', label: 'Contacts' },
];

export const WhatsAppSidebar: React.FC<WhatsAppSidebarProps> = ({
  currentUser,
  chatItems,
  activeRoom,
  activeDM,
  statusStories,
  searchFilter,
  activeTabFilter,
  onSearchFilterChange,
  onTabFilterChange,
  onOpenSettings,
  onOpenStatusModal,
  onOpenNewChatModal,
  onSelectDM,
  onSelectRoom,
  onOpenStoryIndex,
}) => (
  <>
    <div className="wa-header">
      <div className="flex items-center gap-3">
        {currentUser.profileImage ? (
          <img
            src={currentUser.profileImage}
            alt={currentUser.username}
            className="wa-header-avatar cursor-pointer"
            title="Profile Settings"
            onClick={onOpenSettings}
          />
        ) : (
          <div
            className="wa-header-avatar flex items-center justify-center font-bold text-sm text-[var(--wa-green-primary)] cursor-pointer"
            onClick={onOpenSettings}
          >
            {currentUser.username.slice(0, 2).toUpperCase()}
          </div>
        )}
        <span className="font-bold text-sm text-[var(--wa-text-primary)]">DropTalk</span>
      </div>

      <div className="wa-header-actions">
        <button onClick={onOpenStatusModal} className="wa-icon-btn relative" title="Status updates">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10" />
            <path d="M12 2a10 10 0 0 1 10 10" />
          </svg>
          {statusStories.length > 0 && (
            <span className="absolute top-1.5 right-1.5 w-2.5 h-2.5 bg-[var(--wa-green-primary)] rounded-full ring-2 ring-[var(--wa-panel-header)]" />
          )}
        </button>

        <button onClick={onOpenNewChatModal} className="wa-icon-btn" title="New chat or group">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <line x1="19" y1="8" x2="19" y2="14" />
            <line x1="22" y1="11" x2="16" y2="11" />
          </svg>
        </button>

        <button onClick={onOpenSettings} className="wa-icon-btn" title="Settings">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      </div>
    </div>

    <div className="p-2 border-b border-[var(--wa-border)] bg-[var(--wa-panel-bg)] space-y-2">
      <div className="flex items-center gap-2 bg-[var(--wa-panel-search)] px-3 py-1.5 rounded-lg border border-[var(--wa-border)]">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-[var(--wa-text-secondary)]">
          <circle cx="11" cy="11" r="8" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
        <input
          type="text"
          value={searchFilter}
          onChange={(e) => onSearchFilterChange(e.target.value)}
          placeholder="Search or start new chat"
          className="w-full bg-transparent border-none outline-none text-xs text-[var(--wa-text-primary)]"
        />
        {searchFilter && (
          <button onClick={() => onSearchFilterChange('')} className="text-xs text-[var(--wa-text-secondary)]">
            ✕
          </button>
        )}
      </div>

      <div className="flex items-center gap-1.5 text-xs overflow-x-auto">
        {FILTER_TABS.map(({ id, label }) => (
          <button
            key={id}
            onClick={() => onTabFilterChange(id)}
            className={`wa-tab-pill ${activeTabFilter === id ? 'active' : ''}`}
          >
            {label}
          </button>
        ))}
      </div>
    </div>

    <div className="wa-chat-list">
      {chatItems.length === 0 ? (
        <div className="p-8 text-center text-xs text-[var(--wa-text-secondary)]">
          No conversations found.
        </div>
      ) : (
        chatItems.map((item) => {
          const partnerId = getEntityId(item.partner);
          const storyIdx = findPartnerStatusIndex(statusStories, partnerId);

          return (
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
              isActive={item.type === 'dm' ? activeDM?.id === item.id : activeRoom?.id === item.id}
              isDM={item.type === 'dm'}
              hasActiveStatus={storyIdx >= 0}
              onClick={() => {
                if (item.type === 'dm' && item.dm) onSelectDM(item.dm);
                else if (item.room) onSelectRoom(item.room);
              }}
              onStatusClick={() => {
                if (storyIdx >= 0) onOpenStoryIndex(storyIdx);
              }}
            />
          );
        })
      )}
    </div>
  </>
);

export default WhatsAppSidebar;
