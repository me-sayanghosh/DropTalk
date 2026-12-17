import { api } from './api';

/**
 * Safety numbers.
 *
 * Members get each other's public keys from the server, so a compromised server could
 * hand out a key it controls. A safety number is derived from both people's public keys:
 * if two members read out the same number over a channel the server doesn't control
 * (in person, a call), nobody has swapped a key between them.
 */

const VERIFIED_KEY = 'chatapp:verifiedKeys';
const SEEN_KEY = 'chatapp:seenKeys';
const PUBLISHED_KEY = 'chatapp:publishedIdentityKey';

export type KeyTrust = 'verified' | 'unverified' | 'changed';

type KeyMap = Record<string, string>;

function readMap(key: string): KeyMap {
  if (typeof window === 'undefined') return {};
  try {
    return JSON.parse(localStorage.getItem(key) || '{}') as KeyMap;
  } catch {
    return {};
  }
}

function writeMap(key: string, map: KeyMap) {
  localStorage.setItem(key, JSON.stringify(map));
}

const toHex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** SHA-256 over the public parameters; identifies one key. */
export async function keyFingerprint(publicKeyJwk: JsonWebKey): Promise<string> {
  const canonical = JSON.stringify({ e: publicKeyJwk.e, n: publicKeyJwk.n });
  return toHex(await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
}

/**
 * 60 digits in 12 groups of 5, identical for both people whichever of them computes it.
 * Each group is five bytes of a SHA-512 over the two fingerprints, reduced to five digits.
 */
export async function safetyNumber(myFingerprint: string, theirFingerprint: string): Promise<string> {
  const [a, b] = [myFingerprint, theirFingerprint].sort();
  const digest = new Uint8Array(
    await window.crypto.subtle.digest('SHA-512', new TextEncoder().encode(`droptalk-safety-number:${a}:${b}`)),
  );
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) {
    let value = 0;
    for (let j = 0; j < 5; j++) value = value * 256 + digest[i * 5 + j];
    groups.push(String(value % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

export function getKeyTrust(userId: string, fingerprint: string): KeyTrust {
  const verified = readMap(VERIFIED_KEY)[userId];
  if (verified) return verified === fingerprint ? 'verified' : 'changed';
  const seen = readMap(SEEN_KEY)[userId];
  if (seen && seen !== fingerprint) return 'changed';
  return 'unverified';
}

/** Trust on first use: remember the first key seen for someone so a later change is noticed. */
export function rememberSeenKey(userId: string, fingerprint: string) {
  const seen = readMap(SEEN_KEY);
  if (!seen[userId]) {
    seen[userId] = fingerprint;
    writeMap(SEEN_KEY, seen);
  }
}

export function markVerified(userId: string, fingerprint: string) {
  const verified = readMap(VERIFIED_KEY);
  verified[userId] = fingerprint;
  writeMap(VERIFIED_KEY, verified);
  const seen = readMap(SEEN_KEY);
  seen[userId] = fingerprint;
  writeMap(SEEN_KEY, seen);
}

/** Accept a changed key without claiming to have verified it. */
export function acceptKey(userId: string, fingerprint: string) {
  const verified = readMap(VERIFIED_KEY);
  delete verified[userId];
  writeMap(VERIFIED_KEY, verified);
  const seen = readMap(SEEN_KEY);
  seen[userId] = fingerprint;
  writeMap(SEEN_KEY, seen);
}

export function clearVerified(userId: string) {
  const verified = readMap(VERIFIED_KEY);
  delete verified[userId];
  writeMap(VERIFIED_KEY, verified);
}

/** Publishes this device's public key so members can compare safety numbers. */
export async function publishIdentityKey(publicKeyJwk: JsonWebKey): Promise<void> {
  try {
    const fingerprint = await keyFingerprint(publicKeyJwk);
    if (localStorage.getItem(PUBLISHED_KEY) === fingerprint) return;
    await api.put('/identity-key', { publicKeyJwk });
    localStorage.setItem(PUBLISHED_KEY, fingerprint);
  } catch {
    // Verification is optional; try again next time.
  }
}

export interface MemberIdentity {
  userId: string;
  username: string;
  publicKeyJwk: JsonWebKey | null;
  fingerprint: string | null;
  trust: KeyTrust | null;
}

export async function loadMemberIdentities(roomId: string): Promise<MemberIdentity[]> {
  const res = await api.get<{ keys: Array<{ userId: string; username: string; publicKeyJwk: JsonWebKey | null }> }>(
    `/rooms/${roomId}/identity-keys`,
  );
  return Promise.all(
    res.data.keys.map(async (k) => {
      if (!k.publicKeyJwk) return { ...k, fingerprint: null, trust: null };
      const fingerprint = await keyFingerprint(k.publicKeyJwk);
      const trust = getKeyTrust(k.userId, fingerprint);
      if (trust === 'unverified') rememberSeenKey(k.userId, fingerprint);
      return { ...k, fingerprint, trust };
    }),
  );
}
