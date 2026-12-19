import { randomUUID } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";
import { ANTHROPIC_MAX_OUTPUT_TOKENS, ANTHROPIC_THINKING_OUTPUT_HEADROOM, anthropicThinkingBudget, type ReasoningOverride } from "./reasoning.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function toolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}

function parseToolArguments(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function anthropicImage(part: JsonObject): JsonObject | undefined {
  const raw = object(part.image_url);
  const url = typeof part.image_url === "string" ? part.image_url : nonEmptyString(raw?.url);
  if (!url) return undefined;
  const data = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url);
  if (data) return { type: "image", source: { type: "base64", media_type: data[1], data: data[2] } };
  return { type: "image", source: { type: "url", url } };
}

function contentBlocks(content: unknown): JsonObject[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  const blocks: JsonObject[] = [];
  for (const value of array(content)) {
    if (typeof value === "string") {
      blocks.push({ type: "text", text: value });
      continue;
    }
    const part = object(value);
    if (!part) continue;
    if (part.type === "text" || part.type === "input_text") {
      blocks.push({ type: "text", text: String(part.text ?? "") });
    } else if (part.type === "image_url") {
      const image = anthropicImage(part);
      if (image) blocks.push(image);
      else throw new Error("image_url is missing its URL.");
    } else {
      throw new Error(`Unsupported message content type: ${String(part.type)}.`);
    }
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}

function toolMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  return array(content).map((value) => {
    const part = object(value);
    return part && (part.type === "text" || part.type === "input_text") ? String(part.text ?? "") : "";
  }).join("");
}

/** Convert an OpenAI chat-completion request into Anthropic's Messages API. */
export function toAnthropicRequest(body: JsonObject, model: string, reasoning?: ReasoningOverride): JsonObject {
  const rawMessages = array(body.messages);
  if (!rawMessages.length) throw new Error("messages must contain at least one message.");
  const messages: JsonObject[] = [];
  const system: string[] = [];

  for (const value of rawMessages) {
    const message = object(value);
    if (!message) continue;
    const role = message.role;
    if (role === "system" || role === "developer") {
      system.push(typeof message.content === "string" ? message.content : contentBlocks(message.content).map(block => String(block.text ?? "")).join("\n"));
      continue;
    }
    if (role === "tool") {
      messages.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: String(message.tool_call_id ?? ""),
          content: toolMessageContent(message.content)
        }]
      });
      continue;
    }
    if (role === "assistant") {
      const blocks: JsonObject[] = [];
      if (message.content) blocks.push(...contentBlocks(message.content));
      for (const [index, rawCall] of array(message.tool_calls).entries()) {
        const call = object(rawCall);
        const fn = object(call?.function);
        if (!fn) continue;
        blocks.push({
          type: "tool_use",
          id: String(call?.id ?? `toolu_${index}`),
          name: String(fn.name ?? "tool"),
          input: parseToolArguments(fn.arguments)
        });
      }
      if (blocks.length) messages.push({ role: "assistant", content: blocks });
      continue;
    }
    if (role === "user") messages.push({ role: "user", content: contentBlocks(message.content) });
  }

  if (!messages.length) throw new Error("messages must contain at least one user or assistant message.");
  const maxTokens = positiveInteger(body.max_completion_tokens) ?? positiveInteger(body.max_tokens) ?? 4096;
  const result: JsonObject = { model, max_tokens: maxTokens, messages };
  if (system.length) result.system = system.join("\n\n");
  if (typeof body.temperature === "number") result.temperature = body.temperature;
  if (typeof body.top_p === "number") result.top_p = body.top_p;
  if (typeof body.stop === "string") result.stop_sequences = [body.stop];
  else if (Array.isArray(body.stop)) result.stop_sequences = body.stop.filter((value): value is string => typeof value === "string");
  if (body.stream === true) result.stream = true;

  const tools = array(body.tools).flatMap((value) => {
    const tool = object(value);
    const fn = object(tool?.function);
    if (tool?.type !== "function" || !fn || typeof fn.name !== "string") return [];
    return [{
      name: fn.name,
      ...(typeof fn.description === "string" ? { description: fn.description } : {}),
      input_schema: object(fn.parameters) ?? { type: "object", properties: {} }
    }];
  });
  if (tools.length) result.tools = tools;
  const choice = body.tool_choice;
  if (tools.length && typeof choice === "string") {
    result.tool_choice = { type: choice === "required" ? "any" : choice === "none" ? "none" : "auto" };
  } else if (tools.length && object(choice)?.type === "function") {
    const name = object(object(choice)?.function)?.name;
    if (typeof name === "string") result.tool_choice = { type: "tool", name };
  }
  if (reasoning && reasoning.effort !== "none") {
    const budget = anthropicThinkingBudget(reasoning);
    result.thinking = { type: "enabled", budget_tokens: budget };
    // Anthropic requires max_tokens to be larger than the thinking budget.
    const outputTokens = Math.max(maxTokens, budget + ANTHROPIC_THINKING_OUTPUT_HEADROOM);
    result.max_tokens = Math.min(outputTokens, ANTHROPIC_MAX_OUTPUT_TOKENS);
    // Thinking mode rejects temperature/top_p/forced tool_choice.
    delete result.temperature;
    delete result.top_p;
    delete result.tool_choice;
  }
  return result;
}

