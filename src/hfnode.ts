// Vendored from hfnode (MIT) — the Hub upload path only: repo creation,
// preupload mode detection, LFS upload (single and multipart) and ndjson commits.
// Trimmed to what the chat export needs and typed for this project.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { Readable } from "node:stream";

export class HubError extends Error {
  status: number;
  body: string;
  url: string;

  constructor(message: string, options: { status?: number; body?: string; url?: string } = {}) {
    super(message);
    this.name = "HubError";
    this.status = options.status ?? 0;
    this.body = options.body ?? "";
    this.url = options.url ?? "";
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const LFS_HEADERS = {
  Accept: "application/vnd.git-lfs+json",
  "Content-Type": "application/vnd.git-lfs+json"
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8000);
}

function errorDetail(text: string): string {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error) return JSON.stringify(parsed.error);
    if (parsed.message) return String(parsed.message);
  } catch {
    // plain text body
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

async function request(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; token?: string | null; fetchImpl: FetchLike; retries?: number }
): Promise<Response> {
  const { method = "GET", headers = {}, body, token, fetchImpl, retries = 4 } = options;
  const base: Record<string, string> = { "User-Agent": "relay-ai-proxy/hf-export" };
  if (token) base.Authorization = `Bearer ${token}`;
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, { method, headers: { ...base, ...headers }, body, redirect: "follow" });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < retries) {
        await sleep(backoff(attempt));
        continue;
      }
      throw new HubError(`network error: ${lastError.message}`, { url });
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    if (RETRY_STATUS.has(response.status) && attempt < retries) {
      await sleep(Math.min(backoff(attempt), 30_000));
      continue;
    }
    const detail = errorDetail(text);
    throw new HubError(`Hugging Face returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, {
      status: response.status,
      body: text.slice(0, 2000),
      url
    });
  }
  throw new HubError(`request failed: ${lastError?.message ?? "unknown error"}`, { url });
}

async function requestJson<T>(url: string, options: { method?: string; headers?: Record<string, string>; body?: string; token?: string | null; fetchImpl: FetchLike }): Promise<T> {
  const response = await request(url, options);
  const text = await response.text();
  if (!text) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HubError(`malformed JSON from ${url}`, { url });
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

  constructor({ endpoint, token, fetchImpl }: { endpoint: string; token: string | null; fetchImpl: FetchLike }) {
    this.endpoint = endpoint.replace(/\/+$/, "");
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  private url(pathname: string): string {
    return `${this.endpoint}${pathname}`;
  }

  private json<T>(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<T> {
    return requestJson<T>(this.url(pathname), { ...options, token: this.token, fetchImpl: this.fetchImpl });
  }

  createRepo({ name, organization, private: isPrivate, existOk = true }: { name: string; organization: string; private: boolean; existOk?: boolean }): Promise<RepoCreateResult | null> {
    return this.json<RepoCreateResult>("/api/repos/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type: "dataset", organization, private: isPrivate })
    }).catch((error: unknown) => {
      if (existOk && error instanceof Error && /already exists|You already created/i.test(error.message)) return null;
      throw error;
    });
  }

  preupload({ repoId, revision, files }: { repoId: string; revision: string; files: PreuploadEntry[] }): Promise<{ files?: Array<{ path?: string; uploadMode?: string; shouldIgnore?: boolean; oid?: string | null }> }> {
    return this.json(`/api/datasets/${repoId}/preupload/${encodeURIComponent(revision)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files })
    });
  }

  commit({ repoId, revision, ndjson, summary }: { repoId: string; revision: string; ndjson: Array<{ key: string; value: Record<string, unknown> }>; summary: string }): Promise<CommitResult> {
    const lines = [JSON.stringify({ key: "header", value: { summary, description: "Exported from relay ai-proxy" } })];
    for (const entry of ndjson) lines.push(JSON.stringify(entry));
    return this.json(`/api/datasets/${repoId}/commit/${encodeURIComponent(revision)}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-ndjson" },
      body: lines.join("\n") + "\n"
    });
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

interface LfsAction {
  href?: string;
  header?: Record<string, string>;
}

interface LfsUploadResponse {
  action?: LfsAction;
  href?: string;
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
      body: JSON.stringify({ operation: "upload", transfers: ["basic", "multipart"], objects: [{ oid, size }], hash_algo: "sha256", ref: { name: revision } }),
      token,
      fetchImpl
    }
  );
  const entry = data?.objects?.[0];
  if (!entry) throw new HubError("malformed LFS batch response");
  if (entry.error) throw new HubError(`LFS batch error: ${entry.error.message ?? "unknown"}`, { status: entry.error.code ?? 0 });
  if (!entry.actions?.upload) return {};
  return { action: entry.actions.upload, href: entry.actions.verify?.href, header: entry.actions.upload.header };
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
  const upload = await lfsBatch({ endpoint, repoId, revision, token, oid, size, fetchImpl });
  if (!upload.action?.href) return;
  const header = upload.action.header ?? {};
  const chunkSize = Number(header.chunk_size ?? header.chunkSize);
  if (Number.isFinite(chunkSize) && chunkSize > 0) {
    const partUrls = Object.entries(header)
      .filter(([key]) => /^\d+$/.test(key))
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([, value]) => value);
    const expected = Math.ceil(size / chunkSize);
    if (partUrls.length !== expected) throw new HubError(`LFS batch: expected ${expected} parts, got ${partUrls.length}`);
    const handle = await open(file, "r");
    const parts: Array<{ partNumber: number; etag: string }> = [];
    try {
      const buffer = Buffer.alloc(chunkSize);
      for (let index = 0; index < partUrls.length; index += 1) {
        const start = index * chunkSize;
        const length = Math.min(chunkSize, size - start);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        const response = await fetchImpl(partUrls[index], { method: "PUT", body: buffer.subarray(0, bytesRead) });
        if (!response.ok) throw new HubError(`multipart part ${index + 1} failed: HTTP ${response.status}`, { status: response.status });
        const etag = response.headers.get("etag");
        if (!etag) throw new HubError(`multipart part ${index + 1}: no etag in response`);
        parts.push({ partNumber: index + 1, etag });
      }
    } finally {
      await handle.close();
    }
    const completion = await fetchImpl(upload.action.href, {
      method: "POST",
      headers: { ...LFS_HEADERS },
      body: JSON.stringify({ oid, parts })
    });
    if (!completion.ok) throw new HubError(`multipart completion failed: HTTP ${completion.status}`, { status: completion.status });
    return;
  }
  const body = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream;
  const response = await fetchImpl(upload.action.href, {
    method: "PUT",
    headers: { ...header, "Content-Type": "application/octet-stream" },
    body,
    duplex: "half"
  } as RequestInit & { duplex: "half" });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new HubError(`upload failed: HTTP ${response.status} ${text.slice(0, 200)}`, { status: response.status });
  }
  if (upload.href) {
    await requestJson(upload.href, {
      method: "POST",
      headers: { ...LFS_HEADERS },
      body: JSON.stringify({ oid, size }),
      token,
      fetchImpl
    });
  }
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
    if (!info.isFile()) throw new HubError(`not a file: ${file.path}`);
    staged.push({ local: file.local, path: file.path.replace(/^\/+/, ""), size: info.size });
  }
  const preupload = await client.preupload({
    repoId,
    revision,
    files: await Promise.all(staged.map(async (file) => ({ path: file.path, size: file.size, sample: await sampleBase64(file.local) })))
  });
  if (!Array.isArray(preupload?.files)) throw new HubError("malformed preupload response");
  const modes = new Map<string, PreuploadMode>();
  for (const entry of preupload.files) {
    if (typeof entry.path !== "string") continue;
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
      const content = await readFile(file.local);
      operations.push({ key: "file", value: { path: file.path, encoding: "base64", content: content.toString("base64") } });
    }
  }
  if (!operations.length) return { skipped: true, commit: null, count: 0 };
  const commit = await client.commit({ repoId, revision, ndjson: operations, summary: commitMessage });
  return { skipped: false, commit, count: operations.length };
}
