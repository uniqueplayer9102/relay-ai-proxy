import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createAnthropicStreamTransform, fromAnthropicResponse, toAnthropicRequest } from "./anthropic.js";
import { KeyLeaseManager, type KeyLease } from "./key-pool.js";
import { createResponsesStreamTransform, fromResponsesResponse, toResponsesRequest } from "./responses.js";
import { maskSecrets, providerBaseUrl, providerHeaders, providerKeyPool, retryableStatus, routeAvailable, routeSupportsEndpoint, upstreamErrorMessage } from "./providers.js";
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

function isBody(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class ProxyService {
  private readonly activeRequests = new Set<AbortController>();

  constructor(
    private readonly store: SettingsStore,
    private readonly fetchImpl: FetchImplementation = fetch,
    private readonly hooks: ProxyHooks = {},
    private readonly leases: KeyLeaseManager = new KeyLeaseManager()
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

    for (let round = 0; round < MAX_REQUEST_ATTEMPTS; round += 1) {
    for (const route of candidates) {
      const providerConfig = settings.providers[route.provider];
      const keys = providerKeyPool(providerConfig).map((key, index) => ({ key, index }));
      const attemptedKeys = new Set(rejectedKeys.get(route));

      while (true) {
        const remainingKeys = keys.filter((entry) => !attemptedKeys.has(entry.index));
        if (!remainingKeys.length) break;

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
        const cleanup = () => {
          clearTimeout(timeout);
          request.raw.off("aborted", onClientDisconnect);
          reply.raw.off("close", onResponseClose);
          this.activeRequests.delete(controller);
        };
        this.activeRequests.add(controller);
        request.raw.once("aborted", onClientDisconnect);
        reply.raw.once("close", onResponseClose);

        try {
          lease = await this.leases.acquire(route.provider, remainingKeys, controller.signal);
          attemptedKeys.add(lease.index);
          const provider = { ...providerConfig, apiKey: lease.key };
          const anthropic = provider.upstreamApi === "anthropic" && endpoint === "chat/completions";
          const translateResponses = provider.upstreamApi === "responses" && provider.chatViaResponses === true && endpoint === "chat/completions";
          const upstreamEndpoint = anthropic ? "messages" : translateResponses ? "responses" : endpoint;
          const url = `${providerBaseUrl(route.provider, provider)}/${upstreamEndpoint}`;
          const requestBody = anthropic
            ? toAnthropicRequest(request.body, route.model)
            : translateResponses
              ? toResponsesRequest(request.body, route.model)
              : { ...request.body, model: route.model };
          const upstream = await this.fetchImpl(url, {
            method: "POST",
            headers: {
              ...providerHeaders(provider),
              "Content-Type": "application/json"
            },
            body: JSON.stringify(requestBody),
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
            this.hooks.onAttemptFailure?.(route.provider, upstream.status, message, { model: route.model, path: request.url, requestId: request.id });
            if ([401, 403, 404, 422].includes(upstream.status)) {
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
          reply.header("x-ai-proxy-provider", route.provider);
          reply.header("x-ai-proxy-model", route.model);

          if (anthropic) {
            if (request.body.stream === true && upstream.body) {
              const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
              const includeUsage = isBody(request.body.stream_options) && request.body.stream_options.include_usage === true;
              const stream = createAnthropicStreamTransform(publicModel, includeUsage);
              source.pipe(stream);
              handedOff = true;
              stream.once("close", () => {
                cleanup();
                lease?.release();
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
            const translated = fromAnthropicResponse(isBody(parsed) ? parsed : {}, publicModel);
            reply.code(200);
            reply.header("content-type", "application/json; charset=utf-8");
            return reply.send(JSON.stringify(translated));
          }

          if (translateResponses) {
            if (request.body.stream === true && upstream.body) {
              const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
              const includeUsage = isBody(request.body.stream_options) && request.body.stream_options.include_usage === true;
              const stream = createResponsesStreamTransform(publicModel, includeUsage);
              source.pipe(stream);
              handedOff = true;
              stream.once("close", () => {
                cleanup();
                lease?.release();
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
            const translated = fromResponsesResponse(isBody(parsed) ? parsed : {}, publicModel);
            reply.code(200);
            reply.header("content-type", "application/json; charset=utf-8");
            return reply.send(JSON.stringify(translated));
          }

          reply.code(upstream.status);
          reply.header("content-type", upstream.headers.get("content-type") || "application/json");

          if (request.body.stream === true && upstream.body) {
            const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
            handedOff = true;
            stream.once("close", () => {
              cleanup();
              lease?.release();
            });
            stream.on("error", (error) => {
              if (!clientDisconnected) request.log.warn({ message: maskSecrets(error.message, secrets), provider: route.provider }, "Upstream stream interrupted");
            });
            reply.header("cache-control", "no-cache, no-transform");
            reply.header("x-accel-buffering", "no");
            return reply.send(stream);
          }

          return reply.send(await upstream.text());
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
    const hasRetryCandidate = candidates.some((route) =>
      providerKeyPool(settings.providers[route.provider]).some((_, index) => !rejectedKeys.get(route)?.has(index))
    );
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
