interface CacheItem<T> {
  value: T;
  expiresAt: number;
}

const MAX_CACHE_ENTRIES = 2000;

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

class CacheService {
  private cache = new Map<string, CacheItem<unknown>>();
  private stats = { hits: 0, misses: 0, keys: 0 };

  set<T>(key: string, value: T, ttlSeconds = 300): void {
    const now = Date.now();
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      for (const [k, v] of this.cache) {
        if (now > v.expiresAt) this.cache.delete(k);
      }
      while (this.cache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) break;
        this.cache.delete(oldestKey);
      }
    }
    const expiresAt = now + ttlSeconds * 1000;
    this.cache.set(key, { value, expiresAt });
    this.stats.keys = this.cache.size;
  }

  get<T = unknown>(key: string): T | null {
    const item = this.cache.get(key);
    if (!item) {
      this.stats.misses++;
      return null;
    }

    if (Date.now() > item.expiresAt) {
      this.cache.delete(key);
      this.stats.misses++;
      this.stats.keys = this.cache.size;
      return null;
    }

    this.stats.hits++;
    return item.value as T;
  }

  delete(keyPattern: string): void {
    if (!keyPattern.includes('*')) {
      this.cache.delete(keyPattern);
    } else {
      const regex = wildcardToRegex(keyPattern);
      for (const key of this.cache.keys()) {
        if (regex.test(key)) {
          this.cache.delete(key);
        }
      }
    }
    this.stats.keys = this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.stats.keys = 0;
  }

  getStats() {
    return {
      ...this.stats,
      size: this.cache.size,
    };
  }
}

export const cacheService = new CacheService();
