import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface ConversationResponse {
  content?: string;
  reasoning?: string;
  toolCalls?: boolean;
  usage?: unknown;
  error?: string;
}

/** When a message list starts with another saved conversation's messages, only the new suffix is stored. */
export interface MessagesBase {
  /** Saved conversation whose leading messages are reused as the prefix. */
  id: string;
  /** How many leading messages come from that conversation. */
  count: number;
}

export interface ConversationRecord {
  id: string;
  at: string;
  endpoint: string;
  model: string;
  provider: string;
  upstreamModel: string;
  stream: boolean;
  status: number;
  durationMs: number;
  messages: unknown;
  /** Present on delta records: messages = prefix(messagesBase) + stored suffix. */
  messagesBase?: MessagesBase;
  response?: ConversationResponse;
  /** Token counts from the upstream usage block, for cost estimates. */
  tokens?: { prompt?: number; completion?: number; total?: number; cached?: number };
  /** Estimated USD for this conversation at list prices (display only). */
  costUsd?: number;
}

/** List rows stay small: no messages or response bodies. */
export interface ConversationSummary {
  id: string;
  at: string;
  endpoint: string;
  model: string;
  provider: string;
  upstreamModel: string;
  stream: boolean;
  status: number;
  durationMs: number;
  messageCount: number;
  preview: string;
  /** Estimated USD for this conversation; only present on records that carry a price. */
  costUsd?: number;
  tokens?: number;
}

export interface ConversationPage {
  total: number;
  conversations: ConversationSummary[];
}

/** Where saved conversations are appended (one JSON object per line). */
export function conversationsFilePath(): string {
  return process.env.AI_PROXY_CONVERSATIONS_FILE || resolve(process.cwd(), "conversations.jsonl");
}

const DEFAULT_CONVERSATIONS_MAX_BYTES = 50 * 1024 * 1024;

function conversationsMaxBytes(): number {
  const configured = Number(process.env.AI_PROXY_CONVERSATIONS_MAX_BYTES);
  return Number.isFinite(configured) && configured >= 1024 ? Math.floor(configured) : DEFAULT_CONVERSATIONS_MAX_BYTES;
}

/**
 * Per-record cap on stored message JSON (bytes of the `messages` field only).
 * Agents resend their whole history every step; without a cap one request can
 * queue a 10 MB (bodyLimit-sized) message list per completion, and bursts of
 * those exhaust the Node heap inside the serialized write chain. Over-budget
 * lists are kept in outline form (role + short preview per message) so the
 * conversation is still listed and readable, just not byte-complete.
 */
const DEFAULT_STORED_MESSAGES_MAX_BYTES = 256 * 1024;
const MESSAGE_PREVIEW_CHARS = 512;

function storedMessagesMaxBytes(): number {
  const configured = Number(process.env.AI_PROXY_STORED_MESSAGES_MAX_BYTES);
  return Number.isFinite(configured) && configured >= 1024 ? Math.floor(configured) : DEFAULT_STORED_MESSAGES_MAX_BYTES;
}

/** Compact one message: keep the role and a short text preview, drop the rest. */
function outlineMessage(message: unknown): unknown {
  if (!isRecord(message)) return message;
  const outline: Record<string, unknown> = { role: typeof message.role === "string" ? message.role : "unknown" };
  const text = messageText(message.content);
  if (text) outline.content = `${text.slice(0, MESSAGE_PREVIEW_CHARS)}${text.length > MESSAGE_PREVIEW_CHARS ? "…" : ""}`;
  else if (message.content !== undefined) outline.content = "[omitted]";
  if (typeof message.tool_call_id === "string") outline.tool_call_id = message.tool_call_id;
  if (Array.isArray(message.tool_calls)) outline.tool_calls = `[${message.tool_calls.length} tool call(s) omitted]`;
  return outline;
}

/** Shrink a conversation's messages until they fit the per-record budget. */
export function capStoredMessages(messages: unknown): { messages: unknown; capped: boolean } {
  if (messages === null || messages === undefined) return { messages, capped: false };
  const budget = storedMessagesMaxBytes();
  const measure = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "null");
  if (measure(messages) <= budget) return { messages, capped: false };
  // First try dropping only the bulk: tool results and long contents.
  if (Array.isArray(messages)) {
    const outlined = messages.map(outlineMessage);
    if (measure(outlined) <= budget) return { messages: outlined, capped: true };
    // Still too big (huge message count): keep the newest messages as outlines.
    const keep: unknown[] = [];
    let used = 96; // headroom for JSON syntax
    for (let index = outlined.length - 1; index >= 0; index -= 1) {
      const size = measure(outlined[index]) + 2;
      if (used + size > budget && keep.length > 0) break;
      keep.unshift(outlined[index]);
      used += size;
    }
    return { messages: keep, capped: true };
  }
  return { messages: outlineMessage(messages), capped: true };
}

interface IndexEntry {
  offset: number;
  length: number;
  summary: ConversationSummary;
}

