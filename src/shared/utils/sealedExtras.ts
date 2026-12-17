import type { Message } from '../../types';
import { decryptRoomText, encryptText, getRoomKey } from './crypto';

/**
 * What a message is made of (a caption, a map location, a voice note's waveform) says a
 * lot even when its text is encrypted. In encrypted chats the sender seals those details
 * into one blob that the server stores without being able to read.
 */
export interface MessageExtras {
  caption?: string;
  location?: Message['location'];
  voiceDuration?: number;
  voiceWaveform?: number[];
}

export function hasExtras(extras: MessageExtras): boolean {
  return Boolean(
    extras.caption || extras.location || extras.voiceDuration || (extras.voiceWaveform && extras.voiceWaveform.length),
  );
}

/** Returns the sealed blob, or undefined when there is nothing to hide. */
export async function sealExtras(roomId: string, extras: MessageExtras): Promise<string | undefined> {
  if (!hasExtras(extras)) return undefined;
  const key = getRoomKey(roomId);
  if (!key) throw new Error('Encryption key not ready yet.');
  return encryptText(key, JSON.stringify(extras));
}

export async function openExtras(roomId: string, sealed: string): Promise<MessageExtras | null> {
  try {
    return JSON.parse(await decryptRoomText(roomId, sealed)) as MessageExtras;
  } catch {
    return null;
  }
}

/** Puts opened extras back onto a message as its normal readable fields. */
export function applyExtras(message: Message, extras: MessageExtras | null | undefined): Message {
  if (!extras) return message;
  return {
    ...message,
    ...(extras.caption ? { caption: extras.caption } : {}),
    ...(extras.location ? { location: extras.location } : {}),
    ...(extras.voiceDuration ? { voiceDuration: extras.voiceDuration } : {}),
    ...(extras.voiceWaveform?.length ? { voiceWaveform: extras.voiceWaveform } : {}),
  };
}
