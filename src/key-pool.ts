export interface KeyEntry {
  key: string;
  index: number;
  /** Requests this key served in the current rolling minute. */
  used?: number;
  /** Requests per minute allowed for this key; undefined when it has no limit. */
  rpmLimit?: number;
  /** Requests allowed in flight at once; undefined or 0 when it has no limit. */
  concurrentLimit?: number;
}

export class KeyConcurrencyError extends Error {
  constructor(provider: string) {
    super(`All API keys for ${provider} reached their concurrent request limit.`);
  }
}

export interface KeyLease extends KeyEntry {
  release: () => void;
}

/** One provider's keys that a waiting request may lease from. */
export interface KeyCapacityPool {
  provider: string;
  entries: KeyEntry[];
}

export interface CapacityWaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Wait until `hasRoom()` is true after a wake, or until the timeout passes.
 * `subscribe` registers a wake callback and returns an unsubscribe function.
 * Shared by the per-key and per-model concurrency waits.
 */
export function waitForFreeSlot(
  hasRoom: () => boolean,
  subscribe: (wake: () => void) => () => void,
  options: CapacityWaitOptions
): Promise<"capacity" | "timeout"> {
  if (hasRoom()) return Promise.resolve("capacity");
  if (!(options.timeoutMs > 0)) return Promise.resolve("timeout");
  if (options.signal?.aborted) return Promise.reject(options.signal.reason ?? new Error("Request aborted."));
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const finish = (value: "capacity" | "timeout"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const wake = (): void => {
      if (hasRoom()) finish("capacity");
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      options.signal?.removeEventListener("abort", onAbort);
      reject(options.signal?.reason ?? new Error("Request aborted."));
    };
    const timer = setTimeout(() => finish("timeout"), options.timeoutMs);
    timer.unref?.();
    unsubscribe = subscribe(wake);
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Used share of the key's per-minute limit; the pool baseline divides unlimited keys. */
function share(entry: KeyEntry, baseline: number): number {
  const requests = entry.used ?? 0;
  if (!requests) return 0;
  const limit = entry.rpmLimit && entry.rpmLimit > 0 ? entry.rpmLimit : baseline;
  return requests / limit;
}

interface CooldownEntry {
  until: number;
  /** Hard cooldowns (server-supplied Retry-After, or 402 quota) are not retried within the same request. */
  hard: boolean;
}

/**
 * Assigns one key per response and releases it when the response finishes.
 *
 * Selection is balanced by recent usage instead of round-robin:
 * 1. Rank by the share of the key's per-minute limit that it already used in
 *    the rolling RPM window (`used / rpmLimit`). A key with no limit uses the
 *    highest RPM limit in the pool as the divisor, so an unlimited key is not
 *    favoured over a limited one. An unused key scores 0, so no key that
 *    served within the last minute is picked while another key served none.
 * 2. On equal share, prefer the key with fewer in-flight requests.
 * 3. On a further tie, prefer the key used longest ago (per-key timestamp),
 *    then the lower index. This keeps the order stable when keys get parked.
 *
 * A key at its concurrent request limit is removed before ranking, so the
 * usage-balanced picker cannot exceed it. If every key is at its limit, the
 * lease rejects with KeyConcurrencyError; the caller can then wait with
 * waitForCapacity() instead of failing the request.
 * If no key has a concurrent limit, a busy pool still assigns the least-used
 * key, as before.
 */
export class KeyLeaseManager {
  private readonly inUse = new Map<string, Map<string, number>>();
  private readonly lastUsed = new Map<string, Map<string, number>>();
  private readonly cooled = new Map<string, Map<string, CooldownEntry>>();
  /** Called on every release so a waiting request can wake and re-check limits. */
  private readonly wakers = new Set<() => void>();

  private notifyRelease(): void {
    for (const wake of [...this.wakers]) wake();
  }

  /**
   * Resolve "capacity" once any key of the given pools has a free slot, or
   * "timeout" after timeoutMs. Wakes on release, so there is no polling.
   * The caller must re-check the key state and lease again after a wake.
   */
  waitForCapacity(
    pools: KeyCapacityPool[],
    options: CapacityWaitOptions
  ): Promise<"capacity" | "timeout"> {
    return waitForFreeSlot(
      () => pools.some((pool) => {
        const counts = this.inUse.get(pool.provider);
        return pool.entries.some((entry) => this.hasCapacity(pool.provider, entry, counts));
      }),
      (wake) => {
        this.wakers.add(wake);
        return () => { this.wakers.delete(wake); };
      },
      options
    );
  }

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
    // Drop keys that already have all their concurrent slots in use.
    pool = pool.filter((entry) => this.hasCapacity(provider, entry, counts));
    if (!pool.length) return Promise.reject(new KeyConcurrencyError(provider));
    const baseline = Math.max(0, ...pool.map((entry) => entry.rpmLimit ?? 0)) || 1;
    const used = this.lastUsedFor(provider);
    const ranked = [...pool].sort((a, b) =>
      share(a, baseline) - share(b, baseline)
      || (counts.get(a.key) ?? 0) - (counts.get(b.key) ?? 0)
      || (used.get(a.key) ?? 0) - (used.get(b.key) ?? 0)
      || a.index - b.index
    );
    const chosen = ranked[0];
    used.set(chosen.key, now);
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
        this.notifyRelease();
      }
    });
  }

  /** In-flight requests on one key. */
  inFlight(provider: string, key: string): number {
    return this.inUse.get(provider)?.get(key) ?? 0;
  }

  /** True when this key still has an in-flight slot, or has no concurrent limit. */
  hasCapacity(provider: string, entry: KeyEntry, counts?: Map<string, number>): boolean {
    if (!entry.concurrentLimit || entry.concurrentLimit <= 0) return true;
    const used = counts ? counts.get(entry.key) ?? 0 : this.inFlight(provider, entry.key);
    return used < entry.concurrentLimit;
  }

  private lastUsedFor(provider: string): Map<string, number> {
    let value = this.lastUsed.get(provider);
    if (!value) {
      value = new Map();
      this.lastUsed.set(provider, value);
    }
    return value;
  }

  /** Current number of in-flight responses using this provider. */
  active(provider: string): number {
    return [...this.counts(provider).values()].reduce((total, count) => total + count, 0);
  }
}
