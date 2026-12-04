import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../../shared/utils/api';
import type { User, CallLog, CallType, CallStatus } from '../../../types';

interface RecentLogEntry {
  receiverId: string | null;
  roomId: string | null;
  type: CallType;
  timestamp: number;
}

/**
 * Collapse near-identical logs sharing partner, type, and status within 60 seconds.
 */
function deduplicateLogs(logs: CallLog[]): CallLog[] {
  const seen = new Map<string, CallLog>();
  const result: CallLog[] = [];

  for (const log of logs) {
    const partnerId = log.partner?.id || log.receiverId || '_none';
    const ts = log.createdAt ? new Date(log.createdAt).getTime() : 0;
    const bucket = Math.floor(ts / 60000);
    const suffix = `${log.type}::${log.status}`;

    const hasAdjacentMatch = [bucket, bucket - 1, bucket + 1].some((b) =>
      seen.has(`${partnerId}::${suffix}::${b}`),
    );
    if (hasAdjacentMatch) continue;

    seen.set(`${partnerId}::${suffix}::${bucket}`, log);
    result.push(log);
  }

  return result;
}

export function useCalls(user?: User | null) {
  const [callLogs, setCallLogs] = useState<CallLog[]>([]);
  const [loading, setLoading] = useState(false);
  const recentLogRef = useRef<RecentLogEntry | null>(null);

  const fetchCallLogs = useCallback(async () => {
    if (!user) return;
    try {
      setLoading(true);
      const res = await api.get<{ logs?: CallLog[] }>('/calls/history');
      setCallLogs(deduplicateLogs(res.data.logs || []));
    } catch (err) {
      console.warn('Failed to fetch call logs:', err);
      setCallLogs([]);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    fetchCallLogs();
  }, [fetchCallLogs]);

  const addCallLog = useCallback(
    async ({
      receiverId,
      roomId,
      type = 'voice',
      status = 'completed',
      durationSeconds = 0,
    }: {
      receiverId?: string;
      roomId?: string;
      type?: CallType;
      status?: CallStatus;
      durationSeconds?: number;
    }) => {
      try {
        const now = Date.now();
        const recent = recentLogRef.current;
        if (
          recent &&
          recent.receiverId === (receiverId || null) &&
          recent.roomId === (roomId || null) &&
          recent.type === type &&
          now - recent.timestamp < 5000
        ) {
          return;
        }
        recentLogRef.current = {
          receiverId: receiverId || null,
          roomId: roomId || null,
          type,
          timestamp: now,
        };

        const res = await api.post<{ log?: CallLog }>('/calls/log', {
          receiverId,
          roomId,
          type,
          status,
          durationSeconds,
        });
        const newLog = res.data.log;
        if (newLog) {
          setCallLogs((prev) => {
            if (prev.some((l) => l.id === newLog.id)) return prev;
            return deduplicateLogs([newLog, ...prev]);
          });
          return newLog;
        }
      } catch (err) {
        console.error('Failed to log call:', err);
      }
    },
    [],
  );

  const updateCallLog = useCallback(
    async (logId: string, { durationSeconds, status }: { durationSeconds?: number; status?: CallStatus }) => {
      try {
        const res = await api.put<{ log?: CallLog }>(`/calls/log/${logId}`, { durationSeconds, status });
        const updated = res.data?.log;
        if (updated) {
          setCallLogs((prev) => prev.map((l) => (l.id === logId ? updated : l)));
          return updated;
        }
      } catch (err) {
        console.error('Failed to update call log:', err);
      }
    },
    [],
  );

  const deleteCallLog = useCallback(async (logId: string) => {
    try {
      await api.delete(`/calls/history/${logId}`);
      setCallLogs((prev) => prev.filter((l) => l.id !== logId));
    } catch (err) {
      console.error('Failed to delete call log:', err);
    }
  }, []);

  const clearCallHistory = useCallback(async () => {
    try {
      await api.delete('/calls/history');
      setCallLogs([]);
    } catch (err) {
      console.error('Failed to clear call history:', err);
      setCallLogs([]);
    }
  }, []);

  return {
    callLogs,
    loading,
    fetchCallLogs,
    addCallLog,
    updateCallLog,
    deleteCallLog,
    clearCallHistory,
  };
}
