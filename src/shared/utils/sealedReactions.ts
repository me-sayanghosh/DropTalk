import { useEffect, useState } from 'react';
import type { Message } from '../../types';
import { decryptRoomText, encryptText, getRoomKey, getRoomKeyEpoch } from './crypto';

/**
 * In encrypted rooms an emoji reaction is sent as "rx1.<tag>.<ciphertext>". The tag is a
 * keyed hash of the emoji (the same for every member and every time), so the server can
 * group and toggle reactions without learning which emoji they are. The ciphertext is
 * what members open to show it.
 */
export const SEALED_REACTION_PREFIX = 'rx1.';

export function isSealedReaction(value?: string | null): boolean {
  return typeof value === 'string' && value.startsWith(SEALED_REACTION_PREFIX);
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A key for tagging derived from the room key, so the room key itself is never used for hashing. */
async function tagKey(roomKey: CryptoKey): Promise<CryptoKey> {
  const raw = await window.crypto.subtle.exportKey('raw', roomKey);
  const base = await window.crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await window.crypto.subtle.sign('HMAC', base, new TextEncoder().encode('droptalk reaction tag v1'));
  return window.crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function sealReaction(roomId: string, emoji: string): Promise<string> {
  const roomKey = getRoomKey(roomId);
  if (!roomKey) throw new Error('Encryption key not ready yet.');
  const mac = await window.crypto.subtle.sign('HMAC', await tagKey(roomKey), new TextEncoder().encode(emoji));
  const tag = toBase64Url(new Uint8Array(mac).slice(0, 16));
  return `${SEALED_REACTION_PREFIX}${tag}.${await encryptText(roomKey, emoji)}`;
}

export async function openReaction(roomId: string, stored: string): Promise<string | null> {
  if (!isSealedReaction(stored)) return stored;
  const ciphertext = stored.split('.')[2];
  if (!ciphertext) return null;
  try {
    return await decryptRoomText(roomId, ciphertext);
  } catch {
    return null;
  }
}

/**
 * Shows sealed reactions as the emoji they hold. Opened values are remembered by their
 * stored form; anything we cannot open yet shows as a placeholder.
 */
export function useOpenedReactions(roomId: string | null | undefined, messages: Message[]) {
  const [opened, setOpened] = useState<Record<string, string>>({});
  const epoch = roomId ? getRoomKeyEpoch(roomId) : 0;

  useEffect(() => {
    if (!roomId || !epoch) return;
    const pending = new Set<string>();
    for (const m of messages) {
      for (const r of m.reactions || []) {
        if (isSealedReaction(r.emoji) && !(r.emoji in opened)) pending.add(r.emoji);
      }
    }
    if (pending.size === 0) return;
    let cancelled = false;
    void (async () => {
      const found: Record<string, string> = {};
      for (const stored of pending) {
        const emoji = await openReaction(roomId, stored);
        if (emoji) found[stored] = emoji;
      }
      if (!cancelled && Object.keys(found).length) setOpened((prev) => ({ ...prev, ...found }));
    })();
    return () => {
      cancelled = true;
    };
  }, [messages, roomId, epoch, opened]);

  const apply = (message: Message): Message => {
    if (!message.reactions?.some((r) => isSealedReaction(r.emoji))) return message;
    return {
      ...message,
      reactions: message.reactions.map((r) => (isSealedReaction(r.emoji) ? { ...r, emoji: opened[r.emoji] || '…' } : r)),
    };
  };

  /** The stored (sealed) form of the reaction a person clicked on, if one already exists. */
  const storedFor = (message: Message | undefined, emoji: string): string | undefined =>
    message?.reactions?.find((r) => isSealedReaction(r.emoji) && opened[r.emoji] === emoji)?.emoji;

  return { apply, storedFor };
}
