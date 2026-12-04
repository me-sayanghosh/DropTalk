import { useState, useEffect, useRef, useCallback } from 'react';
import { Socket } from 'socket.io-client';
import { getSocket, onSocketChange } from '../../../shared/utils/socket';
import { api } from '../../../shared/utils/api';
import { showDesktopNotification } from '../../../shared/utils/webNotifications';
import { User, CallType, CallStatus } from '../../../types';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

function getEnvIceServers(): RTCIceServer[] | null {
  const raw = process.env.NEXT_PUBLIC_ICE_SERVERS;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    // ignore malformed override
  }
  return null;
}

function getGroupVideoMaxBitrate(peerCount: number): number {
  if (peerCount <= 1) return 1500000;
  if (peerCount <= 4) return 500000;
  if (peerCount <= 9) return 250000;
  return 150000;
}

export interface CallerInfo {
  callId?: string | null;
  fromUserId: string;
  fromSocketId?: string;
  fromUsername: string;
  profileImage?: string | null;
  roomId?: string;
  roomName?: string | null;
  isVideo?: boolean;
  isGroup?: boolean;
}

export interface RemotePeer {
  userId: string;
  username: string;
  profileImage?: string;
  stream: MediaStream;
  isMuted: boolean;
  isVideoOff: boolean;
  connectionState: string;
}

export interface CallParticipantMeta {
  userId: string;
  username?: string;
  name?: string;
  profileImage?: string | null;
  socketId?: string | null;
  isMuted?: boolean;
  isVideoOff?: boolean;
}

export interface ActiveRoomCallInfo {
  callId: string;
  roomId: string;
  roomName: string;
  isVideo: boolean;
  initiatorId: string;
  participantCount: number;
  participants?: CallParticipantMeta[];
}

type MemberLookupEntry = string | (Partial<User> & { user?: string });

interface SignalingAck {
  ok?: boolean;
  error?: string;
  callId?: string;
  roomName?: string;
  isGroup?: boolean;
  calls?: ActiveRoomCallInfo[];
}

interface IncomingCallPayload {
  callId?: string;
  fromUserId: string;
  fromUsername?: string;
  profileImage?: string | null;
  roomId?: string;
  roomName?: string | null;
  isVideo?: boolean;
  isGroup?: boolean;
}

interface CallParticipantsPayload {
  callId?: string;
  roomId?: string;
  roomName?: string;
  isVideo?: boolean;
  participants?: CallParticipantMeta[];
}

interface ParticipantJoinedPayload {
  callId?: string;
  roomId?: string;
  participant?: CallParticipantMeta;
}

interface CallAcceptedPayload {
  acceptedBy: string;
  acceptedSocketId?: string;
  acceptedUsername?: string;
  profileImage?: string | null;
  roomId?: string;
  callId?: string;
}

interface OfferPayload {
  fromUserId: string;
  fromSocketId?: string;
  fromUsername?: string;
  profileImage?: string | null;
  roomId?: string;
  callId?: string;
  offer: RTCSessionDescriptionInit;
}

interface AnswerPayload {
  fromUserId: string;
  answer: RTCSessionDescriptionInit;
}

interface IceCandidatePayload {
  fromUserId: string;
  candidate: RTCIceCandidateInit;
}

interface PeerEntry {
  userId: string;
  username: string;
  profileImage: string;
  socketId: string | null;
  pc: RTCPeerConnection;
  stream: MediaStream;
  iceQueue: RTCIceCandidateInit[];
  makingOffer: boolean;
  ignoreOffer: boolean;
  isMuted: boolean;
  isVideoOff: boolean;
  connectionState: string;
}

