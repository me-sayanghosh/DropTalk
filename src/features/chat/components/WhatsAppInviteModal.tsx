'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Link2, Copy, RefreshCw, Check, Ban } from 'lucide-react';
import { api } from '../../../shared/utils/api';

interface WhatsAppInviteModalProps {
  roomId: string;
  roomName: string;
  /** Kept for compatibility; the current link is always loaded from the server. */
  initialCode?: string;
  onClose: () => void;
}

interface InviteInfo {
  inviteCode: string | null;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
  requiresApproval: boolean;
  status?: 'ok' | 'expired' | 'exhausted';
  /** False when a member may only see and share the link. */
  canManage?: boolean;
}

const EXPIRY_OPTIONS: Array<{ label: string; hours: number | null }> = [
  { label: '1 hour', hours: 1 },
  { label: '1 day', hours: 24 },
  { label: '7 days', hours: 24 * 7 },
  { label: '30 days', hours: 24 * 30 },
  { label: 'Never', hours: null },
];

const USE_OPTIONS: Array<{ label: string; uses: number | null }> = [
  { label: '1 person', uses: 1 },
  { label: '5 people', uses: 5 },
  { label: '25 people', uses: 25 },
  { label: 'No limit', uses: null },
];

function apiError(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } }).response?.data?.error || fallback;
}

function describeExpiry(info: InviteInfo): string {
  if (info.status === 'expired') return 'Expired';
  if (info.status === 'exhausted') return 'All uses spent';
  if (!info.expiresAt) return 'Never expires';
  const ms = new Date(info.expiresAt).getTime() - Date.now();
  if (ms <= 0) return 'Expired';
  const hours = Math.round(ms / 3_600_000);
  if (hours < 1) return 'Expires in under an hour';
  if (hours < 48) return `Expires in ${hours} hour${hours === 1 ? '' : 's'}`;
  return `Expires in ${Math.round(hours / 24)} days`;
}

