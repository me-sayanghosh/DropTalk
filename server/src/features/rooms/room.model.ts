import mongoose from 'mongoose';
import { resolvePermissions } from './permissions';

const roomSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true, trim: true, minlength: 1, maxlength: 100 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['public', 'private', 'ephemeral'], default: 'public' },
    isDM: { type: Boolean, default: false },
    dmStatus: { type: String, enum: ['pending', 'accepted'], default: 'pending' },
    dmInitiator: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // True for DMs created with a room key; older DMs hold plaintext.
    dmEncrypted: { type: Boolean, default: false },
    // When an older conversation was upgraded: messages before it are plaintext history.
    dmEncryptedAt: { type: Date, default: null },
    members: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        role: { type: String, enum: ['owner', 'moderator', 'member'], default: 'member' },
        joinedAt: { type: Date, default: Date.now },
        muted: { type: Boolean, default: false },
      },
    ],
    encryptedKeys: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        key: { type: String, required: true },
        keyId: { type: String, default: null },
        epoch: { type: Number, default: 1 },
      },
    ],
    keyEpoch: { type: Number, default: 1 },
    pendingRequests: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        requestedAt: { type: Date, default: Date.now },
      },
    ],
    bannedUsers: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        bannedAt: { type: Date, default: Date.now },
        bannedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      },
    ],
    pinnedMessages: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Message' }],
    topic: { type: String, default: '', maxlength: 2048 },
    category: { type: String, default: 'General', maxlength: 50 },
    slowMode: { type: Number, default: 0 },
    expiresAt: { type: Date, default: null },
    disappearingTimer: { type: String, enum: ['off', '24h', '7d', '90d'], default: 'off' },
    groupIcon: { type: String, default: '' },
    groupDescription: { type: String, default: '', maxlength: 2048 },
    onlyAdminsCanMessage: { type: Boolean, default: false },
    // What non-admin members may do; unset values fall back to resolvePermissions' defaults.
    permissions: {
      pinMessages: { type: String, enum: ['everyone', 'admins'] },
      sendMedia: { type: String, enum: ['everyone', 'admins'] },
      editInfo: { type: String, enum: ['everyone', 'admins'] },
      shareInvite: { type: String, enum: ['everyone', 'admins'] },
    },
    inviteCode: { type: String },
    inviteExpiresAt: { type: Date, default: null },
    inviteMaxUses: { type: Number, default: null },
    inviteUses: { type: Number, default: 0 },
    // undefined = default (approval required for private rooms)
    inviteRequiresApproval: { type: Boolean, default: undefined },
  },
  { timestamps: true }
);

roomSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
roomSchema.index(
  { inviteCode: 1 },
  { unique: true, sparse: true, partialFilterExpression: { inviteCode: { $type: 'string' } } }
);

roomSchema.methods.toClient = function () {
  return {
    ...this.toSummary(),
    members: this.members.map((m) => ({
      user: m.user.toString(),
      role: m.role,
      joinedAt: m.joinedAt,
      muted: m.muted,
    })),
    pendingRequests: this.pendingRequests.map((r) => ({
      user: r.user.toString(),
      requestedAt: r.requestedAt,
    })),
    bannedUsers: (this.bannedUsers || []).map((b) => ({
      user: b.user.toString(),
      bannedAt: b.bannedAt,
      bannedBy: b.bannedBy ? b.bannedBy.toString() : null,
    })),
  };
};

roomSchema.methods.toSummary = function () {
  return {
    id: this._id.toString(),
    name: this.name,
    createdBy: this.createdBy.toString(),
    type: this.type,
    isDM: !!this.isDM,
    dmStatus: this.dmStatus || 'accepted',
    dmInitiator: this.dmInitiator ? this.dmInitiator.toString() : null,
    dmEncrypted: !!this.dmEncrypted,
    dmEncryptedAt: this.dmEncryptedAt || null,
    topic: this.topic || '',
    category: this.category || 'General',
    slowMode: this.slowMode || 0,
    pinnedMessages: (this.pinnedMessages || []).map((p) => p.toString()),
    expiresAt: this.expiresAt,
    disappearingTimer: this.disappearingTimer || 'off',
    groupIcon: this.groupIcon || '',
    groupDescription: this.groupDescription || '',
    onlyAdminsCanMessage: !!this.onlyAdminsCanMessage,
    permissions: resolvePermissions(this),
    keyEpoch: this.keyEpoch || 1,
  };
};

export const Room = mongoose.model('Room', roomSchema);