interface ConversationCache {
  path: string;
  size: number;
  entries: IndexEntry[];
  byId: Map<string, IndexEntry>;
  /** Message-prefix fingerprints: "<count>|<hash>" → conversation id that owns that prefix. */
  prefix: Map<string, string>;
  /** Last bytes of the indexed region, used to confirm the file only grew by appending. */
  tail: Buffer;
}

const TAIL_SIGNATURE_BYTES = 64;
/** Checkpoints every few messages give near-optimal prefix matches without hashing per message. */
const MESSAGE_CHECKPOINT_STEP = 4;
/** Only try delta encoding when the message list is at least this big (bytes of JSON). */
const DELTA_MIN_MESSAGE_BYTES = 4096;
/** Skip delta encoding when it would save less than this. */
const DELTA_MIN_SAVING_BYTES = 1024;

function signature(buffer: Buffer): Buffer {
  return buffer.subarray(Math.max(0, buffer.length - TAIL_SIGNATURE_BYTES));
}

/** Last TAIL_SIGNATURE_BYTES of an existing tail + new bytes, without copying the whole line twice. */
function extendSignature(tail: Buffer, appended: Buffer): Buffer {
  const total = tail.length + appended.length;
  if (total <= TAIL_SIGNATURE_BYTES) return Buffer.concat([tail, appended]);
  const keep = TAIL_SIGNATURE_BYTES - appended.length;
  if (keep <= 0) return appended.subarray(appended.length - TAIL_SIGNATURE_BYTES);
  return Buffer.concat([tail.subarray(tail.length - keep), appended]);
}

/**
 * Agents resend the same history every step, so the sha1 chain is identical
 * request after request. A tiny bounded cache keyed by the message-list hash
 * keeps the chain from being recomputed for every save.
 */
const HASH_CHAIN_CACHE_MAX = 16;
interface HistoryEntry {
  hashes: string[];
  /** Serialized message JSON (same order), reused by the size check and delta check. */
  serialized: string[];
  /** Bytes of the serialized message list, same as Buffer.byteLength(JSON.stringify(messages)). */
  bytes: number;
}
const hashChainCache = new Map<string, HistoryEntry>();

/** Hash chain over message JSON: hash[i] fingerprints messages[0..i]. */
function messageHashes(messages: unknown[]): string[] {
  return historyEntry(messages).hashes;
}

function historyEntry(messages: unknown[]): HistoryEntry {
  const serialized = new Array<string>(messages.length);
  for (let index = 0; index < messages.length; index += 1) serialized[index] = JSON.stringify(messages[index]);
  const joined = serialized.join("\n");
  const key = createHash("sha1").update(joined).digest("base64");
  const cached = hashChainCache.get(key);
  if (cached && cached.hashes.length === messages.length) {
    hashChainCache.delete(key);
    hashChainCache.set(key, cached);
    return cached;
  }
  const hashes: string[] = new Array(messages.length);
  let previous = "";
  for (let index = 0; index < messages.length; index += 1) {
    previous = createHash("sha1").update(previous).update("\n").update(serialized[index]).digest("base64");
    hashes[index] = previous;
  }
  // JSON.stringify(messages) is the array joined with commas and brackets, so its
  // UTF-8 byte length is 2 + (n-1) commas + the bytes of each serialized item.
  const bytes = messages.length === 0 ? 2 : 2 + (messages.length - 1) + serialized.reduce((total, item) => total + Buffer.byteLength(item), 0);
  const entry: HistoryEntry = { hashes, serialized, bytes };
  hashChainCache.set(key, entry);
  while (hashChainCache.size > HASH_CHAIN_CACHE_MAX) {
    const oldest = hashChainCache.keys().next().value;
    if (oldest === undefined) break;
    hashChainCache.delete(oldest);
  }
  return entry;
}

/** Record the checkpoints of a full message list so later conversations can reuse the prefix. Earlier owners win. */
function addPrefixCheckpoints(prefix: Map<string, string>, id: string, messages: unknown[], hashes = messageHashes(messages)): void {
  const total = messages.length;
  if (total < 2) return;
  for (let count = MESSAGE_CHECKPOINT_STEP; count < total; count += MESSAGE_CHECKPOINT_STEP) {
    const key = `${count}|${hashes[count - 1]}`;
    if (!prefix.has(key)) prefix.set(key, id);
  }
  const last = `${total}|${hashes[total - 1]}`;
  if (!prefix.has(last)) prefix.set(last, id);
}

/** Longest stored prefix of `messages` (owned by another conversation), or undefined. */
function findPrefixBase(prefix: Map<string, string>, id: string, hashes: string[]): MessagesBase | undefined {
  const total = hashes.length;
  if (total < 2) return undefined;
  // Check every length (hash lookups are cheap); owners are recorded at multiples
  // of MESSAGE_CHECKPOINT_STEP and at each conversation's total length.
  for (let count = total - 1; count >= 2; count -= 1) {
    const owner = prefix.get(`${count}|${hashes[count - 1]}`);
    if (owner && owner !== id) return { id: owner, count };
  }
  return undefined;
}

/** Merge a delta record with its base, producing the full message list. */
function mergeMessages(record: ConversationRecord, baseMessages: unknown): unknown {
  if (!record.messagesBase || !Array.isArray(record.messages)) return record.messages;
  if (!Array.isArray(baseMessages)) return record.messages;
  return [...baseMessages.slice(0, record.messagesBase.count), ...record.messages];
}

