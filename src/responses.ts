import { randomUUID } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";
import { cleanReasoningObject, type ReasoningOverride } from "./reasoning.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function cachedDetails(usage: JsonObject): JsonObject {
  const details = object(usage.input_tokens_details) ?? object(usage.prompt_tokens_details) ?? {};
  const read = positiveInteger(details.cached_tokens) ?? 0;
  const write = positiveInteger(details.cache_creation_tokens) ?? positiveInteger(usage.cache_creation_input_tokens) ?? 0;
  return read || write ? { prompt_tokens_details: { cached_tokens: read, cache_creation_tokens: write } } : {};
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  return array(value).map((part) => {
    const item = object(part);
    return item && (item.type === "text" || item.type === "input_text" || item.type === "output_text") ? String(item.text ?? "") : "";
  }).join("");
}

function contentParts(content: unknown, role: "user" | "assistant"): JsonObject[] {
  const type = role === "assistant" ? "output_text" : "input_text";
  if (typeof content === "string") return [{ type, text: content }];
  const parts: JsonObject[] = [];
  for (const value of array(content)) {
    const part = object(value);
    if (!part) continue;
    if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
      parts.push({ type, text: String(part.text ?? "") });
    } else if (part.type === "image_url" && role === "user") {
      const image = object(part.image_url);
      const url = typeof part.image_url === "string" ? part.image_url : image?.url;
      if (typeof url === "string") parts.push({ type: "input_image", image_url: url });
    }
  }
  return parts;
}

/** Convert an OpenAI chat-completion request to the Responses API shape. */
export function toResponsesRequest(body: JsonObject, model: string, reasoning?: ReasoningOverride): JsonObject {
  const instructions: string[] = [];
  const input: JsonObject[] = [];
  for (const value of array(body.messages)) {
    const message = object(value);
    if (!message) continue;
    const role = message.role;
    if (role === "system" || role === "developer") {
      instructions.push(textOf(message.content));
      continue;
    }
    if (role === "tool") {
      input.push({ type: "function_call_output", call_id: String(message.tool_call_id ?? ""), output: textOf(message.content) });
      continue;
    }
    if (role === "assistant") {
      const text = textOf(message.content);
      if (text) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      for (const rawCall of array(message.tool_calls)) {
        const call = object(rawCall);
        const fn = object(call?.function);
        if (!fn) continue;
        input.push({ type: "function_call", call_id: String(call?.id ?? `call_${randomUUID()}`), name: String(fn.name ?? "tool"), arguments: String(fn.arguments ?? "{}") });
      }
      continue;
    }
    if (role === "user") input.push({ type: "message", role: "user", content: contentParts(message.content, "user") });
  }

  const result: JsonObject = { model, input };
  if (instructions.length) result.instructions = instructions.join("\n\n");
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (typeof maxTokens === "number") result.max_output_tokens = maxTokens;
  for (const field of ["temperature", "top_p", "parallel_tool_calls"] as const) {
    if (typeof body[field] === "number" || typeof body[field] === "boolean") result[field] = body[field];
  }
  if (body.stream === true) result.stream = true;
  if (reasoning) result.reasoning = { ...(cleanReasoningObject(body.reasoning) ?? {}), effort: reasoning.effort };

  const tools = array(body.tools).flatMap((value) => {
    const tool = object(value);
    const fn = object(tool?.function);
    if (tool?.type !== "function" || !fn || typeof fn.name !== "string") return [];
    return [{
      type: "function",
      name: fn.name,
      ...(typeof fn.description === "string" ? { description: fn.description } : {}),
      parameters: object(fn.parameters) ?? { type: "object", properties: {} }
    }];
  });
  if (tools.length) result.tools = tools;
  const choice = body.tool_choice;
  if (typeof choice === "string") result.tool_choice = choice;
  else if (object(choice)?.type === "function") {
    const name = object(object(choice)?.function)?.name;
    if (typeof name === "string") result.tool_choice = { type: "function", name };
  }
  const format = object(body.response_format);
  if (format?.type === "json_object") result.text = { format: { type: "json_object" } };
  if (format?.type === "json_schema" && object(format.json_schema)) {
    const schema = object(format.json_schema)!;
    result.text = { format: { type: "json_schema", name: String(schema.name ?? "response"), schema: object(schema.schema) ?? {}, ...(typeof schema.strict === "boolean" ? { strict: schema.strict } : {}) } };
  }
  return result;
}

function responseText(response: JsonObject): string {
  if (typeof response.output_text === "string") return response.output_text;
  const text: string[] = [];
  for (const value of array(response.output)) {
    const item = object(value);
    if (item?.type !== "message") continue;
    for (const rawPart of array(item.content)) {
      const part = object(rawPart);
      if (part && (part.type === "output_text" || part.type === "refusal") && typeof part.text === "string") text.push(part.text);
    }
  }
  return text.join("");
}

function responseReasoningText(response: JsonObject): string {
  const parts: string[] = [];
  for (const value of array(response.output)) {
    const item = object(value);
    if (item?.type !== "reasoning") continue;
    for (const source of [item.summary, item.content]) {
      for (const rawPart of array(source)) {
        const part = object(rawPart);
        if (!part) continue;
        if (["summary_text", "reasoning_text", "text"].includes(String(part.type)) && typeof part.text === "string") {
          parts.push(part.text);
        }
      }
    }
  }
  return parts.join("");
}

