'use client';

import React, { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import {
  WrongPassphraseError,
  getKeyBackupStatus,
  getLocalKeyFingerprint,
  restoreKeyBackup,
  syncBackupFlag,
} from '../../../shared/utils/keyBackup';

const SKIP_KEY = 'chatapp:keyRestoreSkipped';

/**
 * Offered after signing in when the server holds an encryption key backup that this
 * browser's keys do not match, typically because the keys were removed by logging out
 * or this is a new device.
 */
export const KeyRestorePrompt: React.FC = () => {
  const [visible, setVisible] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await getKeyBackupStatus();
        const matches = await syncBackupFlag(status);
        if (cancelled || !status.exists || matches) return;
        if (sessionStorage.getItem(SKIP_KEY)) return;
        const local = await getLocalKeyFingerprint();
        if (local !== status.fingerprint) setVisible(true);
      } catch {
        // Not signed in yet or offline: nothing to offer.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!visible) return null;

  const dismiss = () => {
    sessionStorage.setItem(SKIP_KEY, '1');
    setVisible(false);
  };

  const handleRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passphrase) return;
    try {
      setBusy(true);
      setError('');
      await restoreKeyBackup(passphrase);
      // Reload so every room re-requests its keys with the restored key pair.
      window.location.reload();
    } catch (err) {
      setError(
        err instanceof WrongPassphraseError
          ? 'That passphrase is not right. Try again.'
          : err instanceof Error
            ? err.message
            : 'Could not restore the backup.',
      );
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
      <form
        onSubmit={handleRestore}
        className="w-full max-w-md bg-[var(--wa-panel-bg,#202c33)] border border-[var(--wa-border,rgba(255,255,255,0.1))] rounded-2xl shadow-2xl p-6 text-[var(--wa-text-primary,#e9edef)]"
      >
        <div className="flex items-center gap-2 pb-3">
          <KeyRound size={18} className="text-[var(--wa-green-primary,#00a884)]" />
          <h3 className="font-bold text-base">Restore your encryption keys</h3>
        </div>
        <p className="text-xs text-[var(--wa-text-secondary,#8696a0)] leading-relaxed mb-4">
          You have an encryption key backup, but this device doesn&apos;t have those keys. Enter your passphrase to
          read your private rooms and their history again.
        </p>
        <input
          type="password"
          autoFocus
          autoComplete="current-password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder="Backup passphrase"
          className="w-full py-2.5 px-3 rounded-lg bg-[var(--wa-panel-header,#111b21)] border border-[var(--wa-border,rgba(255,255,255,0.1))] text-sm mb-2"
        />
        {error && <p className="text-xs text-red-400 mb-2">{error}</p>}
        <div className="flex gap-2 pt-1">
          <button
            type="submit"
            disabled={busy || !passphrase}
            className="flex-1 py-2.5 px-4 rounded-xl bg-[var(--wa-green-primary,#00a884)] hover:bg-[var(--wa-green-dark,#008069)] text-white text-xs font-semibold transition-colors disabled:opacity-50"
          >
            {busy ? 'Restoring…' : 'Restore keys'}
          </button>
          <button
            type="button"
            onClick={dismiss}
            disabled={busy}
            className="py-2.5 px-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] text-xs font-medium"
          >
            Not now
          </button>
        </div>
        <p className="text-[0.68rem] text-[var(--wa-text-secondary,#8696a0)] mt-3">
          Skipping is fine: other members can re-share room keys with you when they are online.
        </p>
      </form>
    </div>
  );
};

export default KeyRestorePrompt;
