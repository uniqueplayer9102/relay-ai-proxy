/**
 * Rough per-million-token prices for cost estimates in the dashboard. These are
 * list prices, not billing truth: providers change them and free tiers exist.
 * A route's own price wins over a provider default, then a model-name guess.
 */
export interface TokenPrice {
  /** Dollars per 1M prompt tokens. */
  input?: number;
  /** Dollars per 1M completion tokens. */
  output?: number;
  /** Dollars per 1M prompt tokens served from the provider prompt cache. */
  cachedInput?: number;
}

export interface PriceTable {
  /** Keyed by public model name. */
  models?: Record<string, TokenPrice>;
  /** Keyed by provider name, used when the model has no price. */
  providers?: Record<string, TokenPrice>;
}

/** Known list prices (USD per 1M tokens) for common free-tier and paid models. */
const KNOWN_PRICES: Record<string, TokenPrice> = {
  "glm-5.3-flash": { input: 0.06, output: 0.22 },
  "glm-5.3-flash-free": { input: 0, output: 0 },
  "glm-5.3": { input: 0.7, output: 1.32 },
  "glm-5.3-free": { input: 0, output: 0 },
  "glm-5.2": { input: 0.45, output: 1.44 },
  "glm-4.7-flash": { input: 0.06, output: 0.4 },
  "glm-4.7": { input: 0.32, output: 1.4 },
  "deepseek-v4.1-flash": { input: 0.28, output: 0.42, cachedInput: 0.028 },
  "deepseek-v4-flash-0731": { input: 0.28, output: 0.42, cachedInput: 0.028 },
  "claude-fable-5": { input: 3, output: 15, cachedInput: 0.3 },
  "claude-opus-5": { input: 15, output: 75, cachedInput: 1.5 },
  "gpt-6-luna": { input: 0.25, output: 2 },
  "gpt-6": { input: 1.25, output: 10 }
};

/** Normalize a model id to the table key: lowercase, strip vendor prefix and ":free" style suffixes. */
function priceKey(model: string): string {
  return model
    .toLowerCase()
    .replace(/^[^/]+\//, "")
    .replace(/:(free|beta|preview|latest)$/g, "")
    .trim();
}

/** Pick a price for a model: exact match, then the base name without a "-free" suffix, then provider default. */
export function resolvePrice(model: string, provider?: string, table?: PriceTable): TokenPrice | undefined {
  const named = table?.models?.[model];
  if (named) return named;
  const key = priceKey(model);
  const guessed = KNOWN_PRICES[key];
  if (guessed) return guessed;
  // A "-free" variant that is not priced is free.
  if (/free$/i.test(key)) return { input: 0, output: 0 };
  if (provider && table?.providers?.[provider]) return table.providers[provider];
  return undefined;
}

export interface CostInput {
  model: string;
  provider?: string;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  table?: PriceTable;
}

/** Estimated dollars for one request, or undefined when the model has no known price. */
export function estimateCost(input: CostInput): number | undefined {
  const price = resolvePrice(input.model, input.provider, input.table);
  if (!price) return undefined;
  const cached = Math.max(0, input.cachedTokens ?? 0);
  const prompt = Math.max(0, (input.promptTokens ?? 0) - cached);
  const completion = Math.max(0, input.completionTokens ?? 0);
  const cachedPrice = price.cachedInput ?? price.input ?? 0;
  const dollars = (prompt * (price.input ?? 0) + cached * cachedPrice + completion * (price.output ?? 0)) / 1_000_000;
  return Number.isFinite(dollars) ? dollars : undefined;
}

/** Format a dollar figure compactly: $0.00042, $0.0123, $1.23. */
export function formatCost(dollars: number | undefined): string {
  if (dollars === undefined) return "";
  if (dollars === 0) return "$0";
  if (dollars < 0.0001) return `$${dollars.toFixed(6)}`;
  if (dollars < 0.01) return `$${dollars.toFixed(4)}`;
  if (dollars < 1) return `$${dollars.toFixed(3)}`;
  return `$${dollars.toFixed(2)}`;
}
