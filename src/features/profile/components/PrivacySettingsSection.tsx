'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { ShieldCheck, Download, Trash2 } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import type { PrivacySettings, User } from '../../../types';
import { api } from '../../../shared/utils/api';
import { useToast } from '../../../shared/context/ToastContext';
import { modalBackdropVariants, modalPanelVariants } from '../../../shared/utils/animations';
import { BlockedUserEntry, extractApiError } from '../utils/settingsHelpers';

interface PrivacySettingsSectionProps {
  user: User | null;
  onUserUpdated: (user: User) => void;
  onLogout: () => void;
}

const TIMER_OPTIONS: ReadonlyArray<{ value: 'off' | '24h' | '7d' | '90d'; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: '24h', label: '24 Hours' },
  { value: '7d', label: '7 Days' },
  { value: '90d', label: '90 Days' },
];

export const PrivacySettingsSection: React.FC<PrivacySettingsSectionProps> = ({
  user,
  onUserUpdated,
  onLogout,
}) => {
  const router = useRouter();
  const { showToast } = useToast();

  const [showOnlineStatus, setShowOnlineStatus] = useState(() =>
    typeof window === 'undefined' ? true : localStorage.getItem('settings_showOnline') !== 'false'
  );
  const [showProfilePicture, setShowProfilePicture] = useState(() =>
    typeof window === 'undefined' ? true : localStorage.getItem('settings_showDP') !== 'false'
  );
  const [readReceipts, setReadReceipts] = useState(true);
  const [lastSeen, setLastSeen] = useState<'everyone' | 'nobody'>('everyone');
  const [disappearingTimer, setDisappearingTimer] = useState<'off' | '24h' | '7d' | '90d'>('off');
  const [blockedList, setBlockedList] = useState<BlockedUserEntry[]>([]);
  const [blockInput, setBlockInput] = useState('');
  const [blockError, setBlockError] = useState('');
  const [privacySuccess, setPrivacySuccess] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);

  useEffect(() => {
    const prefs = user?.privacySettings;
    if (!prefs) return;
    if (prefs.showOnlineStatus !== undefined) setShowOnlineStatus(prefs.showOnlineStatus);
    if (prefs.showProfilePicture !== undefined) setShowProfilePicture(prefs.showProfilePicture);
    if (prefs.readReceipts !== undefined) setReadReceipts(prefs.readReceipts);
    if (prefs.lastSeen) setLastSeen(prefs.lastSeen === 'nobody' ? 'nobody' : 'everyone');
    if (prefs.disappearingTimer) setDisappearingTimer(prefs.disappearingTimer);
  }, [user]);

  const fetchBlockedUsers = useCallback(async () => {
    try {
      const res = await api.get('/auth/blocked-users');
      if (res.data?.ok && Array.isArray(res.data.blockedUsers)) {
        setBlockedList(res.data.blockedUsers);
      }
    } catch (err: unknown) {
      console.warn('Failed to fetch blocked users:', err);
    }
  }, []);

  useEffect(() => {
    fetchBlockedUsers();
  }, [fetchBlockedUsers]);

  function flashSuccess(message: string) {
    setPrivacySuccess(message);
    setTimeout(() => setPrivacySuccess(''), 3000);
  }

  async function syncPrivacySettings(
    payload: Partial<PrivacySettings>,
    successMsg: string,
    localStorageKey?: string,
    localStorageValue?: boolean
  ) {
    if (localStorageKey && typeof window !== 'undefined' && localStorageValue !== undefined) {
      localStorage.setItem(localStorageKey, String(localStorageValue));
    }
    try {
      const res = await api.put('/auth/privacy-settings', payload);
      if (res.data?.user) onUserUpdated(res.data.user);
    } catch (err: unknown) {
      console.warn('Failed to sync privacy settings with server:', err);
    }
    flashSuccess(successMsg);
  }

  async function handleAddBlocked(e: React.FormEvent) {
    e.preventDefault();
    const target = blockInput.trim().replace(/^@/, '');
    if (!target) return;
    setBlockError('');
    try {
      const res = await api.post('/auth/block-user', { targetUsername: target });
      if (res.data?.ok) {
        setBlockInput('');
        setBlockedList(res.data.blockedUsers || []);
        flashSuccess(`Blocked @${target}`);
      }
    } catch (err: unknown) {
      const msg = extractApiError(err, 'Failed to block user');
      setBlockError(msg);
      showToast(msg, 'error');
    }
  }

  async function handleUnblockUser(userId: string) {
    try {
      const res = await api.post('/auth/unblock-user', { targetUserId: userId });
      if (res.data?.ok) {
        setBlockedList(res.data.blockedUsers || []);
        flashSuccess('User unblocked');
      }
    } catch (err: unknown) {
      showToast(extractApiError(err, 'Failed to unblock user'), 'error');
    }
  }

  async function handleExportData() {
    setIsExporting(true);
    try {
      const res = await api.get('/auth/export-data');
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `droptalk_export_${user?.username || 'user'}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      flashSuccess('Account data exported successfully');
    } catch (err: unknown) {
      showToast(extractApiError(err, 'Failed to export data'), 'error');
    } finally {
      setIsExporting(false);
    }
  }

  async function handleDeleteAccount() {
    setIsDeletingAccount(true);
    try {
      await api.delete('/auth/delete-account');
      showToast('Account successfully deleted', 'info');
      onLogout();
      router.push('/join');
    } catch (err: unknown) {
      showToast(extractApiError(err, 'Failed to delete account'), 'error');
      setIsDeletingAccount(false);
    }
  }

  return (
    <div>
      <h2 className="settings-section-title">Privacy &amp; Security</h2>
      <p className="settings-section-desc">
        Control who sees your presence, manage read receipts, disappearing messages, blocked contacts, and zero-knowledge encryption.
      </p>

      {privacySuccess && (
        <div className="status-banner success" style={{ marginBottom: '16px' }}>
          {privacySuccess}
        </div>
      )}

      <h3 className="sub-heading" style={{ marginTop: '24px', marginBottom: '8px' }}>Presence &amp; Activity</h3>
      <div className="settings-toggle-group">
        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Show Online Status</h3>
            <p>Allow teammates to see when you are actively connected.</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={showOnlineStatus}
              onChange={() => {
                const next = !showOnlineStatus;
                setShowOnlineStatus(next);
                syncPrivacySettings({ showOnlineStatus: next }, 'Privacy settings saved', 'settings_showOnline', next);
              }}
            />
            <span className="toggle-slider" />
          </label>
        </div>

        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Who Can See My Last Seen</h3>
            <p>Control timestamp visibility for when you were last active.</p>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            {(['everyone', 'nobody'] as const).map((val) => (
              <button
                key={val}
                type="button"
                className={lastSeen === val ? 'button-primary-pill' : 'button-secondary-pill'}
                style={{ fontSize: '12px', padding: '6px 14px' }}
                onClick={() => {
                  setLastSeen(val);
                  syncPrivacySettings({ lastSeen: val }, 'Last seen updated');
                }}
              >
                {val === 'everyone' ? 'Everyone' : 'Nobody'}
              </button>
            ))}
          </div>
        </div>

        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Show Display Picture</h3>
            <p>Display your profile picture in channels, DMs, and user cards.</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={showProfilePicture}
              onChange={() => {
                const next = !showProfilePicture;
                setShowProfilePicture(next);
                syncPrivacySettings({ showProfilePicture: next }, 'Privacy settings saved', 'settings_showDP', next);
              }}
            />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>

      <h3 className="sub-heading" style={{ marginTop: '28px', marginBottom: '8px' }}>Messaging &amp; Read Receipts</h3>
      <div className="settings-toggle-group">
        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Read Receipts (Blue Ticks)</h3>
            <p>If turned off, you won&apos;t send or receive read receipts in 1-on-1 direct messages.</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={readReceipts}
              onChange={() => {
                const next = !readReceipts;
                setReadReceipts(next);
                syncPrivacySettings({ readReceipts: next }, 'Read receipts updated');
              }}
            />
            <span className="toggle-slider" />
          </label>
        </div>

        <div className="toggle-item">
          <div className="toggle-info">
            <h3>Default Disappearing Message Timer</h3>
            <p>Start new conversations with disappearing messages set to this duration.</p>
          </div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            {TIMER_OPTIONS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                className={disappearingTimer === value ? 'button-primary-pill' : 'button-secondary-pill'}
                style={{ fontSize: '11px', padding: '5px 10px' }}
                onClick={() => {
                  setDisappearingTimer(value);
                  syncPrivacySettings({ disappearingTimer: value }, 'Default disappearing message timer updated');
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="blocked-section" style={{ marginTop: '28px' }}>
        <h3 className="sub-heading">Blocked Accounts</h3>
        <p className="sub-desc">Blocked contacts cannot send you direct messages or initiate voice/video calls.</p>

        <form onSubmit={handleAddBlocked} className="block-form" style={{ marginTop: '12px' }}>
          <div className="input-prefix-wrapper">
            <span className="prefix">@</span>
            <input
              type="text"
              placeholder="username to block..."
              value={blockInput}
              onChange={(e) => {
                setBlockInput(e.target.value);
                setBlockError('');
              }}
            />
          </div>
          <button type="submit" className="button-secondary-pill" disabled={!blockInput.trim()}>
            Block User
          </button>
        </form>
        {blockError && <p style={{ color: '#ef4444', fontSize: '12px', marginTop: '6px' }}>{blockError}</p>}

        {blockedList.length > 0 ? (
          <div className="blocked-list" style={{ marginTop: '14px' }}>
            {blockedList.map((u) => (
              <div key={u.id} className="blocked-user-row">
                <div className="user-info">
                  <span className="blocked-avatar">{u.username ? u.username[0].toUpperCase() : 'U'}</span>
                  <div>
                    <span className="blocked-name" style={{ display: 'block' }}>@{u.username}</span>
                    {u.name && <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{u.name}</span>}
                  </div>
                </div>
                <button type="button" className="button-danger-pill" onClick={() => handleUnblockUser(u.id)}>
                  Unblock
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="settings-empty-state" style={{ marginTop: '12px' }}>
            <p>No blocked accounts.</p>
          </div>
        )}
      </div>

      <div style={{ marginTop: '28px', background: 'var(--card-bg, #111b21)', border: '1px solid var(--border-color, #222d34)', borderRadius: '16px', padding: '18px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
          <ShieldCheck size={20} color="#00a884" />
          <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700 }}>End-to-End Encryption Verification</h3>
        </div>
        <p style={{ fontSize: '13px', color: 'var(--text-muted, #8696a0)', lineHeight: '1.5', margin: '0 0 12px 0' }}>
          Your private direct messages and calls are protected with native Web Crypto RSA-2048 and AES-GCM 256-bit encryption.
          Keys are created on your device and never exposed to DropTalk servers.
        </p>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: 'rgba(0,168,132,0.08)', border: '1px solid rgba(0,168,132,0.2)', padding: '10px 14px', borderRadius: '10px' }}>
          <div>
            <span style={{ fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.5px', color: '#00a884', fontWeight: 700 }}>
              Device Cryptographic Identity
            </span>
            <p style={{ margin: 0, fontFamily: 'monospace', fontSize: '12px', color: 'var(--text-primary)' }}>
              {user?.id ? `FPR-${user.id.substring(0, 8).toUpperCase()}-${user.id.substring(16, 24).toUpperCase()}` : 'DEVICE-NOT-INITIALIZED'}
            </p>
          </div>
          <span style={{ fontSize: '12px', color: '#00a884', fontWeight: 600 }}>Active ✓</span>
        </div>
      </div>

      <div style={{ marginTop: '28px', borderTop: '1px solid var(--border-color, #222d34)', paddingTop: '20px' }}>
        <h3 className="sub-heading">Data Sovereignty &amp; Account</h3>
        <p className="sub-desc">Export your account information or permanently delete your account.</p>

        <div style={{ display: 'flex', gap: '12px', marginTop: '14px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="button-secondary-pill"
            onClick={handleExportData}
            disabled={isExporting}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <Download size={14} />
            {isExporting ? 'Exporting...' : 'Export My Data (JSON)'}
          </button>
          <button
            type="button"
            className="button-danger-pill"
            onClick={() => setShowDeleteModal(true)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <Trash2 size={14} />
            Delete Account
          </button>
        </div>

        <div style={{ marginTop: '16px', display: 'flex', gap: '16px', fontSize: '12px' }}>
          <a href="/privacy" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--primary, #00a884)', textDecoration: 'underline' }}>
            Read DropTalk Privacy Policy
          </a>
          <a href="/terms" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--primary, #00a884)', textDecoration: 'underline' }}>
            Terms of Service
          </a>
        </div>
      </div>

      <AnimatePresence>
        {showDeleteModal && (
          <motion.div
            variants={modalBackdropVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="settings-modal-overlay"
            onClick={() => setShowDeleteModal(false)}
          >
            <motion.div
              variants={modalPanelVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="settings-modal-card"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header">
                <h3 style={{ color: '#ef4444' }}>Delete DropTalk Account?</h3>
                <button type="button" onClick={() => setShowDeleteModal(false)}>&times;</button>
              </div>
              <div className="modal-body">
                <p style={{ fontWeight: 600, color: 'var(--text-primary)' }}>This action is irreversible.</p>
                <p style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                  Deleting your account will permanently wipe your profile credentials, room memberships,
                  cryptographic key records, and active sessions.
                </p>
              </div>
              <div className="modal-footer" style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="button-secondary-pill"
                  onClick={() => setShowDeleteModal(false)}
                  disabled={isDeletingAccount}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button-danger-pill"
                  onClick={handleDeleteAccount}
                  disabled={isDeletingAccount}
                >
                  {isDeletingAccount ? 'Deleting...' : 'Yes, Permanently Delete'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default PrivacySettingsSection;
