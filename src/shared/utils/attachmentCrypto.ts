import type { Attachment } from '../../types';
import { api } from './api';
import { getMediaUrl } from './constants';
import {
  decryptRoomBytes,
  decryptRoomText,
  encryptBytes,
  encryptText,
  getRoomKey,
  isRoomKeyStale,
} from './crypto';

type FileKind = Attachment['fileType'];

interface AttachmentMeta {
  filename: string;
  mimeType: string;
  fileType: FileKind;
  size: number;
}

function inferFileType(mimeType: string, filename: string): FileKind {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'image';
  if (['mp4', 'webm', 'mov'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'ogg', 'm4a', 'aac'].includes(ext)) return 'audio';
  return 'document';
}

/**
 * Upload a file. With `encryptForRoomId` the file is encrypted in the browser with the
 * room key first, so the server only ever stores ciphertext and never learns the real
 * filename or type (those travel encrypted in `meta`).
 */
export async function uploadAttachment(file: File, encryptForRoomId?: string | null): Promise<Attachment | null> {
  const formData = new FormData();

  if (!encryptForRoomId) {
    formData.append('file', file);
    const res = await api.post('/upload', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
    return res.data?.attachment || null;
  }

  const key = getRoomKey(encryptForRoomId);
  if (!key || isRoomKeyStale(encryptForRoomId)) {
    throw new Error('Encryption key not ready yet. Please wait a moment and try again.');
  }

  const fileType = inferFileType(file.type, file.name);
  const sealed = await encryptBytes(key, await file.arrayBuffer());
  const meta = await encryptText(
    key,
    JSON.stringify({ filename: file.name, mimeType: file.type, fileType, size: file.size } satisfies AttachmentMeta),
  );

  formData.append('file', new File([sealed as BlobPart], 'encrypted.enc', { type: 'application/octet-stream' }));
  const res = await api.post('/upload/encrypted', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
  const uploaded: Attachment | undefined = res.data?.attachment;
  if (!uploaded) return null;

  return {
    ...uploaded,
    // Real details are kept client-side only, for the composer chip and the sender's preview.
    filename: file.name,
    fileType,
    mimeType: file.type,
    size: file.size,
    encrypted: true,
    meta,
    localPreviewUrl: fileType === 'document' ? undefined : URL.createObjectURL(file),
  };
}

/** What gets sent to the server: an encrypted file reveals nothing but its ciphertext location. */
export function toWireAttachment(att: Attachment): Attachment {
  if (!att.encrypted) return att;
  return {
    url: att.url,
    filename: 'encrypted',
    fileType: 'document',
    mimeType: 'application/octet-stream',
    size: att.size,
    encrypted: true,
    meta: att.meta,
  };
}

const resolved = new Map<string, Promise<Attachment>>();

/**
 * Download and decrypt an encrypted attachment. Returns an attachment whose url is a
 * local object URL and whose name/type are the real ones. Cached per file.
 */
export function resolveEncryptedAttachment(roomId: string, att: Attachment): Promise<Attachment> {
  if (!att.encrypted) return Promise.resolve(att);
  if (att.localPreviewUrl) return Promise.resolve({ ...att, url: att.localPreviewUrl });

  const cached = resolved.get(att.url);
  if (cached) return cached;

  const job = (async () => {
    if (!att.meta) throw new Error('missing attachment metadata');
    const meta = JSON.parse(await decryptRoomText(roomId, att.meta)) as AttachmentMeta;
    const response = await fetch(getMediaUrl(att.url));
    if (!response.ok) throw new Error(`download failed (${response.status})`);
    const plain = await decryptRoomBytes(roomId, await response.arrayBuffer());
    const blob = new Blob([plain], { type: meta.mimeType || 'application/octet-stream' });
    return {
      ...att,
      url: URL.createObjectURL(blob),
      filename: meta.filename || 'file',
      fileType: meta.fileType || 'document',
      mimeType: meta.mimeType,
      size: meta.size,
    };
  })();

  resolved.set(att.url, job);
  // Don't cache failures: the key may simply not have arrived yet.
  job.catch(() => resolved.delete(att.url));
  return job;
}
