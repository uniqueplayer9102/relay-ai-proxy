import { Readable, Transform, type TransformCallback } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ActiveRequestRegistry, maskedKeyLabel } from "./active-requests.js";
import { createAnthropicStreamTransform, fromAnthropicResponse, toAnthropicRequest } from "./anthropic.js";
import { createOpenAiMessagesStream, estimateTokens, fromOpenAiChatCompletion, toOpenAiChatBody } from "./messages.js";
import { recordAudit, type AuditAttempt, type AuditEntry, type AuditOutcome, type AuditTokens } from "./audit.js";
import { KeyConcurrencyError, KeyLeaseManager, type KeyCapacityPool, type KeyEntry, type KeyLease } from "./key-pool.js";
import { ModelConcurrencyLimiter } from "./model-limits.js";
import { PluginRegistry } from "./plugins.js";
import { createResponsesStreamTransform, fromResponsesResponse, toResponsesRequest } from "./responses.js";
import { applyPromptRewrites } from "./prompt-rewrites.js";
import { applyOpenAiChatReasoning, applyResponsesReasoning, ReasoningError, resolveReasoning, responseReasoningOptions, stripResponseReasoningOptions, type ReasoningOverride } from "./reasoning.js";
import { enabledKeyEntries, isKeyAuthFailure, maskSecrets, providerBaseUrl, providerHeaders, retryableStatus, routeAvailable, routeSupportsEndpoint, upstreamErrorMessage } from "./providers.js";
import { recordCacheTokens, recordContinuation, recordKeyFailover, recordRequest, recordStream, recordUpstreamAttempt, recordUpstreamError } from "./stats.js";
import { extractFromCompletion, extractFromResponseText, recordConversation, SseAccumulator, type ConversationRecord, type ConversationResponse } from "./conversations.js";
import { AnswerCache } from "./answer-cache.js";
import { estimateCost } from "./pricing.js";
import { KeyUsageTracker, resolveKeyLimits } from "./key-usage.js";
import { createCurlFetch, curlFetch } from "./curl.js";
import type { SettingsStore } from "./settings.js";
import type { ProviderSettings, RouteSettings, Settings } from "./types.js";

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
  onAttemptFailure?: (provider: string, status: number, message: string, details: { model?: string; path?: string; requestId?: string; keyIndex?: number }) => void;
  onAttemptSuccess?: (provider: string, details?: { keyIndex?: number }) => void;
}

const MAX_REQUEST_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 200;
/** Longest time a request waits for a free concurrent slot before it gets 429. */
const CAPACITY_WAIT_MS = 60_000;
/** Retry-After seconds sent when a concurrent wait times out. */
const CAPACITY_RETRY_AFTER_SECONDS = 5;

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

interface UsageBreakdown extends AuditTokens {
  cacheRead: number;
  cacheWrite: number;
}

