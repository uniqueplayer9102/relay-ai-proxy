export type AuthHeader = "Bearer" | "None";

export interface ProviderSettings {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  apiKeys?: string[];
  authHeader: AuthHeader;
  accountId?: string;
  title?: string;
  description?: string;
  /** Controls model discovery only, not authorization for direct requests. */
  visibility?: "private" | "public";
  /** Omitted preserves compatibility with every supported proxy endpoint. */
  /** Anthropic uses its native Messages API translated from OpenAI chat completions. */
  upstreamApi?: "chat/completions" | "responses" | "anthropic";
  /** Accept OpenAI chat completions and translate them to the Responses API. */
  chatViaResponses?: boolean;
  /** When set, every route using this provider must use this exact model. */
  fixedModel?: string;
}

export interface RouteSettings {
  provider: string;
  model: string;
  enabled: boolean;
}

export interface ServerSettings {
  host: string;
  port: number;
  proxyApiKey: string;
  timeoutMs: number;
}

export interface Settings {
  server: ServerSettings;
  providers: Record<string, ProviderSettings>;
  models: Record<string, RouteSettings[]>;
  modelCatalogs?: Record<string, string[]>;
  modelAvailability?: Record<string, Record<string, boolean>>;
}

export interface PublicProviderSettings extends Omit<ProviderSettings, "apiKey" | "apiKeys"> {
  hasApiKey: boolean;
  apiKeyCount: number;
}

export interface PublicSettings {
  revision: number;
  server: Omit<ServerSettings, "proxyApiKey"> & { hasProxyApiKey: boolean };
  providers: Record<string, PublicProviderSettings>;
  models: Record<string, RouteSettings[]>;
  modelCatalogs?: Record<string, string[]>;
  modelAvailability?: Record<string, Record<string, boolean>>;
}

export interface ProviderSettingsUpdate extends Partial<Omit<ProviderSettings, "apiKey" | "apiKeys" | "upstreamApi">> {
  /** Undefined keeps the preference; null removes the API restriction. */
  upstreamApi?: ProviderSettings["upstreamApi"] | null;
  /** Undefined keeps the current key, null clears it, and a string replaces it. */
  apiKey?: string | null;
  /** Indices refer to the saved pool; removals win over replacements at the same index. */
  apiKeyChanges?: {
    add?: string[];
    replace?: Record<number, string>;
    remove?: number[];
  };
}

export interface SettingsUpdate {
  revision?: number;
  server?: Partial<Omit<ServerSettings, "proxyApiKey">> & { proxyApiKey?: string | null };
  providers?: Record<string, ProviderSettingsUpdate>;
  /** Remove providers and all associated routes, catalogs and availability atomically. */
  removeProviders?: string[];
  models?: Record<string, RouteSettings[]>;
  modelCatalogs?: Record<string, string[]>;
  modelAvailability?: Record<string, Record<string, boolean>>;
}

export type ProviderHealthState = "unknown" | "online" | "offline" | "warning";

export interface ProviderHealth {
  state: ProviderHealthState;
  latencyMs?: number;
  checkedAt?: string;
  message?: string;
  consecutiveErrors?: number;
}
