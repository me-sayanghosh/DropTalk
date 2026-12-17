'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useToast } from '../../../shared/context/ToastContext';
import {
  MIN_PASSPHRASE_LENGTH,
  checkPassphrase,
  createKeyBackup,
  deleteKeyBackup,
  getKeyBackupStatus,
  getLocalKeyFingerprint,
  syncBackupFlag,
  type KeyBackupStatus,
} from '../../../shared/utils/keyBackup';
import { extractApiError } from '../utils/settingsHelpers';

export const EncryptionBackupSection: React.FC = () => {
  const { showToast } = useToast();
  const [status, setStatus] = useState<KeyBackupStatus | null>(null);
  const [localFingerprint, setLocalFingerprint] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const s = await getKeyBackupStatus();
      setStatus(s);
      await syncBackupFlag(s);
      setLocalFingerprint(await getLocalKeyFingerprint());
    } catch {
      setStatus({ exists: false });
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const outdated = Boolean(status?.exists && localFingerprint && status.fingerprint !== localFingerprint);

  const handleSave = async () => {
    setError('');
    const problem = checkPassphrase(passphrase);
    if (problem) return setError(problem);
    if (passphrase !== confirm) return setError('The two passphrases do not match.');
    try {
      setBusy(true);
      await createKeyBackup(passphrase);
      setPassphrase('');
      setConfirm('');
      setEditing(false);
      showToast('Encryption key backup saved', 'success');
      await refresh();
    } catch (err) {
      setError(extractApiError(err, 'Could not create the backup'));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    try {
      setBusy(true);
      await deleteKeyBackup();
      showToast('Encryption key backup deleted', 'success');
      await refresh();
    } catch (err) {
      setError(extractApiError(err, 'Could not delete the backup'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h3 className="sub-heading" style={{ marginTop: '28px', marginBottom: '8px' }}>
        <KeyRound size={14} style={{ display: 'inline', marginRight: 6 }} />
        Encryption Key Backup
      </h3>
      <div className="settings-toggle-group">
        <div className="toggle-item" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
          <div className="toggle-info">
            <h3>
              {status === null
                ? 'Checking…'
                : status.exists
                  ? outdated
                    ? 'Backup is out of date'
                    : 'Backed up'
                  : 'Not backed up'}
            </h3>
            <p>
              Your private rooms are encrypted with keys that live in this browser. Logging out removes them from
              this device. A backup, locked with a passphrase only you know, lets you read your rooms again after
              logging back in or on a new device. DropTalk stores it encrypted and cannot open it.{' '}
              <strong>If you forget the passphrase, the backup cannot be recovered.</strong>
            </p>
            {outdated && (
              <p style={{ color: 'var(--danger, #e5484d)' }}>
                The keys on this device are different from the ones in your backup. Update the backup so it matches.
              </p>
            )}
            {status?.exists && status.createdAt && (
              <p>Last saved {new Date(status.createdAt).toLocaleString()}</p>
            )}
          </div>

          {editing ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input
                type="password"
                autoComplete="new-password"
                className="settings-input"
                placeholder={`Passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters)`}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
              />
              <input
                type="password"
                autoComplete="new-password"
                className="settings-input"
                placeholder="Repeat passphrase"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
              {error && <p style={{ color: 'var(--danger, #e5484d)', fontSize: 12 }}>{error}</p>}
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="button-primary-pill" disabled={busy} onClick={handleSave}>
                  {busy ? 'Saving…' : 'Save backup'}
                </button>
                <button
                  type="button"
                  className="button-secondary-pill"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setError('');
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="button-primary-pill" onClick={() => setEditing(true)}>
                {status?.exists ? 'Update backup' : 'Create backup'}
              </button>
              {status?.exists && (
                <button type="button" className="button-secondary-pill" disabled={busy} onClick={handleDelete}>
                  Delete backup
                </button>
              )}
            </div>
          )}
          {!editing && error && <p style={{ color: 'var(--danger, #e5484d)', fontSize: 12 }}>{error}</p>}
        </div>
      </div>
    </>
  );
};

export default EncryptionBackupSection;
