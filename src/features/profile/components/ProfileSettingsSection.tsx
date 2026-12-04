'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { User } from '../../../types';
import { api } from '../../../shared/utils/api';
import { useToast } from '../../../shared/context/ToastContext';
import { extractApiError } from '../utils/settingsHelpers';

interface ProfileSettingsSectionProps {
  user: User | null;
  onUserUpdated: (user: User) => void;
}

interface ProfileUpdatePayload {
  name?: string;
  username?: string;
  profileImage?: string;
}

export const ProfileSettingsSection: React.FC<ProfileSettingsSectionProps> = ({
  user,
  onUserUpdated,
}) => {
  const { showToast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const usernameInputRef = useRef<HTMLInputElement>(null);
  const checkTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [name, setName] = useState(user?.name || '');
  const [username, setUsername] = useState(user?.username || '');
  const [imagePreview, setImagePreview] = useState(user?.profileImage || '');

  const [isEditingName, setIsEditingName] = useState(false);
  const [isEditingUsername, setIsEditingUsername] = useState(false);
  const [savingField, setSavingField] = useState<'name' | 'username' | null>(null);

  const [usernameStatus, setUsernameStatus] = useState<'idle' | 'checking' | 'available' | 'taken'>('idle');
  const [usernameMsg, setUsernameMsg] = useState('');
  const [profileErr, setProfileErr] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);

  useEffect(() => {
    if (user) {
      setName(user.name || '');
      setUsername(user.username || '');
      setImagePreview(user.profileImage || '');
    }
  }, [user]);

  const checkUsername = useCallback(
    async (value: string) => {
      if (value === user?.username || value.length < 3) {
        setUsernameStatus('idle');
        setUsernameMsg('');
        return;
      }
      setUsernameStatus('checking');
      try {
        const { data } = await api.get(`/auth/check-username/${encodeURIComponent(value)}`);
        if (data.available) {
          setUsernameStatus('available');
          setUsernameMsg('Username is available');
        } else {
          setUsernameStatus('taken');
          setUsernameMsg('Username already taken, try another one');
        }
      } catch {
        setUsernameStatus('idle');
        setUsernameMsg('');
      }
    },
    [user?.username]
  );

  useEffect(() => {
    if (checkTimeoutRef.current) clearTimeout(checkTimeoutRef.current);
    if (username.trim() && username !== user?.username) {
      checkTimeoutRef.current = setTimeout(() => checkUsername(username.trim()), 400);
    } else {
      setUsernameStatus('idle');
      setUsernameMsg('');
    }
    return () => {
      if (checkTimeoutRef.current) clearTimeout(checkTimeoutRef.current);
    };
  }, [username, user?.username, checkUsername]);

  async function saveProfileData(
    body: ProfileUpdatePayload,
    successMsg: string,
    resetEditFn?: () => void
  ) {
    setProfileErr('');
    setProfileBusy(true);
    try {
      const { data } = await api.put('/auth/profile', body);
      onUserUpdated(data.user);
      showToast(successMsg, 'success');
      resetEditFn?.();
    } catch (err: unknown) {
      const msg = extractApiError(err, 'Failed to update profile');
      setProfileErr(msg);
      showToast(msg, 'error');
    } finally {
      setProfileBusy(false);
      setSavingField(null);
    }
  }

  function handleImageChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setProfileErr('Image must be under 2 MB');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      setImagePreview(result);
      saveProfileData({ profileImage: result }, 'Profile picture updated!');
    };
    reader.readAsDataURL(file);
  }

  function removeImage() {
    setImagePreview('');
    if (fileInputRef.current) fileInputRef.current.value = '';
    saveProfileData({ profileImage: '' }, 'Profile picture removed!');
  }

  async function handleSaveName() {
    if (!name.trim()) {
      setProfileErr('Display name cannot be empty');
      return;
    }
    setSavingField('name');
    await saveProfileData({ name: name.trim() }, 'Display name updated!', () =>
      setIsEditingName(false)
    );
  }

  async function handleSaveUsername() {
    const trimmed = username.trim();
    if (!trimmed) {
      setProfileErr('Username cannot be empty');
      return;
    }
    if (usernameStatus === 'taken') {
      setProfileErr('Please choose an available username');
      return;
    }
    setSavingField('username');
    await saveProfileData({ username: trimmed }, 'Username handle updated!', () =>
      setIsEditingUsername(false)
    );
  }

  const avatarInitial = (username || user?.username || 'U')[0].toUpperCase();

  return (
    <div className="profile-enhanced-wrapper">
      <div className="profile-hero-card">
        <div className="profile-banner-bg" />
        <div className="profile-hero-content">
          <div
            className="profile-avatar-large"
            onClick={() => fileInputRef.current?.click()}
            title="Click to change profile picture"
          >
            {imagePreview ? <img src={imagePreview} alt="Profile" /> : <span>{avatarInitial}</span>}
            <div className="avatar-overlay">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
            </div>
            <span className="avatar-online-dot" />
          </div>

          <div className="profile-hero-info">
            <div className="profile-hero-names">
              <h2>{name || user?.username || 'User Name'}</h2>
              <span className="profile-handle">@{username || 'username'}</span>
            </div>
          </div>

          <div className="profile-hero-actions">
            <button type="button" className="button-secondary-pill" onClick={() => fileInputRef.current?.click()}>
              Change Picture
            </button>
            {imagePreview && (
              <button type="button" onClick={removeImage} className="button-danger-pill">
                Remove
              </button>
            )}
          </div>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handleImageChange}
        style={{ display: 'none' }}
      />

      <div className="settings-form">
        {profileErr && <div className="settings-alert error">{profileErr}</div>}

        <div className="profile-card">
          <h3 className="profile-card-title">Public Identity</h3>
          <p className="profile-card-desc">How your profile appears to teammates across DropTalk channels.</p>

          <div className="settings-field">
            <label>DISPLAY NAME</label>
            <div className={`field-input-action-wrapper ${!isEditingName ? 'disabled' : ''}`}>
              <input
                ref={nameInputRef}
                type="text"
                value={name}
                disabled={!isEditingName}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Sayan Ghosh"
                maxLength={50}
              />
              <button
                type="button"
                className={`field-edit-icon-btn ${isEditingName ? 'active' : ''}`}
                onClick={() => {
                  if (isEditingName) {
                    setName(user?.name || '');
                    setIsEditingName(false);
                  } else {
                    setIsEditingName(true);
                    setTimeout(() => nameInputRef.current?.focus(), 50);
                  }
                }}
                title={isEditingName ? 'Cancel Editing' : 'Edit Display Name'}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                </svg>
              </button>
            </div>
            <span className="field-hint">Your full name or display alias.</span>

            {isEditingName && name.trim() !== (user?.name || '') && (
              <div className="field-inline-save-row">
                <button
                  type="button"
                  className="button-primary-pill field-inline-save-btn"
                  disabled={profileBusy || !name.trim()}
                  onClick={handleSaveName}
                >
                  {savingField === 'name' ? 'Saving...' : 'Save'}
                </button>
                <button
                  type="button"
                  className="button-secondary-pill field-inline-cancel-btn"
                  onClick={() => {
                    setName(user?.name || '');
                    setIsEditingName(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            )}
          </div>

          <div className="settings-field">
            <label>USERNAME HANDLE</label>
            <div className={`input-prefix-wrapper ${!isEditingUsername ? 'disabled' : ''}`}>
              <span className="prefix">@</span>
              <input
                ref={usernameInputRef}
                type="text"
                value={username}
                disabled={!isEditingUsername}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="username"
                minLength={3}
                maxLength={24}
                pattern="[a-zA-Z0-9_\-]+"
                required
              />
              {usernameStatus === 'checking' && <span className="status-badge">checking...</span>}
              {usernameStatus === 'available' && <span className="status-badge available">✓</span>}
              {usernameStatus === 'taken' && <span className="status-badge taken">&times;</span>}
              <button
                type="button"
                className={`field-edit-icon-btn ${isEditingUsername ? 'active' : ''}`}
                onClick={() => {
                  if (isEditingUsername) {
                    setUsername(user?.username || '');
                    setIsEditingUsername(false);
                    setUsernameStatus('idle');
                    setUsernameMsg('');
                  } else {
                    setIsEditingUsername(true);
                    setTimeout(() => usernameInputRef.current?.focus(), 50);
                  }
                }}
                title={isEditingUsername ? 'Cancel Editing' : 'Edit Username Handle'}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                </svg>
              </button>
            </div>
            {usernameMsg && (
              <span className={`status-msg ${usernameStatus === 'available' ? 'available' : 'taken'}`}>
                {usernameMsg}
              </span>
            )}

            {isEditingUsername && username.trim() !== (user?.username || '') && (
              <div className="field-inline-save-row">
                <button
                  type="button"
                  className="button-primary-pill field-inline-save-btn"
                  disabled={profileBusy || usernameStatus === 'taken' || !username.trim()}
                  onClick={handleSaveUsername}
                >
                  {savingField === 'username' ? 'Saving...' : 'Save'}
                </button>
                <button
                  type="button"
                  className="button-secondary-pill field-inline-cancel-btn"
                  onClick={() => {
                    setUsername(user?.username || '');
                    setIsEditingUsername(false);
                    setUsernameStatus('idle');
                    setUsernameMsg('');
                  }}
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="profile-card">
          <h3 className="profile-card-title">Account Credentials</h3>
          <p className="profile-card-desc">Your authentication details tied to the workspace.</p>

          <div className="settings-field">
            <label>WORK EMAIL</label>
            <div className="email-verified-wrapper">
              <input
                type="email"
                value={user?.email || ''}
                disabled
                className="disabled-input"
              />
              <span className="verified-tag">✓ Verified</span>
            </div>
            <span className="field-hint">Tied to your DropTalk workspace organization account.</span>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ProfileSettingsSection;
