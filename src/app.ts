import { createHash, timingSafeEqual } from "node:crypto";
import type { SecureContextOptions } from "node:tls";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { Agent, fetch as undiciFetch } from "undici";
import { listAudit, resetAudit } from "./audit.js";
import { BackgroundJob, type BackgroundJobStatus } from "./background-job.js";
import { ErrorLog } from "./error-log.js";
import { createCurlFetch } from "./curl.js";
import { PluginRegistry } from "./plugins.js";
import { enabledKeyEntries, maskSecrets, providerBaseUrl, providerHeaders, providerKeyPool, routeListed, upstreamErrorMessage, validateProxyAddress } from "./providers.js";
import { openAiError, ProxyService, type FetchImplementation, type ProxyEndpoint } from "./proxy.js";
import { KeyLeaseManager } from "./key-pool.js";
import { KeyUsageTracker } from "./key-usage.js";
import { getStats, resetStats } from "./stats.js";
import { clearConversations, conversationsFilePath, getConversation, listConversations, setRotationHooks } from "./conversations.js";
import { describeExportError, ExportConfigurationError, exportErrorStatus, HuggingFaceExporter, type RollOutcome } from "./hf-export.js";
import { HubError } from "./hfnode.js";
import { conversationCount } from "./conversations.js";
import { applyProviderUpdate, SettingsStore, SettingsValidationError, validateSettings } from "./settings.js";
import { RateLimiter } from "./rate-limit.js";
import { checkProxies, healthyKeyCount, importProxyLists, importSocksLists, loadPoolState, mintFromProxies, refreshKeyStatus, savePoolState, withPoolLock, type PoolState } from "./proxy-pool.js";
import type {
  ProviderHealth,
  PublicSettings,
  SettingsUpdate,
  UsageSnapshot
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
  plugins?: PluginRegistry;
  /** Shared usage tracker, mainly for tests. */
  keyUsage?: KeyUsageTracker;
  /** Called after POST /admin/restart has sent its reply. */
  onRestart?: () => Promise<void> | void;
  /** Override the export snapshot folder, mainly for tests. */
  exportRoot?: () => string;
  /** Override the export free-space probe, mainly for tests. */
  exportFreeBytes?: (directory: string) => Promise<number>;
  /** Disable the periodic auto-mint timer, mainly for tests. */
  autoMint?: boolean;
  /** Disable the continuous background proxy checker, mainly for tests. */
  proxyChecker?: boolean;
  /** Override background proxy-checker timings, mainly for tests. */
  proxyCheckerIntervalMs?: number;
  proxyCheckerAliveTtlMs?: number;
  proxyCheckerDeadTtlMs?: number;
  proxyCheckerConcurrency?: number;
  /** Override the numbered batch folder for Hugging Face roll-ups, mainly for tests. */
  rollRoot?: () => string;
  /** Disable automatic batch roll-ups to Hugging Face, mainly for tests. */
  autoRoll?: boolean;
  /** Override the maximum wait for a free concurrent key slot, mainly for tests. */
  capacityWaitMs?: number;
}

export interface DisabledKeySummary {
  /** Ordinal positions (0-based) in the provider's saved pool. Never the key itself. */
  indexes: number[];
  count: number;
  auto: number;
  manual: number;
  latestAt?: string;
  latestReason?: string;
}