export function useWebRTC(
  user?: User | null,
  membersMap: Record<string, MemberLookupEntry> = {},
  onCallEnd?: (details: {
    receiverId?: string;
    roomId?: string;
    type: CallType;
    status: CallStatus;
    durationSeconds: number;
  }) => void
) {
  // Call States: 'idle' | 'calling' | 'incoming' | 'connected'
  const [callState, setCallState] = useState<'idle' | 'calling' | 'incoming' | 'connected'>('idle');
  const [callerInfo, setCallerInfo] = useState<CallerInfo | null>(null);
  const [callDuration, setCallDuration] = useState<number>(0);

  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remotePeers, setRemotePeers] = useState<RemotePeer[]>([]);
  const [activeRoomCalls, setActiveRoomCalls] = useState<Record<string, ActiveRoomCallInfo>>({});

  const [isMuted, setIsMuted] = useState(false);
  const [isVideoOff, setIsVideoOff] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [callError, setCallError] = useState('');
  const [activeSocket, setActiveSocket] = useState<Socket | null>(() => getSocket());

  const userRef = useRef(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const membersMapRef = useRef(membersMap);
  useEffect(() => {
    membersMapRef.current = membersMap;
  }, [membersMap]);

  const onCallEndRef = useRef(onCallEnd);
  useEffect(() => {
    onCallEndRef.current = onCallEnd;
  }, [onCallEnd]);

  const callStateRef = useRef(callState);
  useEffect(() => {
    callStateRef.current = callState;
  }, [callState]);

  const callerInfoRef = useRef(callerInfo);
  useEffect(() => {
    callerInfoRef.current = callerInfo;
  }, [callerInfo]);

  const isMutedRef = useRef(isMuted);
  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  const isVideoOffRef = useRef(isVideoOff);
  useEffect(() => {
    isVideoOffRef.current = isVideoOff;
  }, [isVideoOff]);

  const connectedAtRef = useRef<number | null>(null);
  const hadPeerConnectedRef = useRef<boolean>(false);
  const localStreamRef = useRef<MediaStream | null>(null);
  const peerTargetRef = useRef<{
    targetUserId?: string;
    roomId?: string;
    callId?: string | null;
    isGroup?: boolean;
    isOutgoing?: boolean;
    isVideo?: boolean;
  } | null>(null);
  const peersRef = useRef<Map<string, PeerEntry>>(new Map());
  const peerCreationPromisesRef = useRef<Map<string, Promise<PeerEntry | null>>>(new Map());
  const pendingIceRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const iceConfigCacheRef = useRef<{ config: RTCConfiguration | null; fetchedAt: number }>({
    config: null,
    fetchedAt: 0,
  });

  useEffect(() => {
    const unsubscribe = onSocketChange((sock) => {
      setActiveSocket(sock);
    });
    setActiveSocket(getSocket());
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (callState === 'connected') {
      if (!connectedAtRef.current) connectedAtRef.current = Date.now();
      const interval = setInterval(() => {
        if (connectedAtRef.current) {
          setCallDuration(Math.floor((Date.now() - connectedAtRef.current) / 1000));
        }
      }, 1000);
      return () => clearInterval(interval);
    } else {
      connectedAtRef.current = null;
      setCallDuration(0);
    }
  }, [callState]);

  const syncRemotePeers = useCallback(() => {
    const list: RemotePeer[] = [...peersRef.current.values()].map((entry) => ({
      userId: entry.userId,
      username: entry.username,
      profileImage: entry.profileImage,
      stream: entry.stream,
      isMuted: entry.isMuted,
      isVideoOff: entry.isVideoOff,
      connectionState: entry.connectionState,
    }));
    setRemotePeers(list);
    setRemoteStream(list[0]?.stream || null);
  }, []);

  const applyAdaptiveBitrate = useCallback(async () => {
    const maxBitrate = getGroupVideoMaxBitrate(peersRef.current.size);
    for (const entry of peersRef.current.values()) {
      const senders = entry.pc?.getSenders?.() || [];
      for (const sender of senders) {
        if (sender.track?.kind !== 'video') continue;
        try {
          const params = sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          params.encodings[0].maxBitrate = maxBitrate;
          await sender.setParameters(params);
        } catch {
          // Some browsers restrict setParameters before negotiation completes
        }
      }
    }
  }, []);

  const fetchIceConfig = useCallback(async (): Promise<RTCConfiguration> => {
    const now = Date.now();
    if (iceConfigCacheRef.current.config && now - iceConfigCacheRef.current.fetchedAt < 300000) {
      return iceConfigCacheRef.current.config;
    }

    const envServers = getEnvIceServers();
    let iceServers: RTCIceServer[] = envServers || DEFAULT_ICE_SERVERS;
    let iceCandidatePoolSize = 10;

    try {
      const res = await api.get('/calls/ice-servers');
      if (Array.isArray(res.data?.iceServers) && res.data.iceServers.length > 0) {
        iceServers = envServers ? [...res.data.iceServers, ...envServers] : res.data.iceServers;
      }
      if (typeof res.data?.iceCandidatePoolSize === 'number') {
        iceCandidatePoolSize = res.data.iceCandidatePoolSize;
      }
    } catch {
      // Fall back to STUN/env servers if endpoint fails
    }

    const config: RTCConfiguration = { iceServers, iceCandidatePoolSize };
    iceConfigCacheRef.current = { config, fetchedAt: now };
    return config;
  }, []);

  const getMedia = useCallback(async (video = true, isGroup = false): Promise<MediaStream | null> => {
    if (typeof window === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCallError('Camera/microphone access requires a secure HTTPS connection.');
      return null;
    }

    if (localStreamRef.current) {
      const hasLive = localStreamRef.current.getTracks().some((t) => t.readyState === 'live');
      if (hasLive) return localStreamRef.current;
    }

    const videoConstraints: boolean | MediaTrackConstraints = video
      ? isGroup
        ? { width: { ideal: 640, max: 1280 }, height: { ideal: 360, max: 720 }, frameRate: { ideal: 24, max: 30 } }
        : { width: { ideal: 1280 }, height: { ideal: 720 } }
      : false;

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: videoConstraints,
      });
      if (!peerTargetRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return null;
      }
      localStreamRef.current = stream;
      setLocalStream(stream);
      setIsVideoOff(!video || stream.getVideoTracks().length === 0);
      setIsMuted(stream.getAudioTracks().length === 0);
      return stream;
    } catch (err) {
      console.warn('[useWebRTC] Media access warning:', err instanceof Error ? err.message : err);
      if (video && peerTargetRef.current) {
        try {
          const audioOnlyStream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints,
            video: false,
          });
          if (!peerTargetRef.current) {
            audioOnlyStream.getTracks().forEach((t) => t.stop());
            return null;
          }
          localStreamRef.current = audioOnlyStream;
          setLocalStream(audioOnlyStream);
          setIsVideoOff(true);
          return audioOnlyStream;
        } catch (audioErr) {
          console.error('[useWebRTC] Audio access failed:', audioErr);
        }
      }
      setCallError('Joined without microphone/camera access (receive-only mode).');
      setIsVideoOff(true);
      setIsMuted(true);
      return null;
    }
  }, []);

  const closePeerConnection = useCallback((peerUserId: string) => {
    const entry = peersRef.current.get(peerUserId);
    if (!entry) return;
    try {
      entry.pc.ontrack = null;
      entry.pc.onicecandidate = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.close();
    } catch {
      // ignore
    }
    peersRef.current.delete(peerUserId);
    pendingIceRef.current.delete(peerUserId);
    syncRemotePeers();
    applyAdaptiveBitrate();
  }, [syncRemotePeers, applyAdaptiveBitrate]);

  const flushIceQueue = useCallback(async (entry: PeerEntry) => {
    if (!entry?.pc?.remoteDescription) return;
    const preQueued = pendingIceRef.current.get(entry.userId) || [];
    const combined = [...preQueued, ...entry.iceQueue];
    pendingIceRef.current.delete(entry.userId);
    entry.iceQueue = [];

    for (const candidate of combined) {
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('[useWebRTC] ICE candidate flush warning:', err instanceof Error ? err.message : err);
      }
    }
  }, []);

  const ensurePeerConnection = useCallback(async (
    peerUserId: string,
    meta: {
      username?: string;
      profileImage?: string | null;
      socketId?: string | null;
      roomId?: string;
      callId?: string | null;
      isMuted?: boolean;
      isVideoOff?: boolean;
    } = {}
  ): Promise<PeerEntry | null> => {
    const existing = peersRef.current.get(peerUserId);
    if (existing) {
      if (meta.socketId && !existing.socketId) existing.socketId = meta.socketId;
      if (meta.username && existing.username === 'Peer') existing.username = meta.username;
      if (meta.profileImage && !existing.profileImage) existing.profileImage = meta.profileImage;
      return existing;
    }

    const inFlight = peerCreationPromisesRef.current.get(peerUserId);
    if (inFlight) {
      const resolved = await inFlight;
      if (resolved) {
        if (meta.socketId && !resolved.socketId) resolved.socketId = meta.socketId;
        if (meta.username && resolved.username === 'Peer') resolved.username = meta.username;
        if (meta.profileImage && !resolved.profileImage) resolved.profileImage = meta.profileImage;
      }
      return resolved;
    }

    const createPromise = (async (): Promise<PeerEntry | null> => {
      const iceConfig = await fetchIceConfig();
      if (!peerTargetRef.current) {
        return null;
      }
      const existingAfterAwait = peersRef.current.get(peerUserId);
      if (existingAfterAwait) {
        return existingAfterAwait;
      }

      const pc = new RTCPeerConnection(iceConfig);
      const stream = new MediaStream();

      const memberMeta = membersMapRef.current?.[peerUserId];
      const resolvedUsername =
        meta.username ||
        (typeof memberMeta === 'string' ? memberMeta : memberMeta?.name || memberMeta?.username) ||
        'Peer';
      const resolvedImage =
        meta.profileImage ||
        (typeof memberMeta === 'object' ? memberMeta?.profileImage || memberMeta?.avatar : '') ||
        '';

      const entry: PeerEntry = {
        userId: peerUserId,
        username: resolvedUsername,
        profileImage: resolvedImage,
        socketId: meta.socketId || null,
        pc,
        stream,
        iceQueue: [],
        makingOffer: false,
        ignoreOffer: false,
        isMuted: !!meta.isMuted,
        isVideoOff: !!meta.isVideoOff,
        connectionState: 'connecting',
      };

      peersRef.current.set(peerUserId, entry);

      const local = localStreamRef.current;
      const wantVideo = callerInfoRef.current?.isVideo ?? true;
      if (local) {
        local.getTracks().forEach((track) => {
          pc.addTrack(track, local);
        });
      }
      if (!local || local.getAudioTracks().length === 0) {
        try {
          pc.addTransceiver('audio', { direction: 'recvonly' });
        } catch {
          // ignore
        }
      }
      if (wantVideo && (!local || local.getVideoTracks().length === 0)) {
        try {
          pc.addTransceiver('video', { direction: 'recvonly' });
        } catch {
          // ignore
        }
      }

      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        const socket = getSocket();
        socket?.emit('webrtc:ice-candidate', {
          toUserId: peerUserId,
          toSocketId: entry.socketId || undefined,
          roomId: meta.roomId || peerTargetRef.current?.roomId,
          callId: meta.callId || peerTargetRef.current?.callId,
          candidate: event.candidate,
        });
      };

      pc.ontrack = (event) => {
        if (event.streams && event.streams[0]) {
          event.streams[0].getTracks().forEach((t) => {
            if (!entry.stream.getTracks().some((existingTrack) => existingTrack.id === t.id)) {
              entry.stream.addTrack(t);
            }
          });
        } else if (event.track) {
          if (!entry.stream.getTracks().some((existingTrack) => existingTrack.id === event.track.id)) {
            entry.stream.addTrack(event.track);
          }
        }
        entry.connectionState = 'connected';
        hadPeerConnectedRef.current = true;
        syncRemotePeers();
      };

      pc.onconnectionstatechange = () => {
        entry.connectionState = pc.connectionState;
        syncRemotePeers();
        if (pc.connectionState === 'failed') {
          try {
            pc.restartIce?.();
          } catch {
            // ignore
          }
        }
      };

      syncRemotePeers();
      applyAdaptiveBitrate();
      return entry;
    })();

    peerCreationPromisesRef.current.set(peerUserId, createPromise);
    try {
      return await createPromise;
    } finally {
      peerCreationPromisesRef.current.delete(peerUserId);
    }
  }, [fetchIceConfig, syncRemotePeers, applyAdaptiveBitrate]);

  const createAndSendOfferToPeer = useCallback(async (
    peerUserId: string,
    meta: {
      username?: string;
      profileImage?: string | null;
      socketId?: string | null;
      roomId?: string;
      callId?: string | null;
      isMuted?: boolean;
      isVideoOff?: boolean;
    } = {}
  ) => {
    const entry = await ensurePeerConnection(peerUserId, meta);
    if (!entry) return;
    const socket = getSocket();
    if (!socket) return;

    try {
      entry.makingOffer = true;
      const offer = await entry.pc.createOffer();
      if (entry.pc.signalingState !== 'stable') return;
      await entry.pc.setLocalDescription(offer);
      socket.emit('webrtc:offer', {
        toUserId: peerUserId,
        toSocketId: entry.socketId || undefined,
        roomId: meta.roomId || peerTargetRef.current?.roomId,
        callId: meta.callId || peerTargetRef.current?.callId,
        offer: entry.pc.localDescription,
      });
    } catch (err) {
      console.error('[useWebRTC] createOffer error:', err);
    } finally {
      entry.makingOffer = false;
    }
  }, [ensurePeerConnection]);

  // Cleanup helper
  const endCall = useCallback((
    emitEnd = true,
    customStatus?: CallStatus
  ) => {
    const target = peerTargetRef.current;
    const finalDuration = connectedAtRef.current
      ? Math.floor((Date.now() - connectedAtRef.current) / 1000)
      : 0;
    const currentCallState = callStateRef.current;
    const finalStatus: CallStatus =
      customStatus ||
      (hadPeerConnectedRef.current
        ? 'completed'
        : currentCallState === 'calling'
        ? 'cancelled'
        : currentCallState === 'incoming'
        ? 'missed'
        : 'cancelled');

    if (onCallEndRef.current && target && target.isOutgoing) {
      onCallEndRef.current({
        receiverId: target.targetUserId,
        roomId: target.roomId,
        type: (target.isVideo ?? callerInfoRef.current?.isVideo) ? 'video' : 'voice',
        status: finalStatus,
        durationSeconds: finalDuration,
      });
    }

    if (emitEnd && target) {
      const socket = getSocket();
      socket?.emit('webrtc:call-end', {
        toUserId: target.targetUserId,
        roomId: target.roomId,
        callId: target.callId,
      });
    }

    for (const entry of peersRef.current.values()) {
      try {
        entry.pc.ontrack = null;
        entry.pc.onicecandidate = null;
        entry.pc.onconnectionstatechange = null;
        entry.pc.close();
      } catch {
        // ignore
      }
    }
    peersRef.current.clear();
    peerCreationPromisesRef.current.clear();
    pendingIceRef.current.clear();

    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }

    connectedAtRef.current = null;
    hadPeerConnectedRef.current = false;
    peerTargetRef.current = null;
    setLocalStream(null);
    setRemoteStream(null);
    setRemotePeers([]);
    setCallState('idle');
    setCallerInfo(null);
    setIsMuted(false);
    setIsVideoOff(false);
    setIsScreenSharing(false);
  }, []);

  // Start Outgoing Call (1-on-1 or Group Channel)
  const startCall = useCallback(async (
    targetUserId?: string | null,
    roomId?: string,
    isVideo: boolean = true,
    targetName: string | null = null,
    targetProfileImage: string | null = null
  ) => {
    if (callStateRef.current !== 'idle') return;
    setCallError('');

    const cleanTargetId = targetUserId || undefined;
    const isGroup = Boolean(roomId && !cleanTargetId);

    peerTargetRef.current = {
      targetUserId: cleanTargetId,
      roomId,
      callId: null,
      isGroup,
      isOutgoing: true,
      isVideo,
    };

    setCallerInfo({
      fromUserId: cleanTargetId || userRef.current?.id || '',
      fromUsername: targetName || (isGroup ? 'Group Channel' : 'User'),
      profileImage: targetProfileImage || null,
      isVideo,
      roomId,
      roomName: isGroup ? targetName : null,
      isGroup,
    });
    setCallState(isGroup ? 'connected' : 'calling');

    if (isGroup) {
      connectedAtRef.current = Date.now();
      await getMedia(isVideo, true);
      if (!peerTargetRef.current) return;
    }

    const socket = getSocket();
    if (!socket) {
      setCallError('Not connected to signaling server.');
      endCall(false);
      return;
    }

    socket.emit('webrtc:call-initiate', { targetUserId: cleanTargetId, roomId, isVideo }, (res: SignalingAck) => {
      if (!res?.ok) {
        console.error('Failed to initiate call:', res?.error);
        setCallError(res?.error || 'Failed to initiate call.');
        endCall(false);
        return;
      }

      if (peerTargetRef.current) {
        peerTargetRef.current.callId = res.callId || null;
        if (typeof res.isGroup === 'boolean') {
          peerTargetRef.current.isGroup = res.isGroup;
        }
      }

      setCallerInfo((prev) =>
        prev
          ? {
              ...prev,
              callId: res.callId || prev.callId,
              roomName: res.roomName || prev.roomName,
              fromUsername: res.roomName ? `#${res.roomName}` : prev.fromUsername,
              isGroup: typeof res.isGroup === 'boolean' ? res.isGroup : prev.isGroup,
            }
          : prev
      );
    });
  }, [getMedia, endCall]);

  // Join an already-ongoing group call from banner
  const joinRoomCall = useCallback(async (roomId: string, isVideoOverride?: boolean) => {
    if (!roomId || callStateRef.current !== 'idle') return;
    setCallError('');

    const activeMeta = activeRoomCalls[roomId];
    const isVideo = typeof isVideoOverride === 'boolean' ? isVideoOverride : (activeMeta?.isVideo ?? true);

    peerTargetRef.current = {
      roomId,
      callId: activeMeta?.callId || null,
      isGroup: true,
      isOutgoing: false,
      isVideo,
    };

    setCallerInfo({
      callId: activeMeta?.callId || null,
      fromUserId: activeMeta?.initiatorId || '',
      fromUsername: activeMeta?.roomName ? `#${activeMeta.roomName}` : 'Group Call',
      roomName: activeMeta?.roomName || null,
      roomId,
      isVideo,
      isGroup: true,
    });

    const stream = await getMedia(isVideo, true);
    if (!peerTargetRef.current) return;

    const socket = getSocket();
    if (!socket) {
      setCallError('Not connected to signaling server.');
      endCall(false);
      return;
    }

    connectedAtRef.current = Date.now();
    setCallState('connected');

    socket.emit(
      'webrtc:call-join',
      {
        roomId,
        isMuted: !stream || stream.getAudioTracks().length === 0,
        isVideoOff: !isVideo || !stream || stream.getVideoTracks().length === 0,
      },
      (res: SignalingAck) => {
        if (!res?.ok) {
          setCallError(res?.error || 'Could not join group call.');
          endCall(false);
        }
      },
    );
  }, [activeRoomCalls, getMedia, endCall]);

  // Accept Incoming Call
  const acceptCall = useCallback(async () => {
    const info = callerInfoRef.current;
    if (!info) return;
    setCallError('');

    const { fromUserId, fromSocketId, roomId, isVideo = true, callId, isGroup } = info;
    peerTargetRef.current = {
      targetUserId: isGroup ? undefined : fromUserId,
      roomId,
      callId,
      isGroup: !!isGroup,
      isOutgoing: false,
      isVideo: !!isVideo,
    };

    const stream = await getMedia(isVideo, !!isGroup);
    if (!peerTargetRef.current) return;

    const socket = getSocket();
    if (!socket) {
      setCallError('Not connected to signaling server.');
      endCall(false);
      return;
    }

    if (!isGroup && fromUserId) {
      await ensurePeerConnection(fromUserId, {
        username: info.fromUsername,
        profileImage: info.profileImage,
        socketId: fromSocketId,
        roomId,
        callId,
      });
      if (!peerTargetRef.current) return;
    }

    connectedAtRef.current = Date.now();
    setCallState('connected');

    socket.emit(
      'webrtc:call-accept',
      {
        toUserId: fromUserId,
        roomId,
        callId,
        isMuted: !stream || stream.getAudioTracks().length === 0,
        isVideoOff: !isVideo || !stream || stream.getVideoTracks().length === 0,
      },
      (res: SignalingAck) => {
        if (res && !res.ok) {
          setCallError(res.error || 'Call is no longer active.');
          endCall(false);
        }
      },
    );
  }, [getMedia, ensurePeerConnection, endCall]);

  // Reject Incoming Call
  const rejectCall = useCallback(() => {
    const info = callerInfoRef.current;
    if (info) {
      const socket = getSocket();
      socket?.emit('webrtc:call-reject', {
        toUserId: info.fromUserId,
        roomId: info.roomId,
        callId: info.callId,
        isGroup: !!info.isGroup,
      });
    }
    endCall(false, 'rejected');
  }, [endCall]);

  // Toggle Mute
  const toggleMute = useCallback(() => {
    if (localStreamRef.current) {
      const audioTrack = localStreamRef.current.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        const nextMuted = !audioTrack.enabled;
        setIsMuted(nextMuted);
        getSocket()?.emit('webrtc:media-state', {
          toUserId: peerTargetRef.current?.targetUserId,
          roomId: peerTargetRef.current?.roomId,
          isMuted: nextMuted,
          isVideoOff: isVideoOffRef.current,
        });
      }
    }
  }, []);

  // Toggle Video
  const toggleVideo = useCallback(() => {
    if (localStreamRef.current) {
      const videoTrack = localStreamRef.current.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        const nextVideoOff = !videoTrack.enabled;
        setIsVideoOff(nextVideoOff);
        getSocket()?.emit('webrtc:media-state', {
          toUserId: peerTargetRef.current?.targetUserId,
          roomId: peerTargetRef.current?.roomId,
          isMuted: isMutedRef.current,
          isVideoOff: nextVideoOff,
        });
      }
    }
  }, []);

  const restoreCameraTrack = useCallback(async () => {
    if (typeof window === 'undefined' || !navigator.mediaDevices) return;
    try {
      const camStream = await navigator.mediaDevices.getUserMedia({
        video: callerInfoRef.current?.isGroup
          ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } }
          : { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      const camTrack = camStream.getVideoTracks()[0];
      if (!peerTargetRef.current) {
        camStream.getTracks().forEach((t) => t.stop());
        return;
      }
      if (camTrack && localStreamRef.current) {
        localStreamRef.current.getVideoTracks().forEach((oldTrack) => {
          oldTrack.stop();
          localStreamRef.current?.removeTrack(oldTrack);
        });
        localStreamRef.current.addTrack(camTrack);
        for (const entry of peersRef.current.values()) {
          const sender = entry.pc.getSenders().find((s) => s.track?.kind === 'video');
          if (sender) await sender.replaceTrack(camTrack);
        }
        setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
        setIsVideoOff(false);
      }
    } catch (err) {
      console.error('Switch back to camera error:', err);
    }
    setIsScreenSharing(false);
  }, []);

  // Toggle Screen Share across all connected peer connections
  const toggleScreenShare = useCallback(async () => {
    if (typeof window === 'undefined' || !navigator.mediaDevices) return;
    if (peersRef.current.size === 0 && !localStreamRef.current) return;

    if (isScreenSharing) {
      await restoreCameraTrack();
    } else {
      try {
        const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
        const screenTrack = screenStream.getVideoTracks()[0];
        if (!screenTrack) return;

        const peersToRenegotiate: string[] = [];
        for (const entry of peersRef.current.values()) {
          const sender = entry.pc.getSenders().find((s) => s.track?.kind === 'video');
          if (sender) {
            await sender.replaceTrack(screenTrack);
          } else {
            entry.pc.addTrack(screenTrack, screenStream);
            peersToRenegotiate.push(entry.userId);
          }
        }

        if (localStreamRef.current) {
          localStreamRef.current.getVideoTracks().forEach((t) => {
            t.stop();
            localStreamRef.current?.removeTrack(t);
          });
          localStreamRef.current.addTrack(screenTrack);
          setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
        } else {
          localStreamRef.current = screenStream;
          setLocalStream(screenStream);
        }

        for (const peerId of peersToRenegotiate) {
          await createAndSendOfferToPeer(peerId);
        }

        screenTrack.onended = () => {
          restoreCameraTrack();
        };

        setIsScreenSharing(true);
      } catch (err) {
        console.error('Screen sharing error:', err);
      }
    }
  }, [isScreenSharing, restoreCameraTrack, createAndSendOfferToPeer]);

  const clearCallError = useCallback(() => setCallError(''), []);

  // Stable Socket Signaling Listeners
  useEffect(() => {
    const socket = activeSocket;
    if (!socket) return;

    socket.emit('webrtc:active-calls', {}, (resp: SignalingAck) => {
      if (resp?.ok && Array.isArray(resp.calls)) {
        const next: Record<string, ActiveRoomCallInfo> = {};
        for (const c of resp.calls) {
          next[c.roomId] = c;
        }
        setActiveRoomCalls(next);
      }
    });

    const onIncoming = (info: IncomingCallPayload) => {
      if (callStateRef.current !== 'idle') return;
      const userMeta = membersMapRef.current?.[info.fromUserId];
      const metaName = typeof userMeta === 'string' ? userMeta : userMeta?.name || userMeta?.username;
      const metaImg = typeof userMeta === 'object' ? userMeta?.profileImage || userMeta?.avatar : null;

      const enriched: CallerInfo = {
        ...info,
        fromUsername: info.fromUsername || metaName || 'User',
        profileImage: info.profileImage || metaImg || null,
      };
      setCallerInfo(enriched);
      setCallState('incoming');

      showDesktopNotification(
        info.isGroup && info.roomName
          ? `Incoming ${info.isVideo ? 'Video' : 'Voice'} Call in #${info.roomName}`
          : `Incoming ${info.isVideo ? 'Video' : 'Voice'} Call`,
        {
          body: `${enriched.fromUsername} is calling${info.isGroup && info.roomName ? ` in #${info.roomName}` : ''}`,
        },
      );
    };

    const onHandled = ({ callId, roomId }: { callId?: string; roomId?: string }) => {
      if (callStateRef.current === 'incoming') {
        const current = callerInfoRef.current;
        if (!callId || current?.callId === callId || (roomId && current?.roomId === roomId)) {
          endCall(false);
        }
      }
    };

    const onRoomCallActive = (session: ActiveRoomCallInfo) => {
      if (!session?.roomId) return;
      setActiveRoomCalls((prev) => ({
        ...prev,
        [session.roomId]: session,
      }));
    };

    const onRoomCallEnded = ({ callId, roomId }: { callId?: string; roomId?: string }) => {
      if (roomId) {
        setActiveRoomCalls((prev) => {
          const next = { ...prev };
          delete next[roomId];
          return next;
        });
      }
      if (callStateRef.current === 'incoming') {
        const current = callerInfoRef.current;
        if ((roomId && current?.roomId === roomId) || (callId && current?.callId === callId)) {
          endCall(false);
        }
      }
    };

    const onCallParticipants = async ({ callId, roomId, roomName, isVideo, participants }: CallParticipantsPayload) => {
      if (peerTargetRef.current) {
        peerTargetRef.current.callId = callId || peerTargetRef.current.callId;
      }
      setCallerInfo((prev) =>
        prev
          ? {
              ...prev,
              callId: callId || prev.callId,
              roomName: roomName || prev.roomName,
              isVideo: typeof isVideo === 'boolean' ? isVideo : prev.isVideo,
              isGroup: true,
            }
          : prev,
      );

      for (const p of participants || []) {
        if (!p?.userId || p.userId === userRef.current?.id) continue;
        await createAndSendOfferToPeer(p.userId, {
          username: p.name || p.username,
          profileImage: p.profileImage,
          socketId: p.socketId,
          roomId,
          callId,
          isMuted: p.isMuted,
          isVideoOff: p.isVideoOff,
        });
      }
    };

    const onParticipantJoined = async ({ callId, roomId, participant }: ParticipantJoinedPayload) => {
      if (!participant?.userId || participant.userId === userRef.current?.id) return;
      if (callStateRef.current === 'idle') return;
      await ensurePeerConnection(participant.userId, {
        username: participant.name || participant.username,
        profileImage: participant.profileImage,
        socketId: participant.socketId,
        roomId,
        callId,
        isMuted: participant.isMuted,
        isVideoOff: participant.isVideoOff,
      });
    };

    const onParticipantLeft = ({ userId }: { userId?: string }) => {
      if (!userId) return;
      closePeerConnection(userId);
    };

    const onCallAccepted = async ({
      acceptedBy,
      acceptedSocketId,
      acceptedUsername,
      profileImage,
      roomId,
      callId,
    }: CallAcceptedPayload) => {
      if (callStateRef.current !== 'calling') return;

      const wantVideo = callerInfoRef.current?.isVideo ?? true;
      await getMedia(wantVideo, false);
      if (!peerTargetRef.current) return;

      connectedAtRef.current = Date.now();
      setCallState('connected');

      await createAndSendOfferToPeer(acceptedBy, {
        username: acceptedUsername,
        profileImage,
        socketId: acceptedSocketId,
        roomId,
        callId,
      });
    };

    const onCallRejected = () => {
      if (callStateRef.current === 'calling') {
        endCall(false, 'rejected');
      }
    };

    const onOffer = async ({
      fromUserId,
      fromSocketId,
      fromUsername,
      profileImage,
      roomId,
      callId,
      offer,
    }: OfferPayload) => {
      if (!offer || !fromUserId || callStateRef.current === 'idle') return;
      const entry = await ensurePeerConnection(fromUserId, {
        username: fromUsername,
        profileImage,
        socketId: fromSocketId,
        roomId,
        callId,
      });

      const polite = String(userRef.current?.id || '') < String(fromUserId);
      const offerCollision =
        offer.type === 'offer' && (entry.makingOffer || entry.pc.signalingState !== 'stable');
      entry.ignoreOffer = !polite && offerCollision;
      if (entry.ignoreOffer) return;

      try {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(offer));
        await flushIceQueue(entry);
        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        socket.emit('webrtc:answer', {
          toUserId: fromUserId,
          toSocketId: entry.socketId || undefined,
          roomId: roomId || peerTargetRef.current?.roomId,
          callId: callId || peerTargetRef.current?.callId,
          answer: entry.pc.localDescription,
        });
      } catch (err) {
        console.error('[useWebRTC] handleOffer error:', err);
      }
    };

    const onAnswer = async ({ fromUserId, answer }: AnswerPayload) => {
      if (!answer || !fromUserId) return;
      const entry = peersRef.current.get(fromUserId);
      if (!entry?.pc) return;
      try {
        if (entry.pc.signalingState === 'have-local-offer') {
          await entry.pc.setRemoteDescription(new RTCSessionDescription(answer));
          await flushIceQueue(entry);
        }
      } catch (err) {
        console.error('[useWebRTC] handleAnswer error:', err);
      }
    };

    const onIceCandidate = async ({ fromUserId, candidate }: IceCandidatePayload) => {
      if (!candidate || !fromUserId) return;
      const entry = peersRef.current.get(fromUserId);
      if (!entry?.pc || !entry.pc.remoteDescription) {
        const list = pendingIceRef.current.get(fromUserId) || [];
        list.push(candidate);
        pendingIceRef.current.set(fromUserId, list);
        return;
      }
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        if (!entry.ignoreOffer) {
          console.warn('[useWebRTC] ICE candidate error:', err);
        }
      }
    };

    const onMediaState = ({ userId, isMuted: peerMuted, isVideoOff: peerVideoOff }: { userId: string; isMuted?: boolean; isVideoOff?: boolean }) => {
      const entry = peersRef.current.get(userId);
      if (!entry) return;
      entry.isMuted = !!peerMuted;
      entry.isVideoOff = !!peerVideoOff;
      syncRemotePeers();
    };

    const onCallEnded = ({ endedBy, roomId }: { endedBy?: string; roomId?: string }) => {
      if (peerTargetRef.current?.isGroup && endedBy && peersRef.current.has(endedBy)) {
        closePeerConnection(endedBy);
        return;
      }
      if (!roomId || !peerTargetRef.current?.isGroup) {
        endCall(false);
      }
    };

    socket.on('webrtc:call-incoming', onIncoming);
    socket.on('webrtc:call-handled', onHandled);
    socket.on('webrtc:room-call-active', onRoomCallActive);
    socket.on('webrtc:room-call-ended', onRoomCallEnded);
    socket.on('webrtc:call-participants', onCallParticipants);
    socket.on('webrtc:participant-joined', onParticipantJoined);
    socket.on('webrtc:participant-left', onParticipantLeft);
    socket.on('webrtc:call-accepted', onCallAccepted);
    socket.on('webrtc:call-rejected', onCallRejected);
    socket.on('webrtc:offer', onOffer);
    socket.on('webrtc:answer', onAnswer);
    socket.on('webrtc:ice-candidate', onIceCandidate);
    socket.on('webrtc:media-state', onMediaState);
    socket.on('webrtc:call-ended', onCallEnded);

    return () => {
      socket.off('webrtc:call-incoming', onIncoming);
      socket.off('webrtc:call-handled', onHandled);
      socket.off('webrtc:room-call-active', onRoomCallActive);
      socket.off('webrtc:room-call-ended', onRoomCallEnded);
      socket.off('webrtc:call-participants', onCallParticipants);
      socket.off('webrtc:participant-joined', onParticipantJoined);
      socket.off('webrtc:participant-left', onParticipantLeft);
      socket.off('webrtc:call-accepted', onCallAccepted);
      socket.off('webrtc:call-rejected', onCallRejected);
      socket.off('webrtc:offer', onOffer);
      socket.off('webrtc:answer', onAnswer);
      socket.off('webrtc:ice-candidate', onIceCandidate);
      socket.off('webrtc:media-state', onMediaState);
      socket.off('webrtc:call-ended', onCallEnded);
    };
  }, [
    activeSocket,
    createAndSendOfferToPeer,
    ensurePeerConnection,
    closePeerConnection,
    flushIceQueue,
    getMedia,
    endCall,
    syncRemotePeers,
  ]);

  return {
    callState,
    callerInfo,
    callDuration,
    localStream,
    remoteStream,
    remotePeers,
    activeRoomCalls,
    isMuted,
    isVideoOff,
    isScreenSharing,
    callError,
    clearCallError,
    startCall,
    joinRoomCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMute,
    toggleVideo,
    toggleScreenShare,
  };
}
