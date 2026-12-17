import type { Message, Room } from '../../types';
import { api } from './api';
import {
  decryptRoomKey,
  decryptRoomText,
  encryptRoomKey,
  encryptText,
  generateRoomKey,
  getPublicKeyJwk,
  getRoomKey,
  getUserKeyPair,
  storeRoomKey,
} from './crypto';
import { getKeyBackupStatus, hasLocalKeyPair } from './keyBackup';
import { keyFingerprint, publishIdentityKey, getKeyTrust, rememberSeenKey } from './safetyNumber';
import { applyExtras, openExtras } from './sealedExtras';

/**
 * End-to-end encryption for direct messages.
 *
 * Unlike a channel, a DM has exactly two people and the sender already knows the
 * recipient, so the sender creates the room key, wraps it with both public keys and sends
 * the envelopes together with the first (already encrypted) message. Nobody has to be
 * online for a key exchange. DMs that existed before this was added stay plaintext.
 */

export const DM_NOT_ENCRYPTED = 'dm-not-encrypted';

/** Make sure other people can find this device's public key to start encrypted DMs. */
export async function publishOwnIdentityKey(): Promise<void> {
  try {
    // With no key on this device but a backup on the server, the user is about to restore
    // their old key. Generating and publishing a new one now would replace it.
    if (!hasLocalKeyPair() && (await getKeyBackupStatus()).exists) return;
    const jwk = await getPublicKeyJwk();
    if (jwk) await publishIdentityKey(jwk);
  } catch {
    // Offline or signed out: try again on the next start.
  }
}

export interface PreparedDM {
  aesKey: CryptoKey;
  selfKey: string;
  partnerKey: string;
  /** Set when the partner's key differs from the one seen before. */
  partnerKeyChanged: boolean;
}

/** Returns null when the recipient has not published a key yet (plaintext fallback). */
export async function prepareEncryptedDM(partnerId: string): Promise<PreparedDM | null> {
  const mine = await getPublicKeyJwk();
  if (!mine) return null;
  const res = await api.get<{ publicKeyJwk: JsonWebKey | null }>(`/identity-key/${partnerId}`);
  const theirs = res.data.publicKeyJwk;
  if (!theirs) return null;

  const fingerprint = await keyFingerprint(theirs);
  const trust = getKeyTrust(partnerId, fingerprint);
  if (trust === 'unverified') rememberSeenKey(partnerId, fingerprint);

  const aesKey = await generateRoomKey();
  return {
    aesKey,
    selfKey: await encryptRoomKey(mine, aesKey),
    partnerKey: await encryptRoomKey(theirs, aesKey),
    partnerKeyChanged: trust === 'changed',
  };
}

/**
 * Loads this DM's room key from the server's envelope for us. Resolves to whether we hold
 * a key. Uses the REST endpoint because conversations other than the open one have not
 * been joined over the socket.
 */
export async function ensureDmKey(roomId: string): Promise<boolean> {
  if (getRoomKey(roomId)) return true;
  try {
    const res = await api.get<{ encryptedKeys?: Array<{ key: string; epoch?: number }> }>(`/rooms/${roomId}/keys`);
    const { privateKey } = await getUserKeyPair();
    for (const envelope of res.data.encryptedKeys || []) {
      try {
        storeRoomKey(roomId, await decryptRoomKey(privateKey, envelope.key), envelope.epoch || 1);
      } catch {
        // Wrapped for a key pair this device no longer has.
      }
    }
  } catch {
    // Offline or not a participant.
  }
  return Boolean(getRoomKey(roomId));
}

export function isEncryptedDM(room: Pick<Room, 'isDM' | 'dmEncrypted'> | null | undefined): boolean {
  return Boolean(room?.isDM !== false && room?.dmEncrypted);
}

export async function encryptDmText(roomId: string, text: string): Promise<string> {
  const key = getRoomKey(roomId);
  if (!key) throw new Error(DM_NOT_ENCRYPTED);
  return encryptText(key, text);
}

/**
 * A conversation upgraded from plaintext keeps its old messages as they were. They are
 * recognised by being older than the upgrade; a short grace period after it covers a
 * message that was sent just as the switch happened.
 */
const plainHistoryUntil: Record<string, number> = {};
const UPGRADE_GRACE_MS = 10_000;

export function noteDmUpgrade(roomId: string, upgradedAt?: string | null): void {
  const at = upgradedAt ? Date.parse(upgradedAt) : NaN;
  if (!Number.isNaN(at)) plainHistoryUntil[roomId] = at;
}

function isPlainHistory(roomId: string, message: Message, grace = 0): boolean {
  const until = plainHistoryUntil[roomId];
  const created = message.createdAt ? Date.parse(message.createdAt) : NaN;
  return Boolean(until) && !Number.isNaN(created) && created < until + grace;
}

async function safeDecrypt(roomId: string, value: string, keepRawOnFailure = false): Promise<string> {
  try {
    return await decryptRoomText(roomId, value);
  } catch {
    return keepRawOnFailure ? value : '[decryption failed]';
  }
}

