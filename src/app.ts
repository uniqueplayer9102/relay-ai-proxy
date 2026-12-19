import { createHash, timingSafeEqual } from "node:crypto";
import type { SecureContextOptions } from "node:tls";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ErrorLog } from "./error-log.js";
import { PluginRegistry } from "./plugins.js";
import { maskSecrets, providerBaseUrl, providerHeaders, providerKeyPool, routeListed, upstreamErrorMessage } from "./providers.js";
import { openAiError, ProxyService, type FetchImplementation, type ProxyEndpoint } from "./proxy.js";
import { KeyLeaseManager } from "./key-pool.js";
import { KeyUsageTracker } from "./key-usage.js";
import { getStats, resetStats } from "./stats.js";
import { clearConversations, conversationsFilePath, getConversation, listConversations } from "./conversations.js";
import { ExportConfigurationError, HuggingFaceExporter } from "./hf-export.js";
import { applyProviderUpdate, SettingsStore, SettingsValidationError, validateSettings } from "./settings.js";
import { checkProxies, healthyKeyCount, importProxyLists, importSocksLists, loadPoolState, mintFromProxies, refreshKeyStatus, savePoolState } from "./proxy-pool.js";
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
  // Streaming responses should leave the socket immediately, not wait on Nagle.
  app.addHook("onRequest", async (request) => {
    try {
      const socket = request.raw.socket;
      if (socket && typeof socket.setNoDelay === "function") socket.setNoDelay(true);
    } catch {
      // Test sockets and unusual transports may not expose a real TCP socket.
    }
  });
  const fetchImpl = options.fetchImpl || fetch;
  const huggingFaceExporter = new HuggingFaceExporter({
    getSettings: () => store.get(),
    fetchImpl,
    conversationsFile: conversationsFilePath,
    ...(options.exportRoot ? { exportRoot: options.exportRoot } : {}),
    ...(options.exportFreeBytes ? { freeBytes: options.exportFreeBytes } : {})
  });
  const errorLog = options.errorLog ?? new ErrorLog();
  const plugins = options.plugins ?? new PluginRegistry();
  const health = new Map<string, ProviderHealth>();
  const leases = new KeyLeaseManager();
  const usage = options.keyUsage ?? new KeyUsageTracker();
  await usage.load();
  const publicWithUsage = (settingsPublic: PublicSettings): PublicSettings => {
    const settings = store.get();
    const providers: UsageSnapshot["providers"] = {};
    for (const [name, provider] of Object.entries(settings.providers)) {
      const keys = providerKeyPool(provider);
      const states = (settingsPublic.providers[name]?.keyStates || []).map((state, index) => {
        const key = keys[index] ?? "";
        return { ...state, usage: usage.keyUsage(name, key) };
      });
      providers[name] = states.reduce(
        (total, state) => ({
          rpm: total.rpm + (state.usage?.rpm || 0),
          rpd: total.rpd + (state.usage?.rpd || 0),
          tpd: total.tpd + (state.usage?.tpd || 0)
        }),
        { rpm: 0, rpd: 0, tpd: 0 }
      );
      if (settingsPublic.providers[name]) settingsPublic.providers[name] = { ...settingsPublic.providers[name], keyStates: states };
    }
    const models: UsageSnapshot["models"] = {};
    for (const model of Object.keys(settings.models)) models[model] = usage.modelUsage(model);
    return { ...settingsPublic, usage: { providers, models } };
  };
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
  }, plugins, leases, usage);

  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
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

  app.get("/health", async () => {
    const settings = store.get();
    const publicSettings = store.getPublic();
    const names = Object.keys(settings.providers);
    const states = names.map((name) => health.get(name)?.state ?? "unknown");
    const keyStates = Object.values(publicSettings.providers).flatMap((provider) => provider.keyStates);
    const stats = getStats();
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
      requests: {
        total: stats.requests,
        upstreamAttempts: stats.upstreamAttempts,
        streams: stats.streams
      }
    };
  });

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
    return publicWithUsage(await store.update(request.body as SettingsUpdate));
  });

  app.get("/admin/usage", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const publicSettings = publicWithUsage(store.getPublic());
    return publicSettings.usage;
  });

  app.get("/admin/status", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return Object.fromEntries(
      Object.keys(store.get().providers).map((name) => [name, health.get(name) || { state: "unknown" }])
    );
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

  app.get("/admin/export/huggingface", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return huggingFaceExporter.getConfig();
  });

  app.put("/admin/export/huggingface", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    await store.updateHuggingFace(request.body);
    return huggingFaceExporter.getConfig();
  });

  app.post("/admin/export/huggingface", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const status = await huggingFaceExporter.start();
    return reply.code(202).send({ ok: true, ...status });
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
  const proxyClean = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) throw new SettingsValidationError("add must be an array of proxy addresses.");
    return raw.map((value, index) => {
      if (typeof value !== "string" || !value.trim() || value.length > 300 || /\s/.test(value.trim())) {
        throw new SettingsValidationError(`add[${index}] must be a proxy address without spaces.`);
      }
      return value.trim();
    });
  };

  app.get("/admin/proxies", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const settings = store.get();
    const state = await loadPoolState();
    const keys = mintKeys(settings);
    return {
      proxies: settings.proxies || [],
      state,
      keys: { total: keys.length, healthy: healthyKeyCount(keys, state), target: mintTarget }
    };
  });

  app.post("/admin/proxies", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!record(request.body)) throw new SettingsValidationError("A JSON proxy request is required.");
    const body = request.body;
    let next = [...(store.get().proxies || [])];
    if (body.clear === true) next = [];
    if (body.add !== undefined) {
      for (const proxy of proxyClean(body.add)) if (!next.includes(proxy)) next.push(proxy);
    }
    if (body.remove !== undefined) {
      const drop = new Set(proxyClean(body.remove));
      next = next.filter((proxy) => !drop.has(proxy));
    }
    await store.update({ proxies: next });
    return { proxies: next };
  });

  app.post("/admin/proxies/check", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const state = await loadPoolState();
    const proxies = store.get().proxies || [];
    await checkProxies(proxies, state);
    await savePoolState(state);
    return { proxies, state };
  });

  app.post("/admin/proxies/import", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const source = record(request.body) && typeof request.body.source === "string" ? request.body.source : "both";
    if (source !== "proxyscrape" && source !== "geonode" && source !== "both" && source !== "socks") {
      throw new SettingsValidationError("source must be proxyscrape, geonode, both, or socks.");
    }
    const found = source === "socks" ? await importSocksLists() : await importProxyLists(source);
    const existing = store.get().proxies || [];
    const next = [...new Set([...existing, ...found])];
    await store.update({ proxies: next });
    return { added: next.length - existing.length, total: next.length, proxies: next };
  });

  app.post("/admin/proxies/mint", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const settings = store.get();
    if (!settings.providers[MINT_PROVIDER]) return reply.code(400).send({ error: { message: "No hanzo provider is configured." } });
    const body = record(request.body) ? request.body : {};
    const perProxy = typeof body.perProxy === "number" && body.perProxy > 0 ? Math.floor(body.perProxy) : 10;
    const limit = typeof body.limit === "number" && body.limit > 0 ? Math.floor(body.limit) : 10;
    const state = await loadPoolState();
    const allProxies = settings.proxies || [];
    const pool = body.socksOnly === true ? allProxies.filter((p) => p.startsWith("socks")) : allProxies;
    const result = await mintFromProxies(pool, state, {
      perProxy,
      limit,
      onProgress: async () => { await savePoolState(state); },
      onKey: async (key) => { await store.update({ providers: { [MINT_PROVIDER]: { apiKeyChanges: { add: [key] } } } }); }
    });
    await savePoolState(state);
    return { ...result, keysTotal: mintKeys(store.get()).length };
  });

  // Auto-refill: when a provider key pool runs low, mint through idle proxies.
  // Proxies parked by wallet_signup_capped become candidates again once cappedUntil passes.
  let mintBusy = false;
  const autoMint = async () => {
    if (mintBusy) return;
    const settings = store.get();
    const provider = settings.providers[MINT_PROVIDER];
    const proxies = settings.proxies || [];
    if (!provider || !proxies.length || process.env.AI_PROXY_AUTOMINT === "0") return;
    mintBusy = true;
    try {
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
        if (result.minted.length || result.capped.length) {
          app.log.info({ minted: result.minted.length, capped: result.capped.length, healthy }, "Hanzo key auto-mint");
        }
      }
      await savePoolState(state);
    } catch (error) {
      app.log.warn({ message: error instanceof Error ? error.message : String(error) }, "Hanzo auto-mint failed");
    } finally {
      mintBusy = false;
    }
  };
  const mintTimer = setInterval(() => { void autoMint(); }, 60_000);
  mintTimer.unref?.();
  app.addHook("onClose", async () => { clearInterval(mintTimer); });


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
        const pluginDiscovery = await plugins.discoverModels({
          providerName: name,
          provider: candidate,
          apiKey,
          fetch: fetchImpl,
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
        const response = await fetchImpl(discoveryUrl, {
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

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof SettingsValidationError) {
      return reply.code(error.statusCode).send({ error: { message: error.message, type: "validation_error" } });
    }
    if (error instanceof ExportConfigurationError) {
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

  app.addHook("onClose", async () => {
    proxy.close();
    await usage.flush();
  });
  return app;
}