export interface ProviderHealthReport extends ProviderHealth {
  name: string;
  enabled: boolean;
  keys: { saved: number; enabled: number; disabled: number; cooling: number };
  disabledKeys: DisabledKeySummary;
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
  // Behind a reverse proxy the socket address is the proxy, not the client, so
  // trust X-Forwarded-For only when the operator turned it on, and only from
  // private/loopback peers: a direct public client must not be able to forge it.
  const trustProxy = store.get().server.trustProxy === true ? "loopback,linklocal,uniquelocal" : false;
  const app: FastifyInstance = options.tls
    ? Fastify({ logger: options.logger ?? true, bodyLimit: 10 * 1024 * 1024, https: options.tls, trustProxy }) as unknown as FastifyInstance
    : Fastify({ logger: options.logger ?? true, bodyLimit: 10 * 1024 * 1024, trustProxy });
  // Streaming responses should leave the socket immediately, not wait on Nagle.
  app.addHook("onRequest", async (request) => {
    try {
      const socket = request.raw.socket;
      if (socket && typeof socket.setNoDelay === "function") socket.setNoDelay(true);
    } catch {
      // Test sockets and unusual transports may not expose a real TCP socket.
    }
  });
  // Upstream keep-alive: undici's default drops idle sockets after 4 s, so an
  // agent that pauses between turns pays a fresh TLS handshake on every step.
  // A longer keep-alive keeps the provider connection warm across those pauses.
  let upstreamAgent: Agent | undefined;
  let fetchImpl: FetchImplementation;
  if (options.fetchImpl) {
    fetchImpl = options.fetchImpl;
  } else {
    const keepAliveMs = (() => {
      const configured = Number(process.env.AI_PROXY_UPSTREAM_KEEPALIVE_MS);
      return Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : 60_000;
    })();
    upstreamAgent = new Agent({
      keepAliveTimeout: keepAliveMs,
      keepAliveMaxTimeout: keepAliveMs * 4,
      connections: 32,
      pipelining: 1
    });
    const agent = upstreamAgent;
    fetchImpl = ((url: string, init?: RequestInit) =>
      (undiciFetch as unknown as (input: string, options?: RequestInit & { dispatcher?: Agent }) => Promise<Response>)(url, { ...init, dispatcher: agent })) as FetchImplementation;
  }
  const errorLog = options.errorLog ?? new ErrorLog();
  const huggingFaceExporter = new HuggingFaceExporter({
    getSettings: () => store.get(),
    fetchImpl,
    conversationsFile: conversationsFilePath,
    onError: (message, error) => {
      const status = error instanceof HubError ? error.status : 0;
      void errorLog.append({ status, provider: "huggingface", path: "/admin/export/huggingface", requestId: "background", message });
      app.log.warn({ message, ...(error instanceof HubError ? { stage: error.stage, code: error.code, upstreamStatus: error.status } : {}) }, "Hugging Face upload failed");
    },
    ...(options.exportRoot ? { exportRoot: options.exportRoot } : {}),
    ...(options.exportFreeBytes ? { freeBytes: options.exportFreeBytes } : {}),
    ...(options.rollRoot ? { rollRoot: options.rollRoot } : {})
  });
  const plugins = options.plugins ?? new PluginRegistry();
  const health = new Map<string, ProviderHealth>();
  /** Per-provider map of keyIndex → consecutive failures on that key. */
  const keyFailures = new Map<string, Map<number, number>>();
  const leases = new KeyLeaseManager();
  const usage = options.keyUsage ?? new KeyUsageTracker();
  await usage.load();
  const publicWithUsage = (settingsPublic: PublicSettings): PublicSettings => {
    const settings = store.get();
    const providers: UsageSnapshot["providers"] = {};
    const cacheProviders: NonNullable<UsageSnapshot["cache"]>["providers"] = {};
    for (const [name, provider] of Object.entries(settings.providers)) {
      const keys = providerKeyPool(provider);
      const states = (settingsPublic.providers[name]?.keyStates || []).map((state, index) => {
        const key = keys[index] ?? "";
        return { ...state, usage: usage.keyUsage(name, key), cache: usage.keyCacheUsage(name, key) };
      });
      providers[name] = states.reduce(
        (total, state) => ({
          rpm: total.rpm + (state.usage?.rpm || 0),
          rpd: total.rpd + (state.usage?.rpd || 0),
          tpd: total.tpd + (state.usage?.tpd || 0)
        }),
        { rpm: 0, rpd: 0, tpd: 0 }
      );
      cacheProviders[name] = states.reduce(
        (total, state) => ({
          cacheRead: total.cacheRead + (state.cache?.cacheRead || 0),
          cacheWrite: total.cacheWrite + (state.cache?.cacheWrite || 0)
        }),
        { cacheRead: 0, cacheWrite: 0 }
      );
      if (settingsPublic.providers[name]) settingsPublic.providers[name] = { ...settingsPublic.providers[name], keyStates: states };
    }
    const models: UsageSnapshot["models"] = {};
    const cacheModels: NonNullable<UsageSnapshot["cache"]>["models"] = {};
    for (const model of Object.keys(settings.models)) {
      models[model] = usage.modelUsage(model);
      cacheModels[model] = usage.modelCacheUsage(model);
    }
    return { ...settingsPublic, usage: { providers, models, cache: { providers: cacheProviders, models: cacheModels } } };
  };
  const proxy = new ProxyService(store, fetchImpl, {
    onAttemptFailure: (provider, status, message, details) => {
      void errorLog.append({ status, provider, message, ...details });
      if (!(status === 0 || status >= 500 || [401, 403, 408, 429].includes(status))) return;
      const current = health.get(provider);
      const consecutiveErrors = (current?.consecutiveErrors ?? 0) + 1;
      // Track the failing key separately from the provider so one exhausted key
      // in a large pool is a warning, not a dead provider.
      let perKey = keyFailures.get(provider);
      if (!perKey) {
        perKey = new Map();
        keyFailures.set(provider, perKey);
      }
      if (details.keyIndex !== undefined) perKey.set(details.keyIndex, (perKey.get(details.keyIndex) ?? 0) + 1);
      health.set(provider, {
        ...current,
        state: consecutiveErrors >= 10 ? "warning" : "offline",
        consecutiveErrors,
        message,
        checkedAt: new Date().toISOString(),
        failingKeys: perKey.size
      });
    },
    onAttemptSuccess: (provider, details) => {
      const current = health.get(provider);
      const keys = current?.poolSize ?? enabledKeyCount(provider);
      const perKey = keyFailures.get(provider);
      if (details?.keyIndex !== undefined) perKey?.delete(details.keyIndex);
      if (perKey && perKey.size >= Math.max(1, keys)) {
        // Every enabled key just failed; the next success starts a clean slate.
        perKey.clear();
      }
      const failingKeys = perKey?.size ?? 0;
      const state = failingKeys === 0 ? "online" : failingKeys >= Math.max(1, keys) ? "offline" : "warning";
      health.set(provider, {
        ...current,
        state,
        consecutiveErrors: failingKeys === 0 ? 0 : current?.consecutiveErrors,
        message: failingKeys === 0 ? "Last upstream request succeeded." : `${failingKeys} of ${Math.max(1, keys)} keys are failing.`,
        checkedAt: new Date().toISOString(),
        failingKeys,
        poolSize: keys
      });
    }
  }, plugins, leases, usage, options.capacityWaitMs);

  function enabledKeyCount(provider: string): number {
    const settings = store.get();
    const config = settings.providers[provider];
    if (!config) return 0;
    const disabled = new Set((config.disabledKeys || []).map((entry) => entry.key));
    const keys = config.apiKeys?.length ? config.apiKeys : config.apiKey ? [config.apiKey] : [];
    return keys.filter((key) => !disabled.has(key)).length;
  }

  /** Count disabled keys and their sources for one provider without exposing key values. */
  function disabledKeySummary(providerName: string): DisabledKeySummary {
    const settings = store.get();
    const config = settings.providers[providerName];
    const summary: DisabledKeySummary = { indexes: [], count: 0, auto: 0, manual: 0 };
    if (!config) return summary;
    const keys = config.apiKeys?.length ? config.apiKeys : config.apiKey ? [config.apiKey] : [];
    for (const entry of config.disabledKeys || []) {
      const index = keys.indexOf(entry.key);
      if (index === -1) continue;
      summary.indexes.push(index);
      summary.count += 1;
      if (entry.source === "auto") summary.auto += 1;
      else summary.manual += 1;
      if (!summary.latestAt || entry.disabledAt > summary.latestAt) {
        summary.latestAt = entry.disabledAt;
        summary.latestReason = entry.reason;
      }
    }
    return summary;
  }

