import { createHash } from "node:crypto";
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

/** Hash chain over message JSON: hash[i] fingerprints messages[0..i]. */
function messageHashes(messages: unknown[]): string[] {
  const hashes: string[] = new Array(messages.length);
  let previous = "";
  for (let index = 0; index < messages.length; index += 1) {
    previous = createHash("sha1").update(previous).update("\n").update(JSON.stringify(messages[index])).digest("base64");
    hashes[index] = previous;
  }
  return hashes;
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

function indexBuffer(buffer: Buffer, baseOffset: number): { entries: IndexEntry[]; byId: Map<string, IndexEntry>; prefix: Map<string, string>; fullMessages: Map<string, unknown>; needsRebuild: boolean } {
  const entries: IndexEntry[] = [];
  const byId = new Map<string, IndexEntry>();
  const prefix = new Map<string, string>();
  interface ParsedLine { offset: number; length: number; record: ConversationRecord }
  const parsed: ParsedLine[] = [];
  const records = new Map<string, ParsedLine>();
  let start = 0;
  while (start < buffer.length) {
    let end = buffer.indexOf(10, start);
    if (end === -1) end = buffer.length;
    const length = end - start;
    if (length > 0) {
      try {
        const record = JSON.parse(buffer.subarray(start, end).toString("utf8")) as ConversationRecord;
        if (record && typeof record.id === "string") {
          const line = { offset: baseOffset + start, length, record };
          parsed.push(line);
          records.set(record.id, line);
        }
      } catch {
        // skip a corrupted line
      }
    }
    start = end + 1;
  }
  // Expand delta records against their bases within this buffer (memoized, cycle-safe).
  const fullMessages = new Map<string, unknown>();
  const expanding = new Set<string>();
  let needsRebuild = false;
  const expand = (line: ParsedLine): unknown => {
    if (fullMessages.has(line.record.id)) return fullMessages.get(line.record.id);
    let messages = line.record.messages;
    const base = line.record.messagesBase;
    if (base && Array.isArray(line.record.messages) && !expanding.has(line.record.id)) {
      expanding.add(line.record.id);
      try {
        const baseLine = records.get(base.id);
        if (baseLine) messages = mergeMessages(line.record, expand(baseLine));
        else needsRebuild = true; // base lives outside this slice: caller should rebuild from the whole file
      } finally {
        expanding.delete(line.record.id);
      }
    }
    fullMessages.set(line.record.id, messages);
    return messages;
  };
  for (const line of parsed) {
    const messages = expand(line);
    const summary = summarize(messages === line.record.messages ? line.record : { ...line.record, messages });
    const entry = { offset: line.offset, length: line.length, summary };
    entries.push(entry);
    byId.set(line.record.id, entry);
    // Delta slices may only carry the suffix; their checkpoints are registered when the full list is known.
    if (Array.isArray(messages)) addPrefixCheckpoints(prefix, line.record.id, messages);
  }
  // fullMessages: expanded message lists, used by takeOldestConversations to write standalone snapshots.
  return { entries, byId, prefix, fullMessages, needsRebuild };
}

/** Full messages of a record id within an already-parsed buffer (handles delta chains). */
function fullMessagesOf(parsed: ReturnType<typeof indexBuffer>, id: string): unknown {
  return parsed.fullMessages.get(id);
}

let cache: ConversationCache | undefined;
let writeChain: Promise<void> = Promise.resolve();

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
    preview: previewOf(record, messages)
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
          const { entries, prefix, fullMessages, needsRebuild } = indexBuffer(appended, cache.size);
          if (!needsRebuild) {
            for (const entry of entries) {
              cache.entries.push(entry);
              cache.byId.set(entry.summary.id, entry);
            }
            for (const [key, owner] of prefix) {
              if (!cache.prefix.has(key)) cache.prefix.set(key, owner);
            }
            cache.tail = signature(Buffer.concat([cache.tail, appended]));
            cache.size = info.size;
            void fullMessages;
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
async function rotateIfNeeded(path: string, incomingBytes: number): Promise<void> {
  try {
    const info = await stat(path);
    if (info.size + incomingBytes <= conversationsMaxBytes()) return;
  } catch {
    return;
  }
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
function encodeConversation(record: ConversationRecord, allowDelta = true): { line: string; messagesForSummarize: unknown } {
  const messages = Array.isArray(record.messages) ? record.messages : undefined;
  if (!allowDelta || !messages || messages.length < MESSAGE_CHECKPOINT_STEP) return { line: JSON.stringify(record) + "\n", messagesForSummarize: record.messages };
  const sizeOfMessages = Buffer.byteLength(JSON.stringify(messages));
  if (sizeOfMessages < DELTA_MIN_MESSAGE_BYTES) return { line: JSON.stringify(record) + "\n", messagesForSummarize: record.messages };
  const prefix = cache && cache.path === conversationsFilePath() ? cache.prefix : undefined;
  if (!prefix) return { line: JSON.stringify(record) + "\n", messagesForSummarize: record.messages };
  const hashes = messageHashes(messages);
  const base = findPrefixBase(prefix, record.id, hashes);
  if (!base || base.count >= messages.length) return { line: JSON.stringify(record) + "\n", messagesForSummarize: record.messages };
  const delta: ConversationRecord = { ...record, messages: messages.slice(base.count), messagesBase: base };
  const deltaLine = JSON.stringify(delta) + "\n";
  const fullLine = JSON.stringify(record) + "\n";
  // Only keep the delta when it actually saves meaningful space.
  if (Buffer.byteLength(fullLine) - Buffer.byteLength(deltaLine) < DELTA_MIN_SAVING_BYTES) {
    return { line: fullLine, messagesForSummarize: record.messages };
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
        await mkdir(dirname(path), { recursive: true });
        // Make sure the in-memory prefix map matches the file before encoding a delta.
        if (!cache || cache.path !== path) await loadCache();
        // A delta must never point into a file that is about to rotate away, so only
        // use delta encoding when this append will stay in the same active file.
        const fullLine = JSON.stringify(recordToStore) + "\n";
        let willRotate = false;
        if (!skipRotation) {
          try { willRotate = (await stat(path)).size + Buffer.byteLength(fullLine) > conversationsMaxBytes(); } catch { willRotate = false; }
        }
        const { line, messagesForSummarize } = encodeConversation(recordToStore, !willRotate);
        const byteLength = Buffer.byteLength(line);
        await rotateIfNeeded(path, byteLength);
        const offset = cache && cache.path === path && cache.size > 0 ? cache.size : 0;
        await appendFile(path, line, "utf8");
        if (cache && cache.path === path) {
          const entry = { offset, length: byteLength - 1, summary: summarize(recordToStore, messagesForSummarize) };
          cache.entries.push(entry);
          cache.byId.set(entry.summary.id, entry);
          if (Array.isArray(messagesForSummarize)) addPrefixCheckpoints(cache.prefix, recordToStore.id, messagesForSummarize);
          cache.size += byteLength;
          cache.tail = signature(Buffer.concat([cache.tail, Buffer.from(line, "utf8")]));
        }
      })
      .catch(() => {});
    return writeChain;
  };
  const hook = rotationHooks?.beforeRotate;
  if (!hook) return append();
  // Decide outside the write chain: if this append would rotate the active log,
  // let the roll-up archive first. Archiving queues on writeChain, so it must
  // never run from inside a queued write.
  return stat(path)
    .then((info) => {
      // Estimate with the full record; a delta is only ever smaller, so this is conservative.
      const estimate = Buffer.byteLength(JSON.stringify(recordToStore)) + 1;
      return info.size + estimate > conversationsMaxBytes();
    }, () => false)
    .then(async (over) => {
      if (!over) return append();
      const archived = await hook().catch(() => false);
      // If archiving failed, do not rotate this time; the file grows past the cap instead.
      return append(!archived);
    });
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
export function takeOldestConversations(count: number, snapshotPath: string): Promise<TakenConversations | undefined> {
  const path = conversationsFilePath();
  const operation = writeChain.then(async (): Promise<TakenConversations | undefined> => {
    let buffer: Buffer;
    try {
      buffer = await readFile(path);
    } catch {
      return undefined;
    }
    const lines: string[] = [];
    let start = 0;
    while (start < buffer.length) {
      let end = buffer.indexOf(10, start);
      if (end === -1) end = buffer.length;
      if (end > start) lines.push(buffer.subarray(start, end).toString("utf8"));
      start = end + 1;
    }
    if (lines.length < count) return undefined;
    const takenLines = lines.slice(0, count);
    const kept = lines.slice(count);
    // Snapshots are standalone: expand any delta record to its full message list
    // (bases may live in the kept tail or in earlier taken lines).
    const parsedBuffer = indexBuffer(buffer, 0);
    const materialize = (raw: string): string => {
      let line = raw;
      try {
        const record = JSON.parse(raw) as ConversationRecord;
        if (record?.messagesBase && typeof record.id === "string") {
          const full = fullMessagesOf(parsedBuffer, record.id);
          if (full !== undefined) {
            const merged: ConversationRecord = { ...record, messages: full };
            delete merged.messagesBase;
            line = JSON.stringify(merged);
          }
        }
      } catch {
        // keep the raw line if it cannot be parsed
      }
      return line;
    };
    const expanded = takenLines.map(materialize);
    // Kept rows that pointed at a taken base must be materialized too, or their
    // prefix would silently disappear from the active log.
    const keptIds = new Set<string>();
    for (const raw of kept) {
      try {
        const record = JSON.parse(raw) as ConversationRecord;
        if (typeof record?.id === "string") keptIds.add(record.id);
      } catch { /* ignore */ }
    }
    const keptSafe = kept.map((raw) => {
      try {
        const record = JSON.parse(raw) as ConversationRecord;
        if (record?.messagesBase && !keptIds.has(record.messagesBase.id)) return materialize(raw);
      } catch { /* ignore */ }
      return raw;
    });
    await mkdir(dirname(snapshotPath), { recursive: true });
    const snapshotText = `${expanded.join("\n")}\n`;
    await writeFile(snapshotPath, snapshotText, { encoding: "utf8", mode: 0o600 });
    await replaceFile(path, keptSafe.length ? `${keptSafe.join("\n")}\n` : "");
    cache = undefined;
    return { count: takenLines.length, bytes: Buffer.byteLength(snapshotText), snapshot: snapshotPath };
  });
  writeChain = operation.then(() => undefined, () => undefined);
  return operation;
}

/** Put an archived snapshot back in front of the active log after a failed upload. */
export function restoreConversations(snapshotPath: string): Promise<void> {
  const path = conversationsFilePath();
  const operation = writeChain.then(async () => {
    let archived: string;
    try {
      archived = await readFile(snapshotPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let active = "";
    try {
      active = await readFile(path, "utf8");
    } catch (error) {
      // A missing active log is fine; any other error (EBUSY, EPERM, …) must not
      // be treated as empty, or the replace below would delete the kept chats.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const combined = archived.endsWith("\n") ? archived + active : `${archived}\n${active}`;
    await mkdir(dirname(path), { recursive: true });
    await replaceFile(path, combined);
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
