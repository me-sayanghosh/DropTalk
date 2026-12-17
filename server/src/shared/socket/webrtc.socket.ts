import mongoose from 'mongoose';
import type { Server, Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import { Room } from '../../features/rooms/room.model';
import { User } from '../../features/auth/user.model';

export interface ActiveCallParticipant {
  userId: string;
  username: string;
  name: string;
  profileImage: string;
  socketId: string;
  isMuted: boolean;
  isVideoOff: boolean;
  joinedAt: number;
}

export interface ActiveRoomCallSession {
  callId: string;
  roomId: string;
  roomName: string;
  isVideo: boolean;
  initiatorId: string;
  startedAt: number;
  participants: Map<string, ActiveCallParticipant>;
  notifiedUsers: Set<string>;
}

type AckFn = (response: Record<string, unknown>) => void;

interface RelayPayload {
  toUserId?: string;
  toSocketId?: string;
  roomId?: string;
  callId?: string;
  offer?: Record<string, unknown>;
  answer?: Record<string, unknown>;
  candidate?: Record<string, unknown>;
}

const activeRoomCalls = new Map<string, ActiveRoomCallSession>();

export function getActiveRoomCall(roomId?: string | null): ActiveRoomCallSession | null {
  if (!roomId) return null;
  return activeRoomCalls.get(roomId.toString()) || null;
}

export function clearActiveRoomCalls(): void {
  activeRoomCalls.clear();
}

function getErrMessage(err: unknown, fallback = 'Unknown error'): string {
  return err instanceof Error ? err.message : fallback;
}

function serializeParticipant(p: ActiveCallParticipant) {
  return {
    userId: p.userId,
    username: p.username,
    name: p.name,
    profileImage: p.profileImage || '',
    socketId: p.socketId,
    isMuted: !!p.isMuted,
    isVideoOff: !!p.isVideoOff,
  };
}

function serializeRoomCall(session: ActiveRoomCallSession) {
  return {
    callId: session.callId,
    roomId: session.roomId,
    roomName: session.roomName,
    isVideo: !!session.isVideo,
    initiatorId: session.initiatorId,
    startedAt: session.startedAt,
    participantCount: session.participants.size,
    participants: [...session.participants.values()].map(serializeParticipant),
  };
}

async function checkDirectBlockStatus(currentUserId: string, targetUserId: string): Promise<string | null> {
  if (!mongoose.Types.ObjectId.isValid(targetUserId)) {
    return 'Invalid target user';
  }
  const [targetUser, currentUser] = await Promise.all([
    User.findById(targetUserId).select('privacySettings.blockedUsers').lean(),
    User.findById(currentUserId).select('privacySettings.blockedUsers').lean(),
  ]);

  const targetBlocked = (targetUser?.privacySettings?.blockedUsers || []).some(
    (id) => id.toString() === currentUserId
  );
  if (targetBlocked) return 'User is unavailable';

  const selfBlocked = (currentUser?.privacySettings?.blockedUsers || []).some(
    (id) => id.toString() === targetUserId
  );
  if (selfBlocked) return 'You have blocked this user';

  return null;
}

async function verifyRoomCallAccess(roomId: string, userId: string): Promise<string | null> {
  // Reject malformed ids: they would otherwise be treated as "no restriction"
  // and let a client broadcast signalling to arbitrary socket.io rooms
  // (e.g. `user:<victim>`), bypassing block and membership checks.
  if (typeof roomId !== 'string' || !mongoose.Types.ObjectId.isValid(roomId)) return 'Invalid roomId';
  const room = await Room.findById(roomId).lean();
  if (!room) return 'Room not found';
  const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === userId);
  if (isBanned) return 'You are banned from this room';
  const isMember = (room.members || []).some((m) => m.user.toString() === userId);
  if ((room.type === 'private' || room.isDM) && !isMember) {
    return 'Not a member of this room';
  }
  return null;
}