/** Prompt, completion, total and prompt-cache token counts from any supported usage shape. */
function usageBreakdown(usage: unknown): UsageBreakdown {
  if (!isBody(usage)) return { cacheRead: 0, cacheWrite: 0 };
  const prompt = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
  const completion = typeof usage.completion_tokens === "number" ? usage.completion_tokens : typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
  const total = typeof usage.total_tokens === "number"
    ? usage.total_tokens
    : prompt !== undefined || completion !== undefined
      ? (prompt ?? 0) + (completion ?? 0)
      : undefined;
  const details = isBody(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : isBody(usage.input_tokens_details)
      ? usage.input_tokens_details
      : undefined;
  const cacheRead = details && typeof details.cached_tokens === "number" && details.cached_tokens > 0 ? Math.floor(details.cached_tokens) : 0;
  const cacheWrite = typeof usage.cache_creation_input_tokens === "number" && usage.cache_creation_input_tokens > 0
    ? Math.floor(usage.cache_creation_input_tokens)
    : details && typeof details.cache_creation_tokens === "number" && details.cache_creation_tokens > 0
      ? Math.floor(details.cache_creation_tokens)
      : 0;
  return {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(completion !== undefined ? { completion } : {}),
    ...(total !== undefined ? { total } : {}),
    cacheRead,
    cacheWrite
  };
}

function tokenEstimate(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Per-request state shared by the route, attempt and stream helpers. */
interface ForwardContext {
  endpoint: ProxyEndpoint;
  request: FastifyRequest;
  reply: FastifyReply;
  settings: Settings;
  publicModel: string;
  reasoning: ReasoningOverride | undefined;
  includeReasoning: boolean;
  secrets: string[];
  requestBody: Record<string, unknown>;
  streamingRequest: boolean;
  failures: AttemptFailure[];
  saveConversation: (provider: string, upstreamModel: string, status: number, response?: ConversationResponse, cost?: { tokens?: ConversationRecord["tokens"]; costUsd?: number }) => void;
  audit: AuditEntry;
  completeAudit: (outcome: AuditOutcome, status: number) => void;
  /** Set on cacheable (non-streaming, TTL > 0) requests. */
  cacheKey?: string;
  cacheTtlMs?: number;
  /** True when the client called /v1/messages and expects Anthropic-shaped output. */
  anthropicInbound?: boolean;
  /** Estimated prompt tokens of the inbound Anthropic request (for usage lines). */
  inputTokens?: number;
  /** Live registry entry for this request; removed when the response closes. */
  activeId: string;
}

interface RouteOutcome {
  clientError?: ClientError;
  limitReached?: boolean;
  /** Seconds the caller should wait, taken from an upstream Retry-After. */
  retryAfterSeconds?: number;
  reply?: FastifyReply;
  aborted?: boolean;
  /** Every usable key on this route was tried (and failed) in this round. */
  exhausted?: boolean;
  /** Every rate-usable key on this route is at its concurrent request limit. */
  capacity?: boolean;
}

type AttemptResult =
  | { kind: "retry"; clientError?: ClientError; retryAfterSeconds?: number }
  | { kind: "handoff"; reply: FastifyReply }
  | { kind: "capacity" }
  | { kind: "aborted" };

function elapsed(startedAt: number): number {
  return Date.now() - startedAt;
}

export class ProxyService {
  private readonly activeRequests = new Set<AbortController>();
  private secretsRevision = -1;
  private secretsCache: string[] = [];
  /** Replays an identical non-streaming request while its TTL lasts. */
  readonly answers = new AnswerCache();
  /** Requests running right now, exposed read-only to the admin. */
  readonly active = new ActiveRequestRegistry();
  /** Per-model in-flight request limit, set by modelConcurrent in settings. */
  readonly models = new ModelConcurrencyLimiter();

  constructor(
    private readonly store: SettingsStore,
    private readonly fetchImpl: FetchImplementation = fetch,
    private readonly hooks: ProxyHooks = {},
    private readonly plugins: PluginRegistry = new PluginRegistry(),
    private readonly leases: KeyLeaseManager = new KeyLeaseManager(),
    private readonly usage: KeyUsageTracker = new KeyUsageTracker(),
    private readonly capacityWaitMs: number = CAPACITY_WAIT_MS,
    private readonly curlFetchImpl: FetchImplementation = curlFetch
  ) {}

  /** Providers can opt into the system curl binary with transport: "curl"; a proxyUrl also implies curl. */
  private fetchFor(provider: Pick<ProviderSettings, "transport" | "proxyUrl">): FetchImplementation {
    if (provider.proxyUrl) return createCurlFetch(provider.proxyUrl);
    return provider.transport === "curl" ? this.curlFetchImpl : this.fetchImpl;
  }

  close(): void {
    for (const controller of this.activeRequests) controller.abort(new Error("Server shutting down."));
    this.activeRequests.clear();
    this.active.clear();
    this.models.clear();
  }

  /** Secret list for redaction, rebuilt only when settings change. */
  private secretsFor(settings: Settings): string[] {
    const revision = this.store.revision;
    if (revision !== this.secretsRevision) {
      const secrets = [settings.server.proxyApiKey, ...Object.values(settings.providers).flatMap((provider) => [provider.apiKey, ...(provider.apiKeys || [])])]
        .filter(Boolean);
      this.secretsCache = [...new Set(secrets)].sort((a, b) => b.length - a.length);
      this.secretsRevision = revision;
    }
    return this.secretsCache;
  }

  async forward(
    endpoint: ProxyEndpoint,
    request: FastifyRequest,
    reply: FastifyReply,
    options: { anthropicInbound?: boolean } = {}
  ): Promise<FastifyReply | undefined> {
    if (!isBody(request.body) || typeof request.body.model !== "string" || !request.body.model.trim()) {
      return reply.code(400).send(openAiError("A non-empty model is required.", "invalid_request_error", "model_required"));
    }
    const startedAt = Date.now();
    const publicModel = request.body.model;
    const settings = this.store.get();
    // An inbound Anthropic Messages request is converted to OpenAI chat shape
    // once, then travels the normal route; every answer is translated back.
    const anthropicInbound = options.anthropicInbound === true;
    const inboundBody = request.body as Record<string, unknown>;
    let requestBodyRecord = anthropicInbound ? toOpenAiChatBody(inboundBody, publicModel) : inboundBody;
    // Apply system prompt rewrite rules before caching, translation or saving the conversation.
    if (endpoint !== "embeddings") {
      requestBodyRecord = applyPromptRewrites(requestBodyRecord, settings.promptRewrites, publicModel);
    }
    const inputTokens = anthropicInbound ? estimateTokens(inboundBody) : 0;
    const streamingRequest = requestBodyRecord.stream === true;
    const sendError = (status: number, message: string, type: string, code?: string): FastifyReply => {
      if (!anthropicInbound) return reply.code(status).send(openAiError(message, type, code));
      return reply.code(status).send({ type: "error", error: { type: anthropicErrorType(status, type), message } });
    };
    const audit: AuditEntry = {
      requestId: String(request.id ?? ""),
      at: new Date(startedAt).toISOString(),
      endpoint: anthropicInbound ? "messages" : endpoint,
      model: publicModel,
      stream: streamingRequest,
      outcome: "failed",
      status: 502,
      latencyMs: 0,
      attempts: []
    };
    let auditRecorded = false;
    const completeAudit = (outcome: AuditOutcome, status: number): void => {
      if (auditRecorded) return;
      auditRecorded = true;
      audit.outcome = outcome;
      audit.status = status;
      audit.latencyMs = elapsed(startedAt);
      recordAudit(audit);
    };

    const routes = settings.models[publicModel];
    if (!routes) {
      completeAudit("client_error", 404);
      return sendError(404, `Unknown model: ${publicModel}`, "invalid_request_error", "model_not_found");
    }
    // No-log mode keeps chat content out of every store, including the answer
    // cache: no cache reads and no new entries while it is off.
    const logConversations = settings.server.logConversations !== false;
    // An identical non-streaming request can be answered from the last response.
    const cacheTtlMs = logConversations ? (settings.server.answerCacheTtlSec ?? 0) * 1000 : 0;
    const cacheKey = cacheTtlMs > 0 && !streamingRequest && endpoint !== "embeddings"
      ? AnswerCache.key(endpoint, publicModel, requestBodyRecord)
      : undefined;
    if (cacheKey) {
      const cached = this.answers.get(cacheKey);
      if (cached) {
        audit.provider = cached.provider;
        audit.upstreamModel = cached.model;
        if (cached.keyIndex !== undefined) audit.keyIndex = cached.keyIndex;
        if (cached.tokens !== undefined) audit.tokens = { total: cached.tokens };
        completeAudit("success", cached.status);
        reply.header("x-ai-proxy-cache", "hit");
        reply.header("x-ai-proxy-provider", cached.provider);
        reply.header("x-ai-proxy-model", cached.model);
        reply.header("content-type", cached.contentType);
        return reply.code(cached.status).send(cached.body);
      }
      reply.header("x-ai-proxy-cache", "miss");
    }
    let reasoning: ReasoningOverride | undefined;
    let includeReasoning = true;
    try {
      // A per-model effort wins over the server default; a client request still wins over both.
      const modelEffort = settings.modelReasoning?.[publicModel];
      reasoning = endpoint === "embeddings" ? undefined : resolveReasoning(requestBodyRecord, modelEffort ?? settings.server.reasoningEffort);
      if (endpoint !== "embeddings") includeReasoning = responseReasoningOptions(requestBodyRecord).include;
    } catch (error) {
      if (error instanceof ReasoningError) {
        completeAudit("client_error", 400);
        return sendError(400, error.message, "invalid_request_error", "invalid_reasoning");
      }
      throw error;
    }
    recordRequest(endpoint, publicModel);
    const conversationId = `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const conversationMessages = requestBodyRecord.messages ?? requestBodyRecord.input ?? null;
    const saveConversation = (provider: string, upstreamModel: string, status: number, response?: ConversationResponse, cost?: { tokens?: ConversationRecord["tokens"]; costUsd?: number }) => {
      if (!logConversations) return;
      void recordConversation({
        id: conversationId,
        at: new Date().toISOString(),
        endpoint,
        model: publicModel,
        provider,
        upstreamModel,
        stream: streamingRequest,
        status,
        durationMs: elapsed(startedAt),
        messages: conversationMessages,
        response,
        ...(cost?.tokens ? { tokens: cost.tokens } : {}),
        ...(cost?.costUsd !== undefined ? { costUsd: cost.costUsd } : {})
      });
    };
    const candidates = routes.filter((route) => routeAvailable(settings, route) && routeSupportsEndpoint(settings, route, endpoint));
    if (!candidates.length) {
      completeAudit("no_provider", 503);
      return sendError(503, "This model has no enabled provider routes.", "api_error", "no_available_provider");
    }
    // Live view only: no prompts, replies, tokens, client addresses or full keys.
    const activeId = this.active.add({
      endpoint: anthropicInbound ? "/v1/messages" : `/v1/${endpoint}`,
      model: publicModel,
      streaming: streamingRequest
    });
    const finishActive = (): void => { this.active.remove(activeId); };
    reply.raw.once("close", finishActive);
    reply.raw.once("finish", finishActive);
    const ctx: ForwardContext = {
      endpoint,
      request,
      reply,
      settings,
      publicModel,
      reasoning,
      includeReasoning,
      secrets: this.secretsFor(settings),
      requestBody: requestBodyRecord,
      streamingRequest,
      failures: [],
      saveConversation,
      audit,
      completeAudit,
      activeId,
      ...(cacheKey && cacheTtlMs ? { cacheKey, cacheTtlMs } : {}),
      ...(anthropicInbound ? { anthropicInbound, inputTokens } : {})
    };

    // Authentication/model errors may use another key or route, but repeating
    // the same rejected key during this request cannot repair its credentials.
    const rejectedKeys = new Map<RouteSettings, Set<number>>();
    let lastClientError: ClientError | undefined;
    let limitReached = false;
    let retryAfterSeconds: number | undefined;
    // Aborts a concurrent-limit wait when the client leaves or the server shuts down.
    const waitAbort = new AbortController();
    this.activeRequests.add(waitAbort);
    const onWaitClientGone = (): void => { waitAbort.abort(new Error("Client disconnected.")); };
    request.raw.once("aborted", onWaitClientGone);
    reply.raw.once("close", onWaitClientGone);
    let capacityWaitDeadline: number | undefined;
    let round = 0;
    // The model slot is held until the response finishes, including a stream.
    let releaseModel: (() => void) | undefined;
    const releaseModelSlot = (): void => { releaseModel?.(); };
    reply.raw.once("finish", releaseModelSlot);
    reply.raw.once("close", releaseModelSlot);
    try {
      const modelLimit = settings.modelConcurrent?.[publicModel];
      if (modelLimit !== undefined && modelLimit > 0) {
        const modelDeadline = Date.now() + this.capacityWaitMs;
        let modelWaited = "capacity" as "capacity" | "timeout";
        for (;;) {
          releaseModel = this.models.tryEnter(publicModel, modelLimit);
          if (releaseModel) break;
          const remaining = modelDeadline - Date.now();
          if (remaining <= 0) {
            modelWaited = "timeout";
            break;
          }
          try {
            modelWaited = await this.models.waitForSlot(publicModel, modelLimit, { timeoutMs: remaining, signal: waitAbort.signal });
          } catch {
            // Client disconnected or the server is shutting down.
            return undefined;
          }
          if (modelWaited === "timeout") break;
        }
        if (modelWaited === "timeout" || !releaseModel) {
          completeAudit("key_limits", 429);
          reply.header("retry-after", String(CAPACITY_RETRY_AFTER_SECONDS));
          return sendError(429, "This model reached its concurrent request limit.", "rate_limit_error", "key_limits_reached");
        }
      }
      while (round < MAX_REQUEST_ATTEMPTS) {
        let capacity = false;
        for (const route of candidates) {
          const outcome = await this.tryRoute(ctx, route, round, rejectedKeys);
          if (outcome.aborted) return undefined;
          if (outcome.reply) return outcome.reply;
          if (outcome.limitReached) limitReached = true;
          if (outcome.capacity) capacity = true;
          if (outcome.retryAfterSeconds !== undefined) {
            retryAfterSeconds = retryAfterSeconds === undefined
              ? outcome.retryAfterSeconds
              : Math.min(retryAfterSeconds, outcome.retryAfterSeconds);
          }
          if (outcome.clientError) {
            // A non-retryable upstream error is returned after every key on this route has been tried.
            lastClientError = outcome.clientError;
            break;
          }
        }
        if (lastClientError) break;
        // Wait only when the concurrent limit is the only reason no key is usable.
        // Rate limits, disabled keys and hard cooldowns still return 429 at once.
        if (capacity && !limitReached && retryAfterSeconds === undefined) {
          const pools = this.capacityPools(candidates, settings, rejectedKeys);
          if (pools.length) {
            if (capacityWaitDeadline === undefined) capacityWaitDeadline = Date.now() + this.capacityWaitMs;
            const remaining = capacityWaitDeadline - Date.now();
            let waited: "capacity" | "timeout";
            try {
              waited = await this.leases.waitForCapacity(pools, { timeoutMs: remaining, signal: waitAbort.signal });
            } catch {
              // Client disconnected or the server is shutting down.
              return undefined;
            }
            if (waited === "capacity") continue;
            completeAudit("key_limits", 429);
            reply.header("retry-after", String(CAPACITY_RETRY_AFTER_SECONDS));
            return sendError(429, "All API keys for this model reached their rate limits.", "rate_limit_error", "key_limits_reached");
          }
        }
        if (round === MAX_REQUEST_ATTEMPTS - 1) break;
        if (!this.hasRetryCandidate(candidates, settings, rejectedKeys)) break;
        await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_DELAY_MS * 2 ** round));
        if (request.raw.aborted || reply.raw.destroyed) return undefined;
        round += 1;
      }
    } finally {
      this.activeRequests.delete(waitAbort);
      request.raw.off("aborted", onWaitClientGone);
      reply.raw.off("close", onWaitClientGone);
      // A response that never finishes (aborted early) must not leak its slot.
      if (reply.raw.writableEnded || reply.raw.destroyed) releaseModelSlot();
    }

    if (lastClientError) {
      audit.provider = lastClientError.provider;
      completeAudit("client_error", lastClientError.status);
      reply.code(lastClientError.status);
      reply.header("x-ai-proxy-provider", lastClientError.provider);
      if (anthropicInbound) {
        reply.header("content-type", "application/json");
        return reply.send(anthropicErrorBody(lastClientError.status, lastClientError.body));
      }
      reply.header("content-type", lastClientError.contentType);
      return reply.send(lastClientError.body);
    }
    // A pool parked by an upstream Retry-After is rate limited for the caller too,
    // not a generic upstream failure: report 429 with the wait time.
    if (limitReached || (retryAfterSeconds !== undefined && !lastClientError)) {
      completeAudit("key_limits", 429);
      if (retryAfterSeconds !== undefined) reply.header("retry-after", String(retryAfterSeconds));
      return sendError(429, "All API keys for this model reached their rate limits.", "rate_limit_error", "key_limits_reached");
    }
    completeAudit("failed", 502);
    if (anthropicInbound) return sendError(502, "All enabled provider routes failed.", "api_error", "all_providers_failed");
    return reply.code(502).send({
      error: {
        message: "All enabled provider routes failed.",
        type: "api_error",
        code: "all_providers_failed",
        attempts: ctx.failures
      }
    });
  }

  /**
   * A retry round is only useful when some route still has an enabled key that
   * was not rejected and is not parked by a server-requested cooldown
   * (Retry-After or a 402 quota). Soft cooldowns from plain 429s may be retried
   * after the backoff, matching the "retry up to three times" behaviour.
   */
  private hasRetryCandidate(
    candidates: RouteSettings[],
    settings: Settings,
    rejectedKeys: Map<RouteSettings, Set<number>>
  ): boolean {
    return candidates.some((route) => {
      const provider = settings.providers[route.provider];
      return enabledKeyEntries(provider).some((entry) => {
        const limits = resolveKeyLimits(provider.limits, route.limits, provider.keyLimits?.[entry.key]);
        return !rejectedKeys.get(route)?.has(entry.index)
          && !this.leases.isHardCooled(route.provider, entry.key)
          && this.usage.canUse(route.provider, entry.key, limits)
          && this.leases.hasCapacity(route.provider, { ...entry, ...(limits.concurrent ? { concurrentLimit: limits.concurrent } : {}) });
      });
    });
  }

  /** Try every usable key of one route once for this round. */
  private async tryRoute(
    ctx: ForwardContext,
    route: RouteSettings,
    round: number,
    rejectedKeys: Map<RouteSettings, Set<number>>
  ): Promise<RouteOutcome> {
    const providerConfig = ctx.settings.providers[route.provider];
    const keys = enabledKeyEntries(providerConfig);
    const attemptedKeys = new Set(rejectedKeys.get(route));
    let limitReached = false;
    let capacity = false;
    let clientError: ClientError | undefined;
    let retryAfterSeconds: number | undefined;

    while (true) {
      const remainingKeys = keys.filter((entry) => !attemptedKeys.has(entry.index));
      if (!remainingKeys.length) break;
      const usableKeys: KeyEntry[] = [];
      for (const entry of remainingKeys) {
        const limits = resolveKeyLimits(providerConfig.limits, route.limits, providerConfig.keyLimits?.[entry.key]);
        const usage = this.usage.keyUsage(route.provider, entry.key);
        if (!this.usage.canUse(route.provider, entry.key, limits)) continue;
        usableKeys.push({
          ...entry,
          used: usage.rpm,
          ...(limits.rpm !== undefined && limits.rpm > 0 ? { rpmLimit: limits.rpm } : {}),
          ...(limits.concurrent !== undefined && limits.concurrent > 0 ? { concurrentLimit: limits.concurrent } : {})
        });
      }
      if (!usableKeys.length) {
        // The pool is exhausted by limits. Do not wait: tell the caller.
        limitReached = true;
        break;
      }
      // Re-picks in the same request never touch a key parked by a server-requested
      // cooldown (Retry-After or 402 quota); a soft cooldown may be retried after backoff.
      const pool = usableKeys.filter((entry) => !this.leases.isHardCooled(route.provider, entry.key));
      if (!pool.length) {
        // Every usable key is parked by a server-requested wait: the caller is
        // rate limited too, and should be told how long the wait is.
        limitReached = true;
        if (retryAfterSeconds === undefined) {
          const waits = usableKeys
            .filter((entry) => this.leases.isHardCooled(route.provider, entry.key))
            .map((entry) => Math.ceil(this.leases.remainingCooldown(route.provider, entry.key) / 1000));
          if (waits.length) retryAfterSeconds = Math.max(1, Math.min(...waits));
        }
        break;
      }

      const result = await this.runAttempt(ctx, route, providerConfig, pool, attemptedKeys, rejectedKeys, round + 1);
      if (result.kind === "aborted") return { aborted: true };
      if (result.kind === "handoff") return { reply: result.reply, limitReached };
      if (result.kind === "capacity") {
        // Every usable key is at its concurrent limit. The caller may wait for a slot.
        capacity = true;
        break;
      }
      if (result.clientError) clientError = result.clientError;
      if (result.retryAfterSeconds !== undefined) {
        retryAfterSeconds = retryAfterSeconds === undefined
          ? result.retryAfterSeconds
          : Math.min(retryAfterSeconds, result.retryAfterSeconds);
      }
    }
    return { clientError, limitReached, retryAfterSeconds, capacity };
  }

  /** Keys that a concurrent-limit wait may lease from, across all candidate routes. */
  private capacityPools(
    candidates: RouteSettings[],
    settings: Settings,
    rejectedKeys: Map<RouteSettings, Set<number>>
  ): KeyCapacityPool[] {
    const pools: KeyCapacityPool[] = [];
    for (const route of candidates) {
      const providerConfig = settings.providers[route.provider];
      const attempted = rejectedKeys.get(route);
      const entries: KeyEntry[] = [];
      for (const entry of enabledKeyEntries(providerConfig)) {
        if (attempted?.has(entry.index)) continue;
        const limits = resolveKeyLimits(providerConfig.limits, route.limits, providerConfig.keyLimits?.[entry.key]);
        if (!this.usage.canUse(route.provider, entry.key, limits)) continue;
        if (this.leases.isHardCooled(route.provider, entry.key)) continue;
        if (!limits.concurrent || limits.concurrent <= 0) continue;
        entries.push({ ...entry, concurrentLimit: limits.concurrent });
      }
      if (entries.length) pools.push({ provider: route.provider, entries });
    }
    return pools;
  }

  /** One upstream request attempt on one leased key, including its stream/response handoff. */
  private async runAttempt(
    ctx: ForwardContext,
    route: RouteSettings,
    providerConfig: ProviderSettings,
    usableKeys: KeyEntry[],
    attemptedKeys: Set<number>,
    rejectedKeys: Map<RouteSettings, Set<number>>,
    attempt: number
  ): Promise<AttemptResult> {
    const { request, reply, settings, endpoint, publicModel, secrets, streamingRequest } = ctx;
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
    const attemptStartedAt = Date.now();

    try {
      lease = await this.leases.acquire(route.provider, usableKeys, controller.signal);
      attemptedKeys.add(lease.index);
      this.active.update(ctx.activeId, {
        provider: route.provider,
        routeModel: route.model,
        key: maskedKeyLabel(lease.key, lease.index),
        attempt
      });
      this.usage.recordRequest(route.provider, lease.key, publicModel);
      recordUpstreamAttempt();
      const provider = { ...providerConfig, apiKey: lease.key };
      const anthropic = provider.upstreamApi === "anthropic" && endpoint === "chat/completions";
      const translateResponses = provider.upstreamApi === "responses" && provider.chatViaResponses === true && endpoint === "chat/completions";
      const upstreamEndpoint = anthropic ? "messages" : translateResponses ? "responses" : endpoint;
      const defaultBaseUrl = providerBaseUrl(route.provider, provider);
      const url = `${this.plugins.baseUrl(route.provider, provider, defaultBaseUrl)}/${upstreamEndpoint}`;
      const passthroughBody = stripResponseReasoningOptions({ ...ctx.requestBody, model: route.model });
      const requestBody = anthropic
        ? toAnthropicRequest(ctx.requestBody, route.model, ctx.reasoning)
        : translateResponses
          ? toResponsesRequest(ctx.requestBody, route.model, ctx.reasoning)
          : endpoint === "responses"
            ? applyResponsesReasoning(passthroughBody, ctx.reasoning)
            : applyOpenAiChatReasoning(passthroughBody, ctx.reasoning);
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
      const upstream = await this.fetchFor(provider)(prepared.url, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify(prepared.body),
        signal: controller.signal
      });

      if (!upstream.ok) {
        const responseText = maskSecrets(await upstream.text(), secrets);
        const message = upstreamErrorMessage(responseText, `Upstream returned HTTP ${upstream.status}.`);
        this.recordAttempt(ctx, {
          provider: route.provider,
          model: route.model,
          keyIndex: lease.index,
          status: upstream.status,
          latencyMs: elapsed(attemptStartedAt),
          message
        });
        ctx.failures.push({
          provider: `${route.provider} (key ${lease.index + 1})`,
          model: route.model,
          status: upstream.status,
          message
        });
        recordUpstreamError(upstream.status);
        recordKeyFailover();
        const authFailure = isKeyAuthFailure(upstream.status, message);
        // A server-supplied Retry-After or a 402 quota is a hard cooldown: this
        // request must not retry that key. A plain 429 is a soft park that spares
        // other requests for a minute while still allowing this request's retry.
        const retryAfter = upstream.status === 429 ? retryAfterMs(upstream.headers.get("retry-after")) : undefined;
        const cooldownMs = upstream.status === 402 ? 30 * 60_000 : upstream.status === 429 ? (retryAfter ?? 60_000) : 0;
        if (cooldownMs) this.leases.cooldown(route.provider, lease.key, cooldownMs, upstream.status === 402 || retryAfter !== undefined);
        if (authFailure) {
          // A rejected key cannot repair itself. Store the reason once and skip it here and later.
          await this.store.disableKey(route.provider, lease.key, message);
        }
        this.hooks.onAttemptFailure?.(route.provider, upstream.status, message, {
          model: route.model, path: request.url, requestId: request.id, keyIndex: lease.index
        });
        if (authFailure || [404, 422].includes(upstream.status)) {
          const rejected = rejectedKeys.get(route) ?? new Set<number>();
          rejected.add(lease.index);
          rejectedKeys.set(route, rejected);
        }
        // Any upstream failure releases this key and tries the next one.
        return {
          kind: "retry",
          ...(retryAfter !== undefined ? { retryAfterSeconds: Math.ceil(retryAfter / 1000) } : {}),
          ...(!retryableStatus(upstream.status) ? {
            clientError: {
              status: upstream.status,
              body: responseText,
              contentType: upstream.headers.get("content-type") || "application/json",
              provider: route.provider
            }
          } : {})
        };
      }

      this.hooks.onAttemptSuccess?.(route.provider, { keyIndex: lease.index });
      recordStreamIf(streamingRequest);
      reply.header("x-ai-proxy-provider", route.provider);
      reply.header("x-ai-proxy-model", route.model);
      this.recordAttempt(ctx, {
        provider: route.provider,
        model: route.model,
        keyIndex: lease.index,
        status: upstream.status,
        latencyMs: elapsed(attemptStartedAt)
      });

      if (anthropic) {
        if (streamingRequest && upstream.body) {
          const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
          const includeUsage = isBody(ctx.requestBody.stream_options) && ctx.requestBody.stream_options.include_usage === true;
          const openAiStream = createAnthropicStreamTransform(publicModel, includeUsage, ctx.includeReasoning);
          if (ctx.anthropicInbound) {
            // Anthropic upstream -> OpenAI chunks -> Anthropic Messages for the caller.
            const messagesStream = createOpenAiMessagesStream(publicModel, ctx.includeReasoning, ctx.inputTokens ?? 0);
            openAiStream.pipe(messagesStream);
            handedOff = true;
            this.scheduleIdleStream(source, openAiStream, newIdleResetStream, armIdleTimer, timeout);
            this.finishTranslatedStream(ctx, messagesStream, route, lease, cleanup, () => clientDisconnected, "Anthropic stream interrupted", messagesStream);
            reply.code(200);
            reply.header("content-type", "text/event-stream; charset=utf-8");
            reply.header("cache-control", "no-cache, no-transform");
            reply.header("x-accel-buffering", "no");
            return { kind: "handoff", reply: reply.send(messagesStream) };
          }
          handedOff = true;
          this.scheduleIdleStream(source, openAiStream, newIdleResetStream, armIdleTimer, timeout);
          this.finishTranslatedStream(ctx, openAiStream, route, lease, cleanup, () => clientDisconnected, "Anthropic stream interrupted");
          reply.code(200);
          reply.header("content-type", "text/event-stream; charset=utf-8");
          reply.header("cache-control", "no-cache, no-transform");
          reply.header("x-accel-buffering", "no");
          return { kind: "handoff", reply: reply.send(openAiStream) };
        }

        const responseText = await upstream.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(responseText);
        } catch {
          throw new Error("Anthropic returned an invalid JSON response.");
        }
        const translated = fromAnthropicResponse(isBody(parsed) ? parsed : {}, publicModel, ctx.includeReasoning);
        const extracted = extractFromCompletion(translated);
        const translatedBody = ctx.anthropicInbound
          ? JSON.stringify(fromOpenAiChatCompletion(translated, publicModel))
          : JSON.stringify(translated);
        if (!ctx.anthropicInbound) this.rememberAnswer(ctx, route, lease, translatedBody, 200, "application/json; charset=utf-8");
        this.recordUsage(ctx, route, lease, extracted, extracted.usage, tokenEstimate(ctx.requestBody) + tokenEstimate(extracted.content), 200, "success");
        reply.code(200);
        reply.header("content-type", ctx.anthropicInbound ? "application/json" : "application/json; charset=utf-8");
        return { kind: "handoff", reply: reply.send(translatedBody) };
      }

      if (translateResponses) {
        if (streamingRequest && upstream.body) {
          const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
          const includeUsage = isBody(ctx.requestBody.stream_options) && ctx.requestBody.stream_options.include_usage === true;
          const openAiStream = createResponsesStreamTransform(publicModel, includeUsage, ctx.includeReasoning);
          if (ctx.anthropicInbound) {
            const messagesStream = createOpenAiMessagesStream(publicModel, ctx.includeReasoning, ctx.inputTokens ?? 0);
            openAiStream.pipe(messagesStream);
            handedOff = true;
            this.scheduleIdleStream(source, openAiStream, newIdleResetStream, armIdleTimer, timeout);
            this.finishTranslatedStream(ctx, messagesStream, route, lease, cleanup, () => clientDisconnected, "Responses stream interrupted", messagesStream);
            reply.code(200);
            reply.header("content-type", "text/event-stream; charset=utf-8");
            reply.header("cache-control", "no-cache, no-transform");
            reply.header("x-accel-buffering", "no");
            return { kind: "handoff", reply: reply.send(messagesStream) };
          }
          handedOff = true;
          this.scheduleIdleStream(source, openAiStream, newIdleResetStream, armIdleTimer, timeout);
          this.finishTranslatedStream(ctx, openAiStream, route, lease, cleanup, () => clientDisconnected, "Responses stream interrupted");
          reply.code(200);
          reply.header("content-type", "text/event-stream; charset=utf-8");
          reply.header("cache-control", "no-cache, no-transform");
          reply.header("x-accel-buffering", "no");
          return { kind: "handoff", reply: reply.send(openAiStream) };
        }

        const responseText = await upstream.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(responseText);
        } catch {
          throw new Error("Responses API returned an invalid JSON response.");
        }
        const translated = fromResponsesResponse(isBody(parsed) ? parsed : {}, publicModel, ctx.includeReasoning);
        const extracted = extractFromCompletion(translated);
        const translatedBody = ctx.anthropicInbound
          ? JSON.stringify(fromOpenAiChatCompletion(translated, publicModel))
          : JSON.stringify(translated);
        if (!ctx.anthropicInbound) this.rememberAnswer(ctx, route, lease, translatedBody, 200, "application/json; charset=utf-8");
        this.recordUsage(ctx, route, lease, extracted, extracted.usage, tokenEstimate(ctx.requestBody) + tokenEstimate(extracted.content), 200, "success");
        reply.code(200);
        reply.header("content-type", ctx.anthropicInbound ? "application/json" : "application/json; charset=utf-8");
        return { kind: "handoff", reply: reply.send(translatedBody) };
      }

      if (ctx.anthropicInbound) {
        // The client speaks Anthropic Messages; the provider spoke OpenAI.
        if (streamingRequest && upstream.body) {
          const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
          const stream = createOpenAiMessagesStream(publicModel, ctx.includeReasoning, ctx.inputTokens ?? 0);
          handedOff = true;
          this.scheduleIdleStream(source, stream, newIdleResetStream, armIdleTimer, timeout);
          this.finishTranslatedStream(ctx, stream, route, lease, cleanup, () => clientDisconnected, "Messages stream interrupted", stream);
          reply.code(200);
          reply.header("content-type", "text/event-stream; charset=utf-8");
          reply.header("cache-control", "no-cache, no-transform");
          reply.header("x-accel-buffering", "no");
          return { kind: "handoff", reply: reply.send(stream) };
        }
        const rawBody = await upstream.text();
        const extracted = extractFromResponseText(rawBody);
        let translated: unknown;
        try {
          translated = fromOpenAiChatCompletion(isBody(JSON.parse(rawBody)) ? JSON.parse(rawBody) as Record<string, unknown> : {}, publicModel);
        } catch {
          translated = fromOpenAiChatCompletion({}, publicModel);
        }
        const translatedBody = JSON.stringify(translated);
        this.recordUsage(ctx, route, lease, extracted, extracted.usage, tokenEstimate(ctx.requestBody) + tokenEstimate(extracted.content), upstream.status, "success");
        reply.code(upstream.status);
        reply.header("content-type", "application/json");
        return { kind: "handoff", reply: reply.send(translatedBody) };
      }

      reply.code(upstream.status);
      reply.header("content-type", upstream.headers.get("content-type") || "application/json");

      if (streamingRequest && upstream.body) {
        handedOff = true;
        return {
          kind: "handoff",
          reply: this.handOffPassThroughStream(ctx, route, { url: prepared.url, body: prepared.body }, upstreamHeaders, upstream, lease, controller, cleanup, timeout)
        };
      }

      const rawBody = await upstream.text();
      const extracted = extractFromResponseText(rawBody);
      this.rememberAnswer(ctx, route, lease, rawBody, upstream.status, "application/json");
      this.recordUsage(ctx, route, lease, extracted, extracted.usage, tokenEstimate(ctx.requestBody) + tokenEstimate(extracted.content), upstream.status, "success");
      return { kind: "handoff", reply: reply.send(rawBody) };
    } catch (error) {
      if (error instanceof KeyConcurrencyError) return { kind: "capacity" };
      if (clientDisconnected || request.raw.aborted || reply.raw.destroyed) return { kind: "aborted" };
      const message = maskSecrets(error instanceof Error ? error.message : "Network error", secrets);
      this.recordAttempt(ctx, {
        provider: route.provider,
        model: route.model,
        ...(lease ? { keyIndex: lease.index } : {}),
        status: 0,
        latencyMs: elapsed(attemptStartedAt),
        message
      });
      ctx.failures.push({
        provider: `${route.provider}${lease ? ` (key ${lease.index + 1})` : ""}`,
        model: route.model,
        status: 0,
        message
      });
      this.hooks.onAttemptFailure?.(route.provider, 0, message, {
        model: route.model, path: request.url, requestId: request.id, ...(lease ? { keyIndex: lease.index } : {})
      });
      return { kind: "retry" };
    } finally {
      if (!handedOff) {
        cleanup();
        lease?.release();
      }
    }
  }

  private recordAttempt(ctx: ForwardContext, attempt: AuditAttempt): void {
    ctx.audit.attempts?.push(attempt);
  }

  /** Pipe an upstream SSE body through the idle-reset stream into a translating transform. */
  private scheduleIdleStream(
    source: Readable,
    stream: Transform,
    newIdleResetStream: () => Transform,
    armIdleTimer: () => void,
    timeout: ReturnType<typeof setTimeout>
  ): void {
    clearTimeout(timeout);
    armIdleTimer();
    const idleReset = newIdleResetStream();
    source.once("error", (error) => idleReset.destroy(error));
    idleReset.once("error", (error) => stream.destroy(error));
    source.pipe(idleReset).pipe(stream);
  }

  /** Collect the translated SSE stream and settle lease, usage, conversation and audit on close. */
  private finishTranslatedStream(
    ctx: ForwardContext,
    stream: Transform,
    route: RouteSettings,
    lease: KeyLease | undefined,
    cleanup: () => void,
    clientDisconnected: () => boolean,
    logLabel: string,
    collector?: { result(): ConversationResponse }
  ): void {
    // The Messages translator accumulates its own reply; the OpenAI translators emit
    // OpenAI-shaped chunks, so fall back to the generic SSE accumulator for them.
    const acc = collector ?? new SseAccumulator();
    if (!collector) stream.on("data", (chunk: Buffer | string) => (acc as SseAccumulator).feed(chunk));
    stream.once("close", () => {
      cleanup();
      lease?.release();
      const result = acc.result();
      this.recordUsage(
        ctx, route, lease, result, result.usage,
        tokenEstimate(ctx.requestBody) + tokenEstimate(result.content), 200, "success"
      );
    });
    stream.on("error", (error) => {
      if (!clientDisconnected()) {
        ctx.request.log.warn({ message: maskSecrets(error.message, ctx.secrets), provider: route.provider }, logLabel);
      }
    });
  }

  /** Keep a finished non-streaming answer so an identical request can replay it. */
  private rememberAnswer(
    ctx: ForwardContext,
    route: RouteSettings,
    lease: KeyLease | undefined,
    body: string,
    status: number,
    contentType: string
  ): void {
    if (!ctx.cacheKey || !ctx.cacheTtlMs) return;
    if (status < 200 || status >= 300) return;
    this.answers.set(ctx.cacheKey, {
      body,
      contentType,
      provider: route.provider,
      model: route.model,
      ...(lease ? { keyIndex: lease.index } : {}),
      status
    }, ctx.cacheTtlMs);
  }

  /** Settle token usage, cache tokens, saved conversation and audit fields for a finished attempt. */
  private recordUsage(
    ctx: ForwardContext,
    route: RouteSettings,
    lease: KeyLease | undefined,
    conversation: ConversationResponse | undefined,
    rawUsage: unknown,
    estimatedTokens: number,
    status: number,
    outcome: AuditOutcome
  ): void {
    const breakdown = usageBreakdown(rawUsage);
    const tokens = usageTokens(rawUsage) ?? estimatedTokens;
    this.usage.recordTokens(route.provider, lease?.key || "", ctx.publicModel, tokens, {
      cacheRead: breakdown.cacheRead,
      cacheWrite: breakdown.cacheWrite
    });
    recordCacheTokens(breakdown.cacheRead, breakdown.cacheWrite);
    const costUsd = estimateCost({
      model: ctx.settings.server.pricing?.models?.[ctx.publicModel] ? ctx.publicModel : route.model,
      provider: route.provider,
      promptTokens: breakdown.prompt ?? tokens,
      completionTokens: breakdown.completion ?? 0,
      cachedTokens: breakdown.cacheRead,
      table: ctx.settings.server.pricing
    });
    const conversationTokens = {
      ...(breakdown.prompt !== undefined ? { prompt: breakdown.prompt } : {}),
      ...(breakdown.completion !== undefined ? { completion: breakdown.completion } : {}),
      total: breakdown.total ?? tokens,
      ...(breakdown.cacheRead ? { cached: breakdown.cacheRead } : {})
    };
    if (conversation) ctx.saveConversation(route.provider, route.model, status, conversation, { tokens: conversationTokens, ...(costUsd !== undefined ? { costUsd } : {}) });
    if (costUsd !== undefined) {
      ctx.audit.costUsd = costUsd;
    }
    ctx.audit.provider = route.provider;
    ctx.audit.upstreamModel = route.model;
    if (lease) ctx.audit.keyIndex = lease.index;
    const tokensInfo: AuditTokens = {
      ...(breakdown.prompt !== undefined ? { prompt: breakdown.prompt } : {}),
      ...(breakdown.completion !== undefined ? { completion: breakdown.completion } : {}),
      total: breakdown.total ?? tokens,
      ...(breakdown.cacheRead ? { cacheRead: breakdown.cacheRead } : {}),
      ...(breakdown.cacheWrite ? { cacheWrite: breakdown.cacheWrite } : {})
    };
    ctx.audit.tokens = tokensInfo;
    ctx.completeAudit(outcome, status);
  }

  /**
   * Hand an OpenAI-compatible SSE response straight to the client. Some gateways
   * hard-cap a single generation stream (Hanzo cuts at ~120s). If the upstream
   * dies mid-content and no tool call is in progress, re-ask the model to
   * continue from the partial text and keep forwarding deltas as one seamless stream.
   */
  private handOffPassThroughStream(
    ctx: ForwardContext,
    route: RouteSettings,
    prepared: { url: string; body: Record<string, unknown> },
    upstreamHeaders: Record<string, string>,
    upstream: Response,
    lease: KeyLease,
    controller: AbortController,
    cleanup: () => void,
    timeout: ReturnType<typeof setTimeout>
  ): FastifyReply {
    void (async () => { await this.pumpPassThroughStream(ctx, route, prepared, upstreamHeaders, upstream, lease, controller, cleanup, timeout); })();
    return ctx.reply;
  }

  private async pumpPassThroughStream(
    ctx: ForwardContext,
    route: RouteSettings,
    prepared: { url: string; body: Record<string, unknown> },
    upstreamHeaders: Record<string, string>,
    upstream: Response,
    lease: KeyLease,
    controller: AbortController,
    cleanup: () => void,
    timeout: ReturnType<typeof setTimeout>
  ): Promise<void> {
    const { request, reply, settings, secrets, publicModel, requestBody } = ctx;
    clearTimeout(timeout);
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
    const originalMessages = (requestBody as { messages?: unknown }).messages;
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
          segUpstream = await this.fetchFor(ctx.settings.providers[route.provider])(prepared.url, {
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
      this.recordUsage(
        ctx, route, lease,
        {
          content: assistantContent,
          ...(assistantReasoning ? { reasoning: assistantReasoning } : {}),
          ...(toolCallStarted ? { toolCalls: true } : {})
        },
        streamUsage,
        tokenEstimate(requestBody) + tokenEstimate(assistantContent + assistantReasoning),
        200,
        finishedCleanly ? "success" : "interrupted"
      );
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    }
  }
}

function recordStreamIf(streaming: boolean): void {
  if (streaming) recordStream();
}

/** Map an OpenAI-style error type onto the Anthropic error vocabulary. */
function anthropicErrorType(status: number, type: string): string {
  if (status === 400 || type === "invalid_request_error") return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429 || type === "rate_limit_error") return "rate_limit_error";
  if (status === 529 || status === 503) return "overloaded_error";
  if (status >= 500) return "api_error";
  return "invalid_request_error";
}

/** Wrap an OpenAI-shaped error body (or an already Anthropic one) as an Anthropic error document. */
function anthropicErrorBody(status: number, body: string): unknown {
  let message = "Request failed.";
  let type: string | undefined;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; type?: string } };
    if (parsed?.error?.message) message = parsed.error.message;
    type = parsed?.error?.type;
  } catch {
    if (body.trim()) message = body.trim().slice(0, 400);
  }
  return { type: "error", error: { type: anthropicErrorType(status, type ?? ""), message } };
}
