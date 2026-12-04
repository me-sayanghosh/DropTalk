export const ROLE_HIERARCHY = { owner: 3, moderator: 2, member: 1 };
export const ROOM_TYPES = ['public', 'private', 'ephemeral'];
export const ROLES = ['owner', 'moderator', 'member'];
export const DEFAULT_ROOMS = [
  { name: 'general', type: 'public' },
  { name: 'random', type: 'public' },
  { name: 'lounge', type: 'public' },
];

export const JWT_SECRET = process.env.JWT_SECRET || 'droptalk_default_jwt_secret_dev_key';

export function getRuntimeJwtSecret(): string {
  if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET environment variable must be set in production');
  }
  return JWT_SECRET;
}

export const CORS_ORIGINS = (
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void
) => {
  if (!origin) return callback(null, true);

  const configured = [
    ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : []),
    ...(process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(',') : []),
  ]
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (configured.length === 0) {
    configured.push('http://localhost:5173', 'http://localhost:5174', 'http://localhost:5175', 'http://localhost:3000');
  }

  const cleanOrigin = origin.trim().replace(/\/$/, '');
  if (configured.includes(cleanOrigin)) return callback(null, true);

  // Allow localhost / 127.0.0.1 in any env, and LAN dev subnets outside production
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin)) {
    return callback(null, true);
  }
  if (
    process.env.NODE_ENV !== 'production' &&
    /^https?:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/.test(cleanOrigin)
  ) {
    return callback(null, true);
  }

  if (process.env.CORS_ORIGIN === '*' || process.env.NODE_ENV !== 'production') {
    return callback(null, true);
  }

  // Allow exact Vercel deployment & production hostnames for this project
  if (
    process.env.VERCEL_URL &&
    (cleanOrigin === `https://${process.env.VERCEL_URL}` || cleanOrigin === `http://${process.env.VERCEL_URL}`)
  ) {
    return callback(null, true);
  }
  if (
    process.env.VERCEL_PROJECT_PRODUCTION_URL &&
    cleanOrigin === `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
  ) {
    return callback(null, true);
  }

  if (process.env.NEXT_PUBLIC_SERVER_URL && cleanOrigin === process.env.NEXT_PUBLIC_SERVER_URL.replace(/\/$/, '')) {
    return callback(null, true);
  }

  callback(null, false);
};

export const TOKEN_EXPIRY = {
  access: process.env.ACCESS_TOKEN_EXPIRY || '15m',
  refresh: process.env.REFRESH_TOKEN_EXPIRY || '7d',
};

export const PRESENCE = {
  HEARTBEAT_TTL_MS: 60000,
  HEARTBEAT_REFRESH_MS: 30000,
  RECONCILE_INTERVAL_MS: 90000,
};

export const TYPING_TTL_MS = 3000;

export const MESSAGE_LIMITS = {
  default: 100,
  max: 500,
  backfillMax: 20,
  threadMax: 100,
};

export const USERNAME_REGEX = /^[a-zA-Z0-9_-]+$/;
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 24;
