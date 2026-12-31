import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SETTINGS,
  POLLINATIONS_STEALTH_MODEL,
  POLLINATIONS_STEALTH_PROVIDER
} from "./constants.js";
import { DEFAULT_PROMPT_REWRITES } from "./prompt-rewrites.js";
import { REASONING_EFFORTS, type ReasoningEffort } from "./reasoning.js";
import { validateProxyAddress } from "./providers.js";
import type {
  HuggingFaceSettings,
  KeyLimits,
  PromptRewriteRule,
  ProviderSettings,
  PublicHuggingFaceSettings,
  PublicSettings,
  Settings,
  SettingsUpdate
} from "./types.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const settingsPath = resolve(process.env.AI_PROXY_SETTINGS || resolve(projectRoot, "settings.json"));

export class SettingsValidationError extends Error {
  statusCode: number = 400;
}

/** Key-pool ceiling per provider. AI_PROXY_MAX_KEYS raises or lowers it. */
function maxProviderKeys(): number {
  const configured = Number(process.env.AI_PROXY_MAX_KEYS);
  return Number.isInteger(configured) && configured > 0 ? configured : 1000;
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SettingsValidationError(`${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, maxLength = 500): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new SettingsValidationError(`${name} must be a non-empty string of at most ${maxLength} characters.`);
  }
  return value.trim();
}

function optionalText(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new SettingsValidationError(`${name} must be a string of at most ${maxLength} characters.`);
  }
  return value.trim() || undefined;
}

function boolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new SettingsValidationError(`${name} must be true or false.`);
  return value;
}

function parseLimits(value: unknown, name: string): KeyLimits | undefined {
  if (value === undefined || value === null) return undefined;
  const input = object(value, name);
  const limits: KeyLimits = {};
  for (const field of ["rpm", "rpd", "tpd", "concurrent"] as const) {
    const limit = input[field];
    if (limit === undefined || limit === null) continue;
    // A concurrent limit of 0 is the same as no limit, so it is not stored.
    if (field === "concurrent" && limit === 0) continue;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1_000_000_000) {
      throw new SettingsValidationError(`${name}.${field} must be a positive integer.`);
    }
    limits[field] = limit;
  }
  return Object.keys(limits).length ? limits : undefined;
}

function parsePrice(value: unknown, name: string): import("./pricing.js").TokenPrice {
  const price = object(value, name);
  const read = (field: string): number | undefined => {
    const raw = (price as Record<string, unknown>)[field];
    if (raw === undefined || raw === null || raw === "") return undefined;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      throw new SettingsValidationError(`${name}.${field} must be a non-negative number.`);
    }
    return raw;
  };
  const input = read("input");
  const output = read("output");
  const cachedInput = read("cachedInput");
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cachedInput !== undefined ? { cachedInput } : {})
  };
}

function parsePricing(value: unknown, name: string): import("./pricing.js").PriceTable {
  const table = object(value, name);
  const result: import("./pricing.js").PriceTable = {};
  if (table.models !== undefined) {
    const models = object(table.models, `${name}.models`);
    result.models = Object.fromEntries(Object.entries(models).map(([key, entry]) => [key, parsePrice(entry, `${name}.models.${key}`)]));
  }
  if (table.providers !== undefined) {
    const providers = object(table.providers, `${name}.providers`);
    result.providers = Object.fromEntries(Object.entries(providers).map(([key, entry]) => [key, parsePrice(entry, `${name}.providers.${key}`)]));
  }
  return result;
}

function numberInRange(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new SettingsValidationError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const HUGGING_FACE_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

function huggingFacePath(value: unknown): string {
  const raw = text(value, "huggingFace.path", 300);
  if (raw.includes("\\") || raw.startsWith("/") || raw.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new SettingsValidationError("huggingFace.path must be a relative repository path without backslashes, empty segments or ..");
  }
  return raw;
}

/** Merge a Hugging Face export configuration. Tokens are replace-only. */
export function parseHuggingFaceConfig(value: unknown, current?: HuggingFaceSettings): HuggingFaceSettings {
  const input = object(value, "huggingFace");
  const repoId = text(input.repoId, "huggingFace.repoId", 200);
  if (!HUGGING_FACE_REPO.test(repoId)) {
    throw new SettingsValidationError("huggingFace.repoId must look like username/dataset-name.");
  }
  const path = input.path === undefined ? current?.path ?? "conversations.jsonl" : huggingFacePath(input.path);
  const isPrivate = input.private === undefined ? current?.private ?? true : boolean(input.private, "huggingFace.private");
  const create = input.create === undefined ? current?.create ?? true : boolean(input.create, "huggingFace.create");
  let token = current?.token;
  if (input.token !== undefined) {
    if (input.token === null || input.token === "") token = undefined;
    else {
      token = text(input.token, "huggingFace.token", 4000);
      if (/[\s\u0000-\u001f\u007f]/.test(token)) {
        throw new SettingsValidationError("huggingFace.token must not contain spaces, newlines or control characters.");
      }
    }
  }
  return { repoId, path, private: isPrivate, create, ...(token ? { token } : {}) };
}

export function publicHuggingFace(config: HuggingFaceSettings | undefined): PublicHuggingFaceSettings | undefined {
  if (!config) return undefined;
  return {
    repoId: config.repoId,
    path: config.path,
    private: config.private,
    create: config.create,
    hasToken: Boolean(config.token)
  };
}

function validateBaseUrl(value: unknown, name: string, required: boolean): string {
  if (!required && (value === "" || value === undefined)) return "";
  const raw = text(value, name, 1000);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SettingsValidationError(`${name} must be a valid URL.`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new SettingsValidationError(`${name} must use HTTP or HTTPS.`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new SettingsValidationError(`${name} cannot contain credentials, a query, or a fragment.`);
  }
  return raw.replace(/\/+$/, "");
}

function parsePromptRewrites(value: unknown): PromptRewriteRule[] {
  if (value === undefined) return structuredClone(DEFAULT_PROMPT_REWRITES);
  if (!Array.isArray(value)) throw new SettingsValidationError("promptRewrites must be an array of rewrite rules.");
  return value.map((entry, index) => {
    const rule = object(entry, `promptRewrites[${index}]`);
    let enabled: boolean | undefined;
    if (rule.enabled !== undefined) enabled = boolean(rule.enabled, `promptRewrites[${index}].enabled`);
    const rawMatch = typeof rule.match === "string" ? [rule.match] : rule.match;
    if (!Array.isArray(rawMatch) || rawMatch.length === 0) {
      throw new SettingsValidationError(`promptRewrites[${index}].match must be a non-empty string or an array of strings.`);
    }
    const match = rawMatch.map((marker, markerIndex) => text(marker, `promptRewrites[${index}].match[${markerIndex}]`, 2000));
    if (typeof rule.replacement !== "string" || rule.replacement.length > 20_000) {
      throw new SettingsValidationError(`promptRewrites[${index}].replacement must be a string of at most 20000 characters.`);
    }
    return {
      ...(enabled === undefined ? {} : { enabled }),
      match,
      replacement: rule.replacement
    };
  });
}

export function validateSettings(input: unknown): Settings {
  const root = object(input, "settings");
  const rawServer = object(root.server, "server");
  const host = text(rawServer.host, "server.host", 255);
  const proxyApiKey = typeof rawServer.proxyApiKey === "string" ? rawServer.proxyApiKey : "";
  const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!isLoopback && !proxyApiKey) {
    throw new SettingsValidationError("A proxy API key is required when listening on a non-loopback host.");
  }

  const rawProviders = object(root.providers, "providers");
  const providers: Record<string, ProviderSettings> = {};
  for (const [name, value] of Object.entries(rawProviders)) {
    text(name, "provider name", 80);
    const provider = object(value, `providers.${name}`);
    const enabled = boolean(provider.enabled, `providers.${name}.enabled`);
    const authHeader = provider.authHeader;
    if (authHeader !== "Bearer" && authHeader !== "None") {
      throw new SettingsValidationError(`providers.${name}.authHeader must be Bearer or None.`);
    }
    if (typeof provider.apiKey !== "string") {
      throw new SettingsValidationError(`providers.${name}.apiKey must be a string.`);
    }
    if (provider.apiKeys !== undefined && !Array.isArray(provider.apiKeys)) {
      throw new SettingsValidationError(`providers.${name}.apiKeys must be an array.`);
    }
    const apiKeys = (provider.apiKeys as unknown[] | undefined || [])
      .map((key, index) => text(key, `providers.${name}.apiKeys[${index}]`, 4000));
    const apiKey = provider.apiKey ? text(provider.apiKey, `providers.${name}.apiKey`, 4000) : "";
    if (apiKey && !apiKeys.includes(apiKey)) apiKeys.unshift(apiKey);
    if (new Set(apiKeys).size > maxProviderKeys()) {
      throw new SettingsValidationError(`Provider ${name} cannot have more than ${maxProviderKeys()} API keys.`);
    }
    const rawDisabled = provider.disabledKeys === undefined ? [] : provider.disabledKeys;
    if (!Array.isArray(rawDisabled)) {
      throw new SettingsValidationError(`providers.${name}.disabledKeys must be an array.`);
    }
    const limits = parseLimits(provider.limits, `providers.${name}.limits`);
    const rawKeyLimits = provider.keyLimits === undefined ? {} : object(provider.keyLimits, `providers.${name}.keyLimits`);
    const keyLimits: Record<string, KeyLimits> = {};
    for (const [key, value] of Object.entries(rawKeyLimits)) {
      if (!apiKeys.includes(key)) continue;
      const parsed = parseLimits(value, `providers.${name}.keyLimits`);
      if (parsed) keyLimits[key] = parsed;
    }
    const disabledKeys: NonNullable<ProviderSettings["disabledKeys"]> = [];
    for (const [index, value] of rawDisabled.entries()) {
      const entry = object(value, `providers.${name}.disabledKeys[${index}]`);
      if (typeof entry.key !== "string" || !entry.key) {
        throw new SettingsValidationError(`providers.${name}.disabledKeys[${index}].key must be a non-empty string.`);
      }
      if (!apiKeys.includes(entry.key)) continue; // stale entry from an old key edit
      if (disabledKeys.some((item) => item.key === entry.key)) continue;
      const disabledAt = typeof entry.disabledAt === "string" && !Number.isNaN(Date.parse(entry.disabledAt))
        ? new Date(entry.disabledAt).toISOString()
        : new Date().toISOString();
      disabledKeys.push({
        key: entry.key,
        reason: optionalText(entry.reason, `providers.${name}.disabledKeys[${index}].reason`, 300) ?? "Disabled.",
        disabledAt,
        source: entry.source === "auto" ? "auto" : "manual"
      });
    }
    const accountId = provider.accountId === undefined ? undefined : String(provider.accountId).trim();
    const fixedModel = provider.fixedModel === undefined ? undefined : text(provider.fixedModel, `providers.${name}.fixedModel`, 300);
    const title = optionalText(provider.title, `providers.${name}.title`, 100);
    const description = optionalText(provider.description, `providers.${name}.description`, 1000);
    const visibility = provider.visibility;
    if (visibility !== undefined && visibility !== "private" && visibility !== "public") {
      throw new SettingsValidationError(`providers.${name}.visibility must be private or public.`);
    }
    const autoMint = provider.autoMint;
    if (autoMint !== undefined && typeof autoMint !== "boolean") {
      throw new SettingsValidationError(`providers.${name}.autoMint must be true or false.`);
    }
    const upstreamApi = provider.upstreamApi;
    if (upstreamApi !== undefined && upstreamApi !== "chat/completions" && upstreamApi !== "responses" && upstreamApi !== "anthropic") {
      throw new SettingsValidationError(`providers.${name}.upstreamApi must be chat/completions, responses, or anthropic.`);
    }
    const chatViaResponses = provider.chatViaResponses;
    if (chatViaResponses !== undefined && typeof chatViaResponses !== "boolean") {
      throw new SettingsValidationError(`providers.${name}.chatViaResponses must be true or false.`);
    }
    if (chatViaResponses === true && upstreamApi !== "responses") {
      throw new SettingsValidationError(`providers.${name}.chatViaResponses requires upstreamApi to be responses.`);
    }
    const transport = provider.transport;
    if (transport !== undefined && transport !== "fetch" && transport !== "curl") {
      throw new SettingsValidationError(`providers.${name}.transport must be fetch or curl.`);
    }
    let proxyUrl: string | undefined;
    if (provider.proxyUrl !== undefined && provider.proxyUrl !== null) {
      if (typeof provider.proxyUrl !== "string") {
        throw new SettingsValidationError(`providers.${name}.proxyUrl must be a string.`);
      }
      const rawProxy = provider.proxyUrl.trim();
      if (rawProxy) {
        let parsedProxy: URL;
        try {
          parsedProxy = new URL(rawProxy);
        } catch {
          throw new SettingsValidationError(`providers.${name}.proxyUrl must be a valid proxy URL.`);
        }
        if (!["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"].includes(parsedProxy.protocol) || !parsedProxy.hostname) {
          throw new SettingsValidationError(`providers.${name}.proxyUrl must use http, https, socks4, socks4a, socks5 or socks5h.`);
        }
        proxyUrl = rawProxy;
      }
    }
    providers[name] = {
      enabled,
      baseUrl: validateBaseUrl(provider.baseUrl, `providers.${name}.baseUrl`, name !== "cloudflare"),
      apiKey: apiKeys[0] || "",
      apiKeys: [...new Set(apiKeys)],
      authHeader,
      ...(accountId === undefined ? {} : { accountId }),
      ...(fixedModel === undefined ? {} : { fixedModel }),
      ...(disabledKeys.length ? { disabledKeys } : {}),
      ...(limits === undefined ? {} : { limits }),
      ...(Object.keys(keyLimits).length ? { keyLimits } : {}),
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      ...(visibility === undefined ? {} : { visibility }),
      ...(autoMint === undefined ? {} : { autoMint }),
      ...(upstreamApi === undefined ? {} : { upstreamApi }),
      ...(chatViaResponses === undefined ? {} : { chatViaResponses }),
      ...(transport === undefined ? {} : { transport }),
      ...(proxyUrl === undefined ? {} : { proxyUrl })
    };
  }

  const stealth = providers[POLLINATIONS_STEALTH_PROVIDER];
  if (stealth) {
    if (stealth.fixedModel !== POLLINATIONS_STEALTH_MODEL) {
      throw new SettingsValidationError(
        `${POLLINATIONS_STEALTH_PROVIDER} is locked to ${POLLINATIONS_STEALTH_MODEL}.`
      );
    }
  }

  const rawModels = object(root.models, "models");
  const models: Settings["models"] = {};
  for (const [publicModel, value] of Object.entries(rawModels)) {
    text(publicModel, "public model name", 300);
    if (!Array.isArray(value) || value.length === 0) {
      throw new SettingsValidationError(`models.${publicModel} must contain at least one route.`);
    }
    models[publicModel] = value.map((entry, index) => {
      const route = object(entry, `models.${publicModel}[${index}]`);
      const providerName = text(route.provider, `models.${publicModel}[${index}].provider`, 80);
      const provider = providers[providerName];
      if (!provider) throw new SettingsValidationError(`Unknown provider: ${providerName}.`);
      const model = text(route.model, `models.${publicModel}[${index}].model`, 300);
      if (provider.fixedModel && model !== provider.fixedModel) {
        throw new SettingsValidationError(
          `${providerName} only allows ${provider.fixedModel}; received ${model}.`
        );
      }
      const limits = parseLimits(route.limits, `models.${publicModel}[${index}].limits`);
      return {
        provider: providerName,
        model,
        enabled: boolean(route.enabled, `models.${publicModel}[${index}].enabled`),
        ...(limits === undefined ? {} : { limits })
      };
    });
  }

  const rawModelReasoning = root.modelReasoning === undefined ? {} : object(root.modelReasoning, "modelReasoning");
  const modelReasoning: Record<string, ReasoningEffort> = {};
  for (const [modelName, value] of Object.entries(rawModelReasoning)) {
    // Stale entries for removed models are dropped, matching other nested maps.
    if (!Object.hasOwn(models, modelName)) continue;
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !REASONING_EFFORTS.includes(value as ReasoningEffort)) {
      throw new SettingsValidationError(
        `modelReasoning.${modelName} must be one of: ${REASONING_EFFORTS.join(", ")}, or empty.`
      );
    }
    modelReasoning[modelName] = value as ReasoningEffort;
  }

  const rawModelConcurrent = root.modelConcurrent === undefined ? {} : object(root.modelConcurrent, "modelConcurrent");
  const modelConcurrent: Record<string, number> = {};
  for (const [modelName, value] of Object.entries(rawModelConcurrent)) {
    // Stale entries for removed models are dropped, matching other nested maps.
    if (!Object.hasOwn(models, modelName)) continue;
    if (value === undefined || value === null || value === "" || value === 0) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1_000_000_000) {
      throw new SettingsValidationError(`modelConcurrent.${modelName} must be a positive integer, or empty.`);
    }
    modelConcurrent[modelName] = value;
  }

  const modelCatalogsRaw = root.modelCatalogs === undefined ? {} : object(root.modelCatalogs, "modelCatalogs");
  const modelCatalogs: Record<string, string[]> = {};
  for (const [providerName, values] of Object.entries(modelCatalogsRaw)) {
    if (!providers[providerName] || !Array.isArray(values)) {
      throw new SettingsValidationError(`modelCatalogs.${providerName} must be an array for a configured provider.`);
    }
    modelCatalogs[providerName] = [...new Set(values.map((item, index) => text(item, `modelCatalogs.${providerName}[${index}]`, 300)))];
  }

  const availabilityRaw = root.modelAvailability === undefined ? {} : object(root.modelAvailability, "modelAvailability");
  const modelAvailability: Record<string, Record<string, boolean>> = {};
  for (const [providerName, values] of Object.entries(availabilityRaw)) {
    if (!providers[providerName]) throw new SettingsValidationError(`Unknown model availability provider: ${providerName}.`);
    const perModel = object(values, `modelAvailability.${providerName}`);
    modelAvailability[providerName] = Object.fromEntries(
      Object.entries(perModel).map(([modelName, enabled]) => [
        text(modelName, "provider model name", 300),
        boolean(enabled, `modelAvailability.${providerName}.${modelName}`)
      ])
    );
  }

  const rawProxies = root.proxies === undefined ? [] : root.proxies;
  if (!Array.isArray(rawProxies)) throw new SettingsValidationError("proxies must be an array of proxy addresses.");
  const proxies = rawProxies.map((value, index) => {
    try {
      return validateProxyAddress(value, `proxies[${index}]`);
    } catch (error) {
      throw new SettingsValidationError(error instanceof Error ? error.message : `proxies[${index}] is invalid.`);
    }
  });

  let huggingFace: HuggingFaceSettings | undefined;
  if (root.huggingFace !== undefined) {
    huggingFace = parseHuggingFaceConfig(root.huggingFace);
  }

  const promptRewrites = parsePromptRewrites(root.promptRewrites);

  let pricing: import("./pricing.js").PriceTable | undefined;
  if (rawServer.pricing !== undefined && rawServer.pricing !== null && rawServer.pricing !== "") {
    pricing = parsePricing(rawServer.pricing, "server.pricing");
  }

  let corsOrigins: string[] | undefined;
  if (rawServer.corsOrigins !== undefined && rawServer.corsOrigins !== null) {
    if (!Array.isArray(rawServer.corsOrigins)) throw new SettingsValidationError("server.corsOrigins must be an array of origins.");
    corsOrigins = rawServer.corsOrigins.map((value, index) => {
      const origin = text(value, `server.corsOrigins[${index}]`, 400).trim();
      if (origin === "*") return origin;
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        throw new SettingsValidationError(`server.corsOrigins[${index}] must be an origin like https://example.com or "*".`);
      }
      if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
        throw new SettingsValidationError(`server.corsOrigins[${index}] must be an origin without a path or query.`);
      }
      return parsed.origin;
    });
  }

  let trustProxy: boolean | undefined;
  if (rawServer.trustProxy !== undefined && rawServer.trustProxy !== null && rawServer.trustProxy !== "") {
    trustProxy = boolean(rawServer.trustProxy, "server.trustProxy");
  }

  let logConversations: boolean | undefined;
  if (rawServer.logConversations !== undefined && rawServer.logConversations !== null && rawServer.logConversations !== "") {
    logConversations = boolean(rawServer.logConversations, "server.logConversations");
  }

  let answerCacheTtlSec: number | undefined;
  if (rawServer.answerCacheTtlSec !== undefined && rawServer.answerCacheTtlSec !== null && rawServer.answerCacheTtlSec !== "") {
    answerCacheTtlSec = numberInRange(rawServer.answerCacheTtlSec, "server.answerCacheTtlSec", 0, 86_400);
  }

  let rateLimitRpm: number | undefined;
  if (rawServer.rateLimitRpm !== undefined && rawServer.rateLimitRpm !== null && rawServer.rateLimitRpm !== "") {
    rateLimitRpm = numberInRange(rawServer.rateLimitRpm, "server.rateLimitRpm", 0, 100_000);
  }

  let reasoningEffort: ReasoningEffort | undefined;
  if (rawServer.reasoningEffort !== undefined && rawServer.reasoningEffort !== null && rawServer.reasoningEffort !== "") {
    if (typeof rawServer.reasoningEffort !== "string" || !REASONING_EFFORTS.includes(rawServer.reasoningEffort as ReasoningEffort)) {
      throw new SettingsValidationError(`server.reasoningEffort must be one of: ${REASONING_EFFORTS.join(", " )}, or empty.`);
    }
    reasoningEffort = rawServer.reasoningEffort as ReasoningEffort;
  }

  return {
    server: {
      host,
      port: numberInRange(rawServer.port, "server.port", 1, 65535),
      proxyApiKey,
      timeoutMs: numberInRange(rawServer.timeoutMs, "server.timeoutMs", 1000, 600_000),
      ...(rateLimitRpm === undefined || rateLimitRpm === 0 ? {} : { rateLimitRpm }),
      ...(trustProxy ? { trustProxy } : {}),
      ...(logConversations === false ? { logConversations: false } : {}),
      ...(answerCacheTtlSec === undefined || answerCacheTtlSec === 0 ? {} : { answerCacheTtlSec }),
      ...(corsOrigins?.length ? { corsOrigins } : {}),
      ...(pricing ? { pricing } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort })
    },
    providers,
    models,
    ...(Object.keys(modelReasoning).length ? { modelReasoning } : {}),
    ...(Object.keys(modelConcurrent).length ? { modelConcurrent } : {}),
    proxies: [...new Set(proxies)],
    modelCatalogs,
    modelAvailability,
    ...(huggingFace === undefined ? {} : { huggingFace }),
    promptRewrites
  };
}

