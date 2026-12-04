import { useState, useEffect, useRef } from 'react';
import { Video, Phone, Clock } from 'lucide-react';
import { formatClockDuration } from '../../../shared/utils/dateUtils';
import type { CallerInfo, RemotePeer } from '../hooks/useWebRTC';

export interface CallOverlayProps {
  callState: 'idle' | 'calling' | 'incoming' | 'connected';
  callerInfo: CallerInfo | null;
  callDuration?: number;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  remotePeers?: RemotePeer[];
  isMuted: boolean;
  isVideoOff: boolean;
  isScreenSharing: boolean;
  callError?: string;
  onClearCallError?: () => void;
  onAccept: () => void;
  onReject: () => void;
  onEndCall?: () => void;
  onEnd?: () => void;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onToggleScreenShare: () => void;
}

interface FullscreenDivElement extends HTMLDivElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

interface WebkitDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

function PeerMediaTile({
  peer,
  isSpeakerMuted,
  isVideoCall,
  totalPeers,
}: {
  peer: RemotePeer;
  isSpeakerMuted: boolean;
  isVideoCall: boolean;
  totalPeers: number;
}) {
  const mediaRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (mediaRef.current && peer?.stream) {
      mediaRef.current.srcObject = peer.stream;
    }
  }, [peer?.stream]);

  useEffect(() => {
    if (mediaRef.current) {
      mediaRef.current.muted = !!isSpeakerMuted;
    }
  }, [isSpeakerMuted]);

  const hasLiveVideo =
    !!isVideoCall &&
    !peer?.isVideoOff &&
    !!peer?.stream?.getVideoTracks?.().some((t) => t.readyState === 'live' && t.enabled);

  const displayName = peer?.username || 'Participant';
  const initial = displayName[0]?.toUpperCase() || 'P';

  return (
    <div className={`group-peer-tile ${totalPeers === 1 ? 'single-peer' : ''}`}>
      <video
        ref={mediaRef}
        autoPlay
        playsInline
        muted={isSpeakerMuted}
        className={`remote-video-el ${!hasLiveVideo ? 'hidden-video-audio-only' : ''}`}
      />

      {!hasLiveVideo && (
        <div className="remote-video-placeholder">
          <div className="remote-placeholder-avatar">
            {peer?.profileImage ? (
              <img src={peer.profileImage} alt={displayName} className="peer-tile-avatar-img" />
            ) : (
              initial
            )}
          </div>
          <h3>{displayName}</h3>
          <div className="remote-connecting-pill">
            <span className="connecting-pulse-dot" />
            <span>
              {peer?.connectionState === 'connected'
                ? isVideoCall
                  ? 'Camera Off'
                  : 'Connected'
                : 'Connecting...'}
            </span>
          </div>
        </div>
      )}

      <div className="peer-tile-footer">
        <span className="peer-tile-name">{displayName}</span>
        {peer?.isMuted && (
          <span className="peer-tile-muted-badge" title="Microphone Muted">
            Muted
          </span>
        )}
      </div>
    </div>
  );
}

