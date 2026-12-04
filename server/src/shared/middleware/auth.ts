import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { getRuntimeJwtSecret } from '../utils/constants';
import { cacheService } from '../cache/cache.service';

interface JwtAuthPayload {
  sub?: unknown;
  username?: unknown;
}

export function markUserRevoked(userId: string): void {
  cacheService.set(`revoked:user:${userId}`, true, 900);
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ error: 'Missing bearer token' });
  }
  try {
    const payload = jwt.verify(token, getRuntimeJwtSecret()) as JwtAuthPayload;
    if (typeof payload.sub !== 'string' || !mongoose.Types.ObjectId.isValid(payload.sub)) {
      return res.status(401).json({ error: 'Invalid token subject' });
    }
    if (cacheService.get<boolean>(`revoked:user:${payload.sub}`)) {
      return res.status(401).json({ error: 'Account session has been revoked' });
    }
    req.user = {
      id: payload.sub,
      username: typeof payload.username === 'string' ? payload.username : '',
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}