async function resolveRoomMembersForCall(
  room: { bannedUsers?: Array<{ user: mongoose.Types.ObjectId | string }>; members?: Array<{ user: mongoose.Types.ObjectId | string }> },
  io: Server,
  roomId: string
): Promise<Set<string>> {
  const memberIds = new Set<string>();
  const bannedIds = new Set<string>((room.bannedUsers || []).map((b) => b.user.toString()));

  for (const m of room.members || []) {
    const id = m.user.toString();
    if (!bannedIds.has(id)) {
      memberIds.add(id);
    }
  }

  try {
    const socketsInRoom = await io.in(roomId).fetchSockets();
    for (const s of socketsInRoom) {
      const sockUser = (s as unknown as Socket).user;
      if (sockUser?.id && !bannedIds.has(sockUser.id)) {
        memberIds.add(sockUser.id);
      }
    }
  } catch {
    // Adapter may not support fetchSockets
  }

  return memberIds;
}

function broadcastRoomCallUpdate(io: Server, session: ActiveRoomCallSession) {
  const payload = serializeRoomCall(session);
  for (const userId of session.notifiedUsers) {
    io.to(`user:${userId}`).emit('webrtc:room-call-active', payload);
  }
  for (const p of session.participants.values()) {
    io.to(`user:${p.userId}`).emit('webrtc:room-call-active', payload);
  }
  io.to(session.roomId).emit('webrtc:room-call-active', payload);
}

function broadcastRoomCallEnded(io: Server, session: ActiveRoomCallSession) {
  const payload = { callId: session.callId, roomId: session.roomId };
  for (const userId of session.notifiedUsers) {
    io.to(`user:${userId}`).emit('webrtc:room-call-ended', payload);
  }
  for (const p of session.participants.values()) {
    io.to(`user:${p.userId}`).emit('webrtc:room-call-ended', payload);
  }
  io.to(session.roomId).emit('webrtc:room-call-ended', payload);
}

function removeParticipantFromRoomCall(socket: Socket, io: Server, roomId: string): boolean {
  const session = activeRoomCalls.get(roomId);
  if (!session || !socket.user) return false;

  const userId = socket.user.id;
  const existing = session.participants.get(userId);
  if (!existing || existing.socketId !== socket.id) return false;

  session.participants.delete(userId);

  for (const peer of session.participants.values()) {
    io.to(peer.socketId).emit('webrtc:participant-left', {
      callId: session.callId,
      roomId: session.roomId,
      userId,
      username: existing.name || existing.username,
    });
  }

  if (session.participants.size === 0) {
    activeRoomCalls.delete(roomId);
    broadcastRoomCallEnded(io, session);
  } else {
    broadcastRoomCallUpdate(io, session);
  }

  return true;
}

function joinParticipantToSession(
  socket: Socket,
  io: Server,
  session: ActiveRoomCallSession,
  isMuted = false,
  isVideoOff = false
) {
  if (!socket.user) return;
  const userId = socket.user.id;
  const existingPeers = [...session.participants.values()]
    .filter((p) => p.userId !== userId)
    .map(serializeParticipant);

  const selfParticipant: ActiveCallParticipant = {
    userId,
    username: socket.user.username,
    name: socket.user.name || socket.user.username,
    profileImage: socket.user.profileImage || '',
    socketId: socket.id,
    isMuted: !!isMuted,
    isVideoOff: !!isVideoOff,
    joinedAt: Date.now(),
  };

  session.participants.set(userId, selfParticipant);

  socket.emit('webrtc:call-participants', {
    callId: session.callId,
    roomId: session.roomId,
    roomName: session.roomName,
    isVideo: session.isVideo,
    participants: existingPeers,
  });

  for (const peer of session.participants.values()) {
    if (peer.userId !== userId) {
      io.to(peer.socketId).emit('webrtc:participant-joined', {
        callId: session.callId,
        roomId: session.roomId,
        participant: serializeParticipant(selfParticipant),
      });
    }
  }

  socket.to(`user:${userId}`).emit('webrtc:call-handled', {
    callId: session.callId,
    roomId: session.roomId,
    action: 'accepted',
  });

  broadcastRoomCallUpdate(io, session);
}

