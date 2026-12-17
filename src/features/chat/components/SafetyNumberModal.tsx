'use client';

import React, { useEffect, useState } from 'react';
import { ShieldCheck, ShieldAlert } from 'lucide-react';
import { getPublicKeyJwk } from '../../../shared/utils/crypto';
import {
  acceptKey,
  clearVerified,
  keyFingerprint,
  markVerified,
  safetyNumber,
  type MemberIdentity,
} from '../../../shared/utils/safetyNumber';

interface SafetyNumberModalProps {
  member: MemberIdentity;
  onClose: () => void;
  /** Called after the trust state changed so the caller can refresh its badges. */
  onChanged: () => void;
}

export const SafetyNumberModal: React.FC<SafetyNumberModalProps> = ({ member, onClose, onChanged }) => {
  const [number, setNumber] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (!member.fingerprint) return;
        const mine = await getPublicKeyJwk();
        if (!mine) throw new Error('This device has no encryption key yet.');
        const result = await safetyNumber(await keyFingerprint(mine), member.fingerprint);
        if (!cancelled) setNumber(result);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not compute the safety number.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [member.fingerprint]);

  const trust = member.trust;
  const rows = number ? number.split(' ') : [];

  const finish = (fn: () => void) => {
    fn();
    onChanged();
  };

  return (
    <div className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="w-full max-w-md bg-[var(--wa-panel-bg,#202c33)] border border-[var(--wa-border,rgba(255,255,255,0.1))] rounded-2xl shadow-2xl p-6 text-[var(--wa-text-primary,#e9edef)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 pb-3">
          {trust === 'changed' ? (
            <ShieldAlert size={18} className="text-red-400" />
          ) : (
            <ShieldCheck size={18} className="text-[var(--wa-green-primary,#00a884)]" />
          )}
          <h3 className="font-bold text-base">Safety number with @{member.username}</h3>
        </div>

        {!member.fingerprint ? (
          <p className="text-xs text-[var(--wa-text-secondary,#8696a0)] leading-relaxed">
            @{member.username} hasn&apos;t set up encryption on any device yet, so there is nothing to compare. Ask them
            to open this room once.
          </p>
        ) : (
          <>
            {trust === 'changed' && (
              <p className="text-xs text-red-400 leading-relaxed mb-3">
                @{member.username}&apos;s encryption key is different from the one you saw before. That happens when they
                reinstall or switch device, but it is also what a swapped key would look like. Compare the number below
                with them before you trust it.
              </p>
            )}
            <p className="text-xs text-[var(--wa-text-secondary,#8696a0)] leading-relaxed mb-3">
              Compare these numbers with @{member.username} in person or on a call, not in this chat. If they match, nobody
              has tampered with your keys.
            </p>
            <div className="grid grid-cols-3 gap-x-4 gap-y-2 p-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] font-mono text-sm tracking-wider text-center">
              {rows.length ? rows.map((g, i) => <span key={i}>{g}</span>) : <span className="col-span-3 text-xs">{error || 'Calculating…'}</span>}
            </div>
            <p className="text-[0.68rem] text-[var(--wa-text-secondary,#8696a0)] mt-2">
              {trust === 'verified' ? 'You marked this as verified.' : 'Not verified yet.'}
            </p>
          </>
        )}

        <div className="flex gap-2 pt-4">
          {member.fingerprint && trust !== 'verified' && number && (
            <button
              className="flex-1 py-2.5 px-4 rounded-xl bg-[var(--wa-green-primary,#00a884)] hover:bg-[var(--wa-green-dark,#008069)] text-white text-xs font-semibold"
              onClick={() => finish(() => markVerified(member.userId, member.fingerprint as string))}
            >
              Mark as verified
            </button>
          )}
          {member.fingerprint && trust === 'verified' && (
            <button
              className="flex-1 py-2.5 px-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] text-xs font-medium"
              onClick={() => finish(() => clearVerified(member.userId))}
            >
              Remove verification
            </button>
          )}
          {member.fingerprint && trust === 'changed' && (
            <button
              className="py-2.5 px-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] text-xs font-medium"
              onClick={() => finish(() => acceptKey(member.userId, member.fingerprint as string))}
              title="Keep chatting without verifying the new key"
            >
              Accept new key
            </button>
          )}
          <button className="py-2.5 px-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] text-xs font-medium" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

export default SafetyNumberModal;
