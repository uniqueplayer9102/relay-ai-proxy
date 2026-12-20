// Vendored from hfnode (MIT) — the Hub upload path only: repo creation,
// preupload mode detection, LFS upload (single and multipart) and ndjson commits.
// Trimmed to what the chat export needs and typed for this project.
// Local fixes that must survive a re-vendor: sized (non-chunked) LFS PUT bodies,
// per-stage error wrapping with cause codes, redacted URLs, LFS retries/timeouts.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";

export class HubError extends Error {
  status: number;
  body: string;
  url: string;
  stage: string;
  code: string;
  attempts: number;

  constructor(
    message: string,
    options: { status?: number; body?: string; url?: string; stage?: string; code?: string; attempts?: number; cause?: unknown } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "HubError";
    this.status = options.status ?? 0;
    this.body = options.body ?? "";
    this.url = options.url ?? "";
    this.stage = options.stage ?? "";
    this.code = options.code ?? "";
    this.attempts = options.attempts ?? 1;
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const LFS_HEADERS = {
  Accept: "application/vnd.git-lfs+json",
  "Content-Type": "application/vnd.git-lfs+json"
};
const DEFAULT_TIMEOUT_MS = 30_000;
/** The commit call carries the whole archive body, so it gets a longer clock than other API calls. */
const COMMIT_TIMEOUT_MS = 5 * 60_000;
const LFS_TIMEOUT_MS = 10 * 60_000;

/** Per-call timeout overrides, so a slow link can be tuned without a code change. */
function envTimeoutMs(name: string, fallback: number): number {
  const configured = Number(process.env[name]);
  return Number.isFinite(configured) && configured >= 1000 ? Math.floor(configured) : fallback;
}
/** Above this size a single in-memory LFS PUT is refused with a clear error instead of running out of memory. */
const MAX_SINGLE_LFS_BYTES = 512 * 1024 * 1024;
/** Regular (base64) commits cannot carry multi-hundred-MB files; fail early with a clear message. */
const MAX_REGULAR_FILE_BYTES = 256 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8000);
}

interface CauseInfo {
  code?: string;
  message: string;
}

function causeChain(error: unknown, depth = 0): CauseInfo[] {
  if (error === undefined || error === null || depth > 5) return [];
  if (error instanceof Error) {
    const record = error as Error & { code?: unknown; errors?: unknown[] };
    const info: CauseInfo = { message: error.message };
    if (typeof record.code === "string" && record.code) info.code = record.code;
    const out: CauseInfo[] = [info];
    if (Array.isArray(record.errors)) {
      for (const sub of record.errors) out.push(...causeChain(sub, depth + 1));
    }
    const nested = (record as { cause?: unknown }).cause;
    if (nested !== undefined && nested !== null) out.push(...causeChain(nested, depth + 1));
    return out;
  }
  return [{ message: String(error) }];
}

/** First machine-readable code in the error's cause chain (ENOTFOUND, UND_ERR_CONNECT_TIMEOUT, …). */
export function networkErrorCode(error: unknown): string {
  for (const info of causeChain(error)) if (info.code) return info.code;
  return "";
}

/** Human-readable network failure including the underlying cause code and message. */
export function describeNetworkError(error: unknown): string {
  const chain = causeChain(error);
  if (!chain.length) return "unknown network error";
  const [first, ...rest] = chain;
  const details = [...new Set(
    rest
      .filter((info) => info.code || info.message)
      .map((info) => [info.code, info.message].filter(Boolean).join(": "))
      .filter(Boolean)
  )];
  const head = first.message || first.code || "network error";
  return details.length ? `${head} (${details.join("; ")})` : head;
}

/** Short, actionable hint for a network error code. */
export function networkHint(code: string): string {
  if (!code) return "";
  if (["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_NODATA"].includes(code)) {
    return "Check DNS, network access or VPN and try again.";
  }
  if (["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT", "ESOCKETTIMEDOUT", "ABORT_ERR"].includes(code) || code.startsWith("UND_ERR_TIMEOUT")) {
    return "The connection timed out. Check firewall, VPN or proxy access to Hugging Face.";
  }
  if (/^(CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH)/.test(code)) {
    return "TLS certificate error. An intercepting proxy/VPN or an outdated certificate store may be in use.";
  }
  if (["ECONNREFUSED", "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CLOSED"].includes(code)) {
    return "The connection was refused or reset. Try again.";
  }
  return "";
}

