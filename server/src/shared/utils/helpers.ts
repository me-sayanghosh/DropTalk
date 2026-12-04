export function parseExpiry(str: string): number {
  const match = str.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 7 * 24 * 60 * 60 * 1000;
  const val = parseInt(match[1], 10);
  const unit = match[2] as 's' | 'm' | 'h' | 'd';
  const multipliers: Record<'s' | 'm' | 'h' | 'd', number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return val * multipliers[unit];
}

export function escapeRegex(str: string): string {
  return str.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
}

export function generateKeyId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function generateAutoUsername(): string {
  return `user_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function getErrorMessage(err: unknown, fallback = 'Internal server error'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
