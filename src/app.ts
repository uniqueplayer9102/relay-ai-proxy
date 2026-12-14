import { createHash, timingSafeEqual } from "node:crypto";
import type { SecureContextOptions } from "node:tls";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ErrorLog } from "./error-log.js";
import { maskSecrets, providerBaseUrl, providerHeaders, providerKeyPool, routeListed, upstreamErrorMessage } from "./providers.js";
import { openAiError, ProxyService, type FetchImplementation, type ProxyEndpoint } from "./proxy.js";
import { applyProviderUpdate, SettingsStore, SettingsValidationError, validateSettings } from "./settings.js";
import type {
  ProviderHealth,
  PublicSettings,
  SettingsUpdate
} from "./types.js";

const assetsDirectory = dirname(fileURLToPath(import.meta.url));
const adminAssets: Record<string, { file: string; type: string }> = {
  "/admin": { file: "admin.html", type: "text/html; charset=utf-8" },
  "/admin/": { file: "admin.html", type: "text/html; charset=utf-8" },
  "/admin/admin.css": { file: "admin.css", type: "text/css; charset=utf-8" },
  "/admin/admin.js": { file: "admin.js", type: "text/javascript; charset=utf-8" }
};

export interface AppOptions {
  logger?: boolean;
  fetchImpl?: FetchImplementation;
  tls?: SecureContextOptions;
  errorLog?: ErrorLog;
}

