import { STORAGE_KEYS } from './constants';

async function generateRSAKeyPair(): Promise<CryptoKeyPair> {
  return window.crypto.subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['encrypt', 'decrypt']
  );
}

async function exportKey(key: CryptoKey): Promise<JsonWebKey> {
  return window.crypto.subtle.exportKey('jwk', key);
}

async function importPublicKey(jwkObjOrStr: JsonWebKey | string): Promise<CryptoKey> {
  const jwk = typeof jwkObjOrStr === 'string' ? JSON.parse(jwkObjOrStr) : jwkObjOrStr;
  return window.crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt']
  );
}

async function importPrivateKey(jwkObjOrStr: JsonWebKey | string): Promise<CryptoKey> {
  const jwk = typeof jwkObjOrStr === 'string' ? JSON.parse(jwkObjOrStr) : jwkObjOrStr;
  return window.crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt']
  );
}

export async function getUserKeyPair(): Promise<CryptoKeyPair | { publicKey: CryptoKey; privateKey: CryptoKey }> {
  if (typeof window === 'undefined') {
    throw new Error('Crypto API is only available in the browser.');
  }

  const stored = localStorage.getItem(STORAGE_KEYS.RSA_KEYS);
  if (stored) {
    const { publicKeyJwk, privateKeyJwk } = JSON.parse(stored);
    const publicKey = await importPublicKey(publicKeyJwk);
    const privateKey = await importPrivateKey(privateKeyJwk);
    return { publicKey, privateKey };
  }

  const keyPair = await generateRSAKeyPair();
  const publicKeyJwk = await exportKey(keyPair.publicKey);
  const privateKeyJwk = await exportKey(keyPair.privateKey);
  localStorage.setItem(STORAGE_KEYS.RSA_KEYS, JSON.stringify({ publicKeyJwk, privateKeyJwk }));
  return keyPair;
}

export async function getPublicKeyJwk(): Promise<JsonWebKey | null> {
  if (typeof window === 'undefined') return null;

  const stored = localStorage.getItem(STORAGE_KEYS.RSA_KEYS);
  if (stored) {
    return JSON.parse(stored).publicKeyJwk;
  }
  const keyPair = await generateRSAKeyPair();
  const publicKeyJwk = await exportKey(keyPair.publicKey);
  const privateKeyJwk = await exportKey(keyPair.privateKey);
  localStorage.setItem(STORAGE_KEYS.RSA_KEYS, JSON.stringify({ publicKeyJwk, privateKeyJwk }));
  return publicKeyJwk;
}

export async function encryptRoomKey(publicKeyJwk: JsonWebKey | string, aesKey: CryptoKey): Promise<string> {
  const publicKey = await importPublicKey(publicKeyJwk);
  const rawKey = await window.crypto.subtle.exportKey('raw', aesKey);
  const encrypted = await window.crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, rawKey);
  return btoa(String.fromCharCode(...new Uint8Array(encrypted)));
}

export async function decryptRoomKey(privateKey: CryptoKey, encryptedBase64: string): Promise<CryptoKey> {
  const binary = atob(encryptedBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const rawKey = await window.crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, bytes);
  // Extractable on purpose: a member must be able to re-wrap the room key for people who
  // join later and for the next member who asks for it. With `false`, exportKey throws
  // and only the key's original creator could ever share it.
  return window.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
}

export async function generateRoomKey(): Promise<CryptoKey> {
  return window.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function encryptText(aesKey: CryptoKey, plaintext: string): Promise<string> {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encoded);
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return btoa(String.fromCharCode(...combined));
}

export async function decryptText(aesKey: CryptoKey, ciphertextBase64: string): Promise<string> {
  const binary = atob(ciphertextBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const iv = bytes.slice(0, 12);
  const ciphertext = bytes.slice(12);
  const decrypted = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ciphertext);
  return new TextDecoder().decode(decrypted);
}

// Each room has a keyring: one AES key per epoch. A new epoch starts whenever a member
// is removed, so new messages use a key the removed member never received, while the
// older keys stay around to read history.
export async function encryptBytes(aesKey: CryptoKey, data: ArrayBuffer): Promise<Uint8Array> {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, data);
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return combined;
}

const roomKeyrings: Record<string, Map<number, CryptoKey>> = {};
// The newest epoch we know the room has reached, which can be ahead of our keyring.
const roomEpochs: Record<string, number> = {};

export function storeRoomKey(roomId: string, aesKey: CryptoKey, epoch = 1): void {
  if (!roomKeyrings[roomId]) roomKeyrings[roomId] = new Map();
  roomKeyrings[roomId].set(epoch, aesKey);
  if ((roomEpochs[roomId] || 0) < epoch) roomEpochs[roomId] = epoch;
}

export function getRoomKeyEpoch(roomId?: string | null): number {
  const ring = roomId ? roomKeyrings[roomId] : undefined;
  return ring && ring.size ? Math.max(...ring.keys()) : 0;
}

/** The newest key we hold, which is the one new messages must be encrypted with. */
export function getRoomKey(roomId?: string | null): CryptoKey | null {
  if (!roomId) return null;
  const epoch = getRoomKeyEpoch(roomId);
  return epoch ? roomKeyrings[roomId].get(epoch) || null : null;
}

export function getRoomKeyring(roomId: string): Array<{ epoch: number; key: CryptoKey }> {
  const ring = roomKeyrings[roomId];
  if (!ring) return [];
  return [...ring.entries()].sort((a, b) => a[0] - b[0]).map(([epoch, key]) => ({ epoch, key }));
}

/** Record that the room has moved to `epoch`; sending pauses until we hold that key. */
export function noteRoomEpoch(roomId: string, epoch?: number | null): void {
  if (epoch && epoch > (roomEpochs[roomId] || 0)) roomEpochs[roomId] = epoch;
}

/** True when the room has rotated to a key we have not received yet. */
export function isRoomKeyStale(roomId?: string | null): boolean {
  if (!roomId) return false;
  return getRoomKeyEpoch(roomId) < (roomEpochs[roomId] || 0);
}

/** Decrypt with the newest key first, falling back to older epochs. */
export async function decryptRoomText(roomId: string, ciphertextBase64: string): Promise<string> {
  const ring = getRoomKeyring(roomId).reverse();
  if (ring.length === 0) throw new Error('no room key');
  let lastError: unknown;
  for (const { key } of ring) {
    try {
      return await decryptText(key, ciphertextBase64);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** Decrypt file bytes (iv + ciphertext), trying the newest room key first. */
export async function decryptRoomBytes(roomId: string, data: ArrayBuffer): Promise<ArrayBuffer> {
  const ring = getRoomKeyring(roomId).reverse();
  if (ring.length === 0) throw new Error('no room key');
  const bytes = new Uint8Array(data);
  const iv = bytes.slice(0, 12);
  const ciphertext = bytes.slice(12);
  let lastError: unknown;
  for (const { key } of ring) {
    try {
      return await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export function clearRoomKey(roomId: string): void {
  delete roomKeyrings[roomId];
  delete roomEpochs[roomId];
}

export function clearAllCryptoKeys(): void {
  if (typeof window !== 'undefined') {
    localStorage.removeItem(STORAGE_KEYS.RSA_KEYS);
  }
  for (const k in roomKeyrings) delete roomKeyrings[k];
  for (const k in roomEpochs) delete roomEpochs[k];
}