function finishReason(stopReason: unknown): "stop" | "length" | "tool_calls" | "content_filter" {
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "tool_use") return "tool_calls";
  if (stopReason === "refusal") return "content_filter";
  return "stop";
}

function usage(response: JsonObject): JsonObject {
  const tokens = object(response.usage) ?? {};
  const prompt = positiveInteger(tokens.input_tokens) ?? 0;
  const completion = positiveInteger(tokens.output_tokens) ?? 0;
  const cacheRead = positiveInteger(tokens.cache_read_input_tokens) ?? 0;
  const cacheWrite = positiveInteger(tokens.cache_creation_input_tokens) ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cacheRead || cacheWrite ? { prompt_tokens_details: { cached_tokens: cacheRead, cache_creation_tokens: cacheWrite } } : {})
  };
}

/** Convert a native Anthropic Messages response into an OpenAI chat completion. */
export function fromAnthropicResponse(response: JsonObject, publicModel: string, includeReasoning = true): JsonObject {
  const text: string[] = [];
  const thinking: string[] = [];
  const toolCalls: JsonObject[] = [];
  for (const value of array(response.content)) {
    const block = object(value);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") text.push(block.text);
    if (includeReasoning && block.type === "thinking" && typeof block.thinking === "string") thinking.push(block.thinking);
    if (block.type === "tool_use") {
      toolCalls.push({
        id: String(block.id ?? `toolu_${toolCalls.length}`),
        type: "function",
        function: { name: String(block.name ?? "tool"), arguments: toolArguments(block.input) }
      });
    }
  }
  const message: JsonObject = { role: "assistant", content: text.join("") || null };
  if (thinking.length) message.reasoning_content = thinking.join("");
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: String(response.id ?? `chatcmpl-${randomUUID()}`),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: publicModel,
    choices: [{ index: 0, message, finish_reason: finishReason(response.stop_reason), logprobs: null }],
    usage: usage(response)
  };
}

type StreamEvent = JsonObject;

/** Incrementally translate Anthropic Messages SSE events into OpenAI chat-completion chunks. */
export class AnthropicStreamTranslator extends Transform {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private started = false;
  private finished = false;
  private done = false;
  private readonly id = `chatcmpl-${randomUUID()}`;
  private readonly created = Math.floor(Date.now() / 1000);
  private toolIndex = -1;
  private readonly toolBlocks = new Map<number, number>();
  private promptTokens = 0;
  private completionTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;

  constructor(private readonly publicModel: string, private readonly includeUsage = false, private readonly includeReasoning = true) {
    super();
  }