async function relaySignalingMessage(
  socket: Socket,
  io: Server,
  eventName: 'webrtc:offer' | 'webrtc:answer' | 'webrtc:ice-candidate',
  fieldKey: 'offer' | 'answer' | 'candidate',
  data: RelayPayload | undefined,
  ack?: AckFn
) {
  try {
    if (!socket.user) {
      ack?.({ ok: false, error: 'Unauthorized' });
      return;
    }
    if (!data || typeof data !== 'object') {
      ack?.({ ok: false, error: 'Invalid payload' });
      return;
    }
    const signalObj = data[fieldKey];
    if (!signalObj || typeof signalObj !== 'object') {
      ack?.({ ok: false, error: `Valid ${fieldKey} object is required` });
      return;
    }
    const { toUserId, toSocketId, roomId, callId } = data;
    if (!toUserId && !roomId) {
      ack?.({ ok: false, error: 'toUserId or roomId is required' });
      return;
    }

    let verifiedSocketId: string | undefined;
    if (roomId && activeRoomCalls.has(roomId)) {
      const session = activeRoomCalls.get(roomId)!;
      if (!session.participants.has(socket.user.id)) {
        ack?.({ ok: false, error: 'Not an active call participant' });
        return;
      }
      if (toUserId) {
        const targetPeer = session.participants.get(toUserId);
        if (!targetPeer) {
          ack?.({ ok: false, error: 'Target peer is not in the call' });
          return;
        }
        if (toSocketId && targetPeer.socketId === toSocketId) {
          verifiedSocketId = toSocketId;
        }
      }
    } else {
      if (roomId) {
        const accessErr = await verifyRoomCallAccess(roomId, socket.user.id);
        if (accessErr) {
          ack?.({ ok: false, error: accessErr });
          return;
        }
      }
      if (toUserId) {
        const blockError = await checkDirectBlockStatus(socket.user.id, toUserId);
        if (blockError) {
          ack?.({ ok: false, error: blockError });
          return;
        }
      }
    }

    const payload: Record<string, unknown> = {
      callId: callId || null,
      fromUserId: socket.user.id,
      fromSocketId: socket.id,
      [fieldKey]: signalObj,
      roomId: roomId || null,
    };

    if (eventName === 'webrtc:offer') {
      payload.fromUsername = socket.user.name || socket.user.username;
      payload.profileImage = socket.user.profileImage || '';
    }

    if (verifiedSocketId) {
      io.to(verifiedSocketId).emit(eventName, payload);
    } else if (toUserId) {
      io.to(`user:${toUserId}`).emit(eventName, payload);
    } else if (roomId) {
      // Only relay to participants of the active call, not every room member.
      const activeSession = activeRoomCalls.get(roomId);
      if (activeSession) {
        for (const peer of activeSession.participants.values()) {
          if (peer.socketId !== socket.id) io.to(peer.socketId).emit(eventName, payload);
        }
      } else {
        socket.to(roomId).emit(eventName, payload);
      }
    }
    ack?.({ ok: true });
  } catch (err: unknown) {
    const msg = getErrMessage(err, 'Signal relay failed');
    console.warn(`[${eventName}] signal error:`, msg);
    ack?.({ ok: false, error: msg });
  }
}

export function cleanupWebRTCOnDisconnect(socket: Socket, io: Server): void {
  if (!socket?.user?.id) return;
  for (const [roomId, session] of activeRoomCalls.entries()) {
    const participant = session.participants.get(socket.user.id);
    if (participant && participant.socketId === socket.id) {
      removeParticipantFromRoomCall(socket, io, roomId);
    }
  }
}

