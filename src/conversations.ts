import { appendFile, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface ConversationResponse {
  content?: string;
  reasoning?: string;
  toolCalls?: boolean;
  usage?: unknown;
  error?: string;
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
}

let cache: ConversationCache | undefined;
let writeChain: Promise<void> = Promise.resolve();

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

function previewOf(record: ConversationRecord): string {
  const messages = Array.isArray(record.messages) ? record.messages : [];
  const first = messages.find((message) => isRecord(message) && message.role === "user") ?? messages[0];
  const text = isRecord(first) ? messageText(first.content) : messageText(first);
  const fallback = record.response?.content ?? "";
  return (text || fallback).replace(/\s+/g, " ").trim().slice(0, 160);
}

function summarize(record: ConversationRecord): ConversationSummary {
  const messageCount = Array.isArray(record.messages) ? record.messages.length : record.messages ? 1 : 0;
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
    preview: previewOf(record)
  };
}

function emptyCache(path: string): ConversationCache {
  return { path, size: 0, entries: [], byId: new Map() };
}

/**
 * Build or reuse an in-memory index. Each entry stores the byte range of its
 * JSON line, so listing is cheap and a single chat is read without scanning.
 * The file size is checked on every call, so external appends invalidate it.
 */
async function loadCache(): Promise<ConversationCache> {
  const path = conversationsFilePath();
  if (cache && cache.path === path) {
    try {
      const info = await stat(path);
      if (info.size === cache.size) return cache;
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
  const entries: IndexEntry[] = [];
  const byId = new Map<string, IndexEntry>();
  let start = 0;
  while (start < buffer.length) {
    let end = buffer.indexOf(10, start);
    if (end === -1) end = buffer.length;
    const length = end - start;
    if (length > 0) {
      try {
        const record = JSON.parse(buffer.subarray(start, end).toString("utf8")) as ConversationRecord;
        if (record && typeof record.id === "string") {
          const entry = { offset: start, length, summary: summarize(record) };
          entries.push(entry);
          byId.set(record.id, entry);
        }
      } catch {
        // skip a corrupted line
      }
    }
    start = end + 1;
  }
  cache = { path, size: buffer.length, entries, byId };
  return cache;
}

/** Append one conversation; serialized so concurrent requests never interleave lines. */
export function recordConversation(record: ConversationRecord): Promise<void> {
  const line = JSON.stringify(record) + "\n";
  const byteLength = Buffer.byteLength(line);
  const path = conversationsFilePath();
  writeChain = writeChain
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, line, "utf8");
      if (cache && cache.path === path) {
        const entry = { offset: cache.size, length: byteLength - 1, summary: summarize(record) };
        cache.entries.push(entry);
        cache.byId.set(record.id, entry);
        cache.size += byteLength;
      }
    })
    .catch(() => {});
  return writeChain;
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

/** Read one full record by its indexed byte range. */
export async function getConversation(id: string): Promise<ConversationRecord | undefined> {
  const current = await loadCache();
  const entry = current.byId.get(id);
  if (!entry) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(current.path, "r");
    const buffer = Buffer.alloc(entry.length);
    const { bytesRead } = await handle.read(buffer, 0, entry.length, entry.offset);
    if (!bytesRead) return undefined;
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as ConversationRecord;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function flushConversationWrites(): Promise<void> {
  await writeChain;
}

export async function clearConversations(): Promise<void> {
  const path = conversationsFilePath();
  await writeChain;
  try {
    await writeFile(path, "", "utf8");
  } catch {
    // file may not exist yet
  }
  if (cache && cache.path === path) {
    cache.entries = [];
    cache.byId.clear();
    cache.size = 0;
  }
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