/** Apply draft edits without changing saved settings. Indices refer to the original saved pool. */
export function applyProviderUpdate(current: ProviderSettings, input: unknown, name: string): ProviderSettings {
  const changes = object(input, `providers.${name}`);
  const { apiKey, apiKeyChanges, apiKeys, disabledKeys: directDisabled, keyStatusChanges, limits, keyLimits: directKeyLimits, keyLimitChanges, ...safeChanges } = changes;
  if (apiKeys !== undefined) {
    throw new SettingsValidationError(`Use apiKeyChanges to edit providers.${name} keys.`);
  }
  if (directDisabled !== undefined) {
    throw new SettingsValidationError(`Use keyStatusChanges to edit providers.${name} disabled keys.`);
  }
  if (directKeyLimits !== undefined) {
    throw new SettingsValidationError(`Use keyLimitChanges to edit providers.${name} key limits.`);
  }
  let keyLimits: Record<string, KeyLimits> = { ...(current.keyLimits || {}) };
  const originalKeys = [...(current.apiKeys?.length ? current.apiKeys : current.apiKey ? [current.apiKey] : [])];
  let keys = [...originalKeys];
  let disabled = [...(current.disabledKeys || [])];
  if (keyStatusChanges !== undefined) {
    if (apiKey !== undefined) throw new SettingsValidationError("Use either apiKey or keyStatusChanges, not both.");
    const statuses = object(keyStatusChanges, `providers.${name}.keyStatusChanges`);
    for (const [rawIndex, enabled] of Object.entries(statuses)) {
      if (!/^(0|[1-9]\d*)$/.test(rawIndex)) throw new SettingsValidationError(`Invalid API key index for provider ${name}.`);
      if (typeof enabled !== "boolean") throw new SettingsValidationError(`providers.${name}.keyStatusChanges must use true or false.`);
      const index = numberInRange(Number(rawIndex), `API key index for provider ${name}`, 0, originalKeys.length - 1);
      const key = originalKeys[index];
      if (!key) continue;
      disabled = disabled.filter((entry) => entry.key !== key);
      if (enabled === true) {
        disabled.push({ key, reason: "Disabled manually.", disabledAt: new Date().toISOString(), source: "manual" });
      }
    }
  }
  if (apiKey !== undefined) {
    if (apiKey !== null && typeof apiKey !== "string") {
      throw new SettingsValidationError(`providers.${name}.apiKey must be a string or null.`);
    }
    keys = apiKey === null || apiKey === "" ? [] : [text(apiKey, `providers.${name}.apiKey`, 4000)];
  }
  if (apiKeyChanges !== undefined) {
    if (apiKey !== undefined) throw new SettingsValidationError("Use either apiKey or apiKeyChanges, not both.");
    const edits = object(apiKeyChanges, `providers.${name}.apiKeyChanges`);
    if (Object.keys(edits).some((key) => !["add", "replace", "remove"].includes(key))) {
      throw new SettingsValidationError(`Unknown API key edit for provider ${name}.`);
    }
    const originalLength = keys.length;
    const index = (value: unknown): number => numberInRange(value, `API key index for provider ${name}`, 0, originalLength - 1);
    const removals = new Set<number>();
    if (edits.remove !== undefined) {
      if (!Array.isArray(edits.remove)) throw new SettingsValidationError("apiKeyChanges.remove must be an array.");
      for (const value of edits.remove) removals.add(index(value));
    }
    if (edits.replace !== undefined) {
      for (const [rawIndex, value] of Object.entries(object(edits.replace, "apiKeyChanges.replace"))) {
        if (!/^(0|[1-9]\d*)$/.test(rawIndex)) throw new SettingsValidationError(`Invalid API key index for provider ${name}.`);
        keys[index(Number(rawIndex))] = text(value, `providers.${name}.apiKeyChanges.replace.${rawIndex}`, 4000);
      }
    }
    keys = keys.filter((_, keyIndex) => !removals.has(keyIndex));
    if (edits.add !== undefined) {
      if (!Array.isArray(edits.add)) throw new SettingsValidationError("apiKeyChanges.add must be an array.");
      keys.push(...edits.add.map((value, keyIndex) => text(value, `providers.${name}.apiKeyChanges.add.${keyIndex}`, 4000)));
    }
  }
  if (keyLimitChanges !== undefined) {
    const edits = object(keyLimitChanges, `providers.${name}.keyLimitChanges`);
    for (const [rawIndex, value] of Object.entries(edits)) {
      if (!/^(0|[1-9]\d*)$/.test(rawIndex)) throw new SettingsValidationError(`Invalid API key index for provider ${name}.`);
      const index = numberInRange(Number(rawIndex), `API key index for provider ${name}`, 0, originalKeys.length - 1);
      const key = originalKeys[index];
      if (!key) continue;
      const parsed = parseLimits(value, `providers.${name}.keyLimitChanges.${rawIndex}`);
      if (parsed) keyLimits[key] = parsed;
      else delete keyLimits[key];
    }
  }
  keys = [...new Set(keys)];
  if (keys.length > maxProviderKeys()) throw new SettingsValidationError(`Provider ${name} cannot have more than ${maxProviderKeys()} API keys.`);
  disabled = disabled.filter((entry) => keys.includes(entry.key));
  keyLimits = Object.fromEntries(Object.entries(keyLimits).filter(([key]) => keys.includes(key)));
  const next = { ...current, ...safeChanges, apiKey: keys[0] || "", apiKeys: keys } as ProviderSettings;
  if (disabled.length) next.disabledKeys = disabled;
  else delete next.disabledKeys;
  const providerLimits = limits === undefined ? current.limits : parseLimits(limits, `providers.${name}.limits`);
  if (providerLimits) next.limits = providerLimits;
  else delete next.limits;
  if (Object.keys(keyLimits).length) next.keyLimits = keyLimits;
  else delete next.keyLimits;
  if (safeChanges.upstreamApi === null) delete next.upstreamApi;
  if (safeChanges.transport === null) delete next.transport;
  if (safeChanges.proxyUrl === null || (typeof safeChanges.proxyUrl === "string" && !safeChanges.proxyUrl.trim())) delete next.proxyUrl;
  return next;
}