function httpHint(status: number): string {
  if (status === 401 || status === 403) return "Check that the saved token or HF_TOKEN has write access to the dataset repo.";
  if (status === 429) return "Hugging Face is rate limiting requests; try again later.";
  if (status === 404) return "Check that the dataset repo name is correct.";
  return "";
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return raw.split(/[?#]/)[0];
  }
}

function errorDetail(text: string, secrets: string[] = []): string {
  if (!text) return "";
  const clean = redactSecrets(text, secrets);
  try {
    const parsed = JSON.parse(clean) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error) return JSON.stringify(parsed.error);
    if (parsed.message) return String(parsed.message);
  } catch {
    // plain text body
  }
  return clean.replace(/\s+/g, " ").trim().slice(0, 300);
}

function networkFailure(stage: string, url: string, error: unknown, attempts: number, secrets: string[]): HubError {
  const code = networkErrorCode(error);
  const hint = networkHint(code);
  const message = `${stage} failed: ${redactSecrets(describeNetworkError(error), secrets)}${/[.!?]$/.test(describeNetworkError(error)) ? "" : "."}${hint ? ` ${hint}` : ""}`;
  return new HubError(message, { url: redactUrl(url), stage, code, attempts, cause: error });
}

function httpFailure(stage: string, url: string, status: number, text: string, attempts: number, secrets: string[]): HubError {
  const detail = errorDetail(text, secrets);
  const hint = httpHint(status);
  return new HubError(
    `${stage} failed: Hugging Face returned HTTP ${status}${detail ? `: ${detail}` : ""}${/[.!?]$/.test(detail) ? "" : "."}${hint ? ` ${hint}` : ""}`,
    { status, body: redactSecrets(text.slice(0, 2000), secrets), url: redactUrl(url), stage, attempts }
  );
}

/** Case-insensitive header merge; later sets win and never leave duplicate casings behind. */
function mergeHeaders(...sets: Array<Record<string, string> | undefined>): Record<string, string> {
  const merged = new Map<string, { name: string; value: string }>();
  for (const set of sets) {
    if (!set) continue;
    for (const [name, value] of Object.entries(set)) {
      if (value === undefined || value === null) continue;
      merged.set(name.toLowerCase(), { name, value: String(value) });
    }
  }
  return Object.fromEntries([...merged.values()].map(({ name, value }) => [name, value]));
}

/** LFS action headers minus the multipart bookkeeping keys (chunk_size and numeric part URLs). */
function lfsActionHeaders(header: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(header ?? {})) {
    if (/^\d+$/.test(name) || /^chunk_?size$/i.test(name)) continue;
    // Never forward a Content-Length: fetch (undici) computes it from the sized
    // Buffer body and rejects a manually supplied value (UND_ERR_INVALID_ARG).
    if (/^content-length$/i.test(name)) continue;
    out[name] = String(value);
  }
  return out;
}

async function readBodyText(response: Response, stage: string, url: string, secrets: string[]): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw networkFailure(`${stage} (reading response)`, url, error, 1, secrets);
  }
}

async function request(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    token?: string | null;
    fetchImpl: FetchLike;
    retries?: number;
    stage?: string;
    timeoutMs?: number;
  }
): Promise<Response> {
  const { method = "GET", headers = {}, body, token, fetchImpl, retries = 4, stage = "Hugging Face request", timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const secrets = token ? [token] : [];
  const base: Record<string, string> = { "User-Agent": "relay-ai-proxy/hf-export" };
  if (token) base.Authorization = `Bearer ${token}`;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, { method, headers: mergeHeaders(base, headers), body, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (attempt < retries) {
        await sleep(backoff(attempt));
        continue;
      }
      throw networkFailure(stage, url, error, attempt + 1, secrets);
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    if (RETRY_STATUS.has(response.status) && attempt < retries) {
      await sleep(Math.min(backoff(attempt), 30_000));
      continue;
    }
    throw httpFailure(stage, url, response.status, text, attempt + 1, secrets);
  }
  throw new HubError(`${stage} failed: request exhausted`, { url: redactUrl(url), stage });
}

async function requestJson<T>(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    token?: string | null;
    fetchImpl: FetchLike;
    retries?: number;
    stage?: string;
    timeoutMs?: number;
  }
): Promise<T> {
  const stage = options.stage ?? "Hugging Face request";
  const response = await request(url, options);
  const text = await readBodyText(response, stage, url, options.token ? [options.token] : []);
  if (!text || !text.trim()) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // Some endpoints answer with an empty, whitespace or non-JSON body; only
    // treat it as malformed when the caller expects a JSON document (the body is
    // included so the message is actionable).
    const preview = text.replace(/\s+/g, " ").trim().slice(0, 160);
    throw new HubError(`${stage} failed: malformed JSON from ${redactUrl(url)}${preview ? `: ${preview}` : ""}`, { url: redactUrl(url), stage, body: text.slice(0, 2000) });
  }
}

