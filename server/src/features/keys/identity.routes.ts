import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../../shared/middleware/auth';
import { getErrorMessage } from '../../shared/utils/helpers';
import { User } from '../auth/user.model';

/**
 * A user's public E2EE key, published so other members can compare safety numbers.
 * Only the RSA public parameters are kept.
 */

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function sanitizePublicKeyJwk(raw: unknown): { kty: 'RSA'; n: string; e: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kty, n, e } = raw as Record<string, unknown>;
  if (kty !== 'RSA') return null;
  // 2048 to 4096 bit moduli encode to 342 to 683 base64url characters
  if (typeof n !== 'string' || n.length < 340 || n.length > 700 || !BASE64URL.test(n)) return null;
  if (typeof e !== 'string' || e.length > 8 || !BASE64URL.test(e)) return null;
  return { kty: 'RSA', n, e };
}

const router = Router();
router.use(requireAuth);

router.put('/', async (req, res) => {
  try {
    const jwk = sanitizePublicKeyJwk(req.body?.publicKeyJwk);
    if (!jwk) return res.status(400).json({ error: 'invalid public key' });
    await User.updateOne({ _id: req.user.id }, { $set: { publicKeyJwk: jwk, publicKeyUpdatedAt: new Date() } });
    res.json({ ok: true });
  } catch (err) {
    console.error('[identity] store error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Anyone can start a DM with anyone, so a user's public key has to be readable by any
// signed-in user to encrypt the first message to them. It is a public key.
router.get('/:userId', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.userId))) {
      return res.status(400).json({ error: 'invalid userId' });
    }
    const user = await User.findById(req.params.userId).select('+publicKeyJwk').lean();
    if (!user) return res.status(404).json({ error: 'user not found' });
    res.json({ publicKeyJwk: user.publicKeyJwk || null });
  } catch (err) {
    console.error('[identity] read error:', getErrorMessage(err));
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
