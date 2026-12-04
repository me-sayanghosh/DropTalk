import React from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { SECTION_EASE } from '../../../shared/utils/animations';
import type { DMConversation, Message, Room, RoomType, User } from '../../../types';
import type { ForwardTarget, OnlineUser } from '../hooks/useChat';
import CreateChannelModal from './CreateChannelModal';
import UserProfileCard from './UserProfileCard';
import MessageSearchModal from './MessageSearchModal';
import PinnedMessagesModal from './PinnedMessagesModal';
import ForwardModal from './ForwardModal';
import ChannelSettingsModal from './ChannelSettingsModal';
import QuickSwitcherModal from './QuickSwitcherModal';
import KeyboardShortcutsModal from './KeyboardShortcutsModal';

interface ClassicChatModalsProps {
  showCreateModal: boolean;
  onCloseCreateModal: () => void;
  onCreateRoom: (name: string, type: RoomType, duration?: number) => Promise<void> | void;
  selectedProfileUser: User | null;
  onCloseProfile: () => void;
  online: OnlineUser[];
  currentUserId?: string;
  onStartDM: (toUserId: string, username?: string) => void;
  onStartCall: (toUserId: string, isVideo: boolean, partnerData?: User) => void;
  onMentionUser: (username: string) => void;
  currentRoom: Room | null;
  showSearchModal: boolean;
  onCloseSearchModal: () => void;
  showPinnedModal: boolean;
  onClosePinnedModal: () => void;
  displayMessages: Message[];
  onUnpinMessage: (messageId: string) => void;
  forwardMsg: Message | null;
  onCloseForwardModal: () => void;
  rooms: Room[];
  conversations: DMConversation[];
  onForwardMessage: (target: ForwardTarget, msg: Message) => Promise<void>;
  showChannelSettingsModal: boolean;
  onCloseChannelSettingsModal: () => void;
  onSelectRoom: (room: Room) => void;
  showQuickSwitcher: boolean;
  onCloseQuickSwitcher: () => void;
  onSelectQuickChannel: (room: Room) => void;
  onSelectQuickDM: (convo: DMConversation) => void;
  showShortcutsModal: boolean;
  onCloseShortcutsModal: () => void;
}

function jumpToMessage(msgId: string) {
  const el = document.getElementById(`msg-${msgId}`);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

export const ClassicChatModals: React.FC<ClassicChatModalsProps> = ({
  showCreateModal,
  onCloseCreateModal,
  onCreateRoom,
  selectedProfileUser,
  onCloseProfile,
  online,
  currentUserId,
  onStartDM,
  onStartCall,
  onMentionUser,
  currentRoom,
  showSearchModal,
  onCloseSearchModal,
  showPinnedModal,
  onClosePinnedModal,
  displayMessages,
  onUnpinMessage,
  forwardMsg,
  onCloseForwardModal,
  rooms,
  conversations,
  onForwardMessage,
  showChannelSettingsModal,
  onCloseChannelSettingsModal,
  onSelectRoom,
  showQuickSwitcher,
  onCloseQuickSwitcher,
  onSelectQuickChannel,
  onSelectQuickDM,
  showShortcutsModal,
  onCloseShortcutsModal,
}) => (
  <>
    <AnimatePresence>
      {showCreateModal && (
        <motion.div
          key="classic-create-modal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: SECTION_EASE }}
        >
          <CreateChannelModal onClose={onCloseCreateModal} onCreate={onCreateRoom} />
        </motion.div>
      )}
    </AnimatePresence>

    <AnimatePresence>
      {selectedProfileUser && (
        <motion.div
          key="classic-profile-card"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: SECTION_EASE }}
        >
          <UserProfileCard
            user={selectedProfileUser}
            isOnline={online.some((o) => o.id === selectedProfileUser.id)}
            currentUserId={currentUserId}
            onClose={onCloseProfile}
            onStartDM={(toUserId) => onStartDM(toUserId, selectedProfileUser.username)}
            onStartCall={onStartCall}
            onMention={onMentionUser}
          />
        </motion.div>
      )}
    </AnimatePresence>

    {showSearchModal && currentRoom && (
      <MessageSearchModal
        roomId={currentRoom.id}
        isOpen={showSearchModal}
        onClose={onCloseSearchModal}
        onJumpToMessage={jumpToMessage}
      />
    )}

    {showPinnedModal && currentRoom && (
      <PinnedMessagesModal
        isOpen={showPinnedModal}
        roomId={currentRoom.id}
        onClose={onClosePinnedModal}
        pinnedMessages={currentRoom.pinnedMessages || []}
        allMessages={displayMessages}
        onUnpin={onUnpinMessage}
        onJumpToMessage={jumpToMessage}
      />
    )}

    <AnimatePresence>
      {forwardMsg && (
        <motion.div
          key="classic-forward-modal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: SECTION_EASE }}
        >
          <ForwardModal
            message={forwardMsg}
            rooms={rooms}
            conversations={conversations}
            onClose={onCloseForwardModal}
            onForward={onForwardMessage}
          />
        </motion.div>
      )}
    </AnimatePresence>

    <AnimatePresence>
      {showChannelSettingsModal && currentRoom && (
        <motion.div
          key="classic-channel-settings-modal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: SECTION_EASE }}
        >
          <ChannelSettingsModal
            room={currentRoom}
            onClose={onCloseChannelSettingsModal}
            onUpdated={onSelectRoom}
          />
        </motion.div>
      )}
    </AnimatePresence>

    <QuickSwitcherModal
      isOpen={showQuickSwitcher}
      onClose={onCloseQuickSwitcher}
      rooms={rooms}
      conversations={conversations}
      onSelectChannel={onSelectQuickChannel}
      onSelectDM={onSelectQuickDM}
    />

    <KeyboardShortcutsModal isOpen={showShortcutsModal} onClose={onCloseShortcutsModal} />
  </>
);

export default ClassicChatModals;
