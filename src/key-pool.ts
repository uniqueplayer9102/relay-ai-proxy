export interface KeyEntry {
  key: string;
  index: number;
}

export interface KeyLease extends KeyEntry {
  release: () => void;
}

/**
 * Assigns one key per response and releases it when the response finishes.
 * Prefers the least-busy key. If every key is busy, it still assigns one
 * (rotating through the pool) instead of making the request wait.
 */
export class KeyLeaseManager {
  private readonly inUse = new Map<string, Map<string, number>>();
  private readonly rotation = new Map<string, number>();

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
    const minimum = Math.min(...entries.map((entry) => counts.get(entry.key) ?? 0));
    const leastBusy = entries.filter((entry) => (counts.get(entry.key) ?? 0) === minimum);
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
