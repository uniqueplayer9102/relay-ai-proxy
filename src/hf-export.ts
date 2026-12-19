// Hugging Face chat-log export. Uses the vendored hfnode upload code and keeps
// the upload off the request path, so proxy traffic is never blocked.

import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { conversationCount, conversationsFilePath, restoreConversations, takeOldestConversations, type TakenConversations } from "./conversations.js";
import { HubClient, HubError, networkErrorCode, uploadFiles, type FetchLike } from "./hfnode.js";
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

export interface HuggingFaceRollStatus {
  enabled: boolean;
  batch: number;
  archived: number;
  pending: number;
  state: "idle" | "rolling";
  prefix: string;
  lastArchivedAt?: string;
  lastBatch?: string;
  lastError?: string;
  archiveFolder: string;
}

export type RollOutcome =
  | { rolled: true; reason: "rolled"; name: string; message: string }
  | { rolled: false; reason: "disabled" | "waiting" | "busy" | "retry"; message: string };

/** Map an export/roll failure to a meaningful HTTP status and error type. */
export function exportErrorStatus(error: unknown): { statusCode: number; type: string } {
  if (error instanceof ExportConfigurationError) return { statusCode: error.statusCode, type: "validation_error" };
  if (error instanceof HubError) {
    if (error.status === 401 || error.status === 403) return { statusCode: 502, type: "upstream_auth_error" };
    if (error.status === 429) return { statusCode: 429, type: "rate_limit_error" };
    const timeoutCodes = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT", "ESOCKETTIMEDOUT", "ABORT_ERR"]);
    if (error.status === 408 || error.status === 504 || timeoutCodes.has(error.code) || error.code.startsWith("UND_ERR_TIMEOUT")) {
      return { statusCode: 504, type: "upstream_timeout" };
    }
    return { statusCode: 502, type: "upstream_error" };
  }
  const errno = (error as NodeJS.ErrnoException | undefined)?.code;
  const code = errno || networkErrorCode(error);
  if (errno === "ENOSPC" || errno === "EDQUOT") return { statusCode: 507, type: "insufficient_storage" };
  if (code) {
    const timeoutCodes = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT", "ESOCKETTIMEDOUT", "ABORT_ERR"]);
    if (timeoutCodes.has(code) || code.startsWith("UND_ERR_TIMEOUT")) return { statusCode: 504, type: "upstream_timeout" };
    return { statusCode: 502, type: "upstream_error" };
  }
  return { statusCode: 400, type: "validation_error" };
}

/** Add the underlying error code/cause code to any export error message. */
export function describeExportError(error: unknown): string {
  if (error instanceof HubError) return error.message;
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    const cause = code || networkErrorCode(error);
    const base = error.message || "Unknown error";
    return cause && !base.includes(cause) ? `${base} (${cause})` : base;
  }
  return String(error);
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

/** Validated Hub endpoint from HF_ENDPOINT (or the public Hub). Throws a configuration error. */
export function endpointFor(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.HF_ENDPOINT?.trim() || "https://huggingface.co";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ExportConfigurationError(`HF_ENDPOINT is not a valid URL: ${raw}`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ExportConfigurationError("HF_ENDPOINT must be an http(s) URL without credentials, query or fragment.");
  }
  return url.href.replace(/\/+$/, "");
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
  /** Folder for numbered archive snapshots before upload. */
  rollRoot?: () => string;
  /** Called when a background upload fails, so the failure reaches server logs. */
  onError?: (message: string, error: unknown) => void;
}

const ROLL_SIZE_DEFAULT = 1000;

function maxBatchConversations(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.AI_PROXY_HF_ROLL_SIZE);
  return Number.isInteger(configured) && configured >= 1 && configured <= 10_000 ? configured : ROLL_SIZE_DEFAULT;
}

function snapshotPath(env: NodeJS.ProcessEnv): string {
  const configured = env.AI_PROXY_HF_ROLL_ROOT;
  return resolve(configured || resolve(process.cwd(), "tmp", "hf-roll"));
}

const PENDING_PREFIX = ".pending-";
const PENDING_SUFFIX = ".jsonl";

function isPendingName(name: string): boolean {
  return name.startsWith(PENDING_PREFIX) && name.endsWith(PENDING_SUFFIX);
}

/** Next five-digit archive name (00001.jsonl, 00002.jsonl, …) not yet present locally or in the repo. */
async function nextArchiveName(directory: string, repoId: string, client: HubClient): Promise<string> {
  let highest = 0;
  const consider = (name: string): void => {
    const match = /^(\d+)\.jsonl$/.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  };
  let local: string[];
  try {
    local = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    local = [];
  }
  for (const name of local) consider(name);
  // The repo listing must succeed: without it a cleared local folder could reuse
  // an existing number and overwrite a remote batch.
  let listing: string[];
  try {
    listing = await client.listFiles(repoId);
  } catch (error) {
    const message = describeExportError(error);
    throw new Error(`Could not list the dataset repo to pick a free archive name: ${message}`);
  }
  for (const name of listing) consider(name.split("/").pop() ?? "");
  return `${String(highest + 1).padStart(5, "0")}.jsonl`;
}

