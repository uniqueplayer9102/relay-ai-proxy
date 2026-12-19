import { Readable, Transform, type TransformCallback } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createAnthropicStreamTransform, fromAnthropicResponse, toAnthropicRequest } from "./anthropic.js";
import { KeyLeaseManager, type KeyLease } from "./key-pool.js";
import { PluginRegistry } from "./plugins.js";
import { createResponsesStreamTransform, fromResponsesResponse, toResponsesRequest } from "./responses.js";
import { applyOpenAiChatReasoning, applyResponsesReasoning, ReasoningError, resolveReasoning, responseReasoningOptions, stripResponseReasoningOptions, type ReasoningOverride } from "./reasoning.js";
import { enabledKeyEntries, isKeyAuthFailure, maskSecrets, providerBaseUrl, providerHeaders, retryableStatus, routeAvailable, routeSupportsEndpoint, upstreamErrorMessage } from "./providers.js";
import { recordContinuation, recordKeyFailover, recordRequest, recordStream, recordUpstreamAttempt, recordUpstreamError } from "./stats.js";
import { extractFromCompletion, extractFromResponseText, recordConversation, SseAccumulator, type ConversationResponse } from "./conversations.js";
import { KeyUsageTracker, resolveKeyLimits } from "./key-usage.js";
import type { SettingsStore } from "./settings.js";

export type FetchImplementation = typeof fetch;
export type ProxyEndpoint = "chat/completions" | "responses" | "embeddings";

interface AttemptFailure {
  provider: string;
  model: string;
  status: number;
  message: string;
}

interface ClientError {
  status: number;
  body: string;
  contentType: string;
  provider: string;
}

export interface ProxyHooks {
  onAttemptFailure?: (provider: string, status: number, message: string, details: { model?: string; path?: string; requestId?: string }) => void;
  onAttemptSuccess?: (provider: string) => void;
}

const MAX_REQUEST_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 200;

export function openAiError(message: string, type: string, code?: string) {
  return { error: { message, type, ...(code ? { code } : {}) } };
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const cap = 5 * 3600_000;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(1_000, Math.min(secs * 1000, cap));
  const at = Date.parse(header);
  if (!Number.isNaN(at)) return Math.max(1_000, Math.min(at - Date.now(), cap));
  return undefined;
}

