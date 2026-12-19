import type { ProviderSettings, RouteSettings, Settings } from "./types.js";

export function providerKeyPool(provider: ProviderSettings): string[] {
  if (provider.authHeader === "None") return [""];
  return [...new Set(provider.apiKeys?.length ? provider.apiKeys : [provider.apiKey])];
}

/** Saved keys that are not disabled, in saved order. */
export function enabledKeyEntries(provider: ProviderSettings): Array<{ key: string; index: number }> {
  const disabled = new Set((provider.disabledKeys || []).map((entry) => entry.key));
  return providerKeyPool(provider)
    .map((key, index) => ({ key, index }))
    .filter((entry) => !disabled.has(entry.key));
}

/** A clear credential failure from a provider. */
export function isKeyAuthFailure(status: number, message: string): boolean {
  if (status === 401 || status === 403) return true;
  if (status !== 400) return false;
  return /invalid.{0,12}(api.?)?key|(api.?)?key.{0,20}(invalid|expired|revoked|disabled)|expired.{0,12}(key|token)|invalid.{0,12}(token|credential)|unauthorized|authentication failed/i.test(message);
}

export function routeAvailable(settings: Settings, route: RouteSettings): boolean {
  return route.enabled && Boolean(settings.providers[route.provider]?.enabled)
    && settings.modelAvailability?.[route.provider]?.[route.model] !== false;
}

/** Private providers remain usable directly, but do not expose models in discovery. */
export function routeListed(settings: Settings, route: RouteSettings): boolean {
  return routeAvailable(settings, route) && settings.providers[route.provider].visibility !== "private";
}

export function routeSupportsEndpoint(settings: Settings, route: RouteSettings, endpoint: "chat/completions" | "responses" | "embeddings"): boolean {
  const provider = settings.providers[route.provider];
  const preference = provider?.upstreamApi;
  if (preference === "anthropic") return endpoint === "chat/completions";
  if (preference === "responses" && provider?.chatViaResponses === true && endpoint === "chat/completions") return true;
  return endpoint === "embeddings" || preference === undefined || preference === endpoint;
}

const PROXY_PROTOCOLS = new Set(["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5a:"]);

/** Add a scheme to bare host:port values so URL parsers and agents agree. */
export function normalizeProxy(value: string): string {
  const trimmed = value.trim();
  if (/^socks[45]a?:/i.test(trimmed) && !/^socks[45]a?:\/\//i.test(trimmed)) return trimmed.replace(/^socks/i, "socks").replace(":", "://");
  return /^[a-z0-9+.-]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Validate one proxy address (host:port or URL) and return it trimmed. Throws a plain Error. */
export function validateProxyAddress(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 300 || /\s/.test(value.trim())) {
    throw new Error(`${label} must be a proxy address without spaces (host:port or http/https/socks URL).`);
  }
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(normalizeProxy(trimmed));
  } catch {
    throw new Error(`${label} must be a valid proxy address such as host:port or socks5://host:port.`);
  }
  if (!PROXY_PROTOCOLS.has(url.protocol)) {
    throw new Error(`${label} must use http, https, socks4, socks4a, socks5, or socks5a.`);
  }
  // URL drops default ports (https://host:443 → ""), so confirm the written address ends in :port.
  const writtenPort = /:(\d{1,5})$/.exec(trimmed)?.[1];
  const port = url.port ? Number(url.port) : writtenPort ? Number(writtenPort) : 0;
  if (!url.hostname || !(port >= 1 && port <= 65535)) {
    throw new Error(`${label} must include both a host and a port.`);
  }
  return trimmed;
}

export function maskSecrets(message: string, secrets: string[]): string {
  for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    message = message.split(secret).join("[REDACTED]");
  }
  return message;
}

/** Keep Cloudflare's generated URL in one place so every endpoint agrees. */
export function providerBaseUrl(name: string, provider: ProviderSettings): string {
  if (name === "cloudflare") {
    const accountId = provider.accountId?.trim();
    if (!accountId) throw new Error("Cloudflare requires an account ID.");
    return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`;
  }

  const baseUrl = provider.baseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new Error("Provider base URL is required.");
  return baseUrl;
}

export function providerHeaders(provider: ProviderSettings): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (provider.upstreamApi === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (provider.authHeader === "Bearer") {
      if (!provider.apiKey) throw new Error("Provider API key is required for Anthropic authentication.");
      headers["x-api-key"] = provider.apiKey;
    }
    return headers;
  }
  if (provider.authHeader === "Bearer") {
    if (!provider.apiKey) throw new Error("Provider API key is required for Bearer authentication.");
    headers.Authorization = `Bearer ${provider.apiKey}`;
  }
  return headers;
}

export function upstreamErrorMessage(body: string, fallback: string): string {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: unknown } | unknown;
      message?: unknown;
    };
    if (typeof parsed.error === "object" && parsed.error !== null && "message" in parsed.error) {
      const message = (parsed.error as { message?: unknown }).message;
      if (typeof message === "string") return message.slice(0, 1000);
    }
    if (typeof parsed.error === "string") return parsed.error.slice(0, 1000);
    if (typeof parsed.message === "string") return parsed.message.slice(0, 1000);
  } catch {
    // Non-JSON upstream errors are returned as plain text below.
  }
  return body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1000) || fallback;
}

export function retryableStatus(status: number): boolean {
  return [401, 403, 404, 408, 409, 422, 429].includes(status) || status >= 500;
}