export interface UploadFile {
  /** Path inside the repository. */
  path: string;
  /** Local file path. */
  local: string;
}

interface PreuploadEntry {
  path: string;
  size: number;
  sample: string;
}

interface PreuploadMode {
  uploadMode: "lfs" | "regular";
  shouldIgnore: boolean;
  oid?: string | null;
}

interface RepoCreateResult {
  url?: string;
}

interface CommitResult {
  commitOid?: string;
  commitUrl?: string;
}

export class HubClient {
  readonly endpoint: string;
  readonly token: string | null;
  readonly fetchImpl: FetchLike;
  readonly retries: number | undefined;

  constructor({ endpoint, token, fetchImpl, retries }: { endpoint: string; token: string | null; fetchImpl: FetchLike; retries?: number }) {
    this.endpoint = endpoint.replace(/\/+$/, "");
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.retries = retries;
  }

  private url(pathname: string): string {
    return `${this.endpoint}${pathname}`;
  }

  private json<T>(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}, stage = "Hugging Face request", retries?: number): Promise<T> {
    const effectiveRetries = retries ?? this.retries;
    return requestJson<T>(this.url(pathname), {
      ...options,
      token: this.token,
      fetchImpl: this.fetchImpl,
      stage,
      ...(effectiveRetries !== undefined ? { retries: effectiveRetries } : {})
    });
  }

  createRepo({ name, organization, private: isPrivate, existOk = true }: { name: string; organization: string; private: boolean; existOk?: boolean }): Promise<RepoCreateResult | null> {
    return this.json<RepoCreateResult>("/api/repos/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type: "dataset", organization, visibility: isPrivate ? "private" : "public" })
    }, "repo create").catch((error: unknown) => {
      if (existOk && error instanceof Error && (error instanceof HubError && error.status === 409 || /already exists|You already created/i.test(error.message))) return null;
      throw error;
    });
  }

  /** Paths of every file in the dataset repo (follows Link pagination), so callers can pick a free name. */
  async listFiles(repoId: string): Promise<string[]> {
    const paths: string[] = [];
    const secrets = this.token ? [this.token] : [];
    const stage = "list repo files";
    let next: string | undefined = `${this.url(`/api/datasets/${repoId}/tree/main`)}?recursive=true`;
    for (let page = 0; next && page < 100; page += 1) {
      const response = await request(next, { token: this.token, fetchImpl: this.fetchImpl, stage, retries: 1 });
      const current: string = next;
      const text = await readBodyText(response, stage, current, secrets);
      let entries: unknown;
      try {
        entries = text ? JSON.parse(text) : [];
      } catch {
        throw new HubError(`${stage} failed: malformed JSON from ${redactUrl(current)}`, { url: redactUrl(current), stage });
      }
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string") {
            paths.push((entry as { path: string }).path);
          }
        }
      }
      const link = response.headers.get("link") ?? "";
      const match = /<\s*([^>]+)\s*>\s*;\s*rel\s*=\s*"?next"?/i.exec(link);
      next = match ? new URL(match[1], current).href : undefined;
    }
    return paths;
  }

  preupload({ repoId, revision, files }: { repoId: string; revision: string; files: PreuploadEntry[] }): Promise<{ files?: Array<{ path?: string; uploadMode?: string; shouldIgnore?: boolean; oid?: string | null }> }> {
    return this.json(`/api/datasets/${repoId}/preupload/${encodeURIComponent(revision)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files })
    }, "preupload");
  }

  commit({ repoId, revision, ndjson, summary }: { repoId: string; revision: string; ndjson: Array<{ key: string; value: Record<string, unknown> }>; summary: string }): Promise<CommitResult> {
    const lines = [JSON.stringify({ key: "header", value: { summary, description: "Exported from relay ai-proxy" } })];
    for (const entry of ndjson) lines.push(JSON.stringify(entry));
    // Not retried: a retry after a lost success response would create a duplicate commit.
    return this.json(`/api/datasets/${repoId}/commit/${encodeURIComponent(revision)}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-ndjson" },
      body: lines.join("\n") + "\n",
      timeoutMs: envTimeoutMs("AI_PROXY_HF_COMMIT_TIMEOUT_MS", COMMIT_TIMEOUT_MS)
    }, "commit", 0);
  }
}

