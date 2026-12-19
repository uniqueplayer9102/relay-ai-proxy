export interface KeyEntry {
  key: string;
  index: number;
}

export interface KeyLease extends KeyEntry {
  release: () => void;
}

interface CooldownEntry {
  until: number;
  /** Hard cooldowns (server-supplied Retry-After, or 402 quota) are not retried within the same request. */
  hard: boolean;
}

/**
 * Assigns one key per response and releases it when the response finishes.
 * Prefers the least-busy key. If every key is busy, it still assigns one
 * (rotating through the pool) instead of making the request wait.
 */
export class KeyLeaseManager {
  private readonly inUse = new Map<string, Map<string, number>>();
  private readonly rotation = new Map<string, number>();
  private readonly cooled = new Map<string, Map<string, CooldownEntry>>();

  /**
   * Park a key until now + ms (e.g. allowance exhausted upstream).
   * `hard` marks cooldowns the server explicitly asked for, which retries must respect.
   */
  cooldown(provider: string, key: string, ms: number, hard = false): void {
    if (!(ms > 0)) return;
    let entries = this.cooled.get(provider);
    if (!entries) {
      entries = new Map();
      this.cooled.set(provider, entries);
    }
    const until = Date.now() + ms;
    const existing = entries.get(key);
    if (!existing || existing.until < until) entries.set(key, { until, hard });
    else if (hard) existing.hard = true;
  }

  /** True while this key is parked after a rate-limit or quota response. */
  isCooled(provider: string, key: string): boolean {
    return (this.cooled.get(provider)?.get(key)?.until ?? 0) > Date.now();
  }

  /** True while this key is parked by a server-requested wait (Retry-After or 402 quota). */
  isHardCooled(provider: string, key: string): boolean {
    const entry = this.cooled.get(provider)?.get(key);
    return Boolean(entry && entry.hard && entry.until > Date.now());
  }

  /** Milliseconds left before this key can be leased normally again; 0 when not cooling. */
  remainingCooldown(provider: string, key: string): number {
    return Math.max(0, (this.cooled.get(provider)?.get(key)?.until ?? 0) - Date.now());
  }

  /** How many of the given keys are currently parked in cooldown. */
  cooledCount(provider: string, entries: KeyEntry[]): number {
    const map = this.cooled.get(provider);
    if (!map?.size) return 0;
    const now = Date.now();
    return entries.filter((entry) => (map.get(entry.key)?.until ?? 0) > now).length;
  }

  private counts(provider: string): Map<string, number> {
    let value = this.inUse.get(provider);
    if (!value) {
      value = new Map();
      this.inUse.set(provider, value);
    }
    return value;
  }

  acquire(provider: string, entries: KeyEntry[], signal?: AbortSignal): Promise<KeyLease> {
    if (!entries.length) return Promise.reject(new Error("No provider API keys are available."));
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Request aborted."));
    const counts = this.counts(provider);
    const now = Date.now();
    const cooledMap = this.cooled.get(provider);
    const uncooled = entries.filter((entry) => (cooledMap?.get(entry.key)?.until ?? 0) <= now);
    let pool = uncooled;
    if (!pool.length) {
      // Every key is parked: use the one(s) whose cooldown expires soonest.
      const soonest = Math.min(...entries.map((entry) => cooledMap?.get(entry.key)?.until ?? 0));
      pool = entries.filter((entry) => (cooledMap?.get(entry.key)?.until ?? 0) === soonest);
    }
    const minimum = Math.min(...pool.map((entry) => counts.get(entry.key) ?? 0));
    const leastBusy = pool.filter((entry) => (counts.get(entry.key) ?? 0) === minimum);
    const cursor = this.rotation.get(provider) ?? 0;
    const chosen = leastBusy[cursor % leastBusy.length];
    this.rotation.set(provider, cursor + 1);
    counts.set(chosen.key, (counts.get(chosen.key) ?? 0) + 1);

    let released = false;
    return Promise.resolve({
      ...chosen,
      release: () => {
        if (released) return;
        released = true;
        const current = counts.get(chosen.key) ?? 1;
        if (current <= 1) counts.delete(chosen.key);
        else counts.set(chosen.key, current - 1);
      }
    });
  }

  /** Current number of in-flight responses using this provider. */
  active(provider: string): number {
    return [...this.counts(provider).values()].reduce((total, count) => total + count, 0);
  }
}
