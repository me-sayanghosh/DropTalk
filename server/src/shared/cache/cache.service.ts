interface CacheItem<T> {
  value: T;
  expiresAt: number;
}

class CacheService {
  private cache = new Map<string, CacheItem<unknown>>();
  private stats = { hits: 0, misses: 0, keys: 0 };

  set<T>(key: string, value: T, ttlSeconds = 300): void {
    const expiresAt = Date.now() + ttlSeconds * 1000;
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
      const regex = new RegExp('^' + keyPattern.replace(/\*/g, '.*') + '$');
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
