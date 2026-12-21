import { randomBytes } from "node:crypto";

/** Only display data, never prompts, replies, tokens, client addresses or full keys. */
export interface ActiveRequestInput {
  endpoint: string;
  model: string;
  streaming: boolean;
}

export interface ActiveRequestUpdate {
  provider?: string;
  routeModel?: string;
  /** Masked key label, for example "key 2 · …a1b2". */
  key?: string;
  attempt?: number;
  streaming?: boolean;
}

export interface ActiveRequestEntry {
  id: string;
  startedAt: string;
  endpoint: string;
  model: string;
  provider?: string;
  routeModel?: string;
  key?: string;
  streaming: boolean;
  attempt: number;
  /** Seconds since the request started, computed when the snapshot is read. */
  durationSeconds: number;
}

export interface ActiveRequestSnapshot {
  count: number;
  requests: ActiveRequestEntry[];
}

interface RegistryEntry extends ActiveRequestInput {
  id: string;
  startedAt: number;
  provider?: string;
  routeModel?: string;
  key?: string;
  attempt: number;
}

/** A short, non-secret key label. The full key is never kept in the registry. */
export function maskedKeyLabel(key: string, index: number): string {
  const label = `key ${index + 1}`;
  // Short keys would be exposed in full by a tail slice.
  return key.length >= 12 ? `${label} · …${key.slice(-4)}` : label;
}

/** In-memory list of proxy requests that are running right now. */
export class ActiveRequestRegistry {
  private readonly entries = new Map<string, RegistryEntry>();

  /** Register a request and return its short id. */
  add(input: ActiveRequestInput): string {
    const id = `req_${randomBytes(4).toString("hex")}`;
    this.entries.set(id, {
      id,
      startedAt: Date.now(),
      endpoint: input.endpoint,
      model: input.model,
      streaming: input.streaming,
      attempt: 1
    });
    return id;
  }

  update(id: string, changes: ActiveRequestUpdate): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (changes.provider !== undefined) entry.provider = changes.provider;
    if (changes.routeModel !== undefined) entry.routeModel = changes.routeModel;
    if (changes.key !== undefined) entry.key = changes.key;
    if (changes.attempt !== undefined) entry.attempt = changes.attempt;
    if (changes.streaming !== undefined) entry.streaming = changes.streaming;
  }

  remove(id: string): void {
    this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  /** Oldest first. Durations are computed at read time. */
  snapshot(now = Date.now()): ActiveRequestSnapshot {
    const requests = [...this.entries.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((entry): ActiveRequestEntry => ({
        id: entry.id,
        startedAt: new Date(entry.startedAt).toISOString(),
        endpoint: entry.endpoint,
        model: entry.model,
        ...(entry.provider === undefined ? {} : { provider: entry.provider }),
        ...(entry.routeModel === undefined ? {} : { routeModel: entry.routeModel }),
        ...(entry.key === undefined ? {} : { key: entry.key }),
        streaming: entry.streaming,
        attempt: entry.attempt,
        durationSeconds: Math.round(((now - entry.startedAt) / 1000) * 10) / 10
      }));
    return { count: requests.length, requests };
  }
}
