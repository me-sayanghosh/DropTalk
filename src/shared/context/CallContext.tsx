'use client';

import React, { createContext, useContext, useState, useCallback, useMemo, type ReactNode } from 'react';
import { useAuth } from './AuthContext';
import { useWebRTC } from '../../features/chat/hooks/useWebRTC';
import { useCalls } from '../../features/calls/hooks/useCalls';
import CallOverlay from '../../features/chat/components/CallOverlay';
import type { User } from '../../types';

export type MembersLookup = Record<string, string | (Partial<User> & { user?: string })>;
type CallEndDetails = Parameters<ReturnType<typeof useCalls>['addCallLog']>[0];

export type CallContextValue = ReturnType<typeof useWebRTC> &
  Omit<ReturnType<typeof useCalls>, 'loading'> & {
    setMembersMap: React.Dispatch<React.SetStateAction<MembersLookup>>;
    callLogsLoading: boolean;
  };

const CallCtx = createContext<CallContextValue | null>(null);

export function CallProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [membersMap, setMembersMap] = useState<MembersLookup>({});
  const {
    callLogs,
    loading: callLogsLoading,
    fetchCallLogs,
    addCallLog,
    updateCallLog,
    deleteCallLog,
    clearCallHistory,
  } = useCalls(user);

  const handleCallEnd = useCallback(
    (details: CallEndDetails | null) => {
      if (!details) return;
      addCallLog(details);
    },
    [addCallLog],
  );

  const webrtc = useWebRTC(user, membersMap, handleCallEnd);

  const contextValue = useMemo<CallContextValue>(
    () => ({
      ...webrtc,
      setMembersMap,
      callLogs,
      callLogsLoading,
      fetchCallLogs,
      addCallLog,
      updateCallLog,
      deleteCallLog,
      clearCallHistory,
    }),
    [webrtc, callLogs, callLogsLoading, fetchCallLogs, addCallLog, updateCallLog, deleteCallLog, clearCallHistory],
  );

  return (
    <CallCtx.Provider value={contextValue}>
      {children}
      {user && (
        <CallOverlay
          callState={webrtc.callState}
          callerInfo={webrtc.callerInfo}
          callDuration={webrtc.callDuration}
          localStream={webrtc.localStream}
          remoteStream={webrtc.remoteStream}
          remotePeers={webrtc.remotePeers}
          isMuted={webrtc.isMuted}
          isVideoOff={webrtc.isVideoOff}
          isScreenSharing={webrtc.isScreenSharing}
          callError={webrtc.callError}
          onClearCallError={webrtc.clearCallError}
          onAccept={webrtc.acceptCall}
          onReject={webrtc.rejectCall}
          onEndCall={() => webrtc.endCall(true)}
          onToggleMute={webrtc.toggleMute}
          onToggleVideo={webrtc.toggleVideo}
          onToggleScreenShare={webrtc.toggleScreenShare}
        />
      )}
    </CallCtx.Provider>
  );
}

export function useCall(): CallContextValue {
  const ctx = useContext(CallCtx);
  if (!ctx) {
    throw new Error('useCall must be used inside CallProvider');
  }
  return ctx;
}