  /** Per-provider health report: state plus key pool counts and disabled-key counts. */
  function healthReport(): ProviderHealthReport[] {
    const settings = store.get();
    return Object.entries(settings.providers).map(([name, provider]) => {
      const keys = providerKeyPool(provider);
      const disabled = disabledKeySummary(name);
      const enabledKeys = enabledKeyEntries(provider);
      const cooled = leases.cooledCount(name, enabledKeys);
      const stored = health.get(name);
      const failing = keyFailures.get(name)?.size ?? 0;
      const total = enabledKeys.length;
      let state = stored?.state ?? "unknown";
      // A single failing key in a working pool is a warning, not an offline provider.
      if (total > 0 && failing > 0) state = failing >= total ? (stored?.consecutiveErrors && stored.consecutiveErrors >= 10 ? "warning" : "offline") : "warning";
      return {
        name,
        enabled: provider.enabled,
        ...(stored || {}),
        state,
        keys: { saved: keys.length, enabled: total, disabled: disabled.count, cooling: cooled },
        disabledKeys: disabled
      };
    });
  }

  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
  });

  // CORS for the API routes (optional, server.corsOrigins). The dashboard is
  // same-origin and does not need it; this is for browser clients on other hosts.
  const isApiPath = (path: string): boolean =>
    path === "/v1" || path.startsWith("/v1/") || path.startsWith("/paid/v1/") || path.startsWith("/open/v1/");
  const corsOriginFor = (request: FastifyRequest): string | undefined => {
    const allowed = store.get().server.corsOrigins;
    if (!allowed?.length) return undefined;
    const origin = request.headers.origin;
    if (!origin) return undefined;
    if (allowed.includes("*")) return "*";
    return allowed.includes(origin) ? origin : undefined;
  };
  app.addHook("onRequest", async (request, reply) => {
    const path = request.raw.url?.split("?")[0] || "";
    if (!isApiPath(path)) return;
    const allow = corsOriginFor(request);
    if (!allow) return;
    reply.header("access-control-allow-origin", allow);
    if (allow !== "*") reply.header("vary", "Origin");
    if (request.method === "OPTIONS") {
      reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
      reply.header("access-control-allow-headers", "authorization, content-type, x-api-key, anthropic-version, x-stainless-lang");
      reply.header("access-control-max-age", "600");
      return reply.code(204).send();
    }
  });

  // Admin writes must come from the dashboard origin. Requests without browser
  // headers (curl, scripts) still need the bearer key, so they are not blocked.
  app.addHook("onRequest", async (request, reply) => {
    const path = request.raw.url?.split("?")[0] || "";
    if (!(path === "/admin" || path.startsWith("/admin/"))) return;
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    if (request.headers["sec-fetch-site"] === "cross-site") {
      return reply.code(403).send({ error: { message: "Cross-site admin request blocked.", type: "invalid_request_error" } });
    }
    const origin = request.headers.origin;
    if (!origin) return;
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      // Opaque origins such as "null" cannot be trusted for a state change.
    }
    if (!originHost || originHost !== request.headers.host) {
      return reply.code(403).send({ error: { message: "Cross-site admin request blocked.", type: "invalid_request_error" } });
    }
  });

  function authorize(request: FastifyRequest, reply: FastifyReply, options: { anthropic?: boolean } = {}): boolean {
    const expected = store.get().server.proxyApiKey;
    // Anthropic clients send x-api-key instead of Authorization: Bearer.
    const apiKeyHeader = request.headers["x-api-key"];
    const supplied = typeof apiKeyHeader === "string" && apiKeyHeader ? apiKeyHeader : request.headers.authorization;
    if (tokenMatches(supplied, expected)) return true;
    if (options.anthropic) {
      void reply.code(401).send({ type: "error", error: { type: "authentication_error", message: "Invalid or missing proxy API key." } });
      return false;
    }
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

  app.get("/health", async () => {
    const settings = store.get();
    const publicSettings = store.getPublic();
    const names = Object.keys(settings.providers);
    const reports = healthReport();
    const states = reports.map((report) => report.state);
    const keyStates = Object.values(publicSettings.providers).flatMap((provider) => provider.keyStates);
    const stats = getStats();
    const disabledProviders = reports
      .filter((report) => report.disabledKeys.count > 0)
      .map((report) => ({
        provider: report.name,
        indexes: report.disabledKeys.indexes,
        count: report.disabledKeys.count,
        auto: report.disabledKeys.auto,
        manual: report.disabledKeys.manual,
        ...(report.disabledKeys.latestReason ? { latestReason: report.disabledKeys.latestReason } : {}),
        ...(report.disabledKeys.latestAt ? { latestAt: report.disabledKeys.latestAt } : {})
      }));
    return {
      ok: true,
      uptimeSeconds: Math.floor(process.uptime()),
      configuredModels: Object.keys(settings.models).length,
      providers: {
        total: names.length,
        enabled: Object.values(settings.providers).filter((provider) => provider.enabled).length,
        online: states.filter((state) => state === "online").length,
        warning: states.filter((state) => state === "warning").length,
        offline: states.filter((state) => state === "offline").length,
        unknown: states.filter((state) => state === "unknown").length
      },
      keys: {
        saved: keyStates.length,
        disabled: keyStates.filter((state) => state.disabled).length
      },
      disabledKeys: {
        cooling: reports.reduce((total, report) => total + report.keys.cooling, 0),
        byProvider: Object.fromEntries(disabledProviders.map((entry) => [entry.provider, entry.count])),
        reasons: disabledProviders.map(({ provider, count, auto, manual, latestReason }) => ({
          provider, count, auto, manual, ...(latestReason ? { latestReason } : {})
        }))
      },
      cache: {
        readTokens: stats.cacheReadTokens,
        writeTokens: stats.cacheWriteTokens
      },
      requests: {
        total: stats.requests,
        upstreamAttempts: stats.upstreamAttempts,
        streams: stats.streams
      }
    };
  });

  const limiter = new RateLimiter();
  const limiterPrune = setInterval(() => limiter.prune(), 5 * 60_000);
  limiterPrune.unref?.();
  app.addHook("onClose", async () => { clearInterval(limiterPrune); });
  const forward = (endpoint: ProxyEndpoint, options: { anthropicInbound?: boolean } = {}) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (!authorize(request, reply, { anthropic: options.anthropicInbound === true })) return reply;
    const limitRpm = store.get().server.rateLimitRpm;
    if (limitRpm) {
      const client = request.ip || "unknown";
      if (!limiter.allow(client, limitRpm)) {
        reply.header("retry-after", String(limiter.retryAfterSeconds(client)));
        reply.header("x-ratelimit-limit", String(limitRpm));
        return reply.code(429).send(openAiError(
          `Rate limit reached: ${limitRpm} requests per minute from this address.`,
          "rate_limit_error",
          "client_rate_limited"
        ));
      }
    }
    return proxy.forward(endpoint, request, reply, options);
  };

  // /paid/v1 and /open/v1 are aliases for the same OpenAI-compatible surface as /v1.
  for (const prefix of ["/v1", "/paid/v1", "/open/v1"]) {
    app.get(prefix, async () => ({
      object: "api",
      version: "v1",
      basePath: prefix,
      endpoints: ["models", "chat/completions", "responses", "embeddings", "messages"]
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
    // Anthropic Messages clients point ANTHROPIC_BASE_URL here.
    app.post(`${prefix}/messages`, forward("chat/completions", { anthropicInbound: true }));
  }

  app.get("/admin/session", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return { ok: true };
  });

  app.get("/admin/settings", async (request, reply): Promise<PublicSettings | FastifyReply> => {
    if (!authorize(request, reply)) return reply;
    return publicWithUsage(store.getPublic());
  });

  // A portable copy of the configuration with every key and token removed.
  app.get("/admin/settings/export", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const exportedAt = new Date().toISOString();
    reply.header("cache-control", "no-store");
    reply.header("content-disposition", `attachment; filename="relay-settings-${exportedAt.slice(0, 10)}.json"`);
    return { format: "relay-settings", version: 1, exportedAt, settings: store.getPublic() };
  });

  app.put("/admin/settings", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!record(request.body)) throw new SettingsValidationError("A JSON settings object is required.");
    if (request.body.huggingFace !== undefined) {
      throw new SettingsValidationError("Hugging Face export is saved through PUT /admin/export/huggingface, not /admin/settings.");
    }
    return publicWithUsage(await store.update(request.body as SettingsUpdate));
  });

  app.get("/admin/usage", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const publicSettings = publicWithUsage(store.getPublic());
    return publicSettings.usage;
  });

  app.get("/admin/status", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return Object.fromEntries(healthReport().map((report) => [report.name, report]));
  });

  // Live requests in flight. Read-only, never contains prompts, replies or full keys.
  app.get("/admin/active", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return proxy.active.snapshot();
  });

  app.get("/admin/audit", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const query = request.query as { limit?: string; outcome?: string; provider?: string; model?: string };
    const limit = Number(query.limit ?? 100);
    return {
      object: "list",
      data: listAudit({
        limit: Number.isFinite(limit) ? limit : 100,
        ...(query.outcome ? { outcome: query.outcome } : {}),
        ...(query.provider ? { provider: query.provider } : {}),
        ...(query.model ? { model: query.model } : {})
      })
    };
  });

  app.post("/admin/audit/reset", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    resetAudit();
    return { ok: true };
  });

  /** Current settings revision, so the dashboard can resync after background changes. */
  app.get("/admin/revision", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return { revision: store.revision };
  });

  app.get("/admin/stats", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const settings = store.get();
    const cooledKeys: Record<string, number> = {};
    for (const [name, provider] of Object.entries(settings.providers)) {
      const keys = provider.apiKeys?.length ? provider.apiKeys : provider.apiKey ? [provider.apiKey] : [];
      cooledKeys[name] = leases.cooledCount(name, keys.map((key, index) => ({ key, index })));
    }
    return { ...getStats(), cooledKeys };
  });

  app.post("/admin/stats/reset", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    resetStats();
    return { ok: true };
  });

  app.post("/admin/restart", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!options.onRestart) {
      return reply.code(503).send({ error: { message: "Restart is not available in this process." } });
    }
    const restart = options.onRestart;
    reply.raw.once("finish", () => {
      setImmediate(() => {
        void Promise.resolve(restart()).catch((error) => {
          app.log.error({ message: error instanceof Error ? error.message : String(error) }, "Restart failed");
        });
      });
    });
    return reply.code(202).send({ ok: true, restarting: true });
  });

  app.get<{ Querystring: { limit?: string; offset?: string } }>("/admin/conversations", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const requestedLimit = Number(request.query.limit ?? 50);
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.floor(requestedLimit), 1), 200) : 50;
    const requestedOffset = Number(request.query.offset ?? 0);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
    const { total, conversations } = await listConversations(limit, offset);
    return {
      file: conversationsFilePath(),
      total,
      count: conversations.length,
      limit,
      offset,
      hasMore: offset + conversations.length < total,
      conversations
    };
  });

  app.get<{ Params: { id: string } }>("/admin/conversations/:id", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const conversation = await getConversation(request.params.id);
    if (!conversation) return reply.code(404).send({ error: { message: "Conversation not found." } });
    return conversation;
  });

  app.delete("/admin/conversations", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    await clearConversations();
    return { ok: true };
  });

  let rollTimer: ReturnType<typeof setTimeout> | undefined;
  let rollCooldownUntil = 0;
  let rollFailures = 0;
  const rollNow = async (): Promise<void> => {
    if (huggingFaceExporter.rolling) return;
    if (Date.now() < rollCooldownUntil) return;
    try {
      const outcome = await huggingFaceExporter.maybeRoll();
      if (outcome.rolled) {
        rollFailures = 0;
        rollCooldownUntil = 0;
        // Another full batch may be waiting; schedule a follow-up check.
        if ((await conversationCount()) >= (await huggingFaceExporter.getRollStatus()).batch) scheduleRoll();
      }
    } catch (error) {
      rollFailures += 1;
      // Back off on repeated failures instead of retrying on every proxy response.
      rollCooldownUntil = Date.now() + Math.min(60_000 * 2 ** (rollFailures - 1), 15 * 60_000);
      const status = exportErrorStatus(error);
      const message = describeExportError(error);
      app.log.warn({ message, status: status.statusCode, ...(error instanceof HubError ? { stage: error.stage, code: error.code, upstreamStatus: error.status } : {}) }, "Hugging Face batch roll-up failed; conversations were put back");
      void errorLog.append({ status: status.statusCode, provider: "huggingface", path: "/admin/export/huggingface/roll", requestId: "auto-roll", message });
    }
  };
  // After each recorded conversation, check whether a batch is due. Coalesced
  // and delayed slightly so bursts of traffic trigger one check, not one per chat.
  const scheduleRoll = (): void => {
    if (options.autoRoll === false || rollTimer) return;
    rollTimer = setTimeout(() => {
      rollTimer = undefined;
      void rollNow();
    }, 200);
    rollTimer.unref?.();
  };
  const rollInterval = setInterval(() => { void rollNow(); }, 5 * 60_000);
  rollInterval.unref?.();
  app.addHook("onClose", async () => {
    if (rollTimer) clearTimeout(rollTimer);
    clearInterval(rollInterval);
    // Let an in-flight archive upload finish (or fail and restore) before shutting down.
    await huggingFaceExporter.waitForRoll();
  });
  // Before a size rotation would drop unarchived chats, archive what is saved.
  const rotationHook = async (): Promise<boolean> => {
    if (options.autoRoll === false) return true;
    if (Date.now() < rollCooldownUntil) return false;
    const config = store.get().huggingFace;
    if (!config?.repoId) return true;
    try {
      // Archive the remaining conversations (even fewer than a full batch) so the
      // rotation cannot move them to .1 only for the next rotation to drop them.
      const remaining = await conversationCount();
      if (remaining === 0) return true;
      const outcome = await huggingFaceExporter.maybeRoll(undefined, undefined, remaining);
      return outcome.rolled;
    } catch (error) {
      rollFailures += 1;
      rollCooldownUntil = Date.now() + Math.min(60_000 * 2 ** (rollFailures - 1), 15 * 60_000);
      app.log.warn({ message: describeExportError(error) }, "Hugging Face archive before log rotation failed; postponing rotation");
      return false;
    }
  };
  setRotationHooks({ beforeRotate: rotationHook });
  app.addHook("onClose", async () => { setRotationHooks(undefined); });
  app.addHook("onResponse", async (request, reply) => {
    const path = request.url.split("?")[0];
    if (request.method === "POST" && (path.endsWith("/chat/completions") || path.endsWith("/responses"))) {
      // Only proxy traffic writes conversations; count it as a hint to check the batch size.
      if (reply.statusCode < 400) scheduleRoll();
    }
  });

  app.get("/admin/export/huggingface", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return { ...(await huggingFaceExporter.getConfig()), roll: await huggingFaceExporter.getRollStatus(), revision: store.revision };
  });

  app.put("/admin/export/huggingface", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const saved = await store.updateHuggingFace(request.body);
    huggingFaceExporter.resetStatusForTarget(saved.repoId, saved.path);
    return { ...(await huggingFaceExporter.getConfig()), roll: await huggingFaceExporter.getRollStatus(), revision: store.revision };
  });

  app.post("/admin/export/huggingface", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const status = await huggingFaceExporter.start();
    return reply.code(202).send({ ok: true, ...status });
  });

  app.post("/admin/export/huggingface/roll", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (huggingFaceExporter.rolling) {
      return reply.code(409).send({ error: { message: "A batch roll-up is already running. Wait for it to finish." } });
    }
    let outcome: RollOutcome;
    try {
      // Manual rolls reset the automatic failure backoff.
      rollCooldownUntil = 0;
      outcome = await huggingFaceExporter.maybeRoll();
    } catch (error) {
      const mapped = exportErrorStatus(error);
      const message = describeExportError(error) || "Batch roll-up failed.";
      app.log.warn({ message, status: mapped.statusCode, ...(error instanceof HubError ? { stage: error.stage, code: error.code, upstreamStatus: error.status } : {}) }, "Hugging Face manual batch roll-up failed");
      void errorLog.append({ status: mapped.statusCode, provider: "huggingface", path: "/admin/export/huggingface/roll", requestId: request.id, message });
      return reply.code(mapped.statusCode).send({ error: { message, type: mapped.type } });
    }
    if (outcome.reason === "busy") {
      return reply.code(409).send({ error: { message: outcome.message, type: "conflict" } });
    }
    const roll = await huggingFaceExporter.getRollStatus();
    if (outcome.reason === "disabled") {
      return reply.code(400).send({ error: { message: outcome.message, type: "validation_error" } });
    }
    if (outcome.reason === "retry") {
      return reply.code(409).send({ ok: false, error: { message: outcome.message, type: "conflict" }, roll });
    }
    if (!outcome.rolled) {
      return { ok: true, archived: 0, message: outcome.message, roll };
    }
    return { ok: true, archived: 1, name: outcome.name, message: outcome.message, roll };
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

  // ---- proxy pool + key minting (Hanzo free accounts) --------------------------------
  const MINT_PROVIDER = "hanzo";
  const mintTarget = Number(process.env.AI_PROXY_MINT_TARGET) || 12;
  const mintKeys = (settings: ReturnType<SettingsStore["get"]>): string[] => {
    const provider = settings.providers[MINT_PROVIDER];
    if (!provider) return [];
    // Disabled keys are not usable and must not count as healthy stock.
    const disabled = new Set((provider.disabledKeys || []).map((entry) => entry.key));
    return (provider.apiKeys?.length ? provider.apiKeys : provider.apiKey ? [provider.apiKey] : [])
      .filter((key) => !disabled.has(key));
  };
  const proxyClean = (raw: unknown, field = "add"): string[] => {
    if (!Array.isArray(raw)) throw new SettingsValidationError(`${field} must be an array of proxy addresses.`);
    return raw.map((value, index) => {
      try {
        return validateProxyAddress(value, `${field}[${index}]`);
      } catch (error) {
        throw new SettingsValidationError(error instanceof Error ? error.message : `${field}[${index}] is invalid.`);
      }
    });
  };
  // Slow pool work returns immediately and reports through these status objects.
  interface ProxyCheckResult { proxies: string[]; state: PoolState; alive: number; dead: number }
  interface ProxyImportResult { source: string; added: number; total: number; proxies: string[] }
  interface MintResult { minted: Array<{ key: string; proxy: string }>; capped: Array<{ proxy: string; retryAfter?: number }>; errors: Array<{ proxy: string; message: string }>; keysTotal: number }
  const proxyJobs = {
    check: new BackgroundJob<ProxyCheckResult>("proxy check"),
    import: new BackgroundJob<ProxyImportResult>("proxy import"),
    mint: new BackgroundJob<MintResult>("key mint")
  };
  const proxyJobStatus = (): Record<string, BackgroundJobStatus> => ({
    check: proxyJobs.check.getStatus(),
    import: proxyJobs.import.getStatus(),
    mint: proxyJobs.mint.getStatus()
  });
  interface AutoMintState {
    enabled: boolean;
    providerConfigured: boolean;
    providerEnabled: boolean;
    running: boolean;
    lastStartedAt?: string;
    lastFinishedAt?: string;
    lastOutcome?: "idle" | "skipped" | "minted" | "error";
    lastMessage?: string;
    lastMinted: number;
    lastCapped: number;
    lastHealthy?: number;
    lastReadyProxies?: number;
    lastHealthyKeys?: number;
  }
  const autoMintState: AutoMintState = {
    enabled: true,
    providerConfigured: false,
    providerEnabled: false,
    running: false,
    lastOutcome: "idle",
    lastMinted: 0,
    lastCapped: 0
  };

  app.get("/admin/proxies", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const settings = store.get();
    const state = await loadPoolState();
    const keys = mintKeys(settings);
    const provider = settings.providers[MINT_PROVIDER];
    return {
      proxies: settings.proxies || [],
      state,
      keys: { total: keys.length, healthy: healthyKeyCount(keys, state), target: mintTarget },
      jobs: proxyJobStatus(),
      checker: {
        enabled: proxyCheckerEnabled,
        running: proxyCheckerRunning,
        intervalMs: proxyCheckerIntervalMs,
        ttlAliveMs: proxyCheckerAliveTtlMs,
        ttlDeadMs: proxyCheckerDeadTtlMs,
        concurrency: proxyCheckerConcurrency,
        lastTickAt: proxyCheckerState.lastTickAt,
        lastFinishedAt: proxyCheckerState.lastFinishedAt,
        lastChecked: proxyCheckerState.lastChecked ?? 0,
        lastAlive: proxyCheckerState.lastAlive ?? 0,
        lastDead: proxyCheckerState.lastDead ?? 0,
        lastMessage: proxyCheckerState.lastMessage,
        due: proxyCheckerState.due ?? 0
      },
      autoMint: {
        ...autoMintState,
        enabled: autoMintState.enabled && process.env.AI_PROXY_AUTOMINT !== "0" && Boolean(options.autoMint !== false),
        providerConfigured: Boolean(provider),
        providerEnabled: Boolean(provider?.enabled),
        providerAutoMint: provider?.autoMint !== false,
        lastHealthyKeys: keys.length ? healthyKeyCount(keys, state) : undefined
      }
    };
  });

  app.post("/admin/proxies", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!record(request.body)) throw new SettingsValidationError("A JSON proxy request is required.");
    const body = request.body;
    let next = [...(store.get().proxies || [])];
    if (body.clear === true) next = [];
    if (body.add !== undefined) {
      for (const proxy of proxyClean(body.add, "add")) if (!next.includes(proxy)) next.push(proxy);
    }
    if (body.remove !== undefined) {
      const drop = new Set(proxyClean(body.remove, "remove"));
      next = next.filter((proxy) => !drop.has(proxy));
    }
    await store.update({ proxies: next });
    return { proxies: next };
  });

  app.get("/admin/proxies/jobs", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return proxyJobStatus();
  });

  app.post("/admin/proxies/check", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const proxies = store.get().proxies || [];
    const status = proxyJobs.check.start(`Checking ${proxies.length} proxies…`, async () => {
      return withPoolLock(async () => {
        const state = await loadPoolState();
        await checkProxies(proxies, state);
        await savePoolState(state);
        const checked = proxies.map((proxy) => state.proxies[proxy]).filter(Boolean);
        const alive = checked.filter((entry) => entry.alive === true).length;
        return {
          result: { proxies, state, alive, dead: proxies.length - alive },
          message: `${alive} of ${proxies.length} proxies alive.`
        };
      });
    });
    return reply.code(202).send({ ok: true, ...status });
  });

  app.post("/admin/proxies/import", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const source = record(request.body) && typeof request.body.source === "string" ? request.body.source : "both";
    if (source !== "proxyscrape" && source !== "geonode" && source !== "both" && source !== "socks") {
      throw new SettingsValidationError("source must be proxyscrape, geonode, both, or socks.");
    }
    const status = proxyJobs.import.start(source === "socks" ? "Scraping SOCKS proxy lists…" : "Importing proxy lists…", async () => {
      const found = source === "socks" ? await importSocksLists() : await importProxyLists(source);
      const existing = store.get().proxies || [];
      const next = [...new Set([...existing, ...found])];
      await store.update({ proxies: next });
      const added = next.length - existing.length;
      return {
        result: { source, added, total: next.length, proxies: next },
        message: `Imported ${added} new proxies (${next.length} total).`
      };
    });
    return reply.code(202).send({ ok: true, ...status });
  });

  app.post("/admin/proxies/mint", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const settings = store.get();
    if (!settings.providers[MINT_PROVIDER]) return reply.code(400).send({ error: { message: "No hanzo provider is configured." } });
    const body = record(request.body) ? request.body : {};
    const perProxy = typeof body.perProxy === "number" && body.perProxy > 0 ? Math.floor(body.perProxy) : 10;
    const limit = typeof body.limit === "number" && body.limit > 0 ? Math.floor(body.limit) : 10;
    const allProxies = store.get().proxies || [];
    const pool = body.socksOnly === true ? allProxies.filter((p) => p.startsWith("socks")) : allProxies;
    const status = proxyJobs.mint.start("Minting keys through idle proxies…", async () => {
      return withPoolLock(async () => {
        const state = await loadPoolState();
        const result = await mintFromProxies(pool, state, {
          perProxy,
          limit,
          onProgress: async () => { await savePoolState(state); },
          onKey: async (key) => { await store.update({ providers: { [MINT_PROVIDER]: { apiKeyChanges: { add: [key] } } } }); }
        });
        await savePoolState(state);
        return {
          result: { ...result, keysTotal: mintKeys(store.get()).length },
          message: `Minted ${result.minted.length} keys · ${result.capped.length} capped · ${result.errors.length} errors.`
        };
      });
    });
    return reply.code(202).send({ ok: true, ...status });
  });

  // Auto-refill: when a provider key pool runs low, mint through idle proxies.
  // Proxies parked by wallet_signup_capped become candidates again once cappedUntil passes.
  const autoMint = async () => {
    if (mintBusy) return;
    const settings = store.get();
    const provider = settings.providers[MINT_PROVIDER];
    const proxies = settings.proxies || [];
    const mark = (outcome: AutoMintState["lastOutcome"], message: string, extra: Partial<AutoMintState> = {}) => {
      autoMintState.lastFinishedAt = new Date().toISOString();
      autoMintState.lastOutcome = outcome;
      autoMintState.lastMessage = message;
      Object.assign(autoMintState, extra);
    };
    if (process.env.AI_PROXY_AUTOMINT === "0" || options.autoMint === false) {
      mark("skipped", "Auto-mint is turned off by the environment.");
      return;
    }
    if (!provider || !proxies.length) {
      mark("skipped", !provider ? "No hanzo provider is configured." : "No proxies saved yet.");
      return;
    }
    if (provider.autoMint === false) {
      mark("skipped", "Auto-mint is disabled for the hanzo provider.");
      return;
    }
    mintBusy = true;
    autoMintState.running = true;
    autoMintState.lastStartedAt = new Date().toISOString();
    try {
      return await withPoolLock(async () => {
      const state = await loadPoolState();
      const keys = mintKeys(settings);
      if (!state.lastKeyRefresh || Date.now() - state.lastKeyRefresh > 120_000) await refreshKeyStatus(keys, state);
      const healthy = healthyKeyCount(keys, state);
      const ready = proxies.filter((proxy) => (state.proxies[proxy]?.cappedUntil ?? 0) <= Date.now());
      if (healthy < mintTarget && ready.length) {
        const need = Math.min(mintTarget - healthy, 40);
        const result = await mintFromProxies(proxies, state, {
          perProxy: Math.max(1, need),
          limit: need,
          onProgress: async () => { await savePoolState(state); },
          onKey: async (key) => { await store.update({ providers: { [MINT_PROVIDER]: { apiKeyChanges: { add: [key] } } } }); }
        });
        await savePoolState(state);
        const message = `Minted ${result.minted.length} keys · ${result.capped.length} capped · ${result.errors.length} errors.`;
        if (result.minted.length || result.capped.length || result.errors.length) {
          app.log.info({ minted: result.minted.length, capped: result.capped.length, healthy }, "Hanzo key auto-mint");
        }
        // Newly minted keys also add to the active key pool, not only to state.
        mark(result.minted.length || result.capped.length || result.errors.length ? "minted" : "skipped", message, {
          lastMinted: result.minted.length,
          lastCapped: result.capped.length,
          lastHealthy: healthy,
          lastReadyProxies: ready.length
        });
      } else {
        await savePoolState(state);
        mark("skipped", healthy >= mintTarget ? `Key pool is healthy (${healthy}/${mintTarget}).` : "No proxy is ready to mint through.", {
          lastHealthy: healthy,
          lastReadyProxies: ready.length,
          lastMinted: 0,
          lastCapped: 0
        });
      }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      app.log.warn({ message }, "Hanzo auto-mint failed");
      mark("error", message);
    } finally {
      mintBusy = false;
      autoMintState.running = false;
    }
  };
  let mintBusy = false;
  autoMintState.enabled = process.env.AI_PROXY_AUTOMINT !== "0" && options.autoMint !== false;
  const mintTimer = setInterval(() => { void autoMint(); }, 60_000);
  mintTimer.unref?.();
  app.addHook("onClose", async () => { clearInterval(mintTimer); });

  // ---- continuous background proxy checker ------------------------------------------
  // Keeps proxies-state.json fresh with staggered, capped-concurrency checks.
  // Env: AI_PROXY_CHECK=0 disables, AI_PROXY_CHECK_INTERVAL_SEC, AI_PROXY_CHECK_TTL_SEC,
  // AI_PROXY_CHECK_DEAD_TTL_SEC, AI_PROXY_CHECK_CONCURRENCY.
  const envNumber = (name: string, fallback: number, min: number, max: number): number => {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw >= min && raw <= max ? raw : fallback;
  };
  const proxyCheckerEnabled = process.env.AI_PROXY_CHECK !== "0" && options.proxyChecker !== false;
  const proxyCheckerIntervalMs = options.proxyCheckerIntervalMs ?? envNumber("AI_PROXY_CHECK_INTERVAL_SEC", 30, 5, 3600) * 1000;
  const proxyCheckerAliveTtlMs = options.proxyCheckerAliveTtlMs ?? envNumber("AI_PROXY_CHECK_TTL_SEC", 600, 30, 86_400) * 1000;
  const proxyCheckerDeadTtlMs = options.proxyCheckerDeadTtlMs ?? envNumber("AI_PROXY_CHECK_DEAD_TTL_SEC", 1800, 60, 86_400) * 1000;
  const proxyCheckerConcurrency = options.proxyCheckerConcurrency ?? envNumber("AI_PROXY_CHECK_CONCURRENCY", 16, 1, 32);
  const proxyCheckerState: {
    lastTickAt?: string;
    lastFinishedAt?: string;
    lastChecked?: number;
    lastAlive?: number;
    lastDead?: number;
    lastMessage?: string;
    due?: number;
  } = {};
  let proxyCheckerRunning = false;
  let proxyCheckerTick: ReturnType<typeof setInterval> | undefined;
  let proxyCheckerAbort: AbortController | undefined;
  const proxyCheckerDue = (proxies: string[], state: PoolState, now: number): string[] => {
    const due: Array<{ proxy: string; checkedAt: number }> = [];
    for (const proxy of proxies) {
      const entry = state.proxies[proxy];
      const checkedAt = entry?.checkedAt ? Date.parse(entry.checkedAt) : 0;
      const age = now - (Number.isFinite(checkedAt) ? checkedAt : 0);
      const ttl = entry?.alive === false ? proxyCheckerDeadTtlMs : proxyCheckerAliveTtlMs;
      // Never-checked proxies are due first (checkedAt = 0).
      if (!entry || !Number.isFinite(checkedAt) || checkedAt === 0 || age > ttl) due.push({ proxy, checkedAt: Number.isFinite(checkedAt) ? checkedAt : 0 });
    }
    return due.sort((a, b) => a.checkedAt - b.checkedAt).map((item) => item.proxy);
  };
  const proxyCheckerSweep = async (): Promise<void> => {
    if (proxyCheckerRunning || proxyJobs.check.getStatus().state === "running" || mintBusy) return;
    const proxies = store.get().proxies || [];
    if (!proxies.length) return;
    proxyCheckerRunning = true;
    proxyCheckerState.lastTickAt = new Date().toISOString();
    proxyCheckerAbort = new AbortController();
    let checked = 0;
    let alive = 0;
    try {
      // Select due proxies without holding the lock, then run the checks, then merge
      // under the lock so auto-mint/capped state written meanwhile is never lost.
      const snapshot = await withPoolLock(async () => loadPoolState());
      const due = proxyCheckerDue(proxies, snapshot, Date.now());
      proxyCheckerState.due = due.length;
      if (!due.length) {
        proxyCheckerState.lastChecked = 0;
        proxyCheckerState.lastAlive = 0;
        proxyCheckerState.lastDead = 0;
        return;
      }
      for (let offset = 0; offset < due.length && !proxyCheckerAbort.signal.aborted; offset += proxyCheckerConcurrency) {
        const batch = due.slice(offset, offset + proxyCheckerConcurrency);
        const scratch: PoolState = { proxies: {}, keys: {} };
        await checkProxies(batch, scratch, {
          concurrency: proxyCheckerConcurrency,
          timeoutMs: 8_000,
          signal: proxyCheckerAbort.signal,
          onResult: (proxy, entry) => { scratch.proxies[proxy] = entry; }
        });
        if (proxyCheckerAbort.signal.aborted) break;
        const results = Object.entries(scratch.proxies);
        if (results.length) {
          checked += results.length;
          alive += results.filter(([, entry]) => entry.alive === true).length;
          await withPoolLock(async () => {
            const latest = await loadPoolState();
            const configured = new Set(store.get().proxies || []);
            for (const [proxy, entry] of results) {
              if (!configured.has(proxy)) continue;
              latest.proxies[proxy] = { ...(latest.proxies[proxy] || {}), ...entry };
            }
            // Drop state entries for proxies no longer configured so the file stays lean.
            for (const proxy of Object.keys(latest.proxies)) {
              if (!configured.has(proxy)) delete latest.proxies[proxy];
            }
            await savePoolState(latest);
          });
        }
      }
      proxyCheckerState.lastChecked = checked;
      proxyCheckerState.lastAlive = alive;
      proxyCheckerState.lastDead = checked - alive;
      proxyCheckerState.lastMessage = undefined;
    } catch (error) {
      proxyCheckerState.lastMessage = error instanceof Error ? error.message : String(error);
    } finally {
      proxyCheckerRunning = false;
      proxyCheckerAbort = undefined;
      proxyCheckerState.lastFinishedAt = new Date().toISOString();
    }
  };
  if (proxyCheckerEnabled) {
    proxyCheckerTick = setInterval(() => { void proxyCheckerSweep(); }, proxyCheckerIntervalMs);
    proxyCheckerTick.unref?.();
    app.addHook("onClose", async () => {
      if (proxyCheckerTick) clearInterval(proxyCheckerTick);
      proxyCheckerAbort?.abort();
    });
  }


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
    // "curl" providers are probed with the system curl binary, matching how
    // their proxied requests are sent.
    const probeFetch = candidate.transport === "curl" || candidate.proxyUrl ? createCurlFetch(candidate.proxyUrl) : fetchImpl;
    for (const apiKey of providerKeyPool(candidate)) {
      try {
        const pluginDiscovery = await plugins.discoverModels({
          providerName: name,
          provider: candidate,
          apiKey,
          fetch: probeFetch,
          timeoutMs
        });
        if (pluginDiscovery) {
          const models = candidate.fixedModel ? [candidate.fixedModel] : pluginDiscovery.models;
          result = {
            ok: true,
            message: pluginDiscovery.message || `Connected through plugin · ${models.length} models found.`,
            models,
            latencyMs: Date.now() - startedAt
          };
          await store.enableKey(name, apiKey);
          break;
        }

        const defaultBaseUrl = name === "cloudflare" ? "" : providerBaseUrl(name, candidate);
        const discoveryUrl = cloudflare
          ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(candidate.accountId!.trim())}/ai/models/search?per_page=1000`
          : `${plugins.baseUrl(name, candidate, defaultBaseUrl)}/models`;
        const response = await probeFetch(discoveryUrl, {
          headers: plugins.headers(name, { ...candidate, apiKey }, providerHeaders({ ...candidate, apiKey })),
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
        await store.enableKey(name, apiKey);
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

  // Playground: run one chat completion through the normal proxy path and
  // report which provider/key answered and how long it took.
  app.post("/admin/playground/chat", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!record(request.body)) return reply.code(400).send({ error: { message: "A JSON body is required.", type: "invalid_request_error" } });
    const body = request.body as Record<string, unknown>;
    const model = typeof body.model === "string" ? body.model.trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!model) return reply.code(400).send({ error: { message: "A model is required.", type: "invalid_request_error" } });
    if (!prompt.trim()) return reply.code(400).send({ error: { message: "A prompt is required.", type: "invalid_request_error" } });
    const settings = store.get();
    const messages: Array<{ role: string; content: string }> = [];
    if (typeof body.system === "string" && body.system.trim()) messages.push({ role: "system", content: body.system });
    messages.push({ role: "user", content: prompt });
    const before = Date.now();
    const result = await app.inject({
      method: "POST", url: "/v1/chat/completions",
      headers: { authorization: request.headers.authorization || "" },
      payload: { model, messages, stream: false }
    });
    let parsed: unknown = {};
    try { parsed = JSON.parse(result.body); } catch { parsed = { raw: result.body }; }
    const decoded = parsed as { error?: { message?: string }; choices?: Array<{ message?: { content?: string } }> };
    return {
      ok: result.statusCode >= 200 && result.statusCode < 300,
      status: result.statusCode,
      model,
      durationMs: Date.now() - before,
      provider: result.headers["x-ai-proxy-provider"] || null,
      upstreamModel: result.headers["x-ai-proxy-model"] || null,
      cached: result.headers["x-ai-proxy-cache"] === "hit",
      reply: result.statusCode >= 200 && result.statusCode < 300 ? decoded.choices?.[0]?.message?.content ?? "" : null,
      error: result.statusCode >= 200 && result.statusCode < 300 ? null : decoded.error?.message || "Request failed.",
      configuredModels: Object.keys(settings.models)
    };
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof SettingsValidationError) {
      return reply.code(error.statusCode).send({ error: { message: error.message, type: "validation_error" } });
    }
    if (error instanceof ExportConfigurationError) {
      return reply.code(error.statusCode).send({ error: { message: error.message, type: "validation_error" } });
    }
    if (error instanceof HubError) {
      const mapped = exportErrorStatus(error);
      return reply.code(mapped.statusCode).send({ error: { message: error.message, type: mapped.type } });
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

  app.addHook("onClose", async () => {
    proxy.close();
    await usage.flush();
    await upstreamAgent?.close().catch(() => undefined);
  });
  return app;
}
