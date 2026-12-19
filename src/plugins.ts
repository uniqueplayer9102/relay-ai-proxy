import { readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderSettings } from "./types.js";

export type ProxyEndpointName = "chat/completions" | "responses" | "embeddings";

export interface ProviderPluginContext {
  providerName: string;
  provider: ProviderSettings;
}

export interface PluginRequestContext extends ProviderPluginContext {
  endpoint: ProxyEndpointName;
  publicModel: string;
  model: string;
  url: string;
  body: Record<string, unknown>;
}

export interface PluginPreparation {
  url?: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface PluginDiscoveryContext extends ProviderPluginContext {
  apiKey: string;
  fetch: typeof fetch;
  timeoutMs: number;
}

export interface PluginDiscoveryResult {
  models: string[];
  message?: string;
}

export interface PluginHooks {
  /** Override or adjust the provider base URL. Return undefined to keep the current value. */
  baseUrl?: (context: ProviderPluginContext) => string | undefined;
  /** Merge provider request headers. */
  headers?: (context: ProviderPluginContext) => Record<string, string> | undefined;
  /** Rewrite the outgoing request after model mapping and format translation. */
  prepareRequest?: (context: PluginRequestContext) => PluginPreparation | undefined;
  /** Replace the default model-discovery request for this provider. */
  discoverModels?: (context: PluginDiscoveryContext) => Promise<PluginDiscoveryResult | undefined>;
}

export interface ProxyPlugin {
  name: string;
  /** A provider ID, or a list of IDs. Omit to apply to every provider. */
  provider?: string | string[];
  hooks: PluginHooks;
}

function pluginApplies(plugin: ProxyPlugin, providerName: string): boolean {
  if (!plugin.provider) return true;
  return Array.isArray(plugin.provider) ? plugin.provider.includes(providerName) : plugin.provider === providerName;
}

/** Ordered registry of local plugins. Later hooks can build on earlier results. */
export class PluginRegistry {
  constructor(private readonly plugins: ProxyPlugin[] = []) {}

  list(): ProxyPlugin[] {
    return [...this.plugins];
  }

  appliesTo(providerName: string): ProxyPlugin[] {
    return this.plugins.filter((plugin) => pluginApplies(plugin, providerName));
  }

  baseUrl(providerName: string, provider: ProviderSettings, fallback: string): string {
    let value = fallback;
    for (const plugin of this.appliesTo(providerName)) {
      const next = plugin.hooks.baseUrl?.({ providerName, provider });
      if (next) value = next;
    }
    return value;
  }

  headers(providerName: string, provider: ProviderSettings, fallback: Record<string, string>): Record<string, string> {
    let value = { ...fallback };
    for (const plugin of this.appliesTo(providerName)) {
      const next = plugin.hooks.headers?.({ providerName, provider });
      if (next) value = { ...value, ...next };
    }
    return value;
  }

  prepareRequest(context: PluginRequestContext): Required<Pick<PluginPreparation, "url" | "body">> & { headers: Record<string, string> } {
    let url = context.url;
    let body = context.body;
    let headers: Record<string, string> = {};
    for (const plugin of this.appliesTo(context.providerName)) {
      const next = plugin.hooks.prepareRequest?.({ ...context, url, body });
      if (!next) continue;
      if (next.url) url = next.url;
      if (next.body) body = next.body;
      if (next.headers) headers = { ...headers, ...next.headers };
    }
    return { url, body, headers };
  }

  async discoverModels(context: PluginDiscoveryContext): Promise<PluginDiscoveryResult | undefined> {
    for (const plugin of this.appliesTo(context.providerName)) {
      const result = await plugin.hooks.discoverModels?.(context);
      if (result) return { ...result, models: [...new Set(result.models.filter(Boolean))] };
    }
    return undefined;
  }
}

export function validatePlugin(value: unknown): ProxyPlugin {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A plugin must export a default object.");
  const plugin = value as Record<string, unknown>;
  if (typeof plugin.name !== "string" || !plugin.name.trim()) throw new Error("A plugin requires a non-empty name.");
  if (plugin.provider !== undefined && typeof plugin.provider !== "string" && !(Array.isArray(plugin.provider) && plugin.provider.every((item) => typeof item === "string"))) {
    throw new Error(`Plugin ${plugin.name}: provider must be a string or an array of strings.`);
  }
  if (!plugin.hooks || typeof plugin.hooks !== "object" || Array.isArray(plugin.hooks)) throw new Error(`Plugin ${plugin.name}: hooks must be an object.`);
  for (const hook of ["baseUrl", "headers", "prepareRequest", "discoverModels"]) {
    const fn = (plugin.hooks as Record<string, unknown>)[hook];
    if (fn !== undefined && typeof fn !== "function") throw new Error(`Plugin ${plugin.name}: hooks.${hook} must be a function.`);
  }
  return plugin as unknown as ProxyPlugin;
}

/** Load trusted local plugin modules. This executes their code with server privileges. */
export async function loadPlugins(directory = resolve(process.env.AI_PROXY_PLUGINS || resolve(process.cwd(), "plugins"))): Promise<PluginRegistry> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new PluginRegistry();
    throw new Error("Unable to read the plugins directory.");
  }
  const files = entries
    .filter((entry) => entry.isFile() && [".js", ".mjs"].includes(extname(entry.name)))
    .map((entry) => entry.name)
    .sort();
  const plugins: ProxyPlugin[] = [];
  for (const file of files) {
    const module = await import(pathToFileURL(join(directory, file)).href);
    try {
      plugins.push(validatePlugin(module.default));
    } catch (error) {
      throw new Error(`${file}: ${error instanceof Error ? error.message : "Invalid plugin."}`);
    }
  }
  return new PluginRegistry(plugins);
}