export class HuggingFaceExporter {
  private status: HuggingFaceExportStatus = { state: "idle" };
  private rollTask: Promise<RollOutcome> | undefined;
  private lastRolledAt: string | undefined;
  private lastRollError: string | undefined;
  private lastRolledLabel: string | undefined;
  private readonly getSettings: () => Settings;
  private readonly fetchImpl: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly conversationsFile: () => string;
  private readonly exportRoot: () => string;
  private readonly freeBytes: (directory: string) => Promise<number>;
  private readonly rollPath: () => string;
  private readonly onError?: (message: string, error: unknown) => void;

  constructor(options: ExporterOptions) {
    this.getSettings = options.getSettings;
    this.fetchImpl = options.fetchImpl;
    this.env = options.env ?? process.env;
    this.conversationsFile = options.conversationsFile ?? conversationsFilePath;
    this.exportRoot = options.exportRoot ?? exportTempRoot;
    this.freeBytes = options.freeBytes ?? freeDiskBytes;
    this.rollPath = options.rollRoot ?? (() => snapshotPath(this.env));
    this.onError = options.onError;
  }

  /** True while a batch roll-up (manual or automatic) is in progress. */
  get rolling(): boolean {
    return this.rollTask !== undefined;
  }

  /** Wait for an in-flight roll-up so a restart/shutdown does not interrupt the upload. */
  async waitForRoll(): Promise<void> {
    await this.rollTask?.catch(() => undefined);
  }

  /** Start of the next automatic batch: the archive prefix in the repo, or the default path's folder. */
  private archivePrefix(config: HuggingFaceSettings): string {
    const slash = config.path.lastIndexOf("/");
    if (slash === -1) return "";
    return config.path.slice(0, slash + 1);
  }

  getStatus(): HuggingFaceExportStatus {
    return { ...this.status, ...(this.status.result ? { result: { ...this.status.result } } : {}) };
  }

