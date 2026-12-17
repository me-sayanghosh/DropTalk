import { Router } from 'express';
import { requireAuth } from '../../shared/middleware/auth';
import { checkSocketRateLimit } from '../../shared/middleware/rateLimit';
import { getErrorMessage } from '../../shared/utils/helpers';
import { User } from '../auth/user.model';

/**
 * Encrypted backup of a user's end-to-end encryption key pair.
 *
 * The browser encrypts its RSA key pair with a key derived from a passphrase (PBKDF2 +
 * AES-GCM) and uploads only the result. The server stores it as an opaque blob and cannot
 * read it: it lets someone who logged out, or who signs in on a new device, get their
 * keys back (and with them every room key wrapped for them) by typing the passphrase.
 */

const MIN_ITERATIONS = 300_000;
const MAX_ITERATIONS = 5_000_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

const router = Router();
router.use(requireAuth);

interface BackupBody {
  version?: unknown;
  salt?: unknown;
  iterations?: unknown;
  data?: unknown;
  fingerprint?: unknown;
}

function validate(body: BackupBody) {
  const { version, salt, iterations, data, fingerprint } = body || {};
  if (version !== 1) return 'unsupported backup version';
  if (typeof salt !== 'string' || salt.length < 16 || salt.length > 64 || !BASE64.test(salt)) return 'invalid salt';
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < MIN_ITERATIONS ||
    iterations > MAX_ITERATIONS
  ) {
    return `iterations must be between ${MIN_ITERATIONS} and ${MAX_ITERATIONS}`;
  }
  if (typeof data !== 'string' || data.length < 64 || data.length > 20_000 || !BASE64.test(data)) return 'invalid backup data';
  if (typeof fingerprint !== 'string' || !HEX_SHA256.test(fingerprint)) return 'invalid fingerprint';
  return null;
}

router.get('/status', async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('+keyBackup').lean();
    const backup = user?.keyBackup;
    res.json(
      backup
        ? { exists: true, createdAt: backup.createdAt, fingerprint: backup.fingerprint }
        : { exists: false },
    );
  } catch (err) {
    console.error('[key-backup] status error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/', async (req, res) => {
  try {
    // The blob is protected only by the passphrase, so make bulk guessing through a
    // stolen session no cheaper than it has to be.
    const allowed = await checkSocketRateLimit(req.user.id, 'key-backup-read', { windowMs: 60_000, max: 10 });
    if (!allowed) return res.status(429).json({ error: 'too many attempts, try again in a minute' });

    const user = await User.findById(req.user.id).select('+keyBackup').lean();
    if (!user?.keyBackup) return res.status(404).json({ error: 'no key backup' });
    const { version, salt, iterations, data, fingerprint, createdAt } = user.keyBackup;
    res.json({ version, salt, iterations, data, fingerprint, createdAt });
  } catch (err) {
    console.error('[key-backup] read error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/', async (req, res) => {
  try {
    const problem = validate(req.body);
    if (problem) return res.status(400).json({ error: problem });

    const { version, salt, iterations, data, fingerprint } = req.body as Required<BackupBody>;
    const createdAt = new Date();
    await User.updateOne(
      { _id: req.user.id },
      { $set: { keyBackup: { version, salt, iterations, data, fingerprint, createdAt } } },
    );
    res.json({ ok: true, createdAt, fingerprint });
  } catch (err) {
    console.error('[key-backup] store error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/', async (req, res) => {
  try {
    await User.updateOne({ _id: req.user.id }, { $unset: { keyBackup: '' } });
    res.json({ ok: true });
  } catch (err) {
    console.error('[key-backup] delete error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
