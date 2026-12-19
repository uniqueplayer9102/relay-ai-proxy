import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { KeyLimits, UsageCounts } from "./types.js";

interface Bucket {
  at: number;
  requests: number;
  tokens: number;
}

interface UsageRecord {
  minute: Bucket[];
  day: Bucket[];
}

interface UsageFile {
  version: 1;
  keys: Record<string, Record<string, UsageRecord>>;
  models: Record<string, UsageRecord>;
}

const MINUTE_BUCKET_MS = 10_000;
const DAY_BUCKET_MS = 3_600_000;

export function keyUsageFilePath(): string {
  return process.env.AI_PROXY_KEY_USAGE || resolve(process.cwd(), "key-usage.json");
}

function emptyRecord(): UsageRecord {
  return { minute: [], day: [] };
}

function keyId(provider: string, key: string): string {
  return createHash("sha256").update(`${provider}\n${key}`).digest("hex");
}

/** Key own limits win, then the model route, then the provider default. */
export function resolveKeyLimits(
  providerLimits?: KeyLimits,
  routeLimits?: KeyLimits,
  keyLimits?: KeyLimits
): KeyLimits {
  return { ...(providerLimits || {}), ...(routeLimits || {}), ...(keyLimits || {}) };
}

function prune(record: UsageRecord, now: number): void {
  const minuteFloor = now - 60_000;
  const dayFloor = now - 24 * 3_600_000;
  record.minute = record.minute.filter((bucket) => bucket.at > minuteFloor);
  record.day = record.day.filter((bucket) => bucket.at > dayFloor);
}

function add(record: UsageRecord, now: number, requests: number, tokens: number): void {
  prune(record, now);
  if (requests) {
    const at = Math.floor(now / MINUTE_BUCKET_MS) * MINUTE_BUCKET_MS;
    const bucket = record.minute.find((entry) => entry.at === at);
    if (bucket) bucket.requests += requests;
    else record.minute.push({ at, requests, tokens: 0 });
  }
  if (requests || tokens) {
    const at = Math.floor(now / DAY_BUCKET_MS) * DAY_BUCKET_MS;
    const bucket = record.day.find((entry) => entry.at === at);
    if (bucket) {
      bucket.requests += requests;
      bucket.tokens += tokens;
    } else {
      record.day.push({ at, requests, tokens });
    }
  }
}

function counts(record: UsageRecord, now: number): UsageCounts {
  prune(record, now);
  return {
    rpm: record.minute.reduce((total, bucket) => total + bucket.requests, 0),
    rpd: record.day.reduce((total, bucket) => total + bucket.requests, 0),
    tpd: record.day.reduce((total, bucket) => total + bucket.tokens, 0)
  };
}

/** Counts requests and tokens per key and per public model, in rolling windows. */
export class KeyUsageTracker {
  private data: UsageFile = { version: 1, keys: {}, models: {} };
  private loaded = false;
  private saveChain: Promise<void> = Promise.resolve();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly filePath = keyUsageFilePath()) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<UsageFile>;
      if (parsed && parsed.version === 1 && parsed.keys && typeof parsed.keys === "object") {
        this.data = {
          version: 1,
          keys: parsed.keys,
          models: parsed.models && typeof parsed.models === "object" ? parsed.models : {}
        };
      }
    } catch {
      // No usage file yet, or it is unreadable: start empty.
    }
  }

  private keyRecord(provider: string, key: string): UsageRecord {
    const providerKeys = (this.data.keys[provider] ||= {});
    return (providerKeys[keyId(provider, key)] ||= emptyRecord());
  }

  private modelRecord(model: string): UsageRecord {
    return (this.data.models[model] ||= emptyRecord());
  }

  keyUsage(provider: string, key: string): UsageCounts {
    const record = this.data.keys[provider]?.[keyId(provider, key)];
    return record ? counts(record, Date.now()) : { rpm: 0, rpd: 0, tpd: 0 };
  }

  modelUsage(model: string): UsageCounts {
    const record = this.data.models[model];
    return record ? counts(record, Date.now()) : { rpm: 0, rpd: 0, tpd: 0 };
  }

  canUse(provider: string, key: string, limits: KeyLimits): boolean {
    const usage = this.keyUsage(provider, key);
    if (limits.rpm !== undefined && usage.rpm >= limits.rpm) return false;
    if (limits.rpd !== undefined && usage.rpd >= limits.rpd) return false;
    if (limits.tpd !== undefined && usage.tpd >= limits.tpd) return false;
    return true;
  }

  recordRequest(provider: string, key: string, model: string): void {
    const now = Date.now();
    add(this.keyRecord(provider, key), now, 1, 0);
    add(this.modelRecord(model), now, 1, 0);
    this.scheduleSave();
  }

  recordTokens(provider: string, key: string, model: string, tokens: number): void {
    if (!(tokens > 0)) return;
    const now = Date.now();
    add(this.keyRecord(provider, key), now, 0, tokens);
    add(this.modelRecord(model), now, 0, tokens);
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.persist();
    }, 500);
    this.saveTimer.unref?.();
  }

  private persist(): Promise<void> {
    const payload = JSON.stringify(this.data);
    this.saveChain = this.saveChain
      .then(async () => {
        await mkdir(dirname(this.filePath), { recursive: true });
        const temporary = `${this.filePath}.${process.pid}.tmp`;
        try {
          await writeFile(temporary, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
          await rename(temporary, this.filePath);
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
      })
      .catch(() => undefined);
    return this.saveChain;
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    await this.persist();
  }
}
