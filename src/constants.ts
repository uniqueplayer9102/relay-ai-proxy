import { DEFAULT_PROMPT_REWRITES } from "./prompt-rewrites.js";
import type { Settings } from "./types.js";

export const POLLINATIONS_STEALTH_PROVIDER = "pollinations-stealth";
export const POLLINATIONS_STEALTH_MODEL = "community/uniqueplayer9102/orolo-alpha";

export const DEFAULT_SETTINGS: Settings = {
  server: {
    host: "127.0.0.1",
    port: 8787,
    proxyApiKey: "change-me",
    timeoutMs: 120_000
  },
  providers: {
    unorouter: {
      enabled: false,
      baseUrl: "https://api.unorouter.com/v1",
      apiKey: "",
      authHeader: "Bearer"
    },
    pollinations: {
      enabled: false,
      baseUrl: "https://gen.pollinations.ai/v1",
      apiKey: "",
      authHeader: "Bearer"
    },
    [POLLINATIONS_STEALTH_PROVIDER]: {
      enabled: false,
      baseUrl: "https://gen.pollinations.ai/v1",
      apiKey: "",
      authHeader: "Bearer",
      fixedModel: POLLINATIONS_STEALTH_MODEL
    },
    cohere: {
      enabled: false,
      baseUrl: "https://api.cohere.ai/compatibility/v1",
      apiKey: "",
      authHeader: "Bearer"
    },
    cloudflare: {
      enabled: false,
      baseUrl: "",
      apiKey: "",
      accountId: "",
      authHeader: "Bearer"
    }
  },
  models: {
    [POLLINATIONS_STEALTH_MODEL]: [
      {
        provider: POLLINATIONS_STEALTH_PROVIDER,
        model: POLLINATIONS_STEALTH_MODEL,
        enabled: true
      }
    ]
  },
  promptRewrites: DEFAULT_PROMPT_REWRITES
};