interface LineRef {
  offset: number;
  length: number;
  id: string;
  baseId?: string;
  baseCount?: number;
}

interface IndexedLines {
  refs: LineRef[];
  byId: Map<string, LineRef>;
  needsRebuild: boolean;
}

/**
 * Index a log by byte range only: ids, offsets and delta pointers. No message
 * payloads are retained, so indexing a large log costs one record at a time.
 */
function indexLines(buffer: Buffer, baseOffset: number): IndexedLines {
  const refs: LineRef[] = [];
  const byId = new Map<string, LineRef>();
  let needsRebuild = false;
  let start = 0;
  while (start < buffer.length) {
    let end = buffer.indexOf(10, start);
    if (end === -1) end = buffer.length;
    const length = end - start;
    if (length > 0) {
      try {
        const record = JSON.parse(buffer.subarray(start, end).toString("utf8")) as ConversationRecord;
        if (record && typeof record.id === "string") {
          const ref: LineRef = { offset: baseOffset + start, length, id: record.id };
          if (record.messagesBase) {
            ref.baseId = record.messagesBase.id;
            ref.baseCount = record.messagesBase.count;
          }
          refs.push(ref);
          byId.set(record.id, ref);
        }
      } catch {
        // skip a corrupted line
      }
    }
    start = end + 1;
  }
  return { refs, byId, needsRebuild };
}

function readRecordFromBuffer(buffer: Buffer, ref: LineRef, baseOffset = 0): ConversationRecord | undefined {
  const start = ref.offset - baseOffset;
  try {
    return JSON.parse(buffer.subarray(start, start + ref.length).toString("utf8")) as ConversationRecord;
  } catch {
    return undefined;
  }
}

/** Rough object-size estimate (bytes) for a value, without building a string. */
function estimateBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return value.length + 16;
  if (typeof value === "number" || typeof value === "boolean") return 16;
  if (Array.isArray(value)) {
    if (depth > 8) return value.length * 32;
    let total = value.length * 16;
    for (const item of value) total += estimateBytes(item, depth + 1);
    return total;
  }
  if (typeof value === "object") {
    if (depth > 8) return 64;
    let total = 48;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) total += key.length + 16 + estimateBytes(item, depth + 1);
    return total;
  }
  return 32;
}

/**
 * Expand a record to its full message list, following delta pointers. Expansions
 * are memoized but bounded in bytes: a log of chained deltas must not pin every
 * history in memory just to answer a list request.
 */

const EXPAND_BUDGET_BYTES = 16 * 1024 * 1024;

interface ExpandDeps {
  byId: Map<string, LineRef>;
  memo: Map<string, unknown>;
  memoBytes: { value: number };
}

/** Remember an expansion, evicting the oldest once the memo grows past the budget. */
function rememberExpansion(deps: ExpandDeps, id: string, messages: unknown): void {
  deps.memo.set(id, messages);
  deps.memoBytes.value += estimateBytes(messages);
  while (deps.memoBytes.value > EXPAND_BUDGET_BYTES && deps.memo.size > 1) {
    const oldest = deps.memo.keys().next().value;
    if (oldest === undefined) break;
    const evicted = deps.memo.get(oldest);
    if (evicted !== undefined) deps.memoBytes.value -= estimateBytes(evicted);
    deps.memo.delete(oldest);
  }
}

/** Expand a record to its full message list, following delta pointers, in a bounded memo. */
function expandSync(
  deps: ExpandDeps,
  readRecord: (ref: LineRef) => ConversationRecord | undefined,
  ref: LineRef,
  guard: Set<string>,
): unknown {
  const cached = deps.memo.get(ref.id);
  if (cached !== undefined) return cached;
  if (guard.has(ref.id)) return undefined; // cycle: treat as a plain record
  guard.add(ref.id);
  const record = readRecord(ref);
  let messages = record?.messages;
  if (record?.messagesBase && Array.isArray(record.messages)) {
    const baseRef = deps.byId.get(record.messagesBase.id);
    if (baseRef) {
      const baseMessages = expandSync(deps, readRecord, baseRef, guard);
      if (baseMessages !== undefined) messages = mergeMessages(record, baseMessages);
    }
  }
  guard.delete(ref.id);
  if (messages !== undefined) rememberExpansion(deps, ref.id, messages);
  return messages;
}

async function expandAsync(
  deps: ExpandDeps,
  readRecord: (ref: LineRef) => Promise<ConversationRecord | undefined>,
  ref: LineRef,
  guard: Set<string>,
): Promise<unknown> {
  const cached = deps.memo.get(ref.id);
  if (cached !== undefined) return cached;
  if (guard.has(ref.id)) return undefined;
  guard.add(ref.id);
  const record = await readRecord(ref);
  let messages = record?.messages;
  if (record?.messagesBase && Array.isArray(record.messages)) {
    const baseRef = deps.byId.get(record.messagesBase.id);
    if (baseRef) {
      const baseMessages = await expandAsync(deps, readRecord, baseRef, guard);
      if (baseMessages !== undefined) messages = mergeMessages(record, baseMessages);
    }
  }
  guard.delete(ref.id);
  if (messages !== undefined) rememberExpansion(deps, ref.id, messages);
  return messages;
}