function tokenMatches(supplied: string | undefined, expected: string): boolean {
  if (!expected) return true;
  if (!supplied) return false;
  const token = supplied.replace(/^Bearer\s+/i, "").trim();
  return timingSafeEqual(createHash("sha256").update(token).digest(), createHash("sha256").update(expected).digest());
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function buildApp(store: SettingsStore, options: AppOptions = {}): Promise<FastifyInstance> {
  const app: FastifyInstance = options.tls
    ? Fastify({ logger: options.logger ?? true, bodyLimit: 10 * 1024 * 1024, https: options.tls }) as unknown as FastifyInstance
    : Fastify({ logger: options.logger ?? true, bodyLimit: 10 * 1024 * 1024 });
  const fetchImpl = options.fetchImpl || fetch;
  const errorLog = options.errorLog ?? new ErrorLog();
  const health = new Map<string, ProviderHealth>();
  const proxy = new ProxyService(store, fetchImpl, {
    onAttemptFailure: (provider, status, message, details) => {
      void errorLog.append({ status, provider, message, ...details });
      if (!(status === 0 || status >= 500 || [401, 403, 408, 429].includes(status))) return;
      const current = health.get(provider);
      const consecutiveErrors = (current?.consecutiveErrors ?? 0) + 1;
      health.set(provider, {
        ...current,
        state: consecutiveErrors >= 10 ? "warning" : "offline",
        consecutiveErrors,
        message,
        checkedAt: new Date().toISOString()
      });
    },
    onAttemptSuccess: (provider) => {
      health.set(provider, {
        ...health.get(provider),
        state: "online",
        consecutiveErrors: 0,
        message: "Last upstream request succeeded.",
        checkedAt: new Date().toISOString()
      });
    }
  });

  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
  });

  function authorize(request: FastifyRequest, reply: FastifyReply): boolean {
    if (tokenMatches(request.headers.authorization, store.get().server.proxyApiKey)) return true;
    void reply.code(401).send(openAiError("Invalid or missing proxy API key.", "authentication_error", "invalid_api_key"));
    return false;
  }

  async function serveAdminAsset(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const asset = adminAssets[request.raw.url?.split("?")[0] || ""];
    if (!asset) return reply.code(404).send();
    reply.header("content-type", asset.type);
    reply.header("cache-control", "no-store");
    if (asset.file === "admin.html") {
      reply.header(
        "content-security-policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
      );
    }
    return reply.send(await readFile(resolve(assetsDirectory, asset.file)));
  }

  app.get("/", async (_request, reply) => reply.redirect("/admin"));
  app.get("/favicon.ico", async (_request, reply) => reply.code(204).send());
  for (const path of Object.keys(adminAssets)) app.get(path, serveAdminAsset);

  app.get("/health", async () => ({
    ok: true,
    uptimeSeconds: Math.floor(process.uptime()),
    configuredModels: Object.keys(store.get().models).length
  }));

  const forward = (endpoint: ProxyEndpoint) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (!authorize(request, reply)) return reply;
    return proxy.forward(endpoint, request, reply);
  };

  // /paid/v1 and /open/v1 are aliases for the same OpenAI-compatible surface as /v1.
  for (const prefix of ["/v1", "/paid/v1", "/open/v1"]) {
    app.get(prefix, async () => ({
      object: "api",
      version: "v1",
      basePath: prefix,
      endpoints: ["models", "chat/completions", "responses", "embeddings"]
    }));

    app.get(`${prefix}/models`, async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      const settings = store.get();
      const available = Object.entries(settings.models).filter(([, routes]) =>
        routes.some((route) => routeListed(settings, route))
      );
      return {
        object: "list",
        data: available.map(([id]) => ({ id, object: "model", created: 0, owned_by: "ai-proxy" }))
      };
    });

    app.get<{ Params: { model: string } }>(`${prefix}/models/:model`, async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      const settings = store.get();
      const routes = settings.models[request.params.model];
      const available = routes?.some((route) => routeListed(settings, route));
      if (!available) return reply.code(404).send(openAiError("The model does not exist or is disabled.", "invalid_request_error", "model_not_found"));
      return { id: request.params.model, object: "model", created: 0, owned_by: "ai-proxy" };
    });

    app.post(`${prefix}/chat/completions`, forward("chat/completions"));
    app.post(`${prefix}/responses`, forward("responses"));
    app.post(`${prefix}/embeddings`, forward("embeddings"));
  }

  app.get("/admin/session", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return { ok: true };
  });

  app.get("/admin/settings", async (request, reply): Promise<PublicSettings | FastifyReply> => {
    if (!authorize(request, reply)) return reply;
    return store.getPublic();
  });

  app.put("/admin/settings", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!record(request.body)) throw new SettingsValidationError("A JSON settings object is required.");
    return store.update(request.body as SettingsUpdate);
  });

  app.get("/admin/status", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return Object.fromEntries(
      Object.keys(store.get().providers).map((name) => [name, health.get(name) || { state: "unknown" }])
    );
  });

  app.get<{ Querystring: { limit?: string } }>("/admin/errors", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const limit = Number(request.query.limit ?? 200);
    return { object: "list", data: await errorLog.read(Number.isFinite(limit) ? limit : 200) };
  });

  app.delete("/admin/errors", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    await errorLog.clear();
    return { ok: true };
  });

  app.post<{ Params: { provider: string } }>("/admin/providers/:provider/test", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const name = request.params.provider;
    const settings = store.get();
    const current = settings.providers[name];
    if (!current) return reply.code(404).send({ ok: false, message: "Unknown provider." });

    if (request.body !== undefined && !record(request.body)) throw new SettingsValidationError("A JSON provider test object is required.");
    const draft = record(request.body) && request.body.provider !== undefined ? request.body.provider : {};
    const candidate = validateSettings({
      ...settings,
      providers: { ...settings.providers, [name]: applyProviderUpdate(current, draft, name) }
    }).providers[name];

    const startedAt = Date.now();
    const timeoutMs = Math.min(settings.server.timeoutMs, 15_000);
    const secrets = [settings.server.proxyApiKey, ...[...Object.values(settings.providers), candidate].flatMap((provider) => [provider.apiKey, ...(provider.apiKeys || [])])];
    let result: { ok: boolean; message: string; models: string[]; status?: number; latencyMs: number } = {
      ok: false, message: "Connection failed.", models: [], latencyMs: 0
    };
    const cloudflare = name === "cloudflare";
    if (cloudflare && !candidate.accountId?.trim()) throw new SettingsValidationError("Cloudflare requires an account ID.");
    for (const apiKey of providerKeyPool(candidate)) {
      try {
        const discoveryUrl = cloudflare
          ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(candidate.accountId!.trim())}/ai/models/search?per_page=1000`
          : `${providerBaseUrl(name, candidate)}/models`;
        const response = await fetchImpl(discoveryUrl, {
          headers: providerHeaders({ ...candidate, apiKey }),
          signal: AbortSignal.timeout(timeoutMs)
        });
        const body = await response.text();
        const latencyMs = Date.now() - startedAt;
        if (!response.ok) {
          result = {
            ok: false,
            status: response.status,
            message: maskSecrets(upstreamErrorMessage(body, `Provider returned HTTP ${response.status}.`), secrets),
            models: [], latencyMs
          };
          continue;
        }
        const parsed = JSON.parse(body) as { data?: unknown[]; result?: unknown[] };
        const entries = cloudflare ? parsed?.result : parsed?.data;
        const discovered = Array.isArray(entries)
          ? entries.flatMap((model) => {
            if (!record(model)) return [];
            // Workers AI route IDs are @cf/... names; its UUID is an internal model ID.
            return cloudflare
              ? typeof model.name === "string" ? [model.name] : typeof model.id === "string" ? [model.id] : []
              : typeof model.id === "string" ? [model.id] : typeof model.name === "string" ? [model.name] : [];
          }).filter(Boolean)
          : [];
        // A locked provider must never advertise models it cannot route to.
        const models = candidate.fixedModel ? [candidate.fixedModel] : [...new Set(discovered)];
        result = { ok: true, status: response.status, message: `Connected successfully${models.length ? ` · ${models.length} models found` : ""}.`, models, latencyMs };
        break;
      } catch (error) {
        result = {
          ok: false,
          message: maskSecrets(error instanceof Error && error.name === "TimeoutError" ? `Connection timed out after ${timeoutMs / 1000} seconds.` : error instanceof Error ? error.message : "Connection failed.", secrets),
          models: [], latencyMs: Date.now() - startedAt
        };
      }
    }
    health.set(name, {
      state: result.ok ? "online" : "offline",
      latencyMs: result.latencyMs,
      checkedAt: new Date().toISOString(),
      message: result.message,
      consecutiveErrors: result.ok ? 0 : health.get(name)?.consecutiveErrors ?? 0
    });
    return result;
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof SettingsValidationError) {
      return reply.code(error.statusCode).send({ error: { message: error.message, type: "validation_error" } });
    }
    const rawStatusCode = (error as { statusCode?: unknown }).statusCode;
    const statusCode = typeof rawStatusCode === "number" && rawStatusCode >= 400 && rawStatusCode < 500 ? rawStatusCode : 500;
    const clientMessage = error instanceof Error ? error.message : "Invalid request.";
    if (statusCode === 500) {
      request.log.error(error);
      void errorLog.append({ status: statusCode, path: request.url, requestId: request.id, message: clientMessage });
    }
    return reply.code(statusCode).send({
      error: {
        message: statusCode === 500 ? "Internal proxy error." : clientMessage,
        type: statusCode === 500 ? "api_error" : "invalid_request_error"
      }
    });
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.raw.url?.startsWith("/v1/") || request.raw.url?.startsWith("/paid/v1/") || request.raw.url?.startsWith("/open/v1/")) {
      return reply.code(404).send(openAiError("Unknown OpenAI-compatible endpoint.", "invalid_request_error", "not_found"));
    }
    return reply.code(404).send({ error: { message: "Not found.", type: "not_found" } });
  });

  app.addHook("onClose", async () => proxy.close());
  return app;
}
