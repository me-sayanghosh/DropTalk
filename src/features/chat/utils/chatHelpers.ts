import type { CallLog, DMConversation, Room, User } from '../../../types';
import type { MembersLookup } from '../../../shared/context/CallContext';

export type NavRailTab = 'calls' | 'notifications' | 'dm' | 'chat';

export const TAB_ORDER: Record<NavRailTab, number> = {
  chat: 0,
  dm: 1,
  calls: 2,
  notifications: 3,
};

export function getInitialTab(pathname: string): NavRailTab {
  if (pathname.startsWith('/calls')) return 'calls';
  if (pathname.startsWith('/notifications')) return 'notifications';
  if (pathname.startsWith('/dm')) return 'dm';
  return 'chat';
}

export function getInitialMobileView(pathname: string): 'sidebar' | 'chat' {
  if (pathname.startsWith('/calls') || pathname.startsWith('/notifications')) return 'chat';
  return 'sidebar';
}

export function getEntityId(entity?: { id?: string; _id?: string } | null): string {
  return (entity?.id || entity?._id || '').toString();
}

export function getApiErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'object' && err !== null) {
    const apiErr = err as { response?: { data?: { error?: string } }; message?: string };
    return apiErr.response?.data?.error || apiErr.message || fallback;
  }
  return fallback;
}

export function findDMByTarget(conversations: DMConversation[], targetId?: string): DMConversation | undefined {
  if (!targetId) return undefined;
  return conversations.find(
    (c) =>
      c.id === targetId ||
      c._id === targetId ||
      getEntityId(c.partner) === targetId
  );
}

export interface CallTargetUser {
  name?: string;
  username?: string;
  profileImage?: string;
  avatar?: string;
}

export function resolveCallTarget(params: {
  toUserId: string | null;
  roomId: string | null;
  userObj?: CallTargetUser | null;
  currentRoom: Room | null;
  rooms: Room[];
  membersMap: MembersLookup;
  conversations: DMConversation[];
  callLogs: CallLog[];
  currentDM: DMConversation | null;
}): { targetName?: string; targetProfileImage?: string } {
  const {
    toUserId,
    roomId,
    userObj,
    currentRoom,
    rooms,
    membersMap,
    conversations,
    callLogs,
    currentDM,
  } = params;

  let targetName = userObj?.name || userObj?.username;
  let targetProfileImage = userObj?.profileImage || userObj?.avatar;

  if (!toUserId && roomId) {
    if (!targetName && currentRoom?.id === roomId) {
      targetName = currentRoom.name;
    } else if (!targetName) {
      const matchedRoom = rooms.find((r) => r.id === roomId);
      targetName = matchedRoom?.name || 'Group Channel';
    }
    targetName = targetName?.replace(/^#/, '');
  }

  if (!targetName && toUserId && membersMap?.[toUserId]) {
    const mapped = membersMap[toUserId];
    targetName = typeof mapped === 'string' ? mapped : mapped.name || mapped.username;
  }

  if (!targetName && toUserId && conversations) {
    const convo = conversations.find((c) => {
      const partner = c.partner as (User & { userId?: string }) | undefined;
      return partner?.id === toUserId || partner?._id === toUserId || partner?.userId === toUserId;
    });
    if (convo?.partner) {
      targetName = convo.partner.name || convo.partner.username;
      targetProfileImage = convo.partner.profileImage;
    }
  }

  if (!targetName && toUserId && callLogs) {
    const log = callLogs.find(
      (entry) => getEntityId(entry.partner) === toUserId || entry.receiverId === toUserId
    );
    if (log?.partner) {
      targetName = log.partner.name || log.partner.username;
      targetProfileImage = log.partner.profileImage || log.partner.avatar;
    }
  }

  if (!targetName && toUserId && currentDM?.partner) {
    const partner = currentDM.partner;
    if (getEntityId(partner) === toUserId) {
      targetName = partner.name || partner.username;
      targetProfileImage = partner.profileImage;
    }
  }

  return { targetName, targetProfileImage };
}