export const WhatsAppInviteModal: React.FC<WhatsAppInviteModalProps> = ({ roomId, roomName, onClose }) => {
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [expiryHours, setExpiryHours] = useState<number | null>(24 * 7);
  const [maxUses, setMaxUses] = useState<number | null>(null);
  const [requiresApproval, setRequiresApproval] = useState(true);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const res = await api.get<InviteInfo>(`/rooms/${roomId}/invite-code`);
      setInfo(res.data);
      setRequiresApproval(res.data.requiresApproval ?? true);
      setShowForm(!res.data.inviteCode);
      setError(null);
    } catch (err) {
      setError(apiError(err, 'Only group admins can manage invite links'));
    } finally {
      setLoading(false);
    }
  }, [roomId]);

  useEffect(() => {
    load();
  }, [load]);

  const inviteUrl = info?.inviteCode
    ? typeof window !== 'undefined'
      ? `${window.location.origin}/invite/${info.inviteCode}`
      : `/invite/${info.inviteCode}`
    : '';

  const handleCopy = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Failed to copy to clipboard');
    }
  };

  const handleCreate = async () => {
    try {
      setCreating(true);
      setError(null);
      const res = await api.post<InviteInfo>(`/rooms/${roomId}/invite-code`, {
        regenerate: true,
        expiresInHours: expiryHours,
        maxUses,
        requiresApproval,
      });
      setInfo(res.data);
      setShowForm(false);
    } catch (err) {
      setError(apiError(err, 'Failed to create invite link'));
    } finally {
      setCreating(false);
    }
  };

  const handleTurnOff = async () => {
    try {
      setBusy(true);
      setError(null);
      await api.delete(`/rooms/${roomId}/invite-code`);
      setInfo({ inviteCode: null, expiresAt: null, maxUses: null, uses: 0, requiresApproval: true });
      setShowForm(true);
    } catch (err) {
      setError(apiError(err, 'Failed to turn off invite link'));
    } finally {
      setBusy(false);
    }
  };

  const selectClass =
    'w-full py-2 px-3 rounded-lg bg-[var(--wa-panel-header,#111b21)] border border-[var(--wa-border,rgba(255,255,255,0.1))] text-xs text-[var(--wa-text-primary,#e9edef)]';

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 select-none" onClick={onClose}>
      <div
        className="w-full max-w-md bg-[var(--wa-panel-bg,#202c33)] border border-[var(--wa-border,rgba(255,255,255,0.1))] rounded-2xl shadow-2xl p-6 text-[var(--wa-text-primary,#e9edef)] animate-in fade-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between pb-4 border-b border-[var(--wa-border,rgba(255,255,255,0.1))]">
          <div className="flex items-center gap-2">
            <Link2 size={18} className="text-[var(--wa-green-primary,#00a884)]" />
            <h3 className="font-bold text-base">Invite to {roomName}</h3>
          </div>
          <button onClick={onClose} className="wa-icon-btn text-xs" title="Close">
            ✕
          </button>
        </div>

        <div className="py-4 space-y-4">
          {loading ? (
            <p className="text-xs text-[var(--wa-text-secondary,#8696a0)]">Loading…</p>
          ) : info?.canManage === false && !info.inviteCode ? (
            <p className="text-xs text-[var(--wa-text-secondary,#8696a0)] leading-relaxed">
              There is no active invite link. Ask an admin to create one.
            </p>
          ) : (info?.canManage !== false && showForm) || !info?.inviteCode ? (
            <>
              <p className="text-xs text-[var(--wa-text-secondary,#8696a0)] leading-relaxed">
                {info?.inviteCode
                  ? 'Creating a new link turns the current one off.'
                  : 'There is no active invite link. Choose how this one should work.'}
              </p>

              <label className="block text-xs space-y-1">
                <span className="text-[var(--wa-text-secondary,#8696a0)]">Link expires after</span>
                <select
                  className={selectClass}
                  value={expiryHours === null ? 'never' : String(expiryHours)}
                  onChange={(e) => setExpiryHours(e.target.value === 'never' ? null : Number(e.target.value))}
                >
                  {EXPIRY_OPTIONS.map((o) => (
                    <option key={o.label} value={o.hours === null ? 'never' : String(o.hours)}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block text-xs space-y-1">
                <span className="text-[var(--wa-text-secondary,#8696a0)]">Can be used by</span>
                <select
                  className={selectClass}
                  value={maxUses === null ? 'unlimited' : String(maxUses)}
                  onChange={(e) => setMaxUses(e.target.value === 'unlimited' ? null : Number(e.target.value))}
                >
                  {USE_OPTIONS.map((o) => (
                    <option key={o.label} value={o.uses === null ? 'unlimited' : String(o.uses)}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex items-start gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={requiresApproval}
                  onChange={(e) => setRequiresApproval(e.target.checked)}
                />
                <span>
                  Admins must approve new members
                  <span className="block text-[var(--wa-text-secondary,#8696a0)]">
                    Recommended: someone who gets hold of the link can&apos;t read the group until you let them in.
                  </span>
                </span>
              </label>

              {error && <p className="text-xs text-red-400">{error}</p>}

              <div className="flex gap-2 pt-1">
                <button
                  onClick={handleCreate}
                  disabled={creating}
                  className="flex-1 py-2.5 px-4 rounded-xl bg-[var(--wa-green-primary,#00a884)] hover:bg-[var(--wa-green-dark,#008069)] text-white text-xs font-semibold transition-colors disabled:opacity-50"
                >
                  {creating ? 'Creating…' : 'Create invite link'}
                </button>
                {info?.inviteCode && (
                  <button
                    onClick={() => setShowForm(false)}
                    className="py-2.5 px-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] text-xs font-medium"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center justify-between p-3 bg-[var(--wa-panel-header,#111b21)] rounded-xl border border-[var(--wa-border,rgba(255,255,255,0.1))]">
                <span className="text-xs font-mono truncate mr-2 text-[var(--wa-green-primary,#00a884)]">{inviteUrl}</span>
                <button
                  onClick={handleCopy}
                  className="px-3 py-1.5 rounded-lg bg-[var(--wa-green-primary,#00a884)] hover:bg-[var(--wa-green-dark,#008069)] text-white text-xs font-semibold flex-shrink-0 transition-colors inline-flex items-center gap-1"
                >
                  {copied ? <><Check size={13} /> Copied</> : 'Copy'}
                </button>
              </div>

              <ul className="text-xs text-[var(--wa-text-secondary,#8696a0)] space-y-1">
                <li className={info.status && info.status !== 'ok' ? 'text-red-400' : ''}>{describeExpiry(info)}</li>
                <li>
                  {info.maxUses === null
                    ? `Used ${info.uses} time${info.uses === 1 ? '' : 's'}, no limit`
                    : `Used ${info.uses} of ${info.maxUses}`}
                </li>
                <li>{info.requiresApproval ? 'New members need admin approval' : 'People join immediately'}</li>
              </ul>

              {error && <p className="text-xs text-red-400">{error}</p>}

              <div className="pt-2 border-t border-[var(--wa-border,rgba(255,255,255,0.1))] space-y-2">
                {info.canManage === false && (
                  <p className="text-[0.7rem] text-[var(--wa-text-secondary,#8696a0)]">
                    Only admins can change or turn off this link.
                  </p>
                )}
                <button
                  onClick={handleCopy}
                  className="w-full py-2.5 px-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] hover:bg-[var(--wa-border,rgba(255,255,255,0.1))] text-xs font-medium text-left flex items-center gap-3 transition-colors"
                >
                  <Copy size={15} className="text-[var(--wa-text-secondary,#8696a0)]" />
                  <span>Copy link to clipboard</span>
                </button>
                {info.canManage !== false && (
                  <>
                <button
                  onClick={() => setShowForm(true)}
                  className="w-full py-2.5 px-4 rounded-xl bg-[var(--wa-panel-header,#111b21)] hover:bg-[var(--wa-border,rgba(255,255,255,0.1))] text-xs font-medium text-left flex items-center gap-3 transition-colors"
                >
                  <RefreshCw size={15} className="text-[var(--wa-text-secondary,#8696a0)]" />
                  <span>Create a new link (turns this one off)</span>
                </button>
                <button
                  onClick={handleTurnOff}
                  disabled={busy}
                  className="w-full py-2.5 px-4 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-red-400 text-xs font-medium text-left flex items-center gap-3 transition-colors disabled:opacity-50"
                >
                  <Ban size={15} />
                  <span>{busy ? 'Turning off…' : 'Turn off invite link'}</span>
                </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default WhatsAppInviteModal;
