import fs from 'fs/promises';
import path from 'path';
import { Message } from '../messages/message.model';
import { User } from '../auth/user.model';
import { Room } from '../rooms/room.model';
import { Status } from '../status/status.model';
import { getErrorMessage } from '../../shared/utils/helpers';

/**
 * Uploaded files used to outlive everything that referenced them: expired disappearing
 * messages, deleted messages and deleted rooms left their files in /uploads forever.
 * These helpers delete a file once nothing references it any more.
 */

export const UPLOADS_DIR = process.env.VERCEL ? path.join('/tmp', 'uploads') : path.join(process.cwd(), 'uploads');

const UPLOAD_URL = /^\/uploads\/([A-Za-z0-9._-]+)$/;
const SWEEP_BATCH = 200;
const SWEEP_INTERVAL_MS = 30_000;

export function attachmentUrls(attachments: Array<{ url?: string | null }> | null | undefined): string[] {
  return (attachments || []).map((a) => a.url || '').filter((u) => UPLOAD_URL.test(u));
}

async function isReferenced(url: string): Promise<boolean> {
  const [message, user, room, status] = await Promise.all([
    Message.exists({ 'attachments.url': url }),
    User.exists({ profileImage: url }),
    Room.exists({ groupIcon: url }),
    Status.exists({ mediaUrl: url }),
  ]);
  return Boolean(message || user || room || status);
}

/** Deletes the given upload URLs from disk unless something still points at them. */
export async function deleteUnreferencedUploads(urls: Iterable<string>): Promise<number> {
  let removed = 0;
  for (const url of new Set(urls)) {
    const match = UPLOAD_URL.exec(url);
    if (!match) continue;
    try {
      // A forwarded message shares the file with the original, so only delete orphans.
      if (await isReferenced(url)) continue;
      const target = path.join(UPLOADS_DIR, match[1]);
      if (path.dirname(target) !== UPLOADS_DIR) continue;
      await fs.unlink(target);
      removed++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[uploads] cleanup failed for', url, getErrorMessage(err));
      }
    }
  }
  return removed;
}

/** Fire-and-forget variant for request handlers: cleanup must never fail the request. */
export function purgeUploadsInBackground(urls: Iterable<string>) {
  deleteUnreferencedUploads(urls).catch((err) => console.error('[uploads] cleanup error:', getErrorMessage(err)));
}

/** Deletes messages whose disappearing timer ran out, together with their files. */
export async function sweepExpiredMessages(now = new Date()): Promise<number> {
  let total = 0;
  for (;;) {
    const expired = await Message.find({ expiresAt: { $ne: null, $lte: now } })
      .select('_id attachments.url')
      .limit(SWEEP_BATCH)
      .lean();
    if (expired.length === 0) break;

    const urls = expired.flatMap((m) => attachmentUrls(m.attachments));
    await Message.deleteMany({ _id: { $in: expired.map((m) => m._id) } });
    // Documents first, then files: the reference check must no longer see these messages.
    await deleteUnreferencedUploads(urls);
    total += expired.length;
    if (expired.length < SWEEP_BATCH) break;
  }
  return total;
}

/**
 * The old schema let MongoDB's TTL monitor delete expired messages straight from
 * `expiresAt`, which leaves no chance to remove their files. Drop that index so the
 * sweeper does the deleting; `deleteAfter` remains as a TTL backstop.
 */
export async function dropLegacyMessageTtlIndex() {
  try {
    const indexes = await Message.collection.indexes();
    const legacy = indexes.find(
      (i) => i.key && Object.keys(i.key).length === 1 && i.key.expiresAt === 1 && i.expireAfterSeconds !== undefined,
    );
    if (legacy?.name) await Message.collection.dropIndex(legacy.name);
  } catch (err) {
    console.warn('[uploads] could not drop legacy TTL index:', getErrorMessage(err));
  }
}

export function startMessageSweeper(): () => void {
  dropLegacyMessageTtlIndex().catch(() => {});
  const run = () => sweepExpiredMessages().catch((err) => console.error('[sweeper] error:', getErrorMessage(err)));
  run();
  const timer = setInterval(run, SWEEP_INTERVAL_MS);
  return () => clearInterval(timer);
}
