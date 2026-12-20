import { randomUUID } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

/**
 * Inbound Anthropic Messages (`POST /v1/messages`): convert the request into the
 * OpenAI chat-completions shape the proxy already understands, then convert the
 * OpenAI reply (JSON or SSE) back into Anthropic Messages format.
 */
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function estimateTokens(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return Math.max(1, Math.ceil(text.length / 4));
}

function blockText(value: unknown): string {
  if (typeof value === "string") return value;
  return array(value).map((item) => {
    const block = object(item);
    if (typeof item === "string") return item;
    if (block && (block.type === "text" || block.type === "input_text")) return String(block.text ?? "");
    return "";
  }).join("");
}

function toolResultText(value: unknown): string {
  if (typeof value === "string") return value;
  return array(value).map((item) => {
    const block = object(item);
    if (typeof item === "string") return item;
    if (block && (block.type === "text" || block.type === "input_text")) return String(block.text ?? "");
    return "";
  }).join("");
}

function openAiImage(block: JsonObject): JsonObject | undefined {
  const source = object(block.source);
  if (!source) return undefined;
  if (source.type === "base64" && typeof source.data === "string") {
    const mediaType = typeof source.media_type === "string" ? source.media_type : "image/png";
    return { type: "image_url", image_url: { url: `data:${mediaType};base64,${source.data}` } };
  }
  if (source.type === "url" && typeof source.url === "string") {
    return { type: "image_url", image_url: { url: source.url } };
  }
  return undefined;
}

/**
 * Convert an Anthropic Messages request body into an OpenAI chat-completions body.
 * The inbound model id is the relay's public model name, so it is kept as `model`.
 */
export function toOpenAiChatBody(body: JsonObject, model: string): JsonObject {
  const messages: JsonObject[] = [];
  const system = blockText(body.system);
  if (system) messages.push({ role: "system", content: system });

  for (const raw of array(body.messages)) {
    const message = object(raw);
    if (!message) continue;
    const role = message.role;
    if (role === "user") {
      if (typeof message.content === "string") {
        messages.push({ role: "user", content: message.content });
        continue;
      }
      const parts: JsonObject[] = [];
      for (const rawBlock of array(message.content)) {
        const block = object(rawBlock);
        if (!block) continue;
        if (block.type === "text") {
          parts.push({ type: "text", text: String(block.text ?? "") });
        } else if (block.type === "image") {
          const image = openAiImage(block);
          if (image) parts.push(image);
        } else if (block.type === "tool_result") {
          // Tool results are their own OpenAI messages; flush any text queued before them.
          if (parts.length) {
            messages.push({ role: "user", content: collapseParts(parts.splice(0)) });
          }
          messages.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id ?? ""),
            content: toolResultText(block.content)
          });
        }
      }
      if (parts.length) messages.push({ role: "user", content: collapseParts(parts) });
      continue;
    }
    if (role === "assistant") {
      if (typeof message.content === "string") {
        messages.push({ role: "assistant", content: message.content });
        continue;
      }
      const text: string[] = [];
      const toolCalls: JsonObject[] = [];
      let thinking: string | undefined;
      for (const rawBlock of array(message.content)) {
        const block = object(rawBlock);
        if (!block) continue;
        if (block.type === "text") text.push(String(block.text ?? ""));
        else if (block.type === "thinking" && typeof block.thinking === "string") thinking = (thinking ?? "") + block.thinking;
        else if (block.type === "tool_use") {
          toolCalls.push({
            id: String(block.id ?? `toolu_${toolCalls.length}`),
            type: "function",
            function: { name: String(block.name ?? "tool"), arguments: JSON.stringify(block.input ?? {}) }
          });
        }
      }
      const out: JsonObject = { role: "assistant", content: text.join("") || null };
      if (thinking) out.reasoning_content = thinking;
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
    }
  }

  const result: JsonObject = { model, messages };
  if (typeof body.max_tokens === "number" && body.max_tokens > 0) result.max_tokens = Math.floor(body.max_tokens);
  if (typeof body.temperature === "number") result.temperature = body.temperature;
  if (typeof body.top_p === "number") result.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    result.stop = body.stop_sequences.filter((value): value is string => typeof value === "string");
  }
  if (body.stream === true) {
    result.stream = true;
    // Ask OpenAI-compatible upstreams for the usage chunk so the stream can report tokens.
    result.stream_options = { include_usage: true };
  }
  if (object(body.thinking)) result.thinking = body.thinking;

  const tools = array(body.tools).flatMap((raw) => {
    const tool = object(raw);
    if (!tool || typeof tool.name !== "string") return [];
    return [{
      type: "function",
      function: {
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        parameters: object(tool.input_schema) ?? { type: "object", properties: {} }
      }
    }];
  });
  if (tools.length) result.tools = tools;

  const choice = object(body.tool_choice);
  if (choice && typeof choice.type === "string") {
    if (choice.type === "auto") result.tool_choice = "auto";
    else if (choice.type === "any") result.tool_choice = "required";
    else if (choice.type === "none") result.tool_choice = "none";
    else if (choice.type === "tool" && typeof choice.name === "string") {
      result.tool_choice = { type: "function", function: { name: choice.name } };
    }
  }
  return result;
}

