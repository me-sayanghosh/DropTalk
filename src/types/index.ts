// DropTalk TypeScript Domain Models & Interfaces

export type RoomType = 'public' | 'private' | 'ephemeral';
export type GroupPermissionKey = 'pinMessages' | 'sendMedia' | 'editInfo' | 'shareInvite';

export type UserRole = 'owner' | 'moderator' | 'member';

export type CallType = 'voice' | 'video';
export type CallStatus = 'completed' | 'missed' | 'rejected' | 'cancelled';

export interface CustomStatus {
  emoji?: string;
  text?: string;
}

export interface NotificationSettings {
  groupNotifications?: boolean;
  directNotifications?: boolean;
  backgroundSync?: boolean;
}

export interface PrivacySettings {
  showOnlineStatus?: boolean;
  showProfilePicture?: boolean;
  readReceipts?: boolean;
  lastSeen?: 'everyone' | 'contacts' | 'nobody';
  online?: 'everyone' | 'same_as_last_seen';
  profilePhoto?: 'everyone' | 'contacts' | 'nobody';
  about?: 'everyone' | 'contacts' | 'nobody';
  disappearingTimer?: 'off' | '24h' | '7d' | '90d';
  blockedUsers?: string[];
}

export interface User {
  id: string;
  _id?: string;
  username: string;
  name?: string;
  email?: string;
  profileImage?: string;
  avatar?: string;
  needsUsername?: boolean;
  googleId?: string;
  customStatus?: CustomStatus;
  notificationSettings?: NotificationSettings;
  privacySettings?: PrivacySettings;
  createdAt?: string;
  updatedAt?: string;
}

export interface RoomMember {
  user: string;
  username?: string;
  name?: string;
  profileImage?: string;
  role: UserRole;
  joinedAt?: string;
  muted?: boolean;
}

export interface EncryptedKeyEntry {
  user: string;
  key: string;
  keyId?: string;
}

export interface PendingRequest {
  user: string;
  requestedAt: string;
}

export interface BannedUser {
  user: string;
  bannedAt: string;
  bannedBy?: string;
}

export interface Room {
  id: string;
  _id?: string;
  name: string;
  createdBy?: string;
  type: RoomType;
  isDM?: boolean;
  dmStatus?: 'pending' | 'accepted';
  dmInitiator?: string;
  /** True for DMs created with a room key; older DMs hold plaintext. */
  dmEncrypted?: boolean;
  /** Set when an older plain DM was upgraded: messages before this time are plaintext. */
  dmEncryptedAt?: string | null;
  topic?: string;
  category?: string;
  slowMode?: number;
  expiresAt?: string;
  disappearingTimer?: 'off' | '24h' | '7d' | '90d';
  groupIcon?: string;
  groupDescription?: string;
  onlyAdminsCanMessage?: boolean;
  /** What non-admin members may do in this group. */
  permissions?: Partial<Record<GroupPermissionKey, 'everyone' | 'admins'>>;
  inviteCode?: string;
  keyEpoch?: number;
  members?: RoomMember[];
  encryptedKeys?: EncryptedKeyEntry[];
  pendingRequests?: PendingRequest[];
  bannedUsers?: BannedUser[];
  pinnedMessages?: string[];
  lastMessage?: Message;
  memberCount?: number;
  partner?: User;
  unreadCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface Attachment {
  url: string;
  filename: string;
  fileType: 'image' | 'video' | 'audio' | 'document';
  mimeType?: string;
  size?: number;
  /** End-to-end encrypted file: `url` is ciphertext and `meta` holds the real name/type/size. */
  encrypted?: boolean;
  meta?: string;
  /** Client only: object URL of the original file so the sender can preview before sending. */
  localPreviewUrl?: string;
}

export interface Reaction {
  emoji: string;
  users: string[];
}

export interface ForwardedFrom {
  senderUsername: string;
  roomName: string;
}

export interface Message {
  id: string;
  _id?: string;
  room: string;
  roomId?: string;
  sender: User | string;
  senderId?: string;
  senderUsername?: string;
  senderName?: string;
  senderProfileImage?: string;
  clientMsgId?: string;
  text: string;
  attachments?: Attachment[];
  parentMessage?: string | Message;
  replyTo?: string;
  replyToData?: {
    id?: string;
    senderUsername?: string;
    text?: string;
  };
  deleted?: boolean;
  deletedBy?: string;
  deletedFor?: string[];
  reported?: boolean;
  edited?: boolean;
  editedAt?: string;
  forwardedFrom?: ForwardedFrom;
  mentions?: string[];
  reactions?: Reaction[];
  status?: 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | string;
  deliveryStatus?: 'sent' | 'delivered' | 'read';
  deliveredAt?: string;
  readAt?: string;
  expiresAt?: string;
  isVoiceNote?: boolean;
  voiceDuration?: number;
  voiceWaveform?: number[];
  isForwarded?: boolean;
  forwardedCount?: number;
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  };
  caption?: string;
  /** Sealed caption/location/voice details (encrypted chats only). */
  extras?: string;
  createdAt?: string;
  updatedAt?: string;
  encrypted?: boolean;
  iv?: string;
  keyId?: string;
}

export interface CallPartner {
  id?: string | null;
  _id?: string;
  username: string;
  name?: string;
  profileImage?: string;
  avatar?: string;
}

export interface CallLog {
  id: string;
  _id?: string;
  caller?: User | string;
  callerId?: string | null;
  receiver?: User | string | null;
  receiverId?: string | null;
  room?: Room | string | null;
  roomId?: string | null;
  partner?: CallPartner | null;
  direction?: 'outgoing' | 'incoming';
  type: CallType;
  status: CallStatus;
  durationSeconds?: number;
  startedAt?: string;
  endedAt?: string;
  createdAt?: string;
}

export interface NotificationItem {
  id: string;
  _id?: string;
  user: string;
  actor?: User;
  actorId?: string;
  type: 'mention' | 'dm' | 'reaction' | 'system' | 'channel';
  title: string;
  message: string;
  link?: string;
  roomId?: string;
  messageId?: string;
  read: boolean;
  createdAt?: string;
}

export interface PresenceEntry {
  status: 'online' | 'idle' | 'dnd' | 'offline';
  currentRoom?: string;
  lastSeen?: string | number;
  customStatus?: { emoji?: string; text?: string };
}

export interface TypingUser {
  userId: string;
  username: string;
}

export interface ReadReceipt {
  userId: string;
  lastReadMessageId: string;
  timestamp?: number;
}

export type DMConversation = Room;

export interface StatusViewer {
  user: User | string;
  viewedAt: string;
}

export interface StatusStory {
  id: string;
  _id?: string;
  user: User;
  mediaUrl: string;
  mediaType: 'image' | 'video';
  caption?: string;
  viewers?: StatusViewer[];
  viewersCount?: number;
  expiresAt: string;
  createdAt: string;
}
