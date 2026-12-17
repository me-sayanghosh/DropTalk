import { useEffect, useState } from 'react';
import { api } from './api';
import { decryptRoomText, encryptText, generateRoomKey, getPublicKeyJwk, encryptRoomKey, getRoomKey, storeRoomKey } from './crypto';

/**
 * Topics and descriptions of encrypted groups say what the group is about, so they are
 * sealed with the room key. The server stores `enc:v1:<ciphertext>` and cannot read it.
 */
export const SEALED_PREFIX = 'enc:v1:';

export function isSealed(value?: string | null): boolean {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX);
}

/** The text if it is readable as is, otherwise empty (a sealed value means nothing without the key). */
export function readableRoomText(value?: string | null): string {
  return isSealed(value) ? '' : value || '';
}

export async function sealRoomText(roomId: string, text: string): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const key = getRoomKey(roomId);
  if (!key) throw new Error('Encryption key not ready yet. Please try again in a moment.');
  return SEALED_PREFIX + (await encryptText(key, trimmed));
}

export async function openRoomText(roomId: string, value: string): Promise<string> {
  if (!isSealed(value)) return value;
  return decryptRoomText(roomId, value.slice(SEALED_PREFIX.length));
}

/** Opens a topic/description, retrying for a few seconds while the room key is still arriving. */
export function useRoomText(roomId: string | undefined, value: string | undefined): { text: string; locked: boolean } {
  const sealed = isSealed(value);
  const [text, setText] = useState(sealed ? '' : value || '');
  const [locked, setLocked] = useState(sealed);

  useEffect(() => {
    if (!sealed || !roomId || !value) {
      setText(value || '');
      setLocked(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let tries = 0;

    const attempt = async (): Promise<boolean> => {
      try {
        const opened = await openRoomText(roomId, value);
        if (!cancelled) {
          setText(opened);
          setLocked(false);
        }
        return true;
      } catch {
        if (!cancelled) setLocked(true);
        return false;
      }
    };

    void attempt().then((ok) => {
      if (ok || cancelled) return;
      timer = setInterval(async () => {
        tries++;
        if ((await attempt()) || tries >= 20) clearInterval(timer);
      }, 1000);
    });
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [roomId, value, sealed]);

  return { text, locked };
}

/**
 * A group made from the new-chat dialog has no room key yet (only groups made with
 * createRoom generated one), so nobody could read or send anything in it. The creator
 * makes the key now, stores their own copy and wraps it for every member who has
 * published a key. Members without one get it through the usual key-share flow when
 * the creator is online.
 */
export async function setupNewGroupEncryption(
  roomId: string,
  memberIds: string[],
  description: string,
): Promise<void> {
  const aesKey = await generateRoomKey();
  storeRoomKey(roomId, aesKey, 1);

  const mine = await getPublicKeyJwk();
  if (mine) {
    await api.post(`/rooms/${roomId}/keys`, { encryptedKey: await encryptRoomKey(mine, aesKey), epoch: 1 });
  }

  await Promise.all(
    memberIds.map(async (userId) => {
      try {
        const res = await api.get<{ publicKeyJwk: JsonWebKey | null }>(`/identity-key/${userId}`);
        if (!res.data.publicKeyJwk) return;
        await api.post(`/rooms/${roomId}/keys`, {
          encryptedKey: await encryptRoomKey(res.data.publicKeyJwk, aesKey),
          targetUserId: userId,
          epoch: 1,
        });
      } catch {
        // They will receive the key when they open the group and the creator is online.
      }
    }),
  );

  if (description.trim()) {
    await api.put(`/rooms/${roomId}/group-info`, { groupDescription: await sealRoomText(roomId, description) });
  }
}