function migrateSettings(raw: unknown): unknown {
  const root = object(raw, "settings");
  const providers = object(root.providers || {}, "providers");
  const migratedProviders = { ...providers };
  for (const [name, value] of Object.entries(providers)) {
    const provider = { ...object(value, `providers.${name}`) };
    if (name === POLLINATIONS_STEALTH_PROVIDER && !provider.fixedModel) {
      provider.fixedModel = POLLINATIONS_STEALTH_MODEL;
    }
    delete provider.model;
    migratedProviders[name] = provider;
  }
  return { ...root, providers: migratedProviders };
}

export async function loadSettings(): Promise<Settings> {
  let raw: string;
  try {
    raw = await readFile(settingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const initial = structuredClone(DEFAULT_SETTINGS);
    await writeSettings(initial);
    return initial;
  }
  return validateSettings(migrateSettings(JSON.parse(raw)));
}

async function writeSettings(settings: Settings, filePath = settingsPath): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export class SettingsStore {
  private settings: Settings;
  private version = 1;
  private saveQueue: Promise<unknown> = Promise.resolve();

  constructor(settings: Settings, private readonly filePath = settingsPath) {
    this.settings = validateSettings(settings);
  }

  /** Bumps on every persisted change; lets callers cache settings-derived values. */
  get revision(): number {
    return this.version;
  }

  get(): Settings {
    return structuredClone(this.settings);
  }

  getPublic(): PublicSettings {
    const settings = this.get();
    const { proxyApiKey, ...server } = settings.server;
    const providers = Object.fromEntries(
      Object.entries(settings.providers).map(([name, provider]) => {
        const { apiKey, apiKeys, disabledKeys, ...safeProvider } = provider;
        const keys = apiKeys?.length ? apiKeys : apiKey ? [apiKey] : [];
        const disabledByKey = new Map((disabledKeys || []).map((entry) => [entry.key, entry]));
        const keyStates = keys.map((key, index) => {
          const disabled = disabledByKey.get(key);
          const ownLimits = provider.keyLimits?.[key];
          const base = disabled
            ? { index, disabled: true, reason: disabled.reason, disabledAt: disabled.disabledAt, source: disabled.source }
            : { index, disabled: false };
          return ownLimits ? { ...base, limits: ownLimits } : base;
        });
        return [name, { ...safeProvider, hasApiKey: keys.length > 0, apiKeyCount: keys.length, keyStates }];
      })
    );
    return {
      revision: this.version,
      server: { ...server, hasProxyApiKey: Boolean(proxyApiKey) },
      providers,
      models: settings.models,
      modelReasoning: settings.modelReasoning || {},
      modelConcurrent: settings.modelConcurrent || {},
      proxies: settings.proxies || [],
      modelCatalogs: settings.modelCatalogs || {},
      modelAvailability: settings.modelAvailability || {},
      ...(publicHuggingFace(settings.huggingFace) === undefined ? {} : { huggingFace: publicHuggingFace(settings.huggingFace) })
    };
  }

  /** Save the Hugging Face export target. A new token replaces the saved one; empty clears it. */
  async updateHuggingFace(input: unknown): Promise<PublicHuggingFaceSettings> {
    const operation = this.saveQueue.then(async () => {
      const next = this.get();
      next.huggingFace = parseHuggingFaceConfig(input, next.huggingFace);
      const validated = validateSettings(next);
      await writeSettings(validated, this.filePath);
      this.settings = validated;
      this.version += 1;
      return publicHuggingFace(this.get().huggingFace) as PublicHuggingFaceSettings;
    });
    this.saveQueue = operation.catch(() => undefined);
    return operation;
  }

  /** Wait for queued settings writes before a restart or shutdown. */
  async flush(): Promise<void> {
    await this.saveQueue.catch(() => undefined);
  }

  private queueKeyState(providerName: string, key: string, disable: boolean, reason: string): Promise<void> {
    const operation = this.saveQueue.then(async () => {
      const next = this.get();
      const provider = next.providers[providerName];
      if (!provider) return;
      const keys = provider.apiKeys?.length ? provider.apiKeys : provider.apiKey ? [provider.apiKey] : [];
      if (!keys.includes(key)) return;
      const existing = (provider.disabledKeys || []).some((entry) => entry.key === key);
      if (disable === existing) return;
      if (disable) {
        provider.disabledKeys = [
          ...(provider.disabledKeys || []),
          { key, reason: reason.slice(0, 300) || "Authentication failed.", disabledAt: new Date().toISOString(), source: "auto" }
        ];
      } else {
        provider.disabledKeys = (provider.disabledKeys || []).filter((entry) => entry.key !== key);
        if (!provider.disabledKeys.length) delete provider.disabledKeys;
      }
      const validated = validateSettings(next);
      await writeSettings(validated, this.filePath);
      this.settings = validated;
      this.version += 1;
    });
    this.saveQueue = operation.catch(() => undefined);
    return operation;
  }

  /** Disable a rejected key at once and persist it with the reason. */
  disableKey(providerName: string, key: string, reason: string): Promise<void> {
    return this.queueKeyState(providerName, key, true, reason);
  }

  /** Re-enable a key only after a successful explicit test. */
  enableKey(providerName: string, key: string): Promise<void> {
    return this.queueKeyState(providerName, key, false, "");
  }

  async update(update: SettingsUpdate): Promise<PublicSettings> {
    const operation = this.saveQueue.then(async () => {
      if (update.revision !== undefined && update.revision !== this.version) {
        const error = new SettingsValidationError("Settings changed in another tab. Reload before saving.");
        error.statusCode = 409;
        throw error;
      }
      const next = this.get();
      if (update.server) {
        const { proxyApiKey, ...server } = update.server;
        Object.assign(next.server, server);
        if (proxyApiKey !== undefined) next.server.proxyApiKey = proxyApiKey || "";
      }
      const removals = new Set<string>();
      if (update.removeProviders !== undefined) {
        if (!Array.isArray(update.removeProviders)) {
          throw new SettingsValidationError("removeProviders must be an array of provider IDs.");
        }
        for (const name of update.removeProviders) {
          if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(name)
            || ["constructor", "prototype", "__proto__"].includes(name) || !Object.hasOwn(next.providers, name)) {
            throw new SettingsValidationError("removeProviders must contain valid configured provider IDs.");
          }
          if (update.providers && Object.hasOwn(update.providers, name)) {
            throw new SettingsValidationError(`Cannot update and remove provider ${name} in the same request.`);
          }
          removals.add(name);
        }
      }
      if (update.providers) {
        for (const [name, changes] of Object.entries(object(update.providers, "providers"))) {
          if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(name) || ["constructor", "prototype", "__proto__"].includes(name)) {
            throw new SettingsValidationError("Provider IDs must use lowercase letters, numbers, hyphens or underscores.");
          }
          const current = Object.hasOwn(next.providers, name) ? next.providers[name] : {
            enabled: false, baseUrl: "", apiKey: "", apiKeys: [], authHeader: "Bearer" as const
          };
          next.providers[name] = applyProviderUpdate(current, changes, name);
        }
      }
      if (update.models) next.models = structuredClone(update.models);
      if (update.modelReasoning !== undefined) {
        const entries = Object.entries(object(update.modelReasoning, "modelReasoning"));
        const nextModelReasoning: Record<string, ReasoningEffort> = {};
        for (const [name, value] of entries) {
          if (value === "" || value === null || value === undefined) continue;
          nextModelReasoning[name] = value as ReasoningEffort;
        }
        next.modelReasoning = nextModelReasoning;
      }
      if (update.modelConcurrent !== undefined) {
        const entries = Object.entries(object(update.modelConcurrent, "modelConcurrent"));
        const nextModelConcurrent: Record<string, number> = {};
        for (const [name, value] of entries) {
          if (value === "" || value === null || value === undefined || value === 0) continue;
          nextModelConcurrent[name] = value as number;
        }
        next.modelConcurrent = nextModelConcurrent;
      }
      if (update.proxies !== undefined) next.proxies = structuredClone(update.proxies);
      const rawUpdate = update as SettingsUpdate & {
        modelCatalogs?: Settings["modelCatalogs"];
        modelAvailability?: Settings["modelAvailability"];
      };
      if (rawUpdate.modelCatalogs) next.modelCatalogs = structuredClone(rawUpdate.modelCatalogs);
      if (rawUpdate.modelAvailability) next.modelAvailability = structuredClone(rawUpdate.modelAvailability);
      for (const name of removals) {
        delete next.providers[name];
        delete next.modelCatalogs?.[name];
        delete next.modelAvailability?.[name];
      }
      if (removals.size) {
        next.models = Object.fromEntries(Object.entries(next.models).flatMap(([name, routes]) => {
          if (!Array.isArray(routes)) throw new SettingsValidationError(`models.${name} must be an array.`);
          const remaining = routes.filter((route) => !removals.has(object(route, `models.${name} route`).provider as string));
          return remaining.length ? [[name, remaining]] : [];
        }));
      }
      next.providers = Object.fromEntries(
        Object.entries(next.providers).map(([name, provider]) => {
          if (name === POLLINATIONS_STEALTH_PROVIDER) provider.fixedModel = POLLINATIONS_STEALTH_MODEL;
          return [name, provider];
        })
      );
      const validated = validateSettings(next);
      await writeSettings(validated, this.filePath);
      this.settings = validated;
      this.version += 1;
      return this.getPublic();
    });
    this.saveQueue = operation.catch(() => undefined);
    return operation;
  }
}
