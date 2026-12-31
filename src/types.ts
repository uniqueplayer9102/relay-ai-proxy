import type { ReasoningEffort } from "./reasoning.js";

export type AuthHeader = "Bearer" | "None";

export interface KeyLimits {
  /** Requests per rolling minute. */
  rpm?: number;
  /** Requests per rolling day. */
  rpd?: number;
  /** Tokens per rolling day. */
  tpd?: number;
  /** Requests in flight at once. Omitted or 0 means no limit. */
  concurrent?: number;
}

export interface UsageCounts {
  rpm: number;
  rpd: number;
  tpd: number;
}

/** Prompt-cache tokens for the rolling day. */
export interface CacheCounts {
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageSnapshot {
  providers: Record<string, UsageCounts>;
  models: Record<string, UsageCounts>;
  cache?: {
    providers: Record<string, CacheCounts>;
    models: Record<string, CacheCounts>;
  };
}

export interface DisabledKey {
  /** Kept out of public settings; only its index and metadata are exposed. */
  key: string;
  reason: string;
  disabledAt: string;
  source: "auto" | "manual";
}

export interface PublicKeyState {
  index: number;
  disabled: boolean;
  reason?: string;
  disabledAt?: string;
  source?: "auto" | "manual";
  /** Limits saved on this key. Empty fields inherit the route or provider limit. */
  limits?: KeyLimits;
  /** Current rolling usage for this key. */
  usage?: UsageCounts;
  /** Rolling prompt-cache tokens for this key. */
  cache?: CacheCounts;
}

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
  /** Upstream HTTP transport. Omitted or "fetch" uses Node's fetch; "curl" runs the system curl binary. */
  transport?: "fetch" | "curl";
  /** Proxy URL for this provider (http, https, socks4, socks4a, socks5 or socks5h). Forces the curl transport. */
  proxyUrl?: string;
  /** When set, every route using this provider must use this exact model. */
  fixedModel?: string;
  /** Dead keys stay listed here until a manual or successful test re-enables them. */
  disabledKeys?: DisabledKey[];
  /** Set false to keep auto-mint away from this provider's key pool. Omitted means allowed. */
  autoMint?: boolean;
  /** Default limits for every key without its own limit. */
  limits?: KeyLimits;
  /** Limits for one saved key, keyed by the key value. */
  keyLimits?: Record<string, KeyLimits>;
}

export interface RouteSettings {
  provider: string;
  model: string;
  enabled: boolean;
  /** Limits for this provider/model route. A key's own limit wins over this. */
  limits?: KeyLimits;
}

export interface PromptRewriteRule {
  /** Set false to keep the rule listed but skip it. Omitted means enabled. */
  enabled?: boolean;
  /** Markers that must all appear in a system prompt, case and whitespace insensitive. */
  match: string[];
  /** Replacement text for the matching block. {model} becomes the public model id. */
  replacement: string;
}

export interface ServerSettings {
  host: string;
  port: number;
  proxyApiKey: string;
  timeoutMs: number;
  /** Client requests per minute per IP across the proxy routes. 0 disables the limiter. */
  rateLimitRpm?: number;
  /** Trust X-Forwarded-For from a local reverse proxy when deriving the client address. */
  trustProxy?: boolean;
  /** Seconds an identical non-streaming answer is replayed from cache. 0 disables the cache. */
  answerCacheTtlSec?: number;
  /** Save proxied chats to conversations.jsonl. Off means the Chats view stays empty. Default true. */
  logConversations?: boolean;
  /** Browser origins allowed to call the API routes (CORS). Empty disables CORS headers. */
  corsOrigins?: string[];
  /** Estimated list prices used by the per-chat cost display. */
  pricing?: import("./pricing.js").PriceTable;
  /** Default reasoning effort when a request does not set its own. */
  reasoningEffort?: ReasoningEffort;
}

export interface HuggingFaceSettings {
  /** Dataset repo, for example username/relay-chats. */
  repoId: string;
  /** Path inside the repo. */
  path: string;
  /** Create the repo as private when it does not exist. */
  private: boolean;
  /** Try to create the repo when it does not exist. */
  create: boolean;
  /** Optional saved token. Never returned to the browser. */
  token?: string;
}