  /** Forget an upload result that belonged to a different repo or path. */
  resetStatusForTarget(repoId: string, path: string): void {
    if (this.status.state === "running") return;
    const result = this.status.result;
    if (!result || result.repoId !== repoId || result.path !== path) this.status = { state: "idle" };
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

  /** Persisted or environment token, or null when export is not configured. */
  private async tokenAndConfig(): Promise<{ config: HuggingFaceSettings; token: string } | undefined> {
    const config = this.getSettings().huggingFace;
    if (!config?.repoId) return undefined;
    const { token } = await resolveHuggingFaceToken(config.token, this.env);
    if (!token) return undefined;
    return { config, token };
  }

  /**
   * Archive the oldest batch of conversations to the dataset repo once the
   * active log holds at least AI_PROXY_HF_ROLL_SIZE of them (1000 by default).
   * Single-flight: concurrent callers get a "busy" outcome instead of racing.
   */
  maybeRoll(configOverride?: HuggingFaceSettings, tokenOverride?: string, batchLimit?: number): Promise<RollOutcome> {
    if (this.rollTask) {
      return Promise.resolve({ rolled: false, reason: "busy", message: "A batch roll-up is already running. Wait for it to finish." });
    }
    const task = this.runRoll(configOverride, tokenOverride, batchLimit);
    this.rollTask = task;
    const clear = (): void => { if (this.rollTask === task) this.rollTask = undefined; };
    void task.then(clear, clear);
    return task;
  }

  private async resolveRollConfig(configOverride?: HuggingFaceSettings, tokenOverride?: string): Promise<{ config: HuggingFaceSettings; token: string } | undefined> {
    if (!configOverride) return this.tokenAndConfig();
    if (!configOverride.repoId) return undefined;
    const token = tokenOverride ?? (await resolveHuggingFaceToken(configOverride.token, this.env)).token;
    if (!token) return undefined;
    return { config: configOverride, token };
  }

  /** Put any leftover pending snapshots (crash/restart/restore failure) back at the front of the active log. */
  private async recoverPending(archiveDir: string): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(archiveDir)).filter(isPendingName).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      await restoreConversations(join(archiveDir, name));
    }
  }

  private async runRoll(configOverride?: HuggingFaceSettings, tokenOverride?: string, batchLimit?: number): Promise<RollOutcome> {
    const configured = await this.resolveRollConfig(configOverride, tokenOverride);
    if (!configured?.config.repoId || !configured.token) {
      return { rolled: false, reason: "disabled", message: "Set a dataset repo and token before archiving batches." };
    }
    const { config, token } = configured;
    const batch = maxBatchConversations(this.env);
    const threshold = batchLimit !== undefined ? Math.max(1, Math.min(batch, Math.floor(batchLimit))) : batch;
    const count = await conversationCount();
    if (count < threshold) {
      return { rolled: false, reason: "waiting", message: `Nothing to archive yet (batch size ${batch}).` };
    }
    const endpoint = endpointFor(this.env);
    const client = new HubClient({ endpoint, token, fetchImpl: this.fetchImpl });
    const archiveDir = this.rollPath();
    let archived: TakenConversations | undefined;
    let pendingPath: string | undefined;
    try {
      await mkdir(archiveDir, { recursive: true });
      await this.recoverPending(archiveDir);
      // Re-check after recovery: a restored snapshot is back in the active log.
      if (await conversationCount() < threshold) {
        return { rolled: false, reason: "waiting", message: `Nothing to archive yet (batch size ${batch}).` };
      }
      const name = await nextArchiveName(archiveDir, config.repoId, client);
      // Snapshot under a non-numbered pending name; only rename to 0000N.jsonl after the upload commits.
      pendingPath = join(archiveDir, `${PENDING_PREFIX}${process.pid}-${Date.now()}${PENDING_SUFFIX}`);
      archived = await takeOldestConversations(threshold, pendingPath);
      if (!archived) {
        return { rolled: false, reason: "retry", message: "Conversations changed while archiving started; nothing was moved. Try again." };
      }
      const [organization, repo] = config.repoId.split("/");
      if (config.create) {
        await client.createRepo({ name: repo, organization, private: config.private, existOk: true });
      }
      const upload = await uploadFiles({
        client,
        repoId: config.repoId,
        files: [{ local: archived.snapshot, path: `${this.archivePrefix(config)}${name}` }],
        commitMessage: "Archive some stuff"
      });
      if (upload.skipped || upload.count === 0) {
        throw new HubError("Hugging Face ignored the archive file (dataset rules); the batch was put back.", { stage: "preupload" });
      }
      // Commit succeeded: promote the pending snapshot to its archive name.
      await rename(archived.snapshot, join(archiveDir, name));
      archived = undefined;
      pendingPath = undefined;
      this.lastRolledAt = new Date().toISOString();
      this.lastRolledLabel = name;
      this.lastRollError = undefined;
      return { rolled: true, reason: "rolled", name, message: `Archived one batch of conversations as ${name}.` };
    } catch (error) {
      let restoreFailure: unknown;
      if (archived) {
        try {
          await restoreConversations(archived.snapshot);
          pendingPath = undefined;
        } catch (restoreError) {
          restoreFailure = restoreError;
        }
      } else if (pendingPath) {
        await rm(pendingPath, { force: true }).catch(() => undefined);
      }
      const message = describeExportError(error);
      this.lastRollError = message;
      if (restoreFailure) {
        const restoreMessage = describeExportError(restoreFailure);
        throw new Error(`${message} The archived batch could not be put back (${restoreMessage}); it is kept at ${pendingPath ?? archived?.snapshot ?? "the archive folder"}.`);
      }
      if (error instanceof Error) throw error;
      throw new Error(message);
    }
  }

  /** Configuration plus the archive job's status, for the dashboard. */
  async getRollStatus(): Promise<HuggingFaceRollStatus> {
    const config = this.getSettings().huggingFace;
    let archived = 0;
    let pending = 0;
    try {
      const names = await readdir(this.rollPath());
      archived = names.filter((name) => /^\d+\.jsonl$/.test(name)).length;
      pending = names.filter(isPendingName).length;
    } catch {
      // archive folder may not exist yet
    }
    return {
      enabled: Boolean(config?.repoId && (await resolveHuggingFaceToken(config.token, this.env)).token),
      batch: maxBatchConversations(this.env),
      archived,
      pending,
      state: this.rolling ? "rolling" : "idle",
      prefix: config ? this.archivePrefix(config) : "",
      ...(this.lastRolledAt ? { lastArchivedAt: this.lastRolledAt } : {}),
      ...(this.lastRolledAt && this.lastRolledLabel ? { lastBatch: this.lastRolledLabel } : {}),
      ...(this.lastRollError ? { lastError: this.lastRollError } : {}),
      archiveFolder: this.rollPath()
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
    // Fail fast on a bad HF_ENDPOINT instead of starting a background upload that cannot work.
    endpointFor(this.env);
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
      const code = (error as NodeJS.ErrnoException)?.code;
      const fullDisk = code === "ENOSPC" || code === "EDQUOT";
      const message = fullDisk
        ? "Not enough free disk space in the export folder. Free space or delete old chat logs, then try again."
        : describeExportError(error) || "Upload failed.";
      this.status = {
        state: "error",
        startedAt: this.status.startedAt,
        finishedAt: new Date().toISOString(),
        message
      };
      this.onError?.(message, error);
    } finally {
      if (snapshotDirectory) await rm(snapshotDirectory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
    }
  }
}