function indexBuffer(buffer: Buffer, baseOffset: number): { entries: IndexEntry[]; byId: Map<string, IndexEntry>; prefix: Map<string, string>; needsRebuild: boolean } {
  const entries: IndexEntry[] = [];
  const byId = new Map<string, IndexEntry>();
  const prefix = new Map<string, string>();
  const { refs, byId: lineById, needsRebuild: baseOutsideSlice } = indexLines(buffer, baseOffset);
  const deps: ExpandDeps = { byId: lineById, memo: new Map(), memoBytes: { value: 0 } };
  let needsRebuild = baseOutsideSlice;
  // A delta whose base (or one of its bases) is not in this slice cannot be
  // summarized correctly: the caller must rebuild from the whole file.
  for (const ref of refs) {
    if (!ref.baseId) continue;
    const seen = new Set<string>();
    let current: LineRef = ref;
    while (current.baseId) {
      if (seen.has(current.id)) { needsRebuild = true; break; }
      seen.add(current.id);
      const base = lineById.get(current.baseId);
      if (!base) { needsRebuild = true; break; }
      current = base;
    }
    if (needsRebuild) break;
  }
  const readRecord = (ref: LineRef) => readRecordFromBuffer(buffer, ref, baseOffset);
  for (const ref of refs) {
    const record = readRecord(ref);
    if (!record) continue;
    const messages = expandSync(deps, readRecord, ref, new Set()) ?? record.messages;
    const summary = summarize(record, messages);
    const entry = { offset: ref.offset, length: ref.length, summary };
    entries.push(entry);
    byId.set(record.id, entry);
    // Delta slices may only carry the suffix; their checkpoints are registered when the full list is known.
    if (Array.isArray(messages)) addPrefixCheckpoints(prefix, record.id, messages);
  }
  return { entries, byId, prefix, needsRebuild };
}

let cache: ConversationCache | undefined;
let writeChain: Promise<void> = Promise.resolve();
/** Directory created for the last appended path; avoids an mkdir syscall per save. */
let lastMkdirPath = "";
/** Appends still deciding whether they rotate, before they queue on writeChain. */
const pendingAppends = new Set<Promise<void>>();

/**
 * Hook used by the roll-up before a size rotation would overwrite the previous
 * `.1` and move the active log: full batches are archived first so chats are
 * not rotated away before they are uploaded.
 * Called outside the write chain; it may call functions that queue on it.
 */
export type RotationHooks = {
  /**
   * Called when an append would exceed the size cap. Return true to allow the
   * rotation to proceed, or false to postpone it (the log then grows past the
   * cap instead of losing unarchived chats).
   */
  beforeRotate?: () => Promise<boolean>;
};
let rotationHooks: RotationHooks | undefined;

export function setRotationHooks(hooks: RotationHooks | undefined): void {
  rotationHooks = hooks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return part;
      return isRecord(part) && typeof part.text === "string" ? part.text : "";
    }).join("");
  }
  return "";
}

function previewOf(record: ConversationRecord, messages: unknown = record.messages): string {
  const list = Array.isArray(messages) ? messages : [];
  const first = list.find((message) => isRecord(message) && message.role === "user") ?? list[0];
  const text = isRecord(first) ? messageText(first.content) : messageText(first);
  const fallback = record.response?.content ?? "";
  return (text || fallback).replace(/\s+/g, " ").trim().slice(0, 160);
}

function summarize(record: ConversationRecord, messages: unknown = record.messages): ConversationSummary {
  const messageCount = Array.isArray(messages) ? messages.length : messages ? 1 : 0;
  return {
    id: record.id,
    at: record.at,
    endpoint: record.endpoint,
    model: record.model,
    provider: record.provider,
    upstreamModel: record.upstreamModel,
    stream: record.stream,
    status: record.status,
    durationMs: record.durationMs,
    messageCount,
    preview: previewOf(record, messages),
    ...(record.costUsd !== undefined ? { costUsd: record.costUsd } : {}),
    ...(record.tokens?.total !== undefined ? { tokens: record.tokens.total } : {})
  };
}

function emptyCache(path: string): ConversationCache {
  return { path, size: 0, entries: [], byId: new Map(), prefix: new Map(), tail: Buffer.alloc(0) };
}

/**
 * Build or reuse an in-memory index. Each entry stores the byte range of its
 * JSON line, so listing is cheap and a single chat is read without scanning.
 * The file size is checked on every call, so external appends invalidate it.
 * When the file only grew, just the appended tail is parsed.
 */
