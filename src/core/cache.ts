import { systemClock, type Clock } from "./types.js";

export interface TtlCacheOptions<T> {
  /** Byte budget across all entries (sized by `sizeOf`); past it the oldest entries go first. */
  maxBytes?: number;
  /** The size of one value in bytes (an estimate is fine); required for `maxBytes` to apply. */
  sizeOf?: (value: T) => number;
}

/** Small in-process TTL cache with oldest-first eviction (reads refresh recency) and an optional byte budget. */
export class TtlCache<T = unknown> {
  private readonly data = new Map<string, { expires: number; value: T; size: number }>();
  private bytes = 0;

  constructor(
    private readonly maxEntries = 512,
    private readonly clock: Clock = systemClock,
    private readonly opts: TtlCacheOptions<T> = {},
  ) {}

  get(key: string): T | undefined {
    const item = this.data.get(key);
    if (!item) return undefined;
    if (this.clock.now() >= item.expires) {
      this.drop(key);
      return undefined;
    }
    this.data.delete(key);
    this.data.set(key, item);
    return item.value;
  }

  set(key: string, value: T, ttlS: number): void {
    if (!(ttlS > 0)) return;
    this.drop(key);
    const { maxBytes, sizeOf } = this.opts;
    const size = maxBytes !== undefined && sizeOf ? sizeOf(value) : 0;
    if (maxBytes !== undefined && size > maxBytes) return; // larger than the whole budget: not cached
    this.data.set(key, { expires: this.clock.now() + ttlS * 1000, value, size });
    this.bytes += size;
    if (maxBytes !== undefined && this.bytes > maxBytes) this.dropExpired();
    while (this.data.size > this.maxEntries || (maxBytes !== undefined && this.bytes > maxBytes)) {
      this.drop(this.data.keys().next().value as string);
    }
  }

  clear(): void {
    this.data.clear();
    this.bytes = 0;
  }

  private drop(key: string): void {
    const item = this.data.get(key);
    if (!item) return;
    this.data.delete(key);
    this.bytes -= item.size;
  }

  private dropExpired(): void {
    const now = this.clock.now();
    for (const [k, v] of this.data) if (now >= v.expires) this.drop(k);
  }
}
