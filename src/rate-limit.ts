/** Sliding-window request counter: timestamps per client key, oldest first. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  /** True while the client is within its per-minute budget; records the hit when allowed. */
  allow(key: string, limitRpm: number, now = Date.now()): boolean {
    if (!(limitRpm > 0)) return true;
    const windowStart = now - 60_000;
    const list = (this.hits.get(key) || []).filter((at) => at > windowStart);
    if (list.length >= limitRpm) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }

  /** Seconds until the oldest hit leaves the window, so Retry-After is meaningful. */
  retryAfterSeconds(key: string, now = Date.now()): number {
    const list = this.hits.get(key) || [];
    if (!list.length) return 1;
    const oldest = Math.min(...list);
    return Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
  }

  /** Drop empty or stale keys so a long-running proxy does not grow the map forever. */
  prune(now = Date.now()): void {
    const windowStart = now - 60_000;
    for (const [key, list] of this.hits) {
      const fresh = list.filter((at) => at > windowStart);
      if (!fresh.length) this.hits.delete(key);
      else this.hits.set(key, fresh);
    }
  }
}