async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function sampleBase64(file: string, bytes = 512): Promise<string> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString("base64");
  } finally {
    await handle.close();
  }
}

function lfsBatchUrl(endpoint: string, repoId: string): string {
  return `${endpoint}/datasets/${repoId}.git/info/lfs/objects/batch`;
}

/** Branch/revision names arrive URL-encoded in some callers; the batch ref is unquoted like the official client. */
function decodeRevision(revision: string): string {
  try { return decodeURIComponent(revision); } catch { return revision; }
}

/** The verify action answers 200 with plain text "OK" (or empty/204): only the HTTP status matters. */
async function lfsVerify({ href, header, oid, size, token, fetchImpl }: {
  href: string;
  header?: Record<string, string>;
  oid: string;
  size: number;
  token: string | null;
  fetchImpl: FetchLike;
}): Promise<void> {
  const verify = await request(href, {
    method: "POST",
    headers: mergeHeaders({ "Content-Type": "application/json" }, header),
    body: JSON.stringify({ oid, size }),
    token,
    fetchImpl,
    stage: "LFS verify"
  });
  await verify.body?.cancel().catch(() => undefined);
}

interface LfsAction {
  href?: string;
  header?: Record<string, string>;
}

interface LfsUploadResponse {
  action?: LfsAction;
  href?: string;
  verifyHeader?: Record<string, string>;
  header?: Record<string, string>;
}

async function lfsBatch({ endpoint, repoId, revision, token, oid, size, fetchImpl }: {
  endpoint: string;
  repoId: string;
  revision: string;
  token: string | null;
  oid: string;
  size: number;
  fetchImpl: FetchLike;
}): Promise<LfsUploadResponse> {
  const data = await requestJson<{ objects?: Array<{ error?: { message?: string; code?: number }; actions?: { upload?: LfsAction; verify?: LfsAction } }> }>(
    lfsBatchUrl(endpoint, repoId),
    {
      method: "POST",
      headers: { ...LFS_HEADERS },
      body: JSON.stringify({ operation: "upload", transfers: ["basic", "multipart"], objects: [{ oid, size }], hash_algo: "sha256", ref: { name: decodeRevision(revision) } }),
      token,
      fetchImpl,
      stage: "LFS batch"
    }
  );
  const entry = data?.objects?.[0];
  if (!entry) throw new HubError("malformed LFS batch response", { stage: "LFS batch" });
  if (entry.error) throw new HubError(`LFS batch error: ${entry.error.message ?? "unknown"}`, { status: entry.error.code ?? 0, stage: "LFS batch" });
  if (!entry.actions?.upload) return {};
  return { action: entry.actions.upload, href: entry.actions.verify?.href, verifyHeader: entry.actions.verify?.header, header: entry.actions.upload.header };
}

/** Raw transfer request (LFS PUT/part/completion) with retries, a timeout and wrapped network errors. */
async function lfsRequest(
  url: string,
  init: RequestInit,
  options: { stage: string; fetchImpl: FetchLike; retries?: number; timeoutMs?: number; secrets?: string[] }
): Promise<Response> {
  const { stage, fetchImpl, retries = 2, timeoutMs = envTimeoutMs("AI_PROXY_HF_LFS_TIMEOUT_MS", LFS_TIMEOUT_MS), secrets = [] } = options;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await sleep(backoff(attempt));
        continue;
      }
      throw networkFailure(stage, url, error, attempt + 1, secrets);
    }
    if (response.ok || !RETRY_STATUS.has(response.status) || attempt === retries) return response;
    await response.body?.cancel().catch(() => undefined);
    await sleep(backoff(attempt));
  }
  throw networkFailure(stage, url, lastError, retries + 1, secrets);
}