async function loadCache(): Promise<ConversationCache> {
  const path = conversationsFilePath();
  if (cache && cache.path === path) {
    try {
      const info = await stat(path);
      if (info.size === cache.size) return cache;
      if (info.size > cache.size && cache.size > 0) {
        // Confirm the indexed prefix is unchanged; if not, rebuild from scratch below.
        const prefixTail = await readTail(path, cache.size - cache.tail.length, cache.tail.length);
        if (prefixTail.equals(cache.tail)) {
          const appended = await readTail(path, cache.size, info.size - cache.size);
          const { entries, prefix, needsRebuild } = indexBuffer(appended, cache.size);
          if (!needsRebuild) {
            for (const entry of entries) {
              cache.entries.push(entry);
              cache.byId.set(entry.summary.id, entry);
            }
            for (const [key, owner] of prefix) {
              if (!cache.prefix.has(key)) cache.prefix.set(key, owner);
            }
            cache.tail = extendSignature(cache.tail, appended);
            cache.size = info.size;
            return cache;
          }
          // A delta record points at a base outside the appended slice: rebuild from the whole file.
        }
      }
    } catch {
      cache = emptyCache(path);
      return cache;
    }
  }
  let buffer: Buffer;
  try {
    buffer = await readFile(path);
  } catch {
    cache = emptyCache(path);
    return cache;
  }
  const { entries, byId, prefix } = indexBuffer(buffer, 0);
  cache = { path, size: buffer.length, entries, byId, prefix, tail: signature(buffer) };
  return cache;
}

