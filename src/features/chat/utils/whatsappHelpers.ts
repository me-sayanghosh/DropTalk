import type { Attachment, DMConversation, Message, Room, StatusStory, User } from '../../../types';

export type ChatListTab = 'all' | 'unread' | 'groups' | 'contacts';

export type DMConversationEntry = DMConversation & {
  room?: Room;
};

export interface LightboxMediaItem {
  url: string;
  filename?: string;
  fileType?: string;
  caption?: string;
  senderUsername?: string;
  createdAt?: string;
}

export interface ChatListItem {
  type: 'dm' | 'group';
  id: string;
  name: string;
  avatar?: string;
  lastMessage: string;
  lastMessageTime: string;
  unreadCount: number;
  rawTime: number;
  isLastMsgMe: boolean;
  lastMsgStatus: string;
  partner?: User;
  room?: Room;
  dm?: DMConversationEntry;
}

interface LastMessageLike {
  text?: string;
  attachments?: Attachment[];
  createdAt?: string;
  senderId?: string;
  senderUsername?: string;
  sender?: string | { id?: string; _id?: string };
  deliveryStatus?: string;
  status?: string;
}

export function getEntityId(entity?: { id?: string; _id?: string } | null): string {
  return (entity?.id || entity?._id || '').toString();
}

export function getErrorText(err: unknown, fallback: string): string {
  if (typeof err === 'object' && err !== null) {
    const apiErr = err as { response?: { data?: { error?: string } }; message?: string };
    return apiErr.response?.data?.error || apiErr.message || fallback;
  }
  return fallback;
}

function formatLastMessageMeta(
  lastMsg: LastMessageLike | undefined,
  myId: string,
  currentUsername: string
): Pick<ChatListItem, 'lastMessage' | 'lastMessageTime' | 'rawTime' | 'isLastMsgMe' | 'lastMsgStatus'> {
  const senderId =
    lastMsg?.senderId ||
    (typeof lastMsg?.sender === 'object' ? getEntityId(lastMsg.sender) : lastMsg?.sender);
  const isLastMsgMe = senderId
    ? String(senderId) === String(myId)
    : Boolean(lastMsg?.senderUsername && lastMsg.senderUsername === currentUsername);
  const createdMs = lastMsg?.createdAt ? new Date(lastMsg.createdAt).getTime() : 0;

  return {
    lastMessage: lastMsg?.text || (lastMsg?.attachments?.length ? 'Attachment' : ''),
    lastMessageTime: lastMsg?.createdAt
      ? new Date(lastMsg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '',
    rawTime: createdMs,
    isLastMsgMe,
    lastMsgStatus: lastMsg?.deliveryStatus || lastMsg?.status || 'sent',
  };
}

export function buildChatItems(params: {
  conversations: DMConversationEntry[];
  rooms: Room[];
  searchFilter: string;
  activeTabFilter: ChatListTab;
  myId: string;
  currentUsername: string;
}): ChatListItem[] {
  const { conversations, rooms, searchFilter, activeTabFilter, myId, currentUsername } = params;
  const list: ChatListItem[] = [];

  for (const conv of conversations) {
    const partnerUser = conv.partner;
    const lastMsg = (conv.lastMessage || conv.room?.lastMessage) as LastMessageLike | undefined;
    list.push({
      type: 'dm',
      id: conv.id,
      name: partnerUser?.name || partnerUser?.username || 'User',
      avatar: partnerUser?.profileImage,
      unreadCount: conv.unreadCount || 0,
      partner: partnerUser,
      room: conv.room,
      dm: conv,
      ...formatLastMessageMeta(lastMsg, myId, currentUsername),
    });
  }

  for (const room of rooms) {
    if (room.isDM) continue;
    const lastMsg = room.lastMessage as LastMessageLike | undefined;
    list.push({
      type: 'group',
      id: room.id,
      name: room.name,
      avatar: room.groupIcon,
      unreadCount: room.unreadCount || 0,
      room,
      ...formatLastMessageMeta(lastMsg, myId, currentUsername),
    });
  }

  list.sort((a, b) => b.rawTime - a.rawTime);

  const query = searchFilter.toLowerCase();
  return list.filter((item) => {
    if (query && !item.name.toLowerCase().includes(query)) return false;
    if (activeTabFilter === 'unread' && item.unreadCount === 0) return false;
    if (activeTabFilter === 'groups' && item.type !== 'group') return false;
    if (activeTabFilter === 'contacts' && item.type !== 'dm') return false;
    return true;
  });
}

export function findPartnerStatusIndex(statusStories: StatusStory[], partnerId?: string): number {
  if (!partnerId) return -1;
  return statusStories.findIndex((story) => getEntityId(story.user) === partnerId);
}

export function collectLightboxMedia(
  messages: Message[],
  targetMedia: LightboxMediaItem
): { items: LightboxMediaItem[]; initialIndex: number } {
  // A decrypted file only exists as a local object URL, so it cannot be matched against
  // (or navigated to from) the list built from the stored ciphertext URLs.
  if (targetMedia.url.startsWith('blob:')) return { items: [targetMedia], initialIndex: 0 };

  const items: LightboxMediaItem[] = [];
  messages.forEach((msg) => {
    (msg.attachments || []).forEach((att) => {
      if (att.encrypted) return;
      items.push({
        url: att.url,
        filename: att.filename,
        fileType: att.fileType,
        senderUsername: msg.senderUsername,
        createdAt: msg.createdAt,
      });
    });
  });

  const foundIdx = items.findIndex((item) => item.url === targetMedia.url);
  return {
    items: items.length > 0 ? items : [targetMedia],
    initialIndex: foundIdx >= 0 ? foundIdx : 0,
  };
}