export interface PublicHuggingFaceSettings {
  repoId: string;
  path: string;
  private: boolean;
  create: boolean;
  hasToken: boolean;
}

export interface Settings {
  server: ServerSettings;
  providers: Record<string, ProviderSettings>;
  models: Record<string, RouteSettings[]>;
  /** Per-model reasoning effort overrides keyed by public model name. Missing entries inherit the server default. */
  modelReasoning?: Record<string, ReasoningEffort>;
  /** Per-model in-flight request limit keyed by public model name. Missing or 0 means no limit. */
  modelConcurrent?: Record<string, number>;
  /** Proxy list used for account minting. */
  proxies?: string[];
  modelCatalogs?: Record<string, string[]>;
  modelAvailability?: Record<string, Record<string, boolean>>;
  /** Optional Hugging Face chat-log export target. */
  huggingFace?: HuggingFaceSettings;
  /** System prompt rewrite rules applied before requests go upstream. Missing means the default list. */
  promptRewrites?: PromptRewriteRule[];
}

export interface PublicProviderSettings extends Omit<ProviderSettings, "apiKey" | "apiKeys" | "disabledKeys" | "keyLimits"> {
  hasApiKey: boolean;
  apiKeyCount: number;
  keyStates: PublicKeyState[];
}

export interface PublicSettings {
  revision: number;
  server: Omit<ServerSettings, "proxyApiKey"> & { hasProxyApiKey: boolean };
  providers: Record<string, PublicProviderSettings>;
  models: Record<string, RouteSettings[]>;
  modelReasoning?: Record<string, ReasoningEffort>;
  modelConcurrent?: Record<string, number>;
  proxies: string[];
  modelCatalogs?: Record<string, string[]>;
  modelAvailability?: Record<string, Record<string, boolean>>;
  huggingFace?: PublicHuggingFaceSettings;
  usage?: UsageSnapshot;
}

export interface ProviderSettingsUpdate extends Partial<Omit<ProviderSettings, "apiKey" | "apiKeys" | "upstreamApi" | "transport" | "proxyUrl" | "limits" | "keyLimits">> {
  /** Undefined keeps the preference; null removes the API restriction. */
  upstreamApi?: ProviderSettings["upstreamApi"] | null;
  /** Undefined keeps the current transport; null restores the default fetch transport. */
  transport?: ProviderSettings["transport"] | null;
  /** Undefined keeps the current proxy; null or an empty string clears it. */
  proxyUrl?: ProviderSettings["proxyUrl"] | null;
  /** Undefined keeps the current key, null clears it, and a string replaces it. */
  apiKey?: string | null;
  /** Indices refer to the saved pool; removals win over replacements at the same index. */
  apiKeyChanges?: {
    add?: string[];
    replace?: Record<number, string>;
    remove?: number[];
  };
  /** true disables a saved key, false re-enables it. Indices refer to the original pool. */
  keyStatusChanges?: Record<number, boolean>;
  /** null clears the provider default. */
  limits?: KeyLimits | null;
  /** Per-key limits by original pool index; null clears the key's own limit. */
  keyLimitChanges?: Record<number, KeyLimits | null>;
}

export interface SettingsUpdate {
  revision?: number;
  proxies?: string[];
  server?: Partial<Omit<ServerSettings, "proxyApiKey" | "reasoningEffort">> & {
    proxyApiKey?: string | null;
    /** Empty string or null clears the default. */
    reasoningEffort?: ReasoningEffort | "" | null;
  };
  providers?: Record<string, ProviderSettingsUpdate>;
  /** Remove providers and all associated routes, catalogs and availability atomically. */
  removeProviders?: string[];
  models?: Record<string, RouteSettings[]>;
  /** Full per-model effort map. An empty string or null removes one entry. */
  modelReasoning?: Record<string, ReasoningEffort | "" | null>;
  /** Full per-model concurrent limit map. 0, an empty string or null removes one entry. */
  modelConcurrent?: Record<string, number | "" | null>;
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
  /** Enabled keys that currently have an error streak. */
  failingKeys?: number;
  /** Enabled keys in the pool when the health was computed. */
  poolSize?: number;
}
