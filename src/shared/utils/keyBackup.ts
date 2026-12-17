import { api } from './api';
import { STORAGE_KEYS } from './constants';
import { getUserKeyPair } from './crypto';

/**
 * Passphrase-protected backup of the E2EE key pair.
 *
 * Logging out (or moving to a new device) removes the key pair from the browser, and
 * the room keys wrapped for it become unreadable. The backup is the key pair encrypted
 * with an AES key derived from a passphrase (PBKDF2-SHA256), so the server only stores
 * ciphertext. Restoring it brings back access to every room key the server holds for you.
 * Forget the passphrase and the backup cannot be opened by anyone.
 */

export const MIN_PASSPHRASE_LENGTH = 12;
const PBKDF2_ITERATIONS = 600_000;
const BACKUP_VERSION = 1;
// Remembers which key pair was last confirmed as backed up, so logout can warn
// synchronously. Deliberately not cleared on logout: it contains no secret.
const BACKED_UP_FINGERPRINT_KEY = 'chatapp:keyBackupFingerprint';

interface StoredKeyPair {
  publicKeyJwk: JsonWebKey;
  privateKeyJwk: JsonWebKey;
}

export interface KeyBackupStatus {
  exists: boolean;
  createdAt?: string;
  fingerprint?: string;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveBackupKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await window.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase.normalize('NFKC')),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return window.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function fingerprintOf(publicKeyJwk: JsonWebKey): Promise<string> {
  const canonical = JSON.stringify({ e: publicKeyJwk.e, n: publicKeyJwk.n });
  const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function readLocalKeyPair(): StoredKeyPair | null {
  if (typeof window === 'undefined') return null;
  const raw = localStorage.getItem(STORAGE_KEYS.RSA_KEYS);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredKeyPair>;
    return parsed.publicKeyJwk && parsed.privateKeyJwk
      ? { publicKeyJwk: parsed.publicKeyJwk, privateKeyJwk: parsed.privateKeyJwk }
      : null;
  } catch {
    return null;
  }
}

export function hasLocalKeyPair(): boolean {
  return readLocalKeyPair() !== null;
}

export async function getLocalKeyFingerprint(): Promise<string | null> {
  const pair = readLocalKeyPair();
  return pair ? fingerprintOf(pair.publicKeyJwk) : null;
}

/** True when the key pair in this browser is not known to be backed up. */
export function isLocalKeyUnbackedSync(): boolean {
  if (!hasLocalKeyPair()) return false;
  return !localStorage.getItem(BACKED_UP_FINGERPRINT_KEY);
}

export async function getKeyBackupStatus(): Promise<KeyBackupStatus> {
  const res = await api.get<KeyBackupStatus>('/key-backup/status');
  return res.data;
}

/** Record whether the server's backup matches the key pair in this browser. */
export async function syncBackupFlag(status: KeyBackupStatus): Promise<boolean> {
  const local = await getLocalKeyFingerprint();
  const matches = Boolean(status.exists && local && status.fingerprint === local);
  if (matches && local) localStorage.setItem(BACKED_UP_FINGERPRINT_KEY, local);
  else localStorage.removeItem(BACKED_UP_FINGERPRINT_KEY);
  return matches;
}

export function checkPassphrase(passphrase: string): string | null {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    return `Use at least ${MIN_PASSPHRASE_LENGTH} characters. A few unrelated words works well.`;
  }
  return null;
}

export async function createKeyBackup(passphrase: string): Promise<{ createdAt: string; fingerprint: string }> {
  const problem = checkPassphrase(passphrase);
  if (problem) throw new Error(problem);

  await getUserKeyPair(); // makes sure a key pair exists in this browser
  const pair = readLocalKeyPair();
  if (!pair) throw new Error('No encryption keys found on this device.');

  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBackupKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plaintext = new TextEncoder().encode(JSON.stringify(pair));
  const ciphertext = new Uint8Array(await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));

  const packed = new Uint8Array(iv.length + ciphertext.length);
  packed.set(iv, 0);
  packed.set(ciphertext, iv.length);

  const fingerprint = await fingerprintOf(pair.publicKeyJwk);
  const res = await api.put<{ createdAt: string; fingerprint: string }>('/key-backup', {
    version: BACKUP_VERSION,
    salt: toBase64(salt),
    iterations: PBKDF2_ITERATIONS,
    data: toBase64(packed),
    fingerprint,
  });
  localStorage.setItem(BACKED_UP_FINGERPRINT_KEY, fingerprint);
  return res.data;
}

export class WrongPassphraseError extends Error {
  constructor() {
    super('Wrong passphrase');
  }
}

/** Decrypts the server's backup and installs the key pair in this browser. */
export async function restoreKeyBackup(passphrase: string): Promise<void> {
  const res = await api.get<{
    version: number;
    salt: string;
    iterations: number;
    data: string;
    fingerprint: string;
  }>('/key-backup');
  const backup = res.data;
  if (backup.version !== BACKUP_VERSION) throw new Error('This backup was made by a newer version of the app.');

  const packed = fromBase64(backup.data);
  const key = await deriveBackupKey(passphrase, fromBase64(backup.salt), backup.iterations);

  let plaintext: ArrayBuffer;
  try {
    plaintext = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: packed.slice(0, 12) },
      key,
      packed.slice(12),
    );
  } catch {
    throw new WrongPassphraseError();
  }

  const pair = JSON.parse(new TextDecoder().decode(plaintext)) as Partial<StoredKeyPair>;
  if (!pair.publicKeyJwk?.n || !pair.privateKeyJwk?.d) throw new Error('The backup is damaged.');
  if ((await fingerprintOf(pair.publicKeyJwk)) !== backup.fingerprint) throw new Error('The backup is damaged.');

  localStorage.setItem(
    STORAGE_KEYS.RSA_KEYS,
    JSON.stringify({ publicKeyJwk: pair.publicKeyJwk, privateKeyJwk: pair.privateKeyJwk }),
  );
  localStorage.setItem(BACKED_UP_FINGERPRINT_KEY, backup.fingerprint);
}

export async function deleteKeyBackup(): Promise<void> {
  await api.delete('/key-backup');
  localStorage.removeItem(BACKED_UP_FINGERPRINT_KEY);
}