async function readTail(path: string, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Rotate the active log to <file>.1 at the size cap so disk use stays bounded. */
async function rotateIfNeeded(path: string, incomingBytes: number, knownSize?: number): Promise<void> {
  let size = knownSize;
  if (size === undefined) {
    try {
      size = (await stat(path)).size;
    } catch {
      return;
    }
  }
  if (size + incomingBytes <= conversationsMaxBytes()) return;
  const archived = `${path}.1`;
  try {
    await rm(archived, { force: true });
    await rename(path, archived);
  } catch {
    return;
  }
  if (cache && cache.path === path) {
    cache.entries = [];
    cache.byId.clear();
    cache.prefix.clear();
    cache.size = 0;
    cache.tail = Buffer.alloc(0);
  }
}

/**
 * Encode a record before it is appended. When the message list starts with
 * another saved conversation's messages (agents resend the whole history on
 * every step), store only the new suffix plus a pointer to that base.
 */
function encodeConversation(record: ConversationRecord, allowDelta = true, fullLine?: string): { line: string; messagesForSummarize: unknown } {
  const messages = Array.isArray(record.messages) ? record.messages : undefined;
  // The caller usually already serialized the record for the rotation check; reuse it.
  const full = fullLine ?? JSON.stringify(record) + "\n";
  if (!allowDelta || !messages || messages.length < MESSAGE_CHECKPOINT_STEP) return { line: full, messagesForSummarize: record.messages };
  const prefix = cache && cache.path === conversationsFilePath() ? cache.prefix : undefined;
  if (!prefix) return { line: full, messagesForSummarize: record.messages };
  const entry = historyEntry(messages);
  if (entry.bytes < DELTA_MIN_MESSAGE_BYTES) return { line: full, messagesForSummarize: record.messages };
  const base = findPrefixBase(prefix, record.id, entry.hashes);
  if (!base || base.count >= messages.length) return { line: full, messagesForSummarize: record.messages };
  const delta: ConversationRecord = { ...record, messages: messages.slice(base.count), messagesBase: base };
  const deltaLine = JSON.stringify(delta) + "\n";
  // Only keep the delta when it actually saves meaningful space.
  if (Buffer.byteLength(full) - Buffer.byteLength(deltaLine) < DELTA_MIN_SAVING_BYTES) {
    return { line: full, messagesForSummarize: record.messages };
  }
  return { line: deltaLine, messagesForSummarize: record.messages };
}

async function readRecordAt(path: string, offset: number, length: number): Promise<ConversationRecord | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    if (!bytesRead) return undefined;
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as ConversationRecord;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Read a raw record and merge any delta base (which may itself be a delta) into a complete one. */
async function readFullRecord(current: ConversationCache, id: string, guard = new Set<string>()): Promise<ConversationRecord | undefined> {
  const entry = current.byId.get(id);
  if (!entry || guard.has(id)) return undefined;
  guard.add(id);
  const record = await readRecordAt(current.path, entry.offset, entry.length);
  if (!record) return undefined;
  const base = record.messagesBase;
  if (!base) return record;
  const baseEntry = current.byId.get(base.id);
  if (!baseEntry) return { ...record, messagesBase: undefined };
  const baseRecord = await readFullRecord(current, base.id, guard);
  if (!baseRecord) return { ...record, messagesBase: undefined };
  const merged: ConversationRecord = { ...record, messages: mergeMessages(record, baseRecord.messages) };
  delete merged.messagesBase;
  return merged;
}

/** Append one conversation; serialized so concurrent requests never interleave lines. */
export function recordConversation(record: ConversationRecord): Promise<void> {
  const path = conversationsFilePath();
  // Cap the stored message list first: a whole resent agent history can be
  // bodyLimit-sized, and queuing those for append is what exhausted the heap.
  const capped = capStoredMessages(record.messages);
  const recordToStore: ConversationRecord = capped.capped ? { ...record, messages: capped.messages } : record;
  const append = (skipRotation = false): Promise<void> => {
    writeChain = writeChain
      .then(async () => {
        // The directory usually exists after the first append; only create it once per path.
        if (lastMkdirPath !== path) {
          await mkdir(dirname(path), { recursive: true });
          lastMkdirPath = path;
        }
        // Make sure the in-memory prefix map matches the file before encoding a delta.
        if (!cache || cache.path !== path) await loadCache();
        // A delta must never point into a file that is about to rotate away, so only
        // use delta encoding when this append will stay in the same active file.
        const fullLine = JSON.stringify(recordToStore) + "\n";
        let willRotate = false;
        let currentSize: number | undefined;
        if (!skipRotation) {
          try {
            currentSize = (await stat(path)).size;
            willRotate = currentSize + Buffer.byteLength(fullLine) > conversationsMaxBytes();
          } catch { willRotate = false; }
        }
        const { line, messagesForSummarize } = encodeConversation(recordToStore, !willRotate, fullLine);
        const lineBuffer = Buffer.from(line, "utf8");
        const byteLength = lineBuffer.length;
        await rotateIfNeeded(path, byteLength, currentSize);
        const offset = cache && cache.path === path && cache.size > 0 ? cache.size : 0;
        await appendFile(path, lineBuffer);
        if (cache && cache.path === path) {
          const entry = { offset, length: byteLength - 1, summary: summarize(recordToStore, messagesForSummarize) };
          cache.entries.push(entry);
          cache.byId.set(entry.summary.id, entry);
          if (Array.isArray(messagesForSummarize)) addPrefixCheckpoints(cache.prefix, recordToStore.id, messagesForSummarize);
          cache.size += byteLength;
          cache.tail = extendSignature(cache.tail, lineBuffer);
        }
      })
      .catch(() => {});
    return writeChain;
  };
  const hook = rotationHooks?.beforeRotate;
  if (!hook) return append();
  // Decide outside the write chain: if this append would rotate the active log,
  // let the roll-up archive first. Archiving queues on writeChain, so it must
  // never run from inside a queued write. Tracked in pendingAppends so a flush
  // waits for appends that have not reached the chain yet.
  const operation = stat(path)
    .then((info) => {
      // A delta is only ever smaller than the full record, so the full size is the
      // conservative estimate. Small logs cannot reach the cap with one record under
      // the per-record message budget, so skip the stringify in that common case.
      if (info.size + storedMessagesMaxBytes() + 4096 < conversationsMaxBytes()) return false;
      const estimate = Buffer.byteLength(JSON.stringify(recordToStore)) + 1;
      return info.size + estimate > conversationsMaxBytes();
    }, () => false)
    .then(async (over) => {
      if (!over) return append();
      const archived = await hook().catch(() => false);
      // If archiving failed, do not rotate this time; the file grows past the cap instead.
      return append(!archived);
    });
  pendingAppends.add(operation);
  void operation.finally(() => { pendingAppends.delete(operation); }).catch(() => undefined);
  return operation;
}

/** Newest first, with a small offset page. */
export async function listConversations(limit = 50, offset = 0): Promise<ConversationPage> {
  const current = await loadCache();
  const total = current.entries.length;
  const conversations: ConversationSummary[] = [];
  const start = Math.min(Math.max(Math.floor(offset), 0), total);
  const count = Math.min(Math.max(Math.floor(limit), 0), 200);
  for (let index = 0; index < count && start + index < total; index += 1) {
    conversations.push(current.entries[total - 1 - (start + index)].summary);
  }
  return { total, conversations };
}

/** Read one full record by its indexed byte range (delta messages are expanded). */
export async function getConversation(id: string): Promise<ConversationRecord | undefined> {
  const current = await loadCache();
  return readFullRecord(current, id);
}

export async function flushConversationWrites(): Promise<void> {
  // Wait for appends still deciding on rotation, then for the chain they joined.
  while (pendingAppends.size) {
    await Promise.allSettled([...pendingAppends]);
    await writeChain;
  }
  await writeChain;
}

/** Number of conversations currently in the active log (uses the index cache). */
export async function conversationCount(): Promise<number> {
  return (await loadCache()).entries.length;
}

export interface TakenConversations {
  count: number;
  bytes: number;
  snapshot: string;
}

/**
 * Move the oldest `count` conversations out of the active log and into a
 * snapshot file. Serialized with appends, so a concurrent request can neither
 * lose a line nor be archived early. Returns undefined when fewer are saved.
 */
/**
 * Move the oldest `count` conversations out of the active log and into a
 * snapshot file. Serialized with appends, so a concurrent request can neither
 * lose a line nor be archived early. Streams the snapshot and the rewritten log
 * line by line: nothing is held in memory beyond one record at a time.
 * Returns undefined when fewer are saved.
 */
export async function takeOldestConversations(count: number, snapshotPath: string): Promise<TakenConversations | undefined> {
  const path = conversationsFilePath();
  const operation = writeChain.then(async (): Promise<TakenConversations | undefined> => {
    let refs: LineRef[];
    try {
      refs = await scanLineRefs(path);
    } catch {
      return undefined;
    }
    if (refs.length < count) return undefined;
    const taken = refs.slice(0, count);
    const kept = refs.slice(count);
    const takenIds = new Set(taken.map((ref) => ref.id));
    const keptIds = new Set(kept.map((ref) => ref.id));
    // Delta pointers always target an earlier row, so every row in the log is a
    // valid base for the rows after it; index the whole batch plus the kept tail
    // so a kept row that pointed into the batch can still be expanded.
    const byId = new Map<string, LineRef>();
    for (const ref of [...taken, ...kept]) byId.set(ref.id, ref);

    await mkdir(dirname(snapshotPath), { recursive: true });
    const handle = await open(path, "r");
    const memo = new Map<string, unknown>();
    const memoBytes = { value: 0 };
    const deps: ExpandDeps = { byId, memo, memoBytes };
    const expand = (ref: LineRef, guard = new Set<string>()): Promise<unknown> =>
      expandAsync(deps, async (r) => readRecordAtHandle(handle, r), ref, guard);

    let bytes = 0;
    const out = createWriteStream(snapshotPath, { mode: 0o600 });
    try {
      for (const ref of taken) {
        const record = await readRecordAtHandle(handle, ref);
        const messages = await expand(ref);
        const merged = record?.messagesBase && messages ? { ...record, messages, messagesBase: undefined } : record;
        const text = `${JSON.stringify(merged)}\n`;
        bytes += Buffer.byteLength(text);
        if (!out.write(text)) await once(out, "drain");
      }
      out.end();
      await once(out, "finish");
    } catch (error) {
      out.destroy();
      throw error;
    }

    // Rewrite the active log, flattening any kept row whose base did not survive.
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    const rewritten = createWriteStream(temporary, { mode: 0o600 });
    try {
      for (const ref of kept) {
        const raw = await readLineAtHandle(handle, ref);
        let line = raw;
        try {
          const record = JSON.parse(raw.toString("utf8")) as ConversationRecord;
          // A kept row stays a delta when its base survived in the kept tail; it
          // must be flattened when the base was archived or is missing entirely.
          if (record?.messagesBase && !keptIds.has(record.messagesBase.id)) {
            const messages = await expand(ref);
            line = Buffer.from(`${JSON.stringify({ ...record, messages, messagesBase: undefined })}\n`);
          }
        } catch {
          // keep the raw line if it cannot be parsed
        }
        if (!rewritten.write(line)) await once(rewritten, "drain");
      }
      rewritten.end();
      await once(rewritten, "finish");
    } catch (error) {
      rewritten.destroy();
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await handle.close().catch(() => undefined);
    }
    await rename(temporary, path);
    cache = undefined;
    return { count: taken.length, bytes, snapshot: snapshotPath };
  });
  writeChain = operation.then(() => undefined, () => undefined);
  return operation;
}

/** Read one log line from a file handle at its indexed byte range. */
async function readLineAtHandle(handle: Awaited<ReturnType<typeof open>>, ref: LineRef): Promise<Buffer> {
  const buffer = Buffer.alloc(ref.length);
  const { bytesRead } = await handle.read(buffer, 0, ref.length, ref.offset);
  return buffer.subarray(0, bytesRead);
}

async function readRecordAtHandle(handle: Awaited<ReturnType<typeof open>>, ref: LineRef): Promise<ConversationRecord | undefined> {
  try {
    return JSON.parse((await readLineAtHandle(handle, ref)).toString("utf8")) as ConversationRecord;
  } catch {
    return undefined;
  }
}

/** Stream every line of a log as an indexed byte range, without holding payloads. */
async function scanLineRefs(path: string): Promise<LineRef[]> {
  const refs: LineRef[] = [];
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    const chunkSize = 1024 * 1024;
    const chunk = Buffer.allocUnsafe(chunkSize);
    let carry = Buffer.alloc(0);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunkSize, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const buffer = carry.length === 0 ? chunk.subarray(0, bytesRead) : Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      let start = 0;
      let newline: number;
      while ((newline = buffer.indexOf(10, start)) >= 0) {
        const line = buffer.subarray(start, newline);
        try {
          const record = JSON.parse(line.toString("utf8")) as ConversationRecord;
          if (record && typeof record.id === "string") {
            const ref: LineRef = { offset: position - buffer.length + start, length: line.length, id: record.id };
            if (record.messagesBase) {
              ref.baseId = record.messagesBase.id;
              ref.baseCount = record.messagesBase.count;
            }
            refs.push(ref);
          }
        } catch {
          // skip a corrupted line
        }
        start = newline + 1;
      }
      // Copy the tail: the next read reuses `chunk`, so a carry that is only a
      // view into it would be overwritten before the next concat.
      carry = Buffer.from(buffer.subarray(start));
    }
    if (carry.length > 0) {
      try {
        const record = JSON.parse(carry.toString("utf8")) as ConversationRecord;
        if (record && typeof record.id === "string") {
          const ref: LineRef = { offset: position - carry.length, length: carry.length, id: record.id };
          if (record.messagesBase) {
            ref.baseId = record.messagesBase.id;
            ref.baseCount = record.messagesBase.count;
          }
          refs.push(ref);
        }
      } catch {
        // skip a truncated final line
      }
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  return refs;
}

/**
 * Put an archived snapshot back in front of the active log after a failed
 * upload. Streams both files into a temporary file and renames it into place,
 * so neither the snapshot nor the kept log is ever held in memory whole.
 */
export function restoreConversations(snapshotPath: string): Promise<void> {
  const path = conversationsFilePath();
  const operation = writeChain.then(async () => {
    let snapshot: Awaited<ReturnType<typeof open>> | undefined;
    try {
      snapshot = await open(snapshotPath, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let active: Awaited<ReturnType<typeof open>> | undefined;
    try {
      active = await open(path, "r");
    } catch (error) {
      // A missing active log is fine; any other error (EBUSY, EPERM, …) must not
      // be treated as empty, or the replace below would delete the kept chats.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    const out = createWriteStream(temporary, { mode: 0o600 });
    try {
      let snapshotLast = 10; // newline
      for await (const chunk of snapshot.createReadStream({ autoClose: false })) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buffer.length) snapshotLast = buffer[buffer.length - 1];
        if (!out.write(buffer)) await once(out, "drain");
      }
      if (snapshotLast !== 10) {
        if (!out.write("\n")) await once(out, "drain");
      }
      if (active) {
        for await (const chunk of active.createReadStream({ autoClose: false })) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!out.write(buffer)) await once(out, "drain");
        }
      }
      out.end();
      await once(out, "finish");
    } catch (error) {
      out.destroy();
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await snapshot?.close().catch(() => undefined);
      await active?.close().catch(() => undefined);
    }
    await rename(temporary, path);
    cache = undefined;
    await rm(snapshotPath, { force: true }).catch(() => undefined);
  });
  writeChain = operation.then(() => undefined, () => undefined);
  return operation;
}

