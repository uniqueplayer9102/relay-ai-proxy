import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface ErrorEntry {
  timestamp?: string;
  status: number;
  provider?: string;
  model?: string;
  path?: string;
  requestId?: string;
  message: string;
}

export type StoredErrorEntry = ErrorEntry & { timestamp: string };

/** Append-only JSON-lines error log with serialized writes. */
export class ErrorLog {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly filePath = resolve(process.env.AI_PROXY_ERROR_LOG || resolve(process.cwd(), "errors.log"))) {}

  append(entry: ErrorEntry): Promise<void> {
    const stored: StoredErrorEntry = {
      ...entry,
      message: entry.message.slice(0, 4000),
      timestamp: entry.timestamp || new Date().toISOString()
    };
    const line = `${JSON.stringify(stored)}\n`;
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.filePath), { recursive: true });
        await appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      });
    return this.queue.then(() => undefined, () => undefined);
  }

  /** Wait for queued log writes before a restart or shutdown. */
  async flush(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  async read(limit = 200): Promise<StoredErrorEntry[]> {
    await this.queue.catch(() => undefined);
    try {
      const raw = await readFile(this.filePath, "utf8");
      return raw.split(/\r?\n/).filter(Boolean).flatMap((line) => {
        try {
          const parsed = JSON.parse(line) as StoredErrorEntry;
          return parsed && typeof parsed === "object" && typeof parsed.message === "string" && typeof parsed.status === "number"
            ? [parsed]
            : [];
        } catch {
          return [];
        }
      }).slice(-Math.max(1, Math.min(limit, 1000))).reverse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async clear(): Promise<void> {
    this.queue = this.queue.catch(() => undefined).then(() => rm(this.filePath, { force: true }));
    await this.queue;
  }
}
