import { useEffect, useState } from 'react';
import type { Attachment } from '../../../types';
import { getRoomKeyEpoch } from '../../../shared/utils/crypto';
import { resolveEncryptedAttachment } from '../../../shared/utils/attachmentCrypto';

export type ResolvedAttachmentState =
  | { status: 'ready'; attachment: Attachment }
  | { status: 'loading' }
  | { status: 'error' };

/**
 * Plain attachments pass straight through. Encrypted ones are downloaded and decrypted
 * with the room key once it is available.
 */
export function useResolvedAttachment(att: Attachment, roomId?: string | null): ResolvedAttachmentState {
  const [state, setState] = useState<ResolvedAttachmentState>({ status: 'loading' });
  // Re-run when a (newer) room key arrives.
  const keyEpoch = roomId ? getRoomKeyEpoch(roomId) : 0;

  useEffect(() => {
    if (!att.encrypted) return;
    if (!roomId) {
      setState({ status: 'error' });
      return;
    }
    let cancelled = false;
    setState({ status: 'loading' });
    resolveEncryptedAttachment(roomId, att)
      .then((attachment) => !cancelled && setState({ status: 'ready', attachment }))
      .catch(() => !cancelled && setState({ status: 'error' }));
    return () => {
      cancelled = true;
    };
  }, [att.url, att.encrypted, att.meta, att.localPreviewUrl, roomId, keyEpoch]);

  if (!att.encrypted) return { status: 'ready', attachment: att };
  return state;
}