async function lfsUpload({ endpoint, repoId, revision, token, file, oid, size, fetchImpl }: {
  endpoint: string;
  repoId: string;
  revision: string;
  token: string | null;
  file: string;
  oid: string;
  size: number;
  fetchImpl: FetchLike;
}): Promise<void> {
  const secrets = token ? [token] : [];
  const upload = await lfsBatch({ endpoint, repoId, revision, token, oid, size, fetchImpl });
  if (!upload.action?.href) return;
  const header = upload.action.header ?? {};
  const actionHeaders = lfsActionHeaders(header);
  const chunkSize = Number(header.chunk_size ?? header.chunkSize);
  if (Number.isFinite(chunkSize) && chunkSize > 0) {
    const partUrls = Object.entries(header)
      .filter(([key]) => /^\d+$/.test(key))
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([, value]) => value);
    const expected = Math.ceil(size / chunkSize);
    if (partUrls.length !== expected) throw new HubError(`LFS batch: expected ${expected} parts, got ${partUrls.length}`, { stage: "LFS batch" });
    const handle = await open(file, "r");
    const parts: Array<{ partNumber: number; etag: string }> = [];
    try {
      const buffer = Buffer.alloc(chunkSize);
      for (let index = 0; index < partUrls.length; index += 1) {
        const start = index * chunkSize;
        const length = Math.min(chunkSize, size - start);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        const partStage = `LFS multipart part ${index + 1}`;
        const response = await lfsRequest(partUrls[index], {
          method: "PUT",
          // Do not set Content-Length: fetch derives it from the sized Buffer
          // body; a manual value is rejected by strict undici (UND_ERR_INVALID_ARG).
          headers: mergeHeaders(actionHeaders, { "Content-Type": "application/octet-stream" }),
          body: buffer.subarray(0, bytesRead)
        }, { stage: partStage, fetchImpl, secrets });
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          const detail = errorDetail(text, secrets);
          throw new HubError(`${partStage} failed: HTTP ${response.status}${detail ? `: ${detail}` : ""}`, {
            status: response.status, body: redactSecrets(text.slice(0, 2000), secrets), url: redactUrl(partUrls[index]), stage: partStage
          });
        }
        const etag = response.headers.get("etag");
        if (!etag) throw new HubError(`${partStage}: no etag in response`, { stage: partStage, url: redactUrl(partUrls[index]) });
        parts.push({ partNumber: index + 1, etag });
      }
    } finally {
      await handle.close();
    }
    const completion = await lfsRequest(upload.action.href, {
      method: "POST",
      headers: mergeHeaders(actionHeaders, LFS_HEADERS),
      body: JSON.stringify({ oid, parts })
    }, { stage: "LFS multipart complete", fetchImpl, secrets });
    if (!completion.ok) {
      const text = await completion.text().catch(() => "");
      const detail = errorDetail(text, secrets);
      throw new HubError(`LFS multipart completion failed: HTTP ${completion.status}${detail ? `: ${detail}` : ""}`, {
        status: completion.status, body: redactSecrets(text.slice(0, 2000), secrets), url: redactUrl(upload.action.href), stage: "LFS multipart complete"
      });
    }
    await completion.body?.cancel().catch(() => undefined);
    if (upload.href) await lfsVerify({ href: upload.href, header: upload.verifyHeader, oid, size, token, fetchImpl });
    return;
  }
  if (size > MAX_SINGLE_LFS_BYTES) {
    throw new HubError(
      `LFS upload is too large for a single request (${(size / (1024 * 1024)).toFixed(0)} MB) and Hugging Face did not offer multipart upload.`,
      { stage: "LFS batch", url: redactUrl(upload.action.href) }
    );
  }
  // Send a sized body. A streamed body goes out with `Transfer-Encoding: chunked`,
  // which Hugging Face's LFS storage (S3) rejects with HTTP 501 NotImplemented.
  const content = await readFile(file);
  let host = "Hugging Face storage";
  try { host = new URL(upload.action.href).host; } catch { /* keep generic label */ }
  const stage = `LFS upload (PUT ${host})`;
  const response = await lfsRequest(upload.action.href, {
    method: "PUT",
    // No manual Content-Length: a sized Buffer body gets one from fetch, and
    // strict undici rejects a user-supplied value (UND_ERR_INVALID_ARG).
    headers: mergeHeaders(actionHeaders, { "Content-Type": "application/octet-stream" }),
    body: content
  }, { stage, fetchImpl, secrets });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const detail = errorDetail(text, secrets);
    throw new HubError(`upload failed: HTTP ${response.status}${detail ? `: ${detail}` : ""}`, {
      status: response.status, body: redactSecrets(text.slice(0, 2000), secrets), url: redactUrl(upload.action.href), stage
    });
  }
  if (upload.href) await lfsVerify({ href: upload.href, header: upload.verifyHeader, oid, size, token, fetchImpl });
}