/**
 * Switches an older plain conversation to end-to-end encryption: makes a room key, wraps
 * it for both people and tells the server. Refuses if the other person has no key yet or
 * their key changed since it was last seen.
 */
export async function upgradeDmToEncrypted(room: Pick<Room, 'id' | 'partner'>): Promise<Room> {
  const partnerId = room.partner?.id;
  if (!partnerId) throw new Error('Could not find the other person in this chat.');
  const prepared = await prepareEncryptedDM(partnerId);
  if (!prepared) {
    throw new Error("They haven't set up encryption yet. Ask them to open DropTalk once, then try again.");
  }
  if (prepared.partnerKeyChanged) {
    throw new Error('Their encryption key changed. Verify their safety number before turning encryption on.');
  }
  const res = await api.post<{ room: Room }>(`/dm/${room.id}/encrypt`, {
    encryption: { selfKey: prepared.selfKey, partnerKey: prepared.partnerKey },
  });
  storeRoomKey(room.id, prepared.aesKey, 1);
  noteDmUpgrade(room.id, res.data.room?.dmEncryptedAt);
  return res.data.room;
}

/** Decrypts the text of a DM message (and of the message it replies to). */
export async function decryptDmMessage(roomId: string, message: Message): Promise<Message> {
  if (message.deleted) return message;
  if (isPlainHistory(roomId, message)) return message;
  if (!getRoomKey(roomId)) {
    return message.text ? { ...message, text: '🔒 Waiting for the encryption key…' } : message;
  }
  let next: Message = { ...message };
  if (message.text) next.text = await safeDecrypt(roomId, message.text, isPlainHistory(roomId, message, UPGRADE_GRACE_MS));
  if (message.extras) next = applyExtras(next, await openExtras(roomId, message.extras));
  const reply = (message as { replyToData?: { text?: string } | null }).replyToData;
  if (reply?.text) {
    // A reply may quote a message from the plain history of an upgraded chat.
    const keepRaw = Boolean(plainHistoryUntil[roomId]);
    (next as { replyToData?: unknown }).replyToData = { ...reply, text: await safeDecrypt(roomId, reply.text, keepRaw) };
  }
  return next;
}

export async function decryptDmMessages(roomId: string, messages: Message[]): Promise<Message[]> {
  return Promise.all(messages.map((m) => decryptDmMessage(roomId, m)));
}

/**
 * Starts a DM, encrypting the first message when the recipient has a key. Used everywhere
 * a conversation is created so none of them can create a plaintext one by accident.
 */
export async function startDM(
  toUserId: string,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<{ room: Room; message?: Message; encrypted: boolean; partnerKeyChanged: boolean }> {
  let prepared: PreparedDM | null = null;
  try {
    prepared = await prepareEncryptedDM(toUserId);
  } catch {
    prepared = null;
  }

  const body: Record<string, unknown> = { toUserId, text, ...extra };
  if (prepared) {
    body.text = await encryptText(prepared.aesKey, text);
    body.encryption = { selfKey: prepared.selfKey, partnerKey: prepared.partnerKey };
  }

  let res;
  try {
    res = await api.post<{ room: Room; message?: Message }>('/dm/send', body);
  } catch (err) {
    const data = (err as { response?: { status?: number; data?: { code?: string } } }).response;
    if (data?.status === 409 && data.data?.code === 'dm_exists') {
      return sendIntoExistingDM(toUserId, text, extra);
    }
    throw err;
  }
  const room = res.data.room;
  if (prepared && room?.dmEncrypted) {
    storeRoomKey(room.id, prepared.aesKey, 1);
  }
  return {
    room,
    message: res.data.message,
    encrypted: Boolean(room?.dmEncrypted),
    partnerKeyChanged: Boolean(prepared?.partnerKeyChanged),
  };
}

/** Send a message into a conversation we already know, encrypting it when the DM is encrypted. */
export async function sendToConversation(
  room: Pick<Room, 'id' | 'dmEncrypted'>,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<Message | undefined> {
  let body: Record<string, unknown> = { text, ...extra };
  if (room.dmEncrypted) {
    if (!(await ensureDmKey(room.id))) {
      throw new Error("This conversation is encrypted and this device doesn't have its key yet.");
    }
    body = { ...body, text: await encryptDmText(room.id, text) };
  }
  const res = await api.post<{ message?: Message }>(`/dm/${room.id}/messages`, body);
  return res.data.message;
}

/** The conversation already exists: send with its own key (or plaintext, for an older DM). */
async function sendIntoExistingDM(
  toUserId: string,
  text: string,
  extra: Record<string, unknown>,
): Promise<{ room: Room; message?: Message; encrypted: boolean; partnerKeyChanged: boolean }> {
  const list = await api.get<{ conversations?: Room[] }>('/dm/conversations');
  const room = (list.data.conversations || []).find((c) => c.partner?.id === toUserId);
  if (!room) throw new Error('Could not open the existing conversation.');

  const encrypted = Boolean(room.dmEncrypted);
  const message = await sendToConversation(room, text, extra);
  return { room, message, encrypted, partnerKeyChanged: false };
}