function isBody(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Total tokens from an OpenAI, Responses, or Anthropic usage object. */
function usageTokens(usage: unknown): number | undefined {
  if (!isBody(usage)) return undefined;
  if (typeof usage.total_tokens === "number") return usage.total_tokens;
  const prompt = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const completion = typeof usage.completion_tokens === "number" ? usage.completion_tokens : typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  return prompt + completion > 0 ? prompt + completion : undefined;
}

function tokenEstimate(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return Math.max(1, Math.ceil(text.length / 4));
}

export class ProxyService {
  private readonly activeRequests = new Set<AbortController>();

  constructor(
    private readonly store: SettingsStore,
    private readonly fetchImpl: FetchImplementation = fetch,
    private readonly hooks: ProxyHooks = {},
    private readonly plugins: PluginRegistry = new PluginRegistry(),
    private readonly leases: KeyLeaseManager = new KeyLeaseManager(),
    private readonly usage: KeyUsageTracker = new KeyUsageTracker()
  ) {}

  close(): void {
    for (const controller of this.activeRequests) controller.abort(new Error("Server shutting down."));
    this.activeRequests.clear();
  }

  async forward(
    endpoint: ProxyEndpoint,
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply | undefined> {
    if (!isBody(request.body) || typeof request.body.model !== "string" || !request.body.model.trim()) {
      return reply.code(400).send(openAiError("A non-empty model is required.", "invalid_request_error", "model_required"));
    }
    const publicModel = request.body.model;
    const settings = this.store.get();
    const routes = settings.models[publicModel];
    if (!routes) {
      return reply.code(404).send(openAiError(`Unknown model: ${publicModel}`, "invalid_request_error", "model_not_found"));
    }
    const requestBodyRecord = request.body as Record<string, unknown>;
    let reasoning: ReasoningOverride | undefined;
    let includeReasoning = true;
    try {
      reasoning = endpoint === "embeddings" ? undefined : resolveReasoning(requestBodyRecord, settings.server.reasoningEffort);
      if (endpoint !== "embeddings") includeReasoning = responseReasoningOptions(requestBodyRecord).include;
    } catch (error) {
      if (error instanceof ReasoningError) {
        return reply.code(400).send(openAiError(error.message, "invalid_request_error", "invalid_reasoning"));
      }
      throw error;
    }
    recordRequest(endpoint, publicModel);
    const conversationStartedAt = Date.now();
    const conversationId = `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const conversationMessages = requestBodyRecord.messages ?? requestBodyRecord.input ?? null;
    const saveConversation = (provider: string, upstreamModel: string, status: number, response?: ConversationResponse) => {
      void recordConversation({
        id: conversationId,
        at: new Date().toISOString(),
        endpoint,
        model: publicModel,
        provider,
        upstreamModel,
        stream: requestBodyRecord.stream === true,
        status,
        durationMs: Date.now() - conversationStartedAt,
        messages: conversationMessages,
        response
      });
    };
    const candidates = routes.filter((route) => routeAvailable(settings, route) && routeSupportsEndpoint(settings, route, endpoint));
    const secrets = [settings.server.proxyApiKey, ...Object.values(settings.providers).flatMap((provider) => [provider.apiKey, ...(provider.apiKeys || [])])];
    if (!candidates.length) {
      return reply.code(503).send(openAiError("This model has no enabled provider routes.", "api_error", "no_available_provider"));
    }

    const failures: AttemptFailure[] = [];
    // Authentication/model errors may use another key or route, but repeating
    // the same rejected key during this request cannot repair its credentials.
    const rejectedKeys = new Map<(typeof candidates)[number], Set<number>>();
    let lastClientError: ClientError | undefined;
    let limitReached = false;

    for (let round = 0; round < MAX_REQUEST_ATTEMPTS; round += 1) {
    for (const route of candidates) {
      const providerConfig = settings.providers[route.provider];
      // Disabled keys are skipped before any request is made.
      const keys = enabledKeyEntries(providerConfig);
      const attemptedKeys = new Set(rejectedKeys.get(route));

      while (true) {
        const remainingKeys = keys.filter((entry) => !attemptedKeys.has(entry.index));
        if (!remainingKeys.length) break;
        const usableKeys = remainingKeys.filter((entry) => this.usage.canUse(
          route.provider,
          entry.key,
          resolveKeyLimits(providerConfig.limits, route.limits, providerConfig.keyLimits?.[entry.key])
        ));
        if (!usableKeys.length) {
          // The pool is exhausted by limits. Do not wait: tell the caller.
          limitReached = true;
          break;
        }

        const controller = new AbortController();
        let clientDisconnected = false;
        let handedOff = false;
        let lease: KeyLease | undefined;
        const onClientDisconnect = () => {
          clientDisconnected = true;
          controller.abort(new Error("Client disconnected."));
        };
        const onResponseClose = () => {
          if (!reply.raw.writableEnded) onClientDisconnect();
        };
        const timeout = setTimeout(
          () => controller.abort(new Error(`Provider timed out after ${settings.server.timeoutMs} ms.`)),
          settings.server.timeoutMs
        );
        // Streaming responses can legitimately run far longer than timeoutMs, so once
        // headers arrive the hard timeout is replaced by an idle timeout that resets
        // on every chunk and only fires when the upstream goes silent for timeoutMs.
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let idleStream: Transform | undefined;
        const armIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            const error = new Error(`Provider stream idle timed out after ${settings.server.timeoutMs} ms.`);
            idleStream?.destroy(error);
            controller.abort(error);
          }, settings.server.timeoutMs);
          idleTimer.unref?.();
        };
        const newIdleResetStream = (): Transform => {
          idleStream = new Transform({
            transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
              armIdleTimer();
              callback(null, chunk);
            }
          });
          return idleStream;
        };
        const cleanup = () => {
          clearTimeout(timeout);
          if (idleTimer) clearTimeout(idleTimer);
          request.raw.off("aborted", onClientDisconnect);
          reply.raw.off("close", onResponseClose);
          this.activeRequests.delete(controller);
        };
        this.activeRequests.add(controller);
        request.raw.once("aborted", onClientDisconnect);
        reply.raw.once("close", onResponseClose);

        try {
          lease = await this.leases.acquire(route.provider, usableKeys, controller.signal);
          attemptedKeys.add(lease.index);
          this.usage.recordRequest(route.provider, lease.key, publicModel);
          recordUpstreamAttempt();
          const provider = { ...providerConfig, apiKey: lease.key };
          const anthropic = provider.upstreamApi === "anthropic" && endpoint === "chat/completions";
          const translateResponses = provider.upstreamApi === "responses" && provider.chatViaResponses === true && endpoint === "chat/completions";
          const upstreamEndpoint = anthropic ? "messages" : translateResponses ? "responses" : endpoint;
          const defaultBaseUrl = providerBaseUrl(route.provider, provider);
          const url = `${this.plugins.baseUrl(route.provider, provider, defaultBaseUrl)}/${upstreamEndpoint}`;
          const passthroughBody = stripResponseReasoningOptions({ ...request.body, model: route.model });
          const requestBody = anthropic
            ? toAnthropicRequest(request.body, route.model, reasoning)
            : translateResponses
              ? toResponsesRequest(request.body, route.model, reasoning)
              : endpoint === "responses"
                ? applyResponsesReasoning(passthroughBody, reasoning)
                : applyOpenAiChatReasoning(passthroughBody, reasoning);
          const defaultHeaders = this.plugins.headers(route.provider, provider, providerHeaders(provider));
          const prepared = this.plugins.prepareRequest({
            providerName: route.provider,
            provider,
            endpoint,
            publicModel,
            model: route.model,
            url,
            body: requestBody
          });
          const streamingRequest = request.body.stream === true;
          const upstreamHeaders: Record<string, string> = {
            ...defaultHeaders,
            ...prepared.headers,
            "Content-Type": "application/json"
          };
          if (streamingRequest) {
            // Ask for an uncompressed event stream. Compression in front of SSE can hold chunks back.
            upstreamHeaders.Accept = "text/event-stream";
            upstreamHeaders["Accept-Encoding"] = "identity";
          }
          const upstream = await this.fetchImpl(prepared.url, {
            method: "POST",
            headers: upstreamHeaders,
            body: JSON.stringify(prepared.body),
            signal: controller.signal
          });

          if (!upstream.ok) {
            const responseText = maskSecrets(await upstream.text(), secrets);
            const message = upstreamErrorMessage(responseText, `Upstream returned HTTP ${upstream.status}.`);
            failures.push({
              provider: `${route.provider} (key ${lease.index + 1})`,
              model: route.model,
              status: upstream.status,
              message
            });
            recordUpstreamError(upstream.status);
            recordKeyFailover();
            const authFailure = isKeyAuthFailure(upstream.status, message);
            const cooldownMs =
              upstream.status === 402
                ? 30 * 60_000
                : upstream.status === 429
                  ? (retryAfterMs(upstream.headers.get("retry-after")) ?? 60_000)
                  : 0;
            if (cooldownMs) this.leases.cooldown(route.provider, lease.key, cooldownMs);
            if (authFailure) {
              // A rejected key cannot repair itself. Store the reason once and skip it here and later.
              await this.store.disableKey(route.provider, lease.key, message);
            }
            this.hooks.onAttemptFailure?.(route.provider, upstream.status, message, { model: route.model, path: request.url, requestId: request.id });
            if (authFailure || [404, 422].includes(upstream.status)) {
              const rejected = rejectedKeys.get(route) ?? new Set<number>();
              rejected.add(lease.index);
              rejectedKeys.set(route, rejected);
            }
            if (!retryableStatus(upstream.status)) {
              lastClientError = {
                status: upstream.status,
                body: responseText,
                contentType: upstream.headers.get("content-type") || "application/json",
                provider: route.provider
              };
            }
            // Any upstream failure releases this key and tries the next one.
            continue;
          }

          this.hooks.onAttemptSuccess?.(route.provider);
          if (request.body.stream === true) recordStream();
          reply.header("x-ai-proxy-provider", route.provider);
          reply.header("x-ai-proxy-model", route.model);

          if (anthropic) {
            if (request.body.stream === true && upstream.body) {
              const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
              const includeUsage = isBody(request.body.stream_options) && request.body.stream_options.include_usage === true;
              const stream = createAnthropicStreamTransform(publicModel, includeUsage, includeReasoning);
              const acc = new SseAccumulator();
              stream.on("data", (chunk: Buffer | string) => acc.feed(chunk));
              clearTimeout(timeout);
              armIdleTimer();
              const idleReset = newIdleResetStream();
              source.once("error", (error) => idleReset.destroy(error));
              idleReset.once("error", (error) => stream.destroy(error));
              source.pipe(idleReset).pipe(stream);
              handedOff = true;
              stream.once("close", () => {
                cleanup();
                lease?.release();
                const result = acc.result();
                this.usage.recordTokens(route.provider, lease?.key || "", publicModel, usageTokens(result.usage) ?? tokenEstimate(request.body) + tokenEstimate(result.content));
                saveConversation(route.provider, route.model, 200, result);
              });
              stream.on("error", (error) => {
                if (!clientDisconnected) request.log.warn({ message: maskSecrets(error.message, secrets), provider: route.provider }, "Anthropic stream interrupted");
              });
              reply.code(200);
              reply.header("content-type", "text/event-stream; charset=utf-8");
              reply.header("cache-control", "no-cache, no-transform");
              reply.header("x-accel-buffering", "no");
              return reply.send(stream);
            }

            const responseText = await upstream.text();
            let parsed: unknown;
            try {
              parsed = JSON.parse(responseText);
            } catch {
              throw new Error("Anthropic returned an invalid JSON response.");
            }
            const translated = fromAnthropicResponse(isBody(parsed) ? parsed : {}, publicModel, includeReasoning);
            const extracted = extractFromCompletion(translated);
            this.usage.recordTokens(route.provider, lease.key, publicModel, usageTokens(extracted.usage) ?? tokenEstimate(request.body) + tokenEstimate(extracted.content));
            saveConversation(route.provider, route.model, 200, extracted);
            reply.code(200);
            reply.header("content-type", "application/json; charset=utf-8");
            return reply.send(JSON.stringify(translated));
          }

          if (translateResponses) {
            if (request.body.stream === true && upstream.body) {
              const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
              const includeUsage = isBody(request.body.stream_options) && request.body.stream_options.include_usage === true;
              const stream = createResponsesStreamTransform(publicModel, includeUsage, includeReasoning);
              const acc = new SseAccumulator();
              stream.on("data", (chunk: Buffer | string) => acc.feed(chunk));
              clearTimeout(timeout);
              armIdleTimer();
              const idleReset = newIdleResetStream();
              source.once("error", (error) => idleReset.destroy(error));
              idleReset.once("error", (error) => stream.destroy(error));
              source.pipe(idleReset).pipe(stream);
              handedOff = true;
              stream.once("close", () => {
                cleanup();
                lease?.release();
                const result = acc.result();
                this.usage.recordTokens(route.provider, lease?.key || "", publicModel, usageTokens(result.usage) ?? tokenEstimate(request.body) + tokenEstimate(result.content));
                saveConversation(route.provider, route.model, 200, result);
              });
              stream.on("error", (error) => {
                if (!clientDisconnected) request.log.warn({ message: maskSecrets(error.message, secrets), provider: route.provider }, "Responses stream interrupted");
              });
              reply.code(200);
              reply.header("content-type", "text/event-stream; charset=utf-8");
              reply.header("cache-control", "no-cache, no-transform");
              reply.header("x-accel-buffering", "no");
              return reply.send(stream);
            }

            const responseText = await upstream.text();
            let parsed: unknown;
            try {
              parsed = JSON.parse(responseText);
            } catch {
              throw new Error("Responses API returned an invalid JSON response.");
            }
            const translated = fromResponsesResponse(isBody(parsed) ? parsed : {}, publicModel, includeReasoning);
            const extracted = extractFromCompletion(translated);
            this.usage.recordTokens(route.provider, lease.key, publicModel, usageTokens(extracted.usage) ?? tokenEstimate(request.body) + tokenEstimate(extracted.content));
            saveConversation(route.provider, route.model, 200, extracted);
            reply.code(200);
            reply.header("content-type", "application/json; charset=utf-8");
            return reply.send(JSON.stringify(translated));
          }

          reply.code(upstream.status);
          reply.header("content-type", upstream.headers.get("content-type") || "application/json");

          if (request.body.stream === true && upstream.body) {
            // Transparent continuation: some gateways hard-cap a single generation
            // stream (Hanzo cuts at ~120s). If the upstream dies mid-content and no
            // tool call is in progress, re-ask the model to continue from the partial
            // text and keep forwarding deltas as one seamless client stream.
            clearTimeout(timeout);
            handedOff = true;
            reply.hijack();
            const rawSocket = reply.raw.socket;
            if (rawSocket && typeof rawSocket.setNoDelay === "function") rawSocket.setNoDelay(true);
            reply.raw.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              "x-accel-buffering": "no",
              "x-ai-proxy-provider": route.provider,
              "x-ai-proxy-model": route.model
            });
            if (typeof reply.raw.flushHeaders === "function") reply.raw.flushHeaders();
            const MAX_CONTINUATIONS = (() => {
              const parsed = Number(process.env.AI_PROXY_MAX_CONTINUATIONS ?? 5);
              return Number.isFinite(parsed) ? Math.max(0, Math.min(20, Math.floor(parsed))) : 5;
            })();
            let segController: AbortController = controller;
            let segIdle: ReturnType<typeof setTimeout> | undefined;
            let clientGone = false;
            const markGone = () => { clientGone = true; segController.abort(new Error("Client disconnected.")); };
            reply.raw.on("close", markGone);
            const armSegIdle = () => {
              if (segIdle) clearTimeout(segIdle);
              segIdle = setTimeout(() => segController.abort(new Error(`Provider stream idle timed out after ${settings.server.timeoutMs} ms.`)), settings.server.timeoutMs);
              segIdle.unref?.();
            };
            let lastWriteAt = Date.now();
            const writeRaw = async (data: string): Promise<boolean> => {
              if (clientGone || reply.raw.writableEnded || reply.raw.destroyed) return false;
              lastWriteAt = Date.now();
              if (reply.raw.write(data)) return true;
              await new Promise<void>((resolve) => { reply.raw.once("drain", resolve); reply.raw.once("close", resolve); });
              return !clientGone;
            };
            // Keep idle SSE connections alive without adding bytes to a busy stream.
            const heartbeat = setInterval(() => {
              if (clientGone || reply.raw.writableEnded || reply.raw.destroyed) return;
              if (Date.now() - lastWriteAt >= 15_000) void writeRaw(": ping\n\n");
            }, 5_000);
            heartbeat.unref?.();
            let assistantContent = "";
            let assistantReasoning = "";
            let streamUsage: unknown;
            let toolCallStarted = false;
            let continuations = 0;
            let finishedCleanly = false;
            let lastInterrupt: unknown;
            const originalMessages = (request.body as { messages?: unknown }).messages;
            let segUpstream: Response | null = upstream;
            try {
              for (;;) {
                const resp = segUpstream;
                segUpstream = null;
                if (!resp?.body) break;
                armSegIdle();
                let segFinished = false;
                let sawDone = false;
                const held: string[] = [];
                let buffer = "";
                let segError: unknown;
                const decoder = new TextDecoder();
                const handleEvent = async (eventText: string): Promise<void> => {
                  const dataLines = eventText.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
                  const payload = dataLines.join("\n");
                  if (!payload) { if (!segFinished) await writeRaw(eventText + "\n\n"); return; }
                  if (payload === "[DONE]") { sawDone = true; held.push(eventText + "\n\n"); return; }
                  let parsed: any = null;
                  try { parsed = JSON.parse(payload); } catch { /* non-JSON data line: forward as-is below */ }
                  const choice = parsed?.choices?.[0];
                  const delta = choice?.delta;
                  if (delta) {
                    if (typeof delta.content === "string") assistantContent += delta.content;
                    if (typeof delta.reasoning_content === "string") assistantReasoning += delta.reasoning_content;
                    else if (typeof delta.reasoning === "string") assistantReasoning += delta.reasoning;
                    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) toolCallStarted = true;
                  }
                  if (choice?.finish_reason) segFinished = true;
                  if (parsed?.usage && typeof parsed.usage === "object") streamUsage = parsed.usage;
                  const isTerminal = segFinished || (Array.isArray(parsed?.choices) && parsed.choices.length === 0 && Boolean(parsed?.usage));
                  if (isTerminal) held.push(eventText + "\n\n");
                  else await writeRaw(eventText + "\n\n");
                };
                try {
                  const reader = resp.body.getReader();
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    armSegIdle();
                    buffer += decoder.decode(value, { stream: true });
                    let idx: number;
                    while ((idx = buffer.indexOf("\n\n")) >= 0) {
                      const ev = buffer.slice(0, idx);
                      buffer = buffer.slice(idx + 2);
                      await handleEvent(ev);
                      if (clientGone) break;
                    }
                    if (clientGone) break;
                  }
                  buffer += decoder.decode();
                  if (buffer.trim() && !clientGone) await handleEvent(buffer.trim());
                } catch (e) { segError = e; }
                if (segIdle) clearTimeout(segIdle);
                if (clientGone) break;
                if (segFinished || sawDone) {
                  for (const h of held) await writeRaw(h);
                  if (!sawDone) await writeRaw("data: [DONE]\n\n");
                  finishedCleanly = true;
                  break;
                }
                lastInterrupt = segError ?? new Error("Upstream stream ended early");
                if (toolCallStarted) break; // partial tool call: resuming would corrupt it; let the client retry the turn
                if (continuations >= MAX_CONTINUATIONS) break;
                continuations += 1;
                recordContinuation();
                const history: unknown[] = Array.isArray(originalMessages) ? [...originalMessages] : [];
                if (assistantContent || assistantReasoning) {
                  const partial: Record<string, unknown> = { role: "assistant", content: assistantContent };
                  if (assistantReasoning) partial.reasoning_content = assistantReasoning;
                  history.push(partial, { role: "user", content: "Continue exactly where you left off from the partial response above. Do not repeat anything already written. Output only the continuation." });
                }
                segController = new AbortController();
                const headerTimer = setTimeout(() => segController.abort(new Error(`Provider timed out after ${settings.server.timeoutMs} ms.`)), settings.server.timeoutMs);
                try {
                  segUpstream = await this.fetchImpl(prepared.url, {
                    method: "POST",
                    headers: { ...upstreamHeaders, "Content-Type": "application/json" },
                    body: JSON.stringify({ ...prepared.body, model: route.model, messages: history, stream: true }),
                    signal: segController.signal
                  });
                  clearTimeout(headerTimer);
                } catch (e) {
                  clearTimeout(headerTimer);
                  lastInterrupt = e;
                  break;
                }
                if (!segUpstream.ok) {
                  lastInterrupt = new Error(`Upstream returned HTTP ${segUpstream.status}.`);
                  segUpstream = null;
                  break;
                }
              }
            } finally {
              clearInterval(heartbeat);
              if (segIdle) clearTimeout(segIdle);
              reply.raw.off("close", markGone);
              if (!finishedCleanly && !clientGone) {
                request.log.warn({ message: maskSecrets(lastInterrupt instanceof Error ? lastInterrupt.message : "Upstream stream ended early", secrets), provider: route.provider }, "Upstream stream interrupted");
              }
              if (continuations > 0 && finishedCleanly) {
                request.log.info({ provider: route.provider, continuations }, "Stream continued after upstream interruption");
              }
              cleanup();
              lease?.release();
              this.usage.recordTokens(
                route.provider,
                lease?.key || "",
                publicModel,
                usageTokens(streamUsage) ?? tokenEstimate(request.body) + tokenEstimate(assistantContent + assistantReasoning)
              );
              saveConversation(route.provider, route.model, 200, {
                content: assistantContent,
                ...(assistantReasoning ? { reasoning: assistantReasoning } : {}),
                ...(toolCallStarted ? { toolCalls: true } : {})
              });
              if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
            }
            return reply;
          }

          const rawBody = await upstream.text();
          const extracted = extractFromResponseText(rawBody);
          this.usage.recordTokens(route.provider, lease.key, publicModel, usageTokens(extracted.usage) ?? tokenEstimate(request.body) + tokenEstimate(extracted.content));
          saveConversation(route.provider, route.model, upstream.status, extracted);
          return reply.send(rawBody);
        } catch (error) {
          if (clientDisconnected || request.raw.aborted || reply.raw.destroyed) return undefined;
          const message = maskSecrets(error instanceof Error ? error.message : "Network error", secrets);
          failures.push({
            provider: `${route.provider}${lease ? ` (key ${lease.index + 1})` : ""}`,
            model: route.model,
            status: 0,
            message
          });
          this.hooks.onAttemptFailure?.(route.provider, 0, message, { model: route.model, path: request.url, requestId: request.id });
        } finally {
          if (!handedOff) {
            cleanup();
            lease?.release();
          }
        }
      }

      // A non-retryable upstream error is returned after every key on this route has been tried.
      if (lastClientError) break;
    }

    if (lastClientError) break;
    const hasRetryCandidate = candidates.some((route) => {
      const provider = settings.providers[route.provider];
      return enabledKeyEntries(provider).some((entry) =>
        !rejectedKeys.get(route)?.has(entry.index)
        && this.usage.canUse(route.provider, entry.key, resolveKeyLimits(provider.limits, route.limits, provider.keyLimits?.[entry.key]))
      );
    });
    if (!hasRetryCandidate) break;
    if (round < MAX_REQUEST_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_DELAY_MS * 2 ** round));
      if (request.raw.aborted || reply.raw.destroyed) return undefined;
    }
    }

    if (lastClientError) {
      reply.code(lastClientError.status);
      reply.header("content-type", lastClientError.contentType);
      reply.header("x-ai-proxy-provider", lastClientError.provider);
      return reply.send(lastClientError.body);
    }

    if (limitReached) {
      return reply.code(429).send(openAiError(
        "All API keys for this model reached their rate limits.",
        "rate_limit_error",
        "key_limits_reached"
      ));
    }

    return reply.code(502).send({
      error: {
        message: "All enabled provider routes failed.",
        type: "api_error",
        code: "all_providers_failed",
        attempts: failures
      }
    });
  }
}
