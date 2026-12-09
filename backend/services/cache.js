/**
 * Bounded in-memory TTL cache for non-personalized, destination-scoped metadata
 * (e.g., Unsplash destination photography and short-lived weather telemetry).
 * Never used for personalized AI itineraries.
 */
export class TTLCache {
  constructor({ ttlMs, maxEntries = 500 }) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return undefined;

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }

    // Refresh insertion order for LRU eviction behavior
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value, customTtlMs) {
    const ttl = typeof customTtlMs === "number" ? customTtlMs : this.ttlMs;
    if (ttl <= 0) return;

    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttl,
    });
  }

  clear() {
    this.store.clear();
  }

  get size() {
    return this.store.size;
  }
}

export function normalizeCacheKey(destination) {
  return String(destination || "").trim().toLowerCase();
}
