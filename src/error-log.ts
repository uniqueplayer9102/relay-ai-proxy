import { appendFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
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

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;

function maxBytes(): number {
  const configured = Number(process.env.AI_PROXY_LOG_MAX_BYTES);
  return Number.isFinite(configured) && configured >= 1024 ? Math.floor(configured) : DEFAULT_MAX_BYTES;
}

/** Append-only JSON-lines error log with serialized writes, size rotation and bounded tail reads. */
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
        await this.rotateIfNeeded(Buffer.byteLength(line));
        await appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      });
    return this.queue.then(() => undefined, () => undefined);
  }

  /** Rotate the active log to <file>.1 once the next line would push it past the size cap. */
  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    try {
      const info = await stat(this.filePath);
      if (info.size + incomingBytes <= maxBytes()) return;
      await rm(`${this.filePath}.1`, { force: true });
      await rename(this.filePath, `${this.filePath}.1`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** Wait for queued log writes before a restart or shutdown. */
  async flush(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  /** Read the newest entries by walking backwards from the end of the file instead of loading all of it. */
  async read(limit = 200): Promise<StoredErrorEntry[]> {
    await this.queue.catch(() => undefined);
    const wanted = Math.max(1, Math.min(Math.floor(limit) || 200, 1000));
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(this.filePath, "r");
      const info = await handle.stat();
      const entries: StoredErrorEntry[] = [];
      let position = info.size;
      // Bytes at the start of the already-read tail that belong to a line beginning earlier.
      let partial: Buffer = Buffer.alloc(0);
      while (position > 0 && entries.length < wanted) {
        const size = Math.min(TAIL_CHUNK_BYTES, position);
        position -= size;
        const buffer = Buffer.alloc(size);
        const { bytesRead } = await handle.read(buffer, 0, size, position);
        // Prepend the tail fragment so lines and multi-byte characters split across chunks stay intact.
        let chunk = Buffer.concat([buffer.subarray(0, bytesRead), partial]);
        if (position > 0) {
          const newline = chunk.indexOf(10);
          if (newline === -1) {
            partial = chunk;
            continue;
          }
          partial = chunk.subarray(0, newline);
          chunk = chunk.subarray(newline + 1);
        } else {
          partial = Buffer.alloc(0);
        }
        const lines = chunk.toString("utf8").split(/\r?\n/);
        for (let index = lines.length - 1; index >= 0 && entries.length < wanted; index -= 1) {
          const parsed = parseLine(lines[index]);
          if (parsed) entries.push(parsed);
        }
      }
      return entries;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async clear(): Promise<void> {
    this.queue = this.queue.catch(() => undefined).then(async () => {
      await rm(this.filePath, { force: true });
      await rm(`${this.filePath}.1`, { force: true });
    });
    await this.queue;
  }
}

function parseLine(line: string): StoredErrorEntry | undefined {
  if (!line.trim()) return undefined;
  try {
    const parsed = JSON.parse(line) as StoredErrorEntry;
    return parsed && typeof parsed === "object" && typeof parsed.message === "string" && typeof parsed.status === "number"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}