  private chunk(delta: JsonObject, finish: string | null = null): void {
    const value = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.publicModel,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }]
    };
    this.push(`data: ${JSON.stringify(value)}\n\n`);
  }

  private handle(event: StreamEvent): void {
    const type = event.type;
    if (type === "message_start") {
      const message = object(event.message) ?? {};
      const tokens = object(message.usage) ?? {};
      this.promptTokens = positiveInteger(tokens.input_tokens) ?? 0;
      this.cacheReadTokens = positiveInteger(tokens.cache_read_input_tokens) ?? 0;
      this.cacheWriteTokens = positiveInteger(tokens.cache_creation_input_tokens) ?? 0;
      if (!this.started) {
        this.started = true;
        this.chunk({ role: "assistant", content: "" });
      }
      return;
    }
    if (type === "content_block_start") {
      const block = object(event.content_block) ?? {};
      const index = typeof event.index === "number" ? event.index : 0;
      if (block.type === "tool_use") {
        this.toolIndex += 1;
        this.toolBlocks.set(index, this.toolIndex);
        this.chunk({
          tool_calls: [{
            index: this.toolIndex,
            id: String(block.id ?? `toolu_${this.toolIndex}`),
            type: "function",
            function: { name: String(block.name ?? "tool"), arguments: "" }
          }]
        });
      } else if (block.type === "text" && typeof block.text === "string" && block.text) {
        this.chunk({ content: block.text });
      } else if (this.includeReasoning && block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
        this.chunk({ reasoning_content: block.thinking });
      }
      return;
    }
    if (type === "content_block_delta") {
      const delta = object(event.delta) ?? {};
      const index = typeof event.index === "number" ? event.index : 0;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        this.chunk({ content: delta.text });
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        if (this.includeReasoning) this.chunk({ reasoning_content: delta.thinking });
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const tool = this.toolBlocks.get(index);
        if (tool !== undefined) this.chunk({ tool_calls: [{ index: tool, function: { arguments: delta.partial_json } }] });
      }
      return;
    }
    if (type === "message_delta") {
      const delta = object(event.delta) ?? {};
      this.completionTokens = positiveInteger(object(event.usage)?.output_tokens) ?? this.completionTokens;
      if (!this.finished) {
        this.finished = true;
        this.chunk({}, finishReason(delta.stop_reason));
        if (this.includeUsage) {
          const usageChunk = {
            id: this.id, object: "chat.completion.chunk", created: this.created, model: this.publicModel, choices: [],
            usage: {
              prompt_tokens: this.promptTokens,
              completion_tokens: this.completionTokens,
              total_tokens: this.promptTokens + this.completionTokens,
              ...(this.cacheReadTokens || this.cacheWriteTokens
                ? { prompt_tokens_details: { cached_tokens: this.cacheReadTokens, cache_creation_tokens: this.cacheWriteTokens } }
                : {})
            }
          };
          this.push(`data: ${JSON.stringify(usageChunk)}\n\n`);
        }
      }
      return;
    }
    if (type === "message_stop" && !this.done) {
      if (!this.finished) this.chunk({}, "stop");
      this.push("data: [DONE]\n\n");
      this.done = true;
      return;
    }
    if (type === "error") {
      const error = object(event.error) ?? {};
      this.push(`data: ${JSON.stringify({ error: { message: String(error.message ?? "Anthropic stream failed."), type: String(error.type ?? "api_error") } })}\n\n`);
      if (!this.done) this.push("data: [DONE]\n\n");
      this.done = true;
    }
  }

  private processEvents(): void {
    const events = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = events.pop() ?? "";
    for (const raw of events) {
      const data = raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        if (object(parsed)) this.handle(parsed as StreamEvent);
      } catch {
        // Ignore malformed upstream events; a later valid event or stream close ends the response.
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
    if (!this.done) this.push("data: [DONE]\n\n");
    callback();
  }
}

export function createAnthropicStreamTransform(publicModel: string, includeUsage = false, includeReasoning = true): AnthropicStreamTranslator {
  return new AnthropicStreamTranslator(publicModel, includeUsage, includeReasoning);
}