export default function CallOverlay({
  callState,
  callerInfo,
  callDuration: externalDuration,
  localStream,
  remoteStream,
  remotePeers = [],
  isMuted,
  isVideoOff,
  isScreenSharing,
  callError,
  onClearCallError,
  onAccept,
  onReject,
  onEndCall,
  onEnd,
  onToggleMute,
  onToggleVideo,
  onToggleScreenShare,
}: CallOverlayProps) {
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [internalDuration, setInternalDuration] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isSpeakerMuted, setIsSpeakerMuted] = useState(false);

  const handleEnd = onEndCall || onEnd;
  const callDuration = typeof externalDuration === 'number' ? externalDuration : internalDuration;

  useEffect(() => {
    if (localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream]);

  const firstPeerStream = remotePeers?.[0]?.stream || remoteStream || null;
  useEffect(() => {
    if (remoteAudioRef.current && firstPeerStream) {
      remoteAudioRef.current.srcObject = firstPeerStream;
    }
  }, [firstPeerStream]);

  useEffect(() => {
    if (remoteAudioRef.current) {
      remoteAudioRef.current.muted = isSpeakerMuted;
    }
  }, [isSpeakerMuted]);

  useEffect(() => {
    if (typeof externalDuration === 'number') return;
    if (callState !== 'connected') {
      setInternalDuration(0);
      return;
    }
    const timer = setInterval(() => {
      setInternalDuration((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [callState, externalDuration]);

  function toggleFullscreen() {
    if (!containerRef.current) return;
    const el = containerRef.current as FullscreenDivElement;
    const doc = document as WebkitDocument;
    if (!doc.fullscreenElement && !doc.webkitFullscreenElement) {
      if (el.requestFullscreen) {
        el.requestFullscreen().catch((err: unknown) => console.warn('Fullscreen error:', err));
        setIsFullscreen(true);
      } else if (el.webkitRequestFullscreen) {
        el.webkitRequestFullscreen();
        setIsFullscreen(true);
      }
    } else {
      if (doc.exitFullscreen) {
        doc.exitFullscreen().catch(() => {});
      } else if (doc.webkitExitFullscreen) {
        doc.webkitExitFullscreen();
      }
      setIsFullscreen(false);
    }
  }

  function toggleSpeaker() {
    setIsSpeakerMuted((prev) => !prev);
  }

  if (callState === 'idle') return null;

  const isGroup = !!callerInfo?.isGroup;
  const totalParticipants = (remotePeers?.length || 0) + 1;
  const displayTitle = isGroup
    ? callerInfo?.roomName
      ? `#${callerInfo.roomName}`
      : callerInfo?.fromUsername || 'Group Call'
    : callerInfo?.fromUsername || 'User';

  const showCompactAudioCard = callState === 'connected' && !callerInfo?.isVideo && !isGroup;

  return (
    <div className="call-overlay-container" ref={containerRef}>
      {/* 1. Incoming Call Banner */}
      {callState === 'incoming' && (
        <div className="call-incoming-card">
          <div className="incoming-avatar-wrap">
            {callerInfo?.profileImage ? (
              <img
                src={callerInfo.profileImage}
                alt={callerInfo.fromUsername || 'User'}
                className="incoming-avatar-img"
              />
            ) : (
              <div className="incoming-avatar-fallback">
                {(callerInfo?.fromUsername || 'U')[0].toUpperCase()}
              </div>
            )}
            <div className="incoming-pulse-ring" />
          </div>
          <div className="incoming-info">
            <h4>
              Incoming {isGroup ? 'Group ' : ''}
              {callerInfo?.isVideo ? 'Video' : 'Audio'} Call
            </h4>
            <p>
              {isGroup && callerInfo?.roomName
                ? `${callerInfo?.fromUsername || 'Someone'} started a call in #${callerInfo.roomName}`
                : `${callerInfo?.fromUsername || 'User'} is calling you...`}
            </p>
          </div>
          <div className="incoming-actions">
            <button className="call-btn decline" onClick={onReject} title="Decline Call">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                <line x1="1" y1="1" x2="23" y2="23" />
              </svg>
              Decline
            </button>
            <button className="call-btn accept" onClick={onAccept} title="Accept Call">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
              </svg>
              {isGroup ? 'Join Call' : 'Accept'}
            </button>
          </div>
        </div>
      )}

      {/* 2. Outgoing Call Ringing Banner */}
      {callState === 'calling' && (
        <div className="call-outgoing-card">
          <div className="outgoing-avatar-wrap">
            {callerInfo?.profileImage ? (
              <img
                src={callerInfo.profileImage}
                alt={displayTitle}
                className="outgoing-avatar-img"
              />
            ) : (
              <div className="outgoing-avatar-fallback">
                {(displayTitle || 'U')[0].toUpperCase()}
              </div>
            )}
            <div className="outgoing-pulse-ring" />
          </div>
          <div className="call-type-indicator-badge" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            {callerInfo?.isVideo ? <><Video size={14} /> Video Call</> : <><Phone size={14} /> Voice Call</>}
          </div>
          <h4>Calling {displayTitle}...</h4>
          <p className="call-status-subtitle">Ringing &amp; establishing connection...</p>
          <button className="call-btn decline big-cancel-btn" onClick={handleEnd} title="Cancel Call">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
            <span>Cancel Call</span>
          </button>
        </div>
      )}

      {/* 3. Connected Active Call Screen */}
      {callState === 'connected' && (
        showCompactAudioCard ? (
          <div className="call-audio-connected-card">
            <audio ref={remoteAudioRef} autoPlay playsInline style={{ display: 'none' }} />

            <div className="outgoing-avatar-wrap">
              {callerInfo?.profileImage ? (
                <img
                  src={callerInfo.profileImage}
                  alt={displayTitle}
                  className="outgoing-avatar-img"
                />
              ) : (
                <div className="outgoing-avatar-fallback">
                  {(displayTitle || 'U')[0].toUpperCase()}
                </div>
              )}
              <div className="outgoing-pulse-ring" />
            </div>

            <h4 className="audio-card-name">{displayTitle}</h4>

            <div className="audio-card-timer-row">
              <span className="audio-live-dot" />
              <span className="audio-timer-text">{formatClockDuration(callDuration)}</span>
            </div>

            {callError && (
              <div className="call-error-banner" onClick={onClearCallError}>
                <span>{callError}</span>
              </div>
            )}

            <div className="audio-card-actions-row">
              <button
                className={`audio-card-btn ${isMuted ? 'active-red' : ''}`}
                onClick={onToggleMute}
                title={isMuted ? 'Unmute Microphone' : 'Mute Microphone'}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  {isMuted && <line x1="1" y1="1" x2="23" y2="23" />}
                </svg>
              </button>

              <button
                className={`audio-card-btn ${isSpeakerMuted ? 'active-red' : ''}`}
                onClick={toggleSpeaker}
                title={isSpeakerMuted ? 'Unmute Speaker' : 'Mute Speaker'}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                  {isSpeakerMuted ? (
                    <line x1="23" y1="9" x2="17" y2="15" />
                  ) : (
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" />
                  )}
                </svg>
              </button>

              <button
                className="audio-card-btn end-call-btn"
                onClick={handleEnd}
                title="End Call"
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                </svg>
              </button>
            </div>
          </div>
        ) : (
          /* FULLSCREEN VIDEO / GROUP CALL SCREEN */
          <div className="call-active-grid">
            <div className="call-top-bar">
              <div className="call-top-user">
                <div className="call-status-dot" />
                <span className="call-username">{displayTitle}</span>
                {isGroup ? (
                  <span className="call-hd-tag">{totalParticipants} IN CALL</span>
                ) : (
                  <span className="call-hd-tag">HD</span>
                )}
              </div>
              <div className="call-timer-badge">
                <span className="timer-icon" style={{ display: 'inline-flex', alignItems: 'center' }}><Clock size={13} /></span>
                <span>{formatClockDuration(callDuration)}</span>
              </div>
            </div>

            {callError && (
              <div className="call-error-banner floating" onClick={onClearCallError}>
                <span>{callError}</span>
              </div>
            )}

            <div className="remote-video-container">
              {remotePeers.length === 0 ? (
                <div className="remote-video-placeholder">
                  <div className="remote-placeholder-avatar">
                    {(displayTitle || 'P')[0].toUpperCase()}
                  </div>
                  <h3>{displayTitle}</h3>
                  <div className="remote-connecting-pill">
                    <span className="connecting-pulse-dot" />
                    <span>
                      {isGroup
                        ? 'Ringing group members — waiting for others to join...'
                        : 'Connecting Video Stream...'}
                    </span>
                  </div>
                </div>
              ) : (
                <div
                  className={`group-call-grid peers-${Math.min(remotePeers.length, 6)} ${
                    remotePeers.length > 6 ? 'peers-many' : ''
                  }`}
                >
                  {remotePeers.map((peer: RemotePeer) => (
                    <PeerMediaTile
                      key={peer.userId}
                      peer={peer}
                      isSpeakerMuted={isSpeakerMuted}
                      isVideoCall={!!callerInfo?.isVideo}
                      totalPeers={remotePeers.length}
                    />
                  ))}
                </div>
              )}

              {/* PIP Local Camera Preview */}
              <div className="local-pip-container">
                <video
                  ref={localVideoRef}
                  autoPlay
                  playsInline
                  muted
                  className={`local-pip-el ${isVideoOff && !isScreenSharing ? 'video-off' : ''}`}
                />
                {isVideoOff && !isScreenSharing && (
                  <div className="pip-avatar-fallback">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <line x1="1" y1="1" x2="23" y2="23" />
                      <path d="M21 21H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3l2-3h6l2 3h3a2 2 0 0 1 2 2v9.5" />
                    </svg>
                    <span>Camera Off</span>
                  </div>
                )}
                <div className="pip-user-label">{isScreenSharing ? 'Sharing' : 'You'}</div>
              </div>
            </div>

            {/* Bottom Floating Control Dock */}
            <div className="call-controls-bar">
              <button
                className={`control-btn ${isMuted ? 'active-red' : ''}`}
                onClick={onToggleMute}
                title={isMuted ? 'Unmute Microphone' : 'Mute Microphone'}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  {isMuted && <line x1="1" y1="1" x2="23" y2="23" />}
                </svg>
                <span>{isMuted ? 'Unmute' : 'Mute'}</span>
              </button>

              {callerInfo?.isVideo && (
                <button
                  className={`control-btn ${isVideoOff ? 'active-red' : ''}`}
                  onClick={onToggleVideo}
                  title={isVideoOff ? 'Turn Camera On' : 'Turn Camera Off'}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="23 7 16 12 23 17 23 7" />
                    <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
                    {isVideoOff && <line x1="1" y1="1" x2="23" y2="23" />}
                  </svg>
                  <span>{isVideoOff ? 'Cam On' : 'Cam Off'}</span>
                </button>
              )}

              {callerInfo?.isVideo && (
                <button
                  className={`control-btn ${isScreenSharing ? 'active-blue' : ''}`}
                  onClick={onToggleScreenShare}
                  title={isScreenSharing ? 'Stop Sharing Screen' : 'Share Screen'}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
                    <line x1="8" y1="21" x2="16" y2="21" />
                    <line x1="12" y1="17" x2="12" y2="21" />
                  </svg>
                  <span>{isScreenSharing ? 'Stop Share' : 'Share'}</span>
                </button>
              )}

              <button
                className={`control-btn ${isSpeakerMuted ? 'active-red' : ''}`}
                onClick={toggleSpeaker}
                title={isSpeakerMuted ? 'Unmute Speaker' : 'Mute Speaker'}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                  {isSpeakerMuted ? (
                    <line x1="23" y1="9" x2="17" y2="15" />
                  ) : (
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" />
                  )}
                </svg>
                <span>{isSpeakerMuted ? 'Unmute Audio' : 'Audio'}</span>
              </button>

              <button
                className={`control-btn ${isFullscreen ? 'active-blue' : ''}`}
                onClick={toggleFullscreen}
                title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  {isFullscreen ? (
                    <path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3" />
                  ) : (
                    <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
                  )}
                </svg>
                <span>{isFullscreen ? 'Exit Full' : 'Fullscreen'}</span>
              </button>

              <button
                className="control-btn end-call-main"
                onClick={handleEnd}
                title={isGroup ? 'Leave Call' : 'End Call Now'}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                </svg>
                <span>{isGroup ? 'Leave' : 'End Call'}</span>
              </button>
            </div>
          </div>
        )
      )}
    </div>
  );
}
