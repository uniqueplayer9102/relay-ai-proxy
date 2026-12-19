// Hugging Face chat-log export. Uses the vendored hfnode upload code and keeps
// the upload off the request path, so proxy traffic is never blocked.

import { copyFile, mkdir, mkdtemp, readFile, rm, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { conversationsFilePath } from "./conversations.js";
import { HubClient, uploadFiles, type FetchLike } from "./hfnode.js";
import type { HuggingFaceSettings, Settings } from "./types.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Snapshots live inside the proxy folder so they share its disk space. */
export function exportTempRoot(): string {
  return resolve(projectRoot, "tmp", "hf");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function lowSpaceMessage(needed: number, available: number): string {
  return `Not enough free disk space in the export folder. Need ${formatBytes(needed)}, have ${formatBytes(available)}. Free space or delete old chat logs, then try again.`;
}

async function freeDiskBytes(directory: string): Promise<number> {
  const info = await statfs(directory);
  return Number(info.bavail) * Number(info.bsize);
}

export class ExportConfigurationError extends Error {
  statusCode = 400;
}

export type HuggingFaceTokenSource = "settings" | "env" | "hfnode" | "none";

export interface HuggingFaceExportResult {
  repoId: string;
  path: string;
  bytes: number;
  commit: string | null;
  url: string;
  created: boolean;
}

export type HuggingFaceExportState = "idle" | "running" | "success" | "error";

export interface HuggingFaceExportStatus {
  state: HuggingFaceExportState;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  result?: HuggingFaceExportResult;
}

export interface HuggingFaceExportConfig {
  repoId: string;
  path: string;
  private: boolean;
  create: boolean;
  hasToken: boolean;
  tokenSource: HuggingFaceTokenSource;
  status: HuggingFaceExportStatus;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

function hfHome(env: NodeJS.ProcessEnv): string {
  return env.HF_HOME ? resolve(expandHome(env.HF_HOME)) : join(homedir(), ".cache", "huggingface");
}

function hfnodeTokenPaths(env: NodeJS.ProcessEnv): { stored: string; legacy: string } {
  const configured = env.HF_TOKEN_PATH?.trim();
  if (configured) {
    const legacy = resolve(expandHome(configured));
    return { stored: join(dirname(legacy), "stored_tokens"), legacy };
  }
  const home = hfHome(env);
  return { stored: join(home, "stored_tokens"), legacy: join(home, "token") };
}

async function readHfnodeToken(env: NodeJS.ProcessEnv): Promise<string | null> {
  const paths = hfnodeTokenPaths(env);
  try {
    const raw = JSON.parse(await readFile(paths.stored, "utf8")) as { active?: unknown; tokens?: unknown };
    if (raw && typeof raw.active === "string" && raw.tokens && typeof raw.tokens === "object" && !Array.isArray(raw.tokens)) {
      const token = (raw.tokens as Record<string, unknown>)[raw.active];
      if (typeof token === "string" && token.trim()) return token.trim();
    }
  } catch {
    // no hfnode stored tokens
  }
  try {
    const legacy = (await readFile(paths.legacy, "utf8")).trim();
    if (legacy) return legacy;
  } catch {
    // no legacy token file
  }
  return null;
}

/** Saved settings token first, then HF_TOKEN, then hfnode's saved token. */
export async function resolveHuggingFaceToken(saved: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<{ token: string | null; source: HuggingFaceTokenSource }> {
  if (saved?.trim()) return { token: saved.trim(), source: "settings" };
  const fromEnv = env.HF_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };
  const fromHfnode = await readHfnodeToken(env);
  if (fromHfnode) return { token: fromHfnode, source: "hfnode" };
  return { token: null, source: "none" };
}

function endpointFor(env: NodeJS.ProcessEnv): string {
  return (env.HF_ENDPOINT?.trim() || "https://huggingface.co").replace(/\/+$/, "");
}

interface ExporterOptions {
  getSettings: () => Settings;
  fetchImpl: FetchLike;
  env?: NodeJS.ProcessEnv;
  conversationsFile?: () => string;
  /** Folder for the temporary snapshot. Defaults to <proxy folder>/tmp/hf. */
  exportRoot?: () => string;
  /** Free-space probe, replaceable in tests. */
  freeBytes?: (directory: string) => Promise<number>;
}

export class HuggingFaceExporter {
  private status: HuggingFaceExportStatus = { state: "idle" };
  private readonly getSettings: () => Settings;
  private readonly fetchImpl: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly conversationsFile: () => string;
  private readonly exportRoot: () => string;
  private readonly freeBytes: (directory: string) => Promise<number>;

  constructor(options: ExporterOptions) {
    this.getSettings = options.getSettings;
    this.fetchImpl = options.fetchImpl;
    this.env = options.env ?? process.env;
    this.conversationsFile = options.conversationsFile ?? conversationsFilePath;
    this.exportRoot = options.exportRoot ?? exportTempRoot;
    this.freeBytes = options.freeBytes ?? freeDiskBytes;
  }

  getStatus(): HuggingFaceExportStatus {
    return { ...this.status, ...(this.status.result ? { result: { ...this.status.result } } : {}) };
  }

  async getConfig(): Promise<HuggingFaceExportConfig> {
    const config = this.getSettings().huggingFace;
    const { source } = await resolveHuggingFaceToken(config?.token, this.env);
    return {
      repoId: config?.repoId ?? "",
      path: config?.path ?? "conversations.jsonl",
      private: config?.private ?? true,
      create: config?.create ?? true,
      hasToken: source !== "none",
      tokenSource: source,
      status: this.getStatus()
    };
  }

  /** Start an upload. Rejects when a job is already running or config is incomplete. */
  async start(): Promise<HuggingFaceExportStatus> {
    if (this.status.state === "running") {
      const error = new ExportConfigurationError("An upload is already running. Wait for it to finish.");
      error.statusCode = 409;
      throw error;
    }
    const config = this.getSettings().huggingFace;
    if (!config?.repoId) throw new ExportConfigurationError("Set a Hugging Face dataset repo first, for example username/relay-chats.");
    const { token, source } = await resolveHuggingFaceToken(config.token, this.env);
    if (!token) {
      throw new ExportConfigurationError("No Hugging Face token. Set HF_TOKEN, sign in with hfnode, or save a token here.");
    }
    this.status = {
      state: "running",
      startedAt: new Date().toISOString(),
      message: `Uploading conversations.jsonl to ${config.repoId} using the ${source === "env" ? "HF_TOKEN" : source === "hfnode" ? "hfnode" : "saved"} token…`
    };
    void this.run(config, token);
    return this.getStatus();
  }

  private async run(config: HuggingFaceSettings, token: string): Promise<void> {
    const endpoint = endpointFor(this.env);
    let snapshotDirectory: string | undefined;
    try {
      const sourceFile = this.conversationsFile();
      const info = await stat(sourceFile);
      if (!info.isFile() || info.size === 0) throw new Error("conversations.jsonl is empty. Nothing to upload.");
      const root = this.exportRoot();
      await mkdir(root, { recursive: true });
      let available = Number.POSITIVE_INFINITY;
      try {
        available = await this.freeBytes(root);
      } catch {
        // If the free-space probe fails, the copy below still reports a clear error.
      }
      if (available < info.size) throw new Error(lowSpaceMessage(info.size, available));
      snapshotDirectory = await mkdtemp(join(root, "export-"));
      const snapshot = join(snapshotDirectory, "conversations.jsonl");
      try {
        await copyFile(sourceFile, snapshot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new Error(lowSpaceMessage(info.size, available));
        throw error;
      }
      const size = (await stat(snapshot)).size;
      const [organization, name] = config.repoId.split("/");
      const client = new HubClient({ endpoint, token, fetchImpl: this.fetchImpl });
      let created = false;
      if (config.create) {
        const response = await client.createRepo({ name, organization, private: config.private, existOk: true });
        created = response !== null;
      }
      const upload = await uploadFiles({
        client,
        repoId: config.repoId,
        files: [{ local: snapshot, path: config.path }],
        commitMessage: "Upload conversations.jsonl from relay ai-proxy"
      });
      const commit = upload.commit?.commitOid ?? null;
      this.status = {
        state: "success",
        startedAt: this.status.startedAt,
        finishedAt: new Date().toISOString(),
        message: upload.skipped ? "The file was ignored by the dataset rules. Nothing was committed." : `Uploaded ${(size / 1024).toFixed(1)} KB to ${config.repoId}.`,
        result: {
          repoId: config.repoId,
          path: config.path,
          bytes: size,
          commit,
          url: upload.commit?.commitUrl || `${endpoint}/datasets/${config.repoId}`,
          created
        }
      };
    } catch (error) {
      const fullDisk = (error as NodeJS.ErrnoException)?.code === "ENOSPC";
      this.status = {
        state: "error",
        startedAt: this.status.startedAt,
        finishedAt: new Date().toISOString(),
        message: fullDisk
          ? "Not enough free disk space in the export folder. Free space or delete old chat logs, then try again."
          : error instanceof Error ? error.message : "Upload failed."
      };
    } finally {
      if (snapshotDirectory) await rm(snapshotDirectory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
    }
  }
}