function responseToolCalls(response: JsonObject): JsonObject[] {
  return array(response.output).flatMap((value) => {
    const item = object(value);
    if (item?.type !== "function_call") return [];
    return [{
      id: String(item.call_id ?? item.id ?? `call_${randomUUID()}`),
      type: "function",
      function: { name: String(item.name ?? "tool"), arguments: String(item.arguments ?? "{}") }
    }];
  });
}

/** Convert a Responses API result into an OpenAI chat completion. */
export function fromResponsesResponse(response: JsonObject, publicModel: string, includeReasoning = true): JsonObject {
  const toolCalls = responseToolCalls(response);
  const reasoningContent = includeReasoning ? responseReasoningText(response) : "";
  const incomplete = object(response.incomplete_details);
  const finish = toolCalls.length ? "tool_calls" : response.status === "incomplete" && incomplete?.reason === "max_output_tokens" ? "length" : "stop";
  const usage = object(response.usage) ?? {};
  const prompt = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const completion = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  return {
    id: String(response.id ?? `chatcmpl-${randomUUID()}`),
    object: "chat.completion",
    created: typeof response.created_at === "number" ? response.created_at : Math.floor(Date.now() / 1000),
    model: publicModel,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: responseText(response) || null,
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {})
      },
      finish_reason: finish,
      logprobs: null
    }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: typeof usage.total_tokens === "number" ? usage.total_tokens : prompt + completion,
      ...cachedDetails(usage)
    }
  };
}

/** Translate Responses SSE events into OpenAI chat-completion chunks. */
export class ResponsesStreamTranslator extends Transform {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private started = false;
  private finished = false;
  private done = false;
  private readonly id = `chatcmpl-${randomUUID()}`;
  private readonly created = Math.floor(Date.now() / 1000);
  private toolIndex = -1;
  private readonly tools = new Map<string, number>();
  private promptTokens = 0;
  private completionTokens = 0;
  private cachedDetails: JsonObject = {};

  constructor(private readonly publicModel: string, private readonly includeUsage = false, private readonly includeReasoning = true) {
    super();
  }

  private chunk(delta: JsonObject, finish: string | null = null): void {
    this.push(`data: ${JSON.stringify({ id: this.id, object: "chat.completion.chunk", created: this.created, model: this.publicModel, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }] })}\n\n`);
  }

  private start(): void {
    if (!this.started) {
      this.started = true;
      this.chunk({ role: "assistant", content: "" });
    }
  }

  private finish(response: JsonObject): void {
    if (this.finished) return;
    this.finished = true;
    this.start();
    const usage = object(response.usage) ?? {};
    this.promptTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : this.promptTokens;
    this.completionTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : this.completionTokens;
    this.cachedDetails = cachedDetails(usage);
    const hasTools = array(response.output).some((value) => object(value)?.type === "function_call");
    const incomplete = object(response.incomplete_details);
    this.chunk({}, hasTools ? "tool_calls" : response.status === "incomplete" && incomplete?.reason === "max_output_tokens" ? "length" : "stop");
    if (this.includeUsage) {
      this.push(`data: ${JSON.stringify({ id: this.id, object: "chat.completion.chunk", created: this.created, model: this.publicModel, choices: [], usage: { prompt_tokens: this.promptTokens, completion_tokens: this.completionTokens, total_tokens: this.promptTokens + this.completionTokens, ...this.cachedDetails } })}\n\n`);
    }
  }

  private handle(event: JsonObject): void {
    const type = event.type;
    if (type === "response.created") {
      this.start();
      return;
    }
    if (type === "response.output_item.added") {
      const item = object(event.item) ?? {};
      if (item.type === "function_call") {
        this.toolIndex += 1;
        const key = String(item.id ?? event.output_index ?? this.toolIndex);
        this.tools.set(key, this.toolIndex);
        this.start();
        this.chunk({ tool_calls: [{ index: this.toolIndex, id: String(item.call_id ?? item.id ?? `call_${this.toolIndex}`), type: "function", function: { name: String(item.name ?? "tool"), arguments: "" } }] });
      }
      return;
    }
    if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && typeof event.delta === "string") {
      if (this.includeReasoning) {
        this.start();
        this.chunk({ reasoning_content: event.delta });
      }
      return;
    }
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
      this.start();
      this.chunk({ content: event.delta });
      return;
    }
    if (type === "response.refusal.delta" && typeof event.delta === "string") {
      this.start();
      this.chunk({ content: event.delta });
      return;
    }
    if (type === "response.function_call_arguments.delta" && typeof event.delta === "string") {
      const index = this.tools.get(String(event.item_id ?? event.output_index));
      if (index !== undefined) this.chunk({ tool_calls: [{ index, function: { arguments: event.delta } }] });
      return;
    }
    if (type === "response.completed" || type === "response.incomplete") {
      this.finish(object(event.response) ?? {});
      return;
    }
    if (type === "response.failed" || type === "error") {
      const response = object(event.response) ?? {};
      const error = object(response.error) ?? object(event.error) ?? {};
      this.push(`data: ${JSON.stringify({ error: { message: String(error.message ?? "Responses stream failed."), type: String(error.code ?? error.type ?? "api_error") } })}\n\n`);
      if (!this.done) this.push("data: [DONE]\n\n");
      this.done = true;
    }
  }

  private processEvents(): void {
    const events = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = events.pop() ?? "";
    for (const raw of events) {
      const data = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        if (object(parsed)) this.handle(parsed as JsonObject);
      } catch {
        // Ignore malformed events; a later valid event or stream close finishes the response.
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

export function createResponsesStreamTransform(publicModel: string, includeUsage = false, includeReasoning = true): ResponsesStreamTranslator {
  return new ResponsesStreamTranslator(publicModel, includeUsage, includeReasoning);
}
