import mongoose from 'mongoose';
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

const activeRoomCalls = new Map<string, ActiveRoomCallSession>();

export function getActiveRoomCall(roomId?: string | null): ActiveRoomCallSession | null {
  if (!roomId) return null;
  return activeRoomCalls.get(roomId.toString()) || null;
}

export function clearActiveRoomCalls(): void {
  activeRoomCalls.clear();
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

async function resolveRoomMembersForCall(room: any, io: any, roomId: string): Promise<Set<string>> {
  const memberIds = new Set<string>();
  const bannedIds = new Set<string>(
    (room.bannedUsers || []).map((b: any) => b.user.toString())
  );

  for (const m of room.members || []) {
    const id = m.user.toString();
    if (!bannedIds.has(id)) {
      memberIds.add(id);
    }
  }

  // Also include sockets currently viewing the room (e.g., public channels)
  try {
    const socketsInRoom = await io.in(roomId).fetchSockets();
    for (const s of socketsInRoom) {
      if (s.user?.id && !bannedIds.has(s.user.id)) {
        memberIds.add(s.user.id);
      }
    }
  } catch {
    // ignore fetchSockets errors
  }

  return memberIds;
}

function broadcastRoomCallUpdate(io: any, session: ActiveRoomCallSession) {
  const payload = serializeRoomCall(session);
  for (const userId of session.notifiedUsers) {
    io.to(`user:${userId}`).emit('webrtc:room-call-active', payload);
  }
  for (const p of session.participants.values()) {
    io.to(`user:${p.userId}`).emit('webrtc:room-call-active', payload);
  }
  io.to(session.roomId).emit('webrtc:room-call-active', payload);
}

function broadcastRoomCallEnded(io: any, session: ActiveRoomCallSession) {
  const payload = { callId: session.callId, roomId: session.roomId };
  for (const userId of session.notifiedUsers) {
    io.to(`user:${userId}`).emit('webrtc:room-call-ended', payload);
  }
  for (const p of session.participants.values()) {
    io.to(`user:${p.userId}`).emit('webrtc:room-call-ended', payload);
  }
  io.to(session.roomId).emit('webrtc:room-call-ended', payload);
}

function removeParticipantFromRoomCall(socket: any, io: any, roomId: string): boolean {
  const session = activeRoomCalls.get(roomId);
  if (!session) return false;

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
  socket: any,
  io: any,
  session: ActiveRoomCallSession,
  isMuted = false,
  isVideoOff = false
) {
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

  // Send existing active participants to the joiner so joiner initiates offers
  socket.emit('webrtc:call-participants', {
    callId: session.callId,
    roomId: session.roomId,
    roomName: session.roomName,
    isVideo: session.isVideo,
    participants: existingPeers,
  });

  // Notify existing active participants about the new joiner
  for (const peer of session.participants.values()) {
    if (peer.userId !== userId) {
      io.to(peer.socketId).emit('webrtc:participant-joined', {
        callId: session.callId,
        roomId: session.roomId,
        participant: serializeParticipant(selfParticipant),
      });
    }
  }

  // Dismiss incoming ring banner on the user's other open tabs/devices
  socket.to(`user:${userId}`).emit('webrtc:call-handled', {
    callId: session.callId,
    roomId: session.roomId,
    action: 'accepted',
  });

  broadcastRoomCallUpdate(io, session);
}

/**
 * Clean up any active group call participation when a socket disconnects.
 */
export function cleanupWebRTCOnDisconnect(socket: any, io: any): void {
  if (!socket?.user?.id) return;
  for (const [roomId, session] of activeRoomCalls.entries()) {
    const participant = session.participants.get(socket.user.id);
    if (participant && participant.socketId === socket.id) {
      removeParticipantFromRoomCall(socket, io, roomId);
    }
  }
}

/**
 * WebRTC Signaling Socket Handlers
 */
export function registerWebRTCHandlers(socket: any, io: any) {
  // Query active calls for all rooms the user belongs to (useful on connect/reconnect)
  socket.on('webrtc:active-calls', async (_payload: any, ack?: any) => {
    try {
      const calls: any[] = [];
      for (const session of activeRoomCalls.values()) {
        if (session.notifiedUsers.has(socket.user.id) || session.participants.has(socket.user.id)) {
          calls.push(serializeRoomCall(session));
        }
      }
      ack?.({ ok: true, calls });
    } catch (err: any) {
      ack?.({ ok: false, error: err.message, calls: [] });
    }
  });

  // Initiate a call to a target user or room
  socket.on('webrtc:call-initiate', async ({ targetUserId, roomId, isVideo }: any = {}, ack?: any) => {
    try {
      if (!targetUserId && !roomId) throw new Error('targetUserId or roomId required');

      const callerId = socket.user.id;
      const callerName = socket.user.name || socket.user.username;
      const callerImage = socket.user.profileImage || socket.user.avatar || null;

      let effectiveTargetUserId = targetUserId || null;
      let roomDoc: any = null;

      if (roomId && mongoose.Types.ObjectId.isValid(roomId)) {
        roomDoc = await Room.findById(roomId).lean();
        if (!effectiveTargetUserId && roomDoc?.isDM) {
          const partner = (roomDoc.members || []).find((m: any) => m.user.toString() !== callerId);
          if (partner) {
            effectiveTargetUserId = partner.user.toString();
          }
        }
      }

      // 1-on-1 / DM Direct Call
      if (effectiveTargetUserId) {
        const [targetUser, callerUser]: any[] = await Promise.all([
          User.findById(effectiveTargetUserId).lean(),
          User.findById(callerId).lean(),
        ]);

        if (
          targetUser &&
          (targetUser.privacySettings?.blockedUsers || []).some(
            (id: any) => id.toString() === callerId
          )
        ) {
          return ack?.({ ok: false, error: 'User is unavailable' });
        }

        if (
          callerUser &&
          (callerUser.privacySettings?.blockedUsers || []).some(
            (id: any) => id.toString() === effectiveTargetUserId
          )
        ) {
          return ack?.({ ok: false, error: 'You have blocked this user' });
        }

        const callId = uuidv4();
        const payload = {
          callId,
          fromUserId: callerId,
          fromSocketId: socket.id,
          fromUsername: callerName,
          profileImage: callerImage,
          roomId: roomId || null,
          isVideo: !!isVideo,
          isGroup: false,
        };

        io.to(`user:${effectiveTargetUserId}`).emit('webrtc:call-incoming', payload);
        ack?.({ ok: true, callId, isGroup: false });
        return;
      }

      // Group Channel Call
      if (!roomId || !mongoose.Types.ObjectId.isValid(roomId)) {
        throw new Error('Invalid roomId');
      }
      if (!roomDoc) {
        throw new Error('Room not found');
      }

      const isBanned = (roomDoc.bannedUsers || []).some((b: any) => b.user.toString() === callerId);
      if (isBanned) {
        return ack?.({ ok: false, error: 'You are banned from this room' });
      }

      const isMember = (roomDoc.members || []).some((m: any) => m.user.toString() === callerId);
      if (roomDoc.type === 'private' && !isMember) {
        return ack?.({ ok: false, error: 'Not a member of this private room' });
      }

      // If a call is already active in this room, join the caller into it cleanly
      const existingSession = activeRoomCalls.get(roomId);
      if (existingSession) {
        joinParticipantToSession(socket, io, existingSession, false, !isVideo);
        ack?.({
          ok: true,
          joinedExisting: true,
          ...serializeRoomCall(existingSession),
          isGroup: true,
        });
        return;
      }

      const memberIds = await resolveRoomMembersForCall(roomDoc, io, roomId);
      memberIds.delete(callerId);

      // Filter out users who have blocked caller (or whom caller has blocked)
      const callerUser: any = await User.findById(callerId).select('privacySettings.blockedUsers').lean();
      const callerBlocked = new Set<string>(
        (callerUser?.privacySettings?.blockedUsers || []).map((id: any) => id.toString())
      );

      if (memberIds.size > 0) {
        const memberDocs: any[] = await User.find({ _id: { $in: [...memberIds] } })
          .select('privacySettings.blockedUsers')
          .lean();
        for (const doc of memberDocs) {
          const mid = doc._id.toString();
          const blockedByMember = (doc.privacySettings?.blockedUsers || []).some(
            (id: any) => id.toString() === callerId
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

      // Deliver incoming call to EVERY room member via their personal user room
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
    } catch (err: any) {
      ack?.({ ok: false, error: err.message });
    }
  });

  // Join an already-active room call (e.g. from the ongoing call banner)
  socket.on('webrtc:call-join', async ({ roomId, isMuted, isVideoOff }: any = {}, ack?: any) => {
    try {
      if (!roomId) throw new Error('roomId required');
      const session = activeRoomCalls.get(roomId);
      if (!session) throw new Error('No active call in this room');

      if (mongoose.Types.ObjectId.isValid(roomId)) {
        const room = await Room.findById(roomId).lean();
        if (!room) throw new Error('Room not found');
        const isBanned = (room.bannedUsers || []).some((b: any) => b.user.toString() === socket.user.id);
        if (isBanned) throw new Error('You are banned from this room');
        const isMember = (room.members || []).some((m: any) => m.user.toString() === socket.user.id);
        if (room.type === 'private' && !isMember) {
          throw new Error('Not a member of this private room');
        }
      }

      joinParticipantToSession(socket, io, session, isMuted, isVideoOff);
      ack?.({ ok: true, ...serializeRoomCall(session), isGroup: true });
    } catch (err: any) {
      ack?.({ ok: false, error: err.message });
    }
  });

  // Accept incoming call
  socket.on('webrtc:call-accept', async ({ toUserId, roomId, callId, isMuted, isVideoOff }: any = {}, ack?: any) => {
    try {
      // Group room call accept
      if (roomId && activeRoomCalls.has(roomId)) {
        const session = activeRoomCalls.get(roomId)!;
        if (callId && session.callId !== callId) {
          throw new Error('Call has already ended');
        }
        joinParticipantToSession(socket, io, session, isMuted, isVideoOff);
        ack?.({ ok: true, isGroup: true, ...serializeRoomCall(session) });
        return;
      }

      // 1-on-1 / DM call accept
      let effectiveToUserId = toUserId;
      if (!effectiveToUserId && roomId && mongoose.Types.ObjectId.isValid(roomId)) {
        const room = await Room.findById(roomId).lean();
        if (room?.isDM) {
          const partner = (room.members || []).find((m: any) => m.user.toString() !== socket.user.id);
          if (partner) {
            effectiveToUserId = partner.user.toString();
          }
        }
      }

      if (effectiveToUserId) {
        const [toUser, currentUser]: any[] = await Promise.all([
          User.findById(effectiveToUserId).lean(),
          User.findById(socket.user.id).lean(),
        ]);
        if (
          toUser &&
          (toUser.privacySettings?.blockedUsers || []).some(
            (id: any) => id.toString() === socket.user.id
          )
        ) {
          return ack?.({ ok: false, error: 'User is unavailable' });
        }
        if (
          currentUser &&
          (currentUser.privacySettings?.blockedUsers || []).some(
            (id: any) => id.toString() === effectiveToUserId
          )
        ) {
          return ack?.({ ok: false, error: 'You have blocked this user' });
        }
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
    } catch (err: any) {
      ack?.({ ok: false, error: err.message });
    }
  });

  // Reject incoming call
  socket.on('webrtc:call-reject', ({ toUserId, roomId, callId, isGroup }: any = {}, ack?: any) => {
    try {
      // Dismiss incoming banner on sibling tabs of the rejecting user
      socket.to(`user:${socket.user.id}`).emit('webrtc:call-handled', {
        callId: callId || null,
        roomId: roomId || null,
        action: 'rejected',
      });

      const session = roomId ? activeRoomCalls.get(roomId) : null;
      if (isGroup || session) {
        // In a group call, one person declining must NOT end the call for everyone else
        if (session) {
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
    } catch (err: any) {
      ack?.({ ok: false, error: err.message });
    }
  });

  // Relay WebRTC Offer (SDP)
  socket.on('webrtc:offer', (data: any, ack?: any) => {
    try {
      if (!data || typeof data !== 'object') {
        ack?.({ ok: false, error: 'Invalid payload' });
        return;
      }
      const { toUserId, toSocketId, roomId, callId, offer } = data;
      if (!offer || typeof offer !== 'object') {
        ack?.({ ok: false, error: 'Valid SDP offer object is required' });
        return;
      }
      if (!toUserId && !roomId) {
        ack?.({ ok: false, error: 'toUserId or roomId is required' });
        return;
      }
      const payload = {
        callId: callId || null,
        fromUserId: socket.user?.id,
        fromSocketId: socket.id,
        fromUsername: socket.user?.name || socket.user?.username,
        profileImage: socket.user?.profileImage || '',
        offer,
        roomId: roomId || null,
      };
      if (toSocketId) {
        io.to(toSocketId).emit('webrtc:offer', payload);
      } else if (toUserId) {
        io.to(`user:${toUserId}`).emit('webrtc:offer', payload);
      } else if (roomId) {
        socket.to(roomId).emit('webrtc:offer', payload);
      }
      ack?.({ ok: true });
    } catch (err: any) {
      console.warn('[webrtc:offer] signal error:', err?.message || err);
      ack?.({ ok: false, error: err?.message || 'Offer relay failed' });
    }
  });

  // Relay WebRTC Answer (SDP)
  socket.on('webrtc:answer', (data: any, ack?: any) => {
    try {
      if (!data || typeof data !== 'object') {
        ack?.({ ok: false, error: 'Invalid payload' });
        return;
      }
      const { toUserId, toSocketId, roomId, callId, answer } = data;
      if (!answer || typeof answer !== 'object') {
        ack?.({ ok: false, error: 'Valid SDP answer object is required' });
        return;
      }
      if (!toUserId && !roomId) {
        ack?.({ ok: false, error: 'toUserId or roomId is required' });
        return;
      }
      const payload = {
        callId: callId || null,
        fromUserId: socket.user?.id,
        fromSocketId: socket.id,
        answer,
        roomId: roomId || null,
      };
      if (toSocketId) {
        io.to(toSocketId).emit('webrtc:answer', payload);
      } else if (toUserId) {
        io.to(`user:${toUserId}`).emit('webrtc:answer', payload);
      } else if (roomId) {
        socket.to(roomId).emit('webrtc:answer', payload);
      }
      ack?.({ ok: true });
    } catch (err: any) {
      console.warn('[webrtc:answer] signal error:', err?.message || err);
      ack?.({ ok: false, error: err?.message || 'Answer relay failed' });
    }
  });

  // Relay ICE Candidate
  socket.on('webrtc:ice-candidate', (data: any, ack?: any) => {
    try {
      if (!data || typeof data !== 'object') {
        ack?.({ ok: false, error: 'Invalid payload' });
        return;
      }
      const { toUserId, toSocketId, roomId, callId, candidate } = data;
      if (!candidate || typeof candidate !== 'object') {
        ack?.({ ok: false, error: 'Valid candidate object is required' });
        return;
      }
      if (!toUserId && !roomId) {
        ack?.({ ok: false, error: 'toUserId or roomId is required' });
        return;
      }
      const payload = {
        callId: callId || null,
        fromUserId: socket.user?.id,
        fromSocketId: socket.id,
        candidate,
        roomId: roomId || null,
      };
      if (toSocketId) {
        io.to(toSocketId).emit('webrtc:ice-candidate', payload);
      } else if (toUserId) {
        io.to(`user:${toUserId}`).emit('webrtc:ice-candidate', payload);
      } else if (roomId) {
        socket.to(roomId).emit('webrtc:ice-candidate', payload);
      }
      ack?.({ ok: true });
    } catch (err: any) {
      console.warn('[webrtc:ice-candidate] signal error:', err?.message || err);
      ack?.({ ok: false, error: err?.message || 'ICE candidate relay failed' });
    }
  });

  // Relay mute / camera state updates in a call
  socket.on('webrtc:media-state', ({ toUserId, roomId, isMuted, isVideoOff }: any = {}) => {
    const payload = {
      userId: socket.user.id,
      roomId: roomId || null,
      isMuted: !!isMuted,
      isVideoOff: !!isVideoOff,
    };

    if (roomId && activeRoomCalls.has(roomId)) {
      const session = activeRoomCalls.get(roomId)!;
      const self = session.participants.get(socket.user.id);
      if (self) {
        self.isMuted = !!isMuted;
        self.isVideoOff = !!isVideoOff;
      }
      for (const peer of session.participants.values()) {
        if (peer.userId !== socket.user.id) {
          io.to(peer.socketId).emit('webrtc:media-state', payload);
        }
      }
      return;
    }

    if (toUserId) {
      io.to(`user:${toUserId}`).emit('webrtc:media-state', payload);
    }
  });

  // Leave / End Call
  socket.on('webrtc:call-end', (data: any, ack?: any) => {
    try {
      if (!data) {
        ack?.({ ok: false, error: 'No data provided' });
        return;
      }
      const { toUserId, roomId, callId } = data;

      if (roomId && activeRoomCalls.has(roomId)) {
        removeParticipantFromRoomCall(socket, io, roomId);
        ack?.({ ok: true });
        return;
      }

      const payload = {
        callId: callId || null,
        endedBy: socket.user.id,
        roomId: roomId || null,
      };
      if (toUserId) {
        io.to(`user:${toUserId}`).emit('webrtc:call-ended', payload);
      } else if (roomId) {
        socket.to(roomId).emit('webrtc:call-ended', payload);
      }
      ack?.({ ok: true });
    } catch (err: any) {
      console.warn('[webrtc:call-end] signal error:', err?.message || err);
      ack?.({ ok: false, error: err?.message || 'Call end relay failed' });
    }
  });
}