function collapseParts(parts: JsonObject[]): unknown {
  if (parts.length === 1 && parts[0].type === "text") return String(parts[0].text ?? "");
  return parts;
}

function parseArguments(value: unknown): JsonObject {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return object(parsed) ?? {};
  } catch {
    return {};
  }
}

function stopReason(reason: unknown): string {
  if (reason === "length") return "max_tokens";
  if (reason === "tool_calls" || reason === "function_call") return "tool_use";
  if (reason === "content_filter") return "refusal";
  return "end_turn";
}

function usageFor(usage: unknown): JsonObject {
  const tokens = object(usage) ?? {};
  const prompt = typeof tokens.prompt_tokens === "number" ? Math.max(0, Math.floor(tokens.prompt_tokens)) : 0;
  const completion = typeof tokens.completion_tokens === "number" ? Math.max(0, Math.floor(tokens.completion_tokens)) : 0;
  const details = object(tokens.prompt_tokens_details) ?? {};
  const cacheRead = typeof details.cached_tokens === "number" ? Math.max(0, Math.floor(details.cached_tokens)) : 0;
  const cacheWrite = typeof details.cache_creation_tokens === "number" ? Math.max(0, Math.floor(details.cache_creation_tokens)) : 0;
  return {
    input_tokens: prompt,
    output_tokens: completion,
    ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {})
  };
}