export function registerWebRTCHandlers(socket: Socket, io: Server) {
  socket.on('webrtc:active-calls', async (_payload: unknown, ack?: AckFn) => {
    try {
      const userId = socket.user?.id;
      const calls: ReturnType<typeof serializeRoomCall>[] = [];
      if (userId) {
        for (const session of activeRoomCalls.values()) {
          if (session.notifiedUsers.has(userId) || session.participants.has(userId)) {
            calls.push(serializeRoomCall(session));
          }
        }
      }
      ack?.({ ok: true, calls });
    } catch (err: unknown) {
      ack?.({ ok: false, error: getErrMessage(err), calls: [] });
    }
  });

  socket.on(
    'webrtc:call-initiate',
    async ({ targetUserId, roomId, isVideo }: { targetUserId?: string; roomId?: string; isVideo?: boolean } = {}, ack?: AckFn) => {
      try {
        if (!socket.user) throw new Error('Unauthorized');
        if (!targetUserId && !roomId) throw new Error('targetUserId or roomId required');

        const callerId = socket.user.id;
        const callerName = socket.user.name || socket.user.username;
        const callerImage = socket.user.profileImage || socket.user.avatar || null;

        let effectiveTargetUserId = targetUserId || null;
        const roomDoc = roomId && mongoose.Types.ObjectId.isValid(roomId) ? await Room.findById(roomId).lean() : null;

        if (!effectiveTargetUserId && roomDoc?.isDM) {
          const partner = (roomDoc.members || []).find((m) => m.user.toString() !== callerId);
          if (partner) effectiveTargetUserId = partner.user.toString();
        }

        if (effectiveTargetUserId) {
          const blockError = await checkDirectBlockStatus(callerId, effectiveTargetUserId);
          if (blockError) return ack?.({ ok: false, error: blockError });

          const callId = uuidv4();
          io.to(`user:${effectiveTargetUserId}`).emit('webrtc:call-incoming', {
            callId,
            fromUserId: callerId,
            fromSocketId: socket.id,
            fromUsername: callerName,
            profileImage: callerImage,
            roomId: roomId || null,
            isVideo: !!isVideo,
            isGroup: false,
          });
          ack?.({ ok: true, callId, isGroup: false });
          return;
        }

        if (!roomId || !mongoose.Types.ObjectId.isValid(roomId)) {
          throw new Error('Invalid roomId');
        }
        if (!roomDoc) {
          throw new Error('Room not found');
        }

        const isBanned = (roomDoc.bannedUsers || []).some((b) => b.user.toString() === callerId);
        if (isBanned) return ack?.({ ok: false, error: 'You are banned from this room' });

        const isMember = (roomDoc.members || []).some((m) => m.user.toString() === callerId);
        if (roomDoc.type === 'private' && !isMember) {
          return ack?.({ ok: false, error: 'Not a member of this private room' });
        }

        const existingSession = activeRoomCalls.get(roomId);
        if (existingSession) {
          joinParticipantToSession(socket, io, existingSession, false, !isVideo);
          ack?.({ ok: true, joinedExisting: true, ...serializeRoomCall(existingSession), isGroup: true });
          return;
        }

        const memberIds = await resolveRoomMembersForCall(roomDoc, io, roomId);
        memberIds.delete(callerId);

        const callerUser = await User.findById(callerId).select('privacySettings.blockedUsers').lean();
        const callerBlocked = new Set<string>(
          (callerUser?.privacySettings?.blockedUsers || []).map((id) => id.toString())
        );

        if (memberIds.size > 0) {
          const memberDocs = await User.find({ _id: { $in: [...memberIds] } })
            .select('privacySettings.blockedUsers')
            .lean();
          for (const doc of memberDocs) {
            const mid = doc._id.toString();
            const blockedByMember = (doc.privacySettings?.blockedUsers || []).some(
              (id) => id.toString() === callerId
            );
            if (blockedByMember || callerBlocked.has(mid)) {
              memberIds.delete(mid);
            }
          }
        }

        const callId = uuidv4();
        const session: ActiveRoomCallSession = {
          callId,
          roomId,
          roomName: roomDoc.name || 'Group Channel',
          isVideo: !!isVideo,
          initiatorId: callerId,
          startedAt: Date.now(),
          participants: new Map([
            [
              callerId,
              {
                userId: callerId,
                username: socket.user.username,
                name: callerName,
                profileImage: callerImage || '',
                socketId: socket.id,
                isMuted: false,
                isVideoOff: !isVideo,
                joinedAt: Date.now(),
              },
            ],
          ]),
          notifiedUsers: new Set(memberIds),
        };

        activeRoomCalls.set(roomId, session);

        const incomingPayload = {
          callId,
          fromUserId: callerId,
          fromSocketId: socket.id,
          fromUsername: callerName,
          profileImage: callerImage,
          roomId,
          roomName: session.roomName,
          isVideo: !!isVideo,
          isGroup: true,
          participantCount: 1,
        };

        for (const memberId of memberIds) {
          io.to(`user:${memberId}`).emit('webrtc:call-incoming', incomingPayload);
        }

        broadcastRoomCallUpdate(io, session);

        ack?.({
          ok: true,
          callId,
          isGroup: true,
          roomName: session.roomName,
          notifiedCount: memberIds.size,
        });
      } catch (err: unknown) {
        ack?.({ ok: false, error: getErrMessage(err) });
      }
    }
  );

  socket.on(
    'webrtc:call-join',
    async ({ roomId, isMuted, isVideoOff }: { roomId?: string; isMuted?: boolean; isVideoOff?: boolean } = {}, ack?: AckFn) => {
      try {
        if (!socket.user) throw new Error('Unauthorized');
        if (!roomId) throw new Error('roomId required');
        const session = activeRoomCalls.get(roomId);
        if (!session) throw new Error('No active call in this room');

        if (mongoose.Types.ObjectId.isValid(roomId)) {
          const room = await Room.findById(roomId).lean();
          if (!room) throw new Error('Room not found');
          const isBanned = (room.bannedUsers || []).some((b) => b.user.toString() === socket.user!.id);
          if (isBanned) throw new Error('You are banned from this room');
          const isMember = (room.members || []).some((m) => m.user.toString() === socket.user!.id);
          if (room.type === 'private' && !isMember) {
            throw new Error('Not a member of this private room');
          }
        }

        joinParticipantToSession(socket, io, session, isMuted, isVideoOff);
        ack?.({ ok: true, ...serializeRoomCall(session), isGroup: true });
      } catch (err: unknown) {
        ack?.({ ok: false, error: getErrMessage(err) });
      }
    }
  );

  socket.on(
    'webrtc:call-accept',
    async (
      { toUserId, roomId, callId, isMuted, isVideoOff }: { toUserId?: string; roomId?: string; callId?: string; isMuted?: boolean; isVideoOff?: boolean } = {},
      ack?: AckFn
    ) => {
      try {
        if (!socket.user) throw new Error('Unauthorized');
        if (roomId && activeRoomCalls.has(roomId)) {
          const accessErr = await verifyRoomCallAccess(roomId, socket.user.id);
          if (accessErr) return ack?.({ ok: false, error: accessErr });
          const session = activeRoomCalls.get(roomId)!;
          if (session.participants.size === 0 || (callId && session.callId !== callId)) {
            throw new Error('Call has already ended');
          }
          joinParticipantToSession(socket, io, session, isMuted, isVideoOff);
          ack?.({ ok: true, isGroup: true, ...serializeRoomCall(session) });
          return;
        }

        let effectiveToUserId = toUserId;
        if (roomId && mongoose.Types.ObjectId.isValid(roomId)) {
          const accessErr = await verifyRoomCallAccess(roomId, socket.user.id);
          if (accessErr) return ack?.({ ok: false, error: accessErr });
          if (!effectiveToUserId) {
            const room = await Room.findById(roomId).lean();
            if (room?.isDM) {
              const partner = (room.members || []).find((m) => m.user.toString() !== socket.user!.id);
              if (partner) effectiveToUserId = partner.user.toString();
            }
          }
        }

        if (effectiveToUserId) {
          const blockError = await checkDirectBlockStatus(socket.user.id, effectiveToUserId);
          if (blockError) return ack?.({ ok: false, error: blockError });
        }

        const payload = {
          callId: callId || null,
          acceptedBy: socket.user.id,
          acceptedSocketId: socket.id,
          acceptedUsername: socket.user.name || socket.user.username,
          profileImage: socket.user.profileImage || null,
          roomId: roomId || null,
        };

        if (effectiveToUserId) {
          io.to(`user:${effectiveToUserId}`).emit('webrtc:call-accepted', payload);
        } else if (roomId) {
          socket.to(roomId).emit('webrtc:call-accepted', payload);
        }

        socket.to(`user:${socket.user.id}`).emit('webrtc:call-handled', {
          callId: callId || null,
          roomId: roomId || null,
          action: 'accepted',
        });

        ack?.({ ok: true, isGroup: false });
      } catch (err: unknown) {
        ack?.({ ok: false, error: getErrMessage(err) });
      }
    }
  );

  socket.on(
    'webrtc:call-reject',
    async ({ toUserId, roomId, callId, isGroup }: { toUserId?: string; roomId?: string; callId?: string; isGroup?: boolean } = {}, ack?: AckFn) => {
      try {
        if (!socket.user) throw new Error('Unauthorized');
        if (roomId) {
          const accessErr = await verifyRoomCallAccess(roomId, socket.user.id);
          if (accessErr) return ack?.({ ok: false, error: accessErr });
        }
        if (toUserId) {
          const blockError = await checkDirectBlockStatus(socket.user.id, toUserId);
          if (blockError) return ack?.({ ok: false, error: blockError });
        }

        socket.to(`user:${socket.user.id}`).emit('webrtc:call-handled', {
          callId: callId || null,
          roomId: roomId || null,
          action: 'rejected',
        });

        const session = roomId ? activeRoomCalls.get(roomId) : null;
        if (isGroup || session) {
          if (session && (session.notifiedUsers.has(socket.user.id) || session.participants.has(socket.user.id))) {
            io.to(`user:${session.initiatorId}`).emit('webrtc:participant-declined', {
              callId: session.callId,
              roomId,
              rejectedBy: socket.user.id,
              rejectedUsername: socket.user.name || socket.user.username,
            });
          }
          ack?.({ ok: true });
          return;
        }

        const payload = {
          callId: callId || null,
          rejectedBy: socket.user.id,
          roomId: roomId || null,
        };

        if (toUserId) {
          io.to(`user:${toUserId}`).emit('webrtc:call-rejected', payload);
        } else if (roomId) {
          socket.to(roomId).emit('webrtc:call-rejected', payload);
        }

        ack?.({ ok: true });
      } catch (err: unknown) {
        ack?.({ ok: false, error: getErrMessage(err) });
      }
    }
  );

  socket.on('webrtc:offer', (data: RelayPayload, ack?: AckFn) =>
    relaySignalingMessage(socket, io, 'webrtc:offer', 'offer', data, ack)
  );

  socket.on('webrtc:answer', (data: RelayPayload, ack?: AckFn) =>
    relaySignalingMessage(socket, io, 'webrtc:answer', 'answer', data, ack)
  );

  socket.on('webrtc:ice-candidate', (data: RelayPayload, ack?: AckFn) =>
    relaySignalingMessage(socket, io, 'webrtc:ice-candidate', 'candidate', data, ack)
  );

  socket.on(
    'webrtc:media-state',
    ({ toUserId, roomId, isMuted, isVideoOff }: { toUserId?: string; roomId?: string; isMuted?: boolean; isVideoOff?: boolean } = {}) => {
      if (!socket.user) return;
      const payload = {
        userId: socket.user.id,
        roomId: roomId || null,
        isMuted: !!isMuted,
        isVideoOff: !!isVideoOff,
      };

      if (roomId && activeRoomCalls.has(roomId)) {
        const session = activeRoomCalls.get(roomId)!;
        const self = session.participants.get(socket.user.id);
        if (!self) return;
        self.isMuted = !!isMuted;
        self.isVideoOff = !!isVideoOff;
        for (const peer of session.participants.values()) {
          if (peer.userId !== socket.user.id) {
            io.to(peer.socketId).emit('webrtc:media-state', payload);
          }
        }
        return;
      }

      if (toUserId && mongoose.Types.ObjectId.isValid(toUserId)) {
        io.to(`user:${toUserId}`).emit('webrtc:media-state', payload);
      }
    }
  );

  socket.on(
    'webrtc:call-end',
    async (data: { toUserId?: string; roomId?: string; callId?: string } | undefined, ack?: AckFn) => {
      try {
        if (!data || !socket.user) {
          ack?.({ ok: false, error: 'No data provided' });
          return;
        }
        const { toUserId, roomId, callId } = data;

        if (roomId && activeRoomCalls.has(roomId)) {
          removeParticipantFromRoomCall(socket, io, roomId);
          ack?.({ ok: true });
          return;
        }

        if (roomId) {
          const accessErr = await verifyRoomCallAccess(roomId, socket.user.id);
          if (accessErr) return ack?.({ ok: false, error: accessErr });
        }

        const payload = {
          callId: callId || null,
          endedBy: socket.user.id,
          roomId: roomId || null,
        };
        if (toUserId && mongoose.Types.ObjectId.isValid(toUserId)) {
          io.to(`user:${toUserId}`).emit('webrtc:call-ended', payload);
        } else if (roomId) {
          socket.to(roomId).emit('webrtc:call-ended', payload);
        }
        ack?.({ ok: true });
      } catch (err: unknown) {
        const msg = getErrMessage(err, 'Call end relay failed');
        console.warn('[webrtc:call-end] signal error:', msg);
        ack?.({ ok: false, error: msg });
      }
    }
  );
}
