import type { CallLog, CallPartner } from '../../../types';

export type CallFilterType = 'all' | 'missed' | 'voice' | 'video';

export type StartCallFn = (
  targetUserId: string | null | undefined,
  roomId: string | null | undefined,
  withVideo: boolean,
  partner?: CallPartner | null,
) => void;

export function filterCallLogs(logs: CallLog[], search: string, filter: CallFilterType): CallLog[] {
  const cleanSearch = search.toLowerCase().replace(/^@/, '');
  return logs.filter((log) => {
    const partnerName = log.partner?.name || log.partner?.username || 'Unknown User';
    if (!partnerName.toLowerCase().includes(cleanSearch)) return false;

    if (filter === 'missed') return log.status === 'missed' || log.status === 'rejected';
    if (filter === 'voice') return log.type === 'voice';
    if (filter === 'video') return log.type === 'video';
    return true;
  });
}

export function startCallFromLog(log: CallLog, withVideo: boolean, onStartCall?: StartCallFn) {
  if (log.roomId && !log.receiverId) {
    onStartCall?.(null, log.roomId, withVideo, log.partner);
  } else if (log.partner?.id) {
    onStartCall?.(log.partner.id, null, withVideo, log.partner);
  }
}