/** Convert an OpenAI chat completion JSON into an Anthropic Messages response. */
export function fromOpenAiChatCompletion(completion: JsonObject, publicModel: string): JsonObject {
  const choice = object(array(completion.choices)[0]) ?? {};
  const message = object(choice.message) ?? {};
  const content: JsonObject[] = [];
  const reasoning = typeof message.reasoning_content === "string"
    ? message.reasoning_content
    : typeof message.reasoning === "string" ? message.reasoning : undefined;
  if (reasoning) content.push({ type: "thinking", thinking: reasoning });
  if (typeof message.content === "string" && message.content) content.push({ type: "text", text: message.content });
  for (const rawCall of array(message.tool_calls)) {
    const call = object(rawCall);
    if (!call) continue;
    const fn = object(call.function) ?? {};
    content.push({
      type: "tool_use",
      id: String(call.id ?? `toolu_${content.length}`),
      name: String(fn.name ?? "tool"),
      input: parseArguments(fn.arguments)
    });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  return {
    id: `msg_${typeof completion.id === "string" ? completion.id : randomUUID()}`,
    type: "message",
    role: "assistant",
    model: publicModel,
    content,
    stop_reason: stopReason(choice.finish_reason),
    stop_sequence: null,
    usage: usageFor(completion.usage)
  };
}

/** Incrementally translate OpenAI chat-completion SSE chunks into Anthropic Messages SSE events. */
export class OpenAiMessagesStream extends Transform {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private started = false;
  private done = false;
  private readonly id = `msg_${randomUUID()}`;
  private nextBlock = 0;
  private openBlock: { type: "text" | "thinking" | "tool_use"; index: number } | null = null;
  private readonly toolBlocks = new Map<number, number>();
  private stop: string | null = null;
  /** Accumulated reply and usage, for the proxy's accounting and conversation log. */
  content = "";
  reasoning = "";
  toolCalls = false;
  usage: unknown;
  private promptTokens: number;
  private completionTokens = 0;

  constructor(private readonly publicModel: string, private readonly includeReasoning = true, inputTokens = 0) {
    super();
    this.promptTokens = inputTokens;
  }

  /** Reply collected so far, in the shape the proxy logs with a conversation. */
  result(): { content?: string; reasoning?: string; toolCalls?: boolean; usage?: unknown } {
    return {
      ...(this.content ? { content: this.content } : {}),
      ...(this.reasoning ? { reasoning: this.reasoning } : {}),
      ...(this.toolCalls ? { toolCalls: true } : {}),
      ...(this.usage !== undefined ? { usage: this.usage } : {})
    };
  }

  private send(event: string, data: JsonObject): void {
    this.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private ensureStarted(): void {
    if (this.started) return;
    this.started = true;
    this.send("message_start", {
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.publicModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: this.promptTokens, output_tokens: 0 }
      }
    });
  }

  private closeBlock(): void {
    if (!this.openBlock) return;
    this.send("content_block_stop", { type: "content_block_stop", index: this.openBlock.index });
    this.openBlock = null;
  }

  private open(type: "text" | "thinking" | "tool_use", block: JsonObject): number {
    this.closeBlock();
    const index = this.nextBlock++;
    this.send("content_block_start", { type: "content_block_start", index, content_block: block });
    this.openBlock = { type, index };
    return index;
  }

  private textDelta(text: string): void {
    this.ensureStarted();
    let block = this.openBlock;
    if (!block || block.type !== "text") {
      this.open("text", { type: "text", text: "" });
      block = this.openBlock;
    }
    this.content += text;
    this.send("content_block_delta", { type: "content_block_delta", index: block!.index, delta: { type: "text_delta", text } });
  }

  private thinkingDelta(text: string): void {
    if (!this.includeReasoning) return;
    this.ensureStarted();
    let block = this.openBlock;
    if (!block || block.type !== "thinking") {
      this.open("thinking", { type: "thinking", thinking: "" });
      block = this.openBlock;
    }
    this.reasoning += text;
    this.send("content_block_delta", { type: "content_block_delta", index: block!.index, delta: { type: "thinking_delta", thinking: text } });
  }

  private toolDelta(index: number, call: JsonObject): void {
    this.ensureStarted();
    this.toolCalls = true;
    let blockIndex = this.toolBlocks.get(index);
    if (blockIndex === undefined) {
      const fn = object(call.function) ?? {};
      blockIndex = this.open("tool_use", {
        type: "tool_use",
        id: String(call.id ?? `toolu_${index}`),
        name: String(fn.name ?? "tool"),
        input: {}
      });
      this.toolBlocks.set(index, blockIndex);
    }
    const fn = object(call.function);
    if (fn && typeof fn.arguments === "string" && fn.arguments) {
      this.send("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: fn.arguments } });
    }
  }

  private handle(chunk: JsonObject): void {
    const error = object(chunk.error);
    if (error) {
      this.send("error", { type: "error", error: { type: String(error.type ?? "api_error"), message: String(error.message ?? "Upstream error.") } });
      this.done = true;
      return;
    }
    if (object(chunk.usage)) {
      this.usage = chunk.usage;
      const tokens = object(chunk.usage) ?? {};
      if (typeof tokens.prompt_tokens === "number" && tokens.prompt_tokens > 0) this.promptTokens = tokens.prompt_tokens;
      if (typeof tokens.completion_tokens === "number") this.completionTokens = tokens.completion_tokens;
    }
    this.ensureStarted();
    const choice = object(array(chunk.choices)[0]);
    const delta = object(choice?.delta);
    if (delta) {
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) this.thinkingDelta(delta.reasoning_content);
      else if (typeof delta.reasoning === "string" && delta.reasoning) this.thinkingDelta(delta.reasoning);
      if (typeof delta.content === "string" && delta.content) this.textDelta(delta.content);
      for (const rawCall of array(delta.tool_calls)) {
        const call = object(rawCall);
        if (!call) continue;
        const index = typeof call.index === "number" ? call.index : 0;
        this.toolDelta(index, call);
      }
    }
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) this.stop = stopReason(choice.finish_reason);
  }

  private finish(): void {
    if (this.done) return;
    this.ensureStarted();
    this.closeBlock();
    if (!this.completionTokens) this.completionTokens = estimateTokens(this.content + this.reasoning) - 1;
    this.send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: this.stop ?? "end_turn", stop_sequence: null },
      usage: { output_tokens: Math.max(0, this.completionTokens) }
    });
    this.send("message_stop", { type: "message_stop" });
    this.done = true;
  }

  private processEvents(): void {
    const events = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = events.pop() ?? "";
    for (const raw of events) {
      const data = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      if (data === "[DONE]") {
        this.finish();
        continue;
      }
      try {
        const parsed = JSON.parse(data);
        if (object(parsed)) this.handle(parsed as JsonObject);
      } catch {
        // Ignore malformed upstream events.
      }
    }
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    this.processEvents();
    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.buffer += this.decoder.decode();
    this.processEvents();
    this.finish();
    callback();
  }
}

export function createOpenAiMessagesStream(publicModel: string, includeReasoning = true, inputTokens = 0): OpenAiMessagesStream {
  return new OpenAiMessagesStream(publicModel, includeReasoning, inputTokens);
}
