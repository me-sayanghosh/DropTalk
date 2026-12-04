'use client';

import React, { createContext, useContext, useState, useCallback, ReactNode } from 'react';
import { useAuth } from './AuthContext';
import { useWebRTC } from '../../features/chat/hooks/useWebRTC';
import { useCalls } from '../../features/calls/hooks/useCalls';
import CallOverlay from '../../features/chat/components/CallOverlay';

const CallCtx = createContext<any>(null);

export function CallProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [membersMap, setMembersMap] = useState<Record<string, any>>({});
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
    (details: any) => {
      if (!details) return;
      addCallLog(details);
    },
    [addCallLog]
  );

  const webrtc = useWebRTC(user, membersMap, handleCallEnd);

  return (
    <CallCtx.Provider
      value={{
        ...webrtc,
        setMembersMap,
        callLogs,
        callLogsLoading,
        fetchCallLogs,
        addCallLog,
        updateCallLog,
        deleteCallLog,
        clearCallHistory,
      }}
    >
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

export function useCall() {
  const ctx = useContext(CallCtx);
  if (!ctx) {
    throw new Error('useCall must be used inside CallProvider');
  }
  return ctx;
}
