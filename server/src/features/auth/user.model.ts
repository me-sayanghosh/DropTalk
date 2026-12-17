import mongoose from 'mongoose';

const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, trim: true, minlength: 3, maxlength: 24 },
    name: { type: String, trim: true, default: '' },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    profileImage: { type: String, default: '' },
    googleId: { type: String, default: null, sparse: true },
    needsUsername: { type: Boolean, default: false },
    passwordHash: { type: String, required: false },
    refreshTokens: [
      {
        token: { type: String, required: true },
        family: { type: String, default: null },
        createdAt: { type: Date, default: Date.now },
        expiresAt: { type: Date, required: true },
      },
    ],
    revokedTokens: [
      {
        token: { type: String, required: true },
        revokedAt: { type: Date, default: Date.now },
        family: { type: String, default: null },
      },
    ],
    notificationSettings: {
      groupNotifications: { type: Boolean, default: true },
      directNotifications: { type: Boolean, default: true },
      backgroundSync: { type: Boolean, default: true },
    },
    privacySettings: {
      showOnlineStatus: { type: Boolean, default: true },
      showProfilePicture: { type: Boolean, default: true },
      readReceipts: { type: Boolean, default: true },
      lastSeen: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
      online: { type: String, enum: ['everyone', 'same_as_last_seen'], default: 'everyone' },
      profilePhoto: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
      about: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
      disappearingTimer: { type: String, enum: ['off', '24h', '7d', '90d'], default: 'off' },
      blockedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    },
    customStatus: {
      emoji: { type: String, default: '' },
      text: { type: String, default: '' },
    },
    // Public half of the E2EE key pair, published so members can compare safety numbers.
    publicKeyJwk: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
    publicKeyUpdatedAt: { type: Date, default: null, select: false },
    // Passphrase-encrypted E2EE key pair, opaque to the server. Never selected by default.
    keyBackup: {
      type: new mongoose.Schema(
        {
          version: { type: Number, required: true },
          salt: { type: String, required: true },
          iterations: { type: Number, required: true },
          data: { type: String, required: true },
          fingerprint: { type: String, required: true },
          createdAt: { type: Date, default: Date.now },
        },
        { _id: false },
      ),
      select: false,
      default: undefined,
    },
  },
  { timestamps: true }
);

userSchema.methods.toClient = function () {
  return {
    id: this._id.toString(),
    username: this.username,
    name: this.name || '',
    email: this.email,
    profileImage: this.profileImage || '',
    needsUsername: !!this.needsUsername,
    googleId: this.googleId || null,
    notificationSettings: this.notificationSettings || {
      groupNotifications: true,
      directNotifications: true,
      backgroundSync: true,
    },
    privacySettings: {
      showOnlineStatus: this.privacySettings?.showOnlineStatus ?? true,
      showProfilePicture: this.privacySettings?.showProfilePicture ?? true,
      readReceipts: this.privacySettings?.readReceipts ?? true,
      lastSeen: this.privacySettings?.lastSeen || 'everyone',
      online: this.privacySettings?.online || 'everyone',
      profilePhoto: this.privacySettings?.profilePhoto || 'everyone',
      about: this.privacySettings?.about || 'everyone',
      disappearingTimer: this.privacySettings?.disappearingTimer || 'off',
      blockedUsers: (this.privacySettings?.blockedUsers || []).map((u: unknown) => {
        if (u && typeof u === 'object' && '_id' in u) {
          return String((u as { _id: unknown })._id);
        }
        return String(u);
      }),
    },
    customStatus: this.customStatus || { emoji: '', text: '' },
    createdAt: this.createdAt,
  };
};

export const User = mongoose.model('User', userSchema);