async function replaceFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function clearConversations(): Promise<void> {
  const path = conversationsFilePath();
  const operation = writeChain.then(async () => {
    try {
      await writeFile(path, "", "utf8");
    } catch {
      // file may not exist yet
    }
    await rm(`${path}.1`, { force: true }).catch(() => undefined);
    if (cache && cache.path === path) {
      cache.entries = [];
      cache.byId.clear();
      cache.prefix.clear();
      cache.size = 0;
      cache.tail = Buffer.alloc(0);
    }
  });
  writeChain = operation.then(() => undefined, () => undefined);
  await operation;
}

/** Pulls assistant content/reasoning/tool-call flag out of an OpenAI chat completion JSON. */
export function extractFromCompletion(payload: unknown): ConversationResponse {
  const body = payload as Record<string, unknown> | null;
  const choices = Array.isArray(body?.choices) ? (body?.choices as Record<string, unknown>[]) : [];
  const message = choices[0]?.message as Record<string, unknown> | undefined;
  const response: ConversationResponse = {};
  if (message) {
    let content = message.content;
    if (Array.isArray(content)) {
      content = content
        .map((part) => (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string" ? (part as Record<string, unknown>).text : ""))
        .join("");
    }
    if (typeof content === "string") response.content = content;
    if (typeof message.reasoning_content === "string") response.reasoning = message.reasoning_content;
    else if (typeof message.reasoning === "string") response.reasoning = message.reasoning;
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) response.toolCalls = true;
  }
  if (body?.usage && typeof body.usage === "object") response.usage = body.usage;
  return response;
}

/** Same for a raw JSON response body (parse, then extract). */
export function extractFromResponseText(text: string): ConversationResponse {
  try {
    return extractFromCompletion(JSON.parse(text));
  } catch {
    return { content: text.slice(0, 4000) };
  }
}

/** Feeds OpenAI-style SSE chunks (either pass-through or translated) and collects the assistant reply. */
export class SseAccumulator {
  private buffer = "";
  content = "";
  reasoning = "";
  toolCalls = false;
  usage: unknown;
  private readonly decoder = new TextDecoder();

  feed(chunk: Buffer | Uint8Array | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = this.buffer.indexOf("\n\n")) >= 0) {
      const eventText = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.handleEvent(eventText);
    }
  }

  private handleEvent(eventText: string): void {
    const dataLines = eventText
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    const payload = dataLines.join("\n");
    if (!payload || payload === "[DONE]") return;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }
    const choices = Array.isArray(parsed?.choices) ? (parsed.choices as Record<string, unknown>[]) : [];
    const delta = choices[0]?.delta as Record<string, unknown> | undefined;
    if (delta) {
      if (typeof delta.content === "string") this.content += delta.content;
      if (typeof delta.reasoning_content === "string") this.reasoning += delta.reasoning_content;
      else if (typeof delta.reasoning === "string") this.reasoning += delta.reasoning;
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) this.toolCalls = true;
    }
    if (parsed?.usage && typeof parsed.usage === "object") this.usage = parsed.usage;
  }

  result(): ConversationResponse {
    const response: ConversationResponse = { content: this.content };
    if (this.reasoning) response.reasoning = this.reasoning;
    if (this.toolCalls) response.toolCalls = true;
    if (this.usage) response.usage = this.usage;
    return response;
  }
}