/** Preupload, upload LFS objects, then commit regular files and LFS pointers in one commit. */
export async function uploadFiles({ client, repoId, revision = "main", files, commitMessage }: {
  client: HubClient;
  repoId: string;
  revision?: string;
  files: UploadFile[];
  commitMessage: string;
}): Promise<{ skipped: boolean; commit: CommitResult | null; count: number }> {
  const staged: Array<{ local: string; path: string; size: number }> = [];
  for (const file of files) {
    const info = await stat(file.local);
    if (!info.isFile()) throw new HubError(`not a file: ${file.path}`, { stage: "preupload" });
    staged.push({ local: file.local, path: file.path.replace(/^\/+/, ""), size: info.size });
  }
  const preupload = await client.preupload({
    repoId,
    revision,
    files: await Promise.all(staged.map(async (file) => ({ path: file.path, size: file.size, sample: await sampleBase64(file.local) })))
  });
  if (!Array.isArray(preupload?.files)) throw new HubError("malformed preupload response", { stage: "preupload" });
  const modes = new Map<string, PreuploadMode>();
  for (const entry of preupload.files) {
    if (typeof entry.path !== "string") continue;
    if (entry.uploadMode !== undefined && entry.uploadMode !== "lfs" && entry.uploadMode !== "regular") {
      throw new HubError(`unsupported upload mode "${String(entry.uploadMode)}" for ${entry.path}`, { stage: "preupload" });
    }
    modes.set(entry.path, {
      uploadMode: entry.uploadMode === "lfs" ? "lfs" : "regular",
      shouldIgnore: Boolean(entry.shouldIgnore),
      oid: entry.oid ?? null
    });
  }
  const operations: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (const file of staged) {
    const mode = modes.get(file.path) ?? { uploadMode: "regular" as const, shouldIgnore: false };
    if (mode.shouldIgnore) continue;
    if (mode.uploadMode === "lfs" && file.size > 0) {
      const oid = await sha256File(file.local);
      await lfsUpload({
        endpoint: client.endpoint,
        repoId,
        revision,
        token: client.token,
        file: file.local,
        oid,
        size: file.size,
        fetchImpl: client.fetchImpl
      });
      operations.push({ key: "lfsFile", value: { path: file.path, algo: "sha256", oid, size: file.size } });
    } else {
      if (file.size > MAX_REGULAR_FILE_BYTES) {
        throw new HubError(`file is too large to upload as a regular commit (${(file.size / (1024 * 1024)).toFixed(0)} MB): ${file.path}`, { stage: "preupload" });
      }
      let content: Buffer;
      try {
        content = await readFile(file.local);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ERR_STRING_TOO_LONG") {
          throw new HubError(`file is too large to upload as a regular commit: ${file.path}`, { stage: "preupload", cause: error });
        }
        throw error;
      }
      operations.push({ key: "file", value: { path: file.path, encoding: "base64", content: content.toString("base64") } });
    }
  }
  if (!operations.length) return { skipped: true, commit: null, count: 0 };
  const commit = await client.commit({ repoId, revision, ndjson: operations, summary: commitMessage });
  return { skipped: false, commit, count: operations.length };
}
