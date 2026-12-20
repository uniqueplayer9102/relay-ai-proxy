import { createHash } from "node:crypto";

interface CachedAnswer {
  body: string;
  contentType: string;
  provider: string;
  model: string;
  keyIndex?: number;
  status: number;
  expiresAt: number;
  /** Rough prompt+completion tokens the original request cost, shown in the audit trail. */
  tokens?: number;
}

/**
 * Remembers a finished answer for an identical request (same model, body and
 * endpoint) and replays it until its TTL runs out. Only complete, successful,
 * non-streaming JSON answers are stored: a replay must be byte-identical and
 * streaming answers have already been handed to the client.
 */
export class AnswerCache {
  private readonly entries = new Map<string, CachedAnswer>();
  private readonly maxEntries: number;

  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  /** Cache key: endpoint + model + exact request body, minus parameters that only affect wire framing. */
  static key(endpoint: string, model: string, body: Record<string, unknown>): string {
    const { stream, stream_options: streamOptions, ...rest } = body;
    void stream;
    void streamOptions;
    const stable = JSON.stringify(rest);
    return createHash("sha256").update(`${endpoint}\n${model}\n${stable}`).digest("hex");
  }

  /** Return a stored answer while it is fresh; expired entries are dropped on sight. */
  get(key: string, now = Date.now()): CachedAnswer | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Store a finished answer. Never overwrites a fresher entry; evicts the oldest when full. */
  set(key: string, value: Omit<CachedAnswer, "expiresAt">, ttlMs: number, now = Date.now()): void {
    if (!(ttlMs > 0)) return;
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { ...value, expiresAt: now + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Drop expired entries so an idle proxy does not hold them forever. */
  prune(now = Date.now()): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
