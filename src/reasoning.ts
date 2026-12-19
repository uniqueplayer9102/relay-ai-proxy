/**
 * Reasoning / thinking override for proxied requests.
 * Clients may send reasoning_effort, reasoning.effort, or Anthropic-style thinking.
 * Each upstream gets the value translated into its own request format.
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const EFFORT_SET = new Set<string>(REASONING_EFFORTS);

export interface ReasoningOverride {
  effort: ReasoningEffort;
  /** Token budget from thinking.budget_tokens or reasoning.max_tokens, when the client sent one. */
  budgetTokens?: number;
}

export class ReasoningError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseEffort(value: unknown, field: string): ReasoningEffort {
  if (typeof value !== "string" || !EFFORT_SET.has(value.trim().toLowerCase())) {
    throw new ReasoningError(`${field} must be one of: ${REASONING_EFFORTS.join(", ")}.`);
  }
  return value.trim().toLowerCase() as ReasoningEffort;
}

function effortFromBudget(budget: number): ReasoningEffort {
  if (budget <= ANTHROPIC_THINKING_BUDGETS.minimal) return "low";
  if (budget <= ANTHROPIC_THINKING_BUDGETS.medium) return "medium";
  if (budget <= ANTHROPIC_THINKING_BUDGETS.high) return "high";
  if (budget <= ANTHROPIC_THINKING_BUDGETS.xhigh) return "xhigh";
  if (budget <= ANTHROPIC_THINKING_BUDGETS.max) return "max";
  return "max";
}

function budgetTokens(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1024) {
    throw new ReasoningError("reasoning.max_tokens must be an integer of at least 1024.");
  }
  return value;
}

/** Read a reasoning override from a request body. Throws ReasoningError on invalid input. */
export function parseReasoningRequest(body: Record<string, unknown>): ReasoningOverride | undefined {
  if (body.reasoning_effort !== undefined && body.reasoning_effort !== null) {
    return { effort: parseEffort(body.reasoning_effort, "reasoning_effort") };
  }
  const reasoning = body.reasoning;
  if (isRecord(reasoning)) {
    if (reasoning.effort !== undefined && reasoning.effort !== null) {
      const effort = parseEffort(reasoning.effort, "reasoning.effort");
      if (reasoning.max_tokens !== undefined && reasoning.max_tokens !== null) {
        return { effort, budgetTokens: budgetTokens(reasoning.max_tokens) };
      }
      return { effort };
    }
    if (reasoning.max_tokens !== undefined && reasoning.max_tokens !== null) {
      const budget = budgetTokens(reasoning.max_tokens);
      return { effort: effortFromBudget(budget), budgetTokens: budget };
    }
  }
  const thinking = body.thinking;
  if (thinking === undefined || thinking === null) return undefined;
  if (typeof thinking === "boolean") return { effort: thinking ? "medium" : "none" };
  if (!isRecord(thinking)) {
    throw new ReasoningError('thinking must be a boolean or an object with type "enabled" or "disabled".');
  }
  if (thinking.type === "disabled") return { effort: "none" };
  if (thinking.type !== "enabled") {
    throw new ReasoningError('thinking.type must be "enabled" or "disabled".');
  }
  if (thinking.budget_tokens !== undefined) {
    const budget = thinking.budget_tokens;
    if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1024) {
      throw new ReasoningError("thinking.budget_tokens must be an integer of at least 1024.");
    }
    return { effort: effortFromBudget(budget), budgetTokens: budget };
  }
  return { effort: "medium" };
}

/** Request override wins; otherwise use the server default; otherwise leave the provider default. */
export function resolveReasoning(
  body: Record<string, unknown>,
  defaultEffort?: ReasoningEffort
): ReasoningOverride | undefined {
  const requested = parseReasoningRequest(body);
  if (requested) return requested;
  return defaultEffort ? { effort: defaultEffort } : undefined;
}

/** Read whether the client wants reasoning exposed in responses. Default: yes. */
export function responseReasoningOptions(body: Record<string, unknown>): { include: boolean } {
  let include = true;
  if (body.include_reasoning !== undefined && body.include_reasoning !== null) {
    if (typeof body.include_reasoning !== "boolean") {
      throw new ReasoningError("include_reasoning must be true or false.");
    }
    include = body.include_reasoning;
  }
  const reasoning = body.reasoning;
  if (isRecord(reasoning) && reasoning.exclude !== undefined && reasoning.exclude !== null) {
    if (typeof reasoning.exclude !== "boolean") {
      throw new ReasoningError("reasoning.exclude must be true or false.");
    }
    if (reasoning.exclude) include = false;
  }
  return { include };
}

/** Copy a reasoning object without the proxy-only exclude flag. */
export function cleanReasoningObject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const { exclude: _exclude, ...rest } = value;
  return rest;
}

/** Remove proxy-only response options before forwarding a request upstream. */
export function stripResponseReasoningOptions<T extends Record<string, unknown>>(body: T): T {
  const hasTopLevel = "include_reasoning" in body;
  const hasExclude = isRecord(body.reasoning) && "exclude" in body.reasoning;
  if (!hasTopLevel && !hasExclude) return body;
  const next: Record<string, unknown> = { ...body };
  delete next.include_reasoning;
  if (hasExclude) {
    const cleaned = cleanReasoningObject(body.reasoning) ?? {};
    if (Object.keys(cleaned).length) next.reasoning = cleaned;
    else delete next.reasoning;
  }
  return next as T;
}

/** OpenAI-compatible chat/completions format: reasoning_effort. */
export function applyOpenAiChatReasoning<T extends Record<string, unknown>>(body: T, reasoning?: ReasoningOverride): T {
  if (!reasoning) return body;
  const next: Record<string, unknown> = { ...body, reasoning_effort: reasoning.effort };
  delete next.thinking;
  delete next.reasoning;
  delete next.include_reasoning;
  return next as T;
}

/** OpenAI Responses format: reasoning.effort. */
export function applyResponsesReasoning<T extends Record<string, unknown>>(body: T, reasoning?: ReasoningOverride): T {
  if (!reasoning) return body;
  const existing = cleanReasoningObject(body.reasoning) ?? {};
  const next: Record<string, unknown> = { ...body, reasoning: { ...existing, effort: reasoning.effort } };
  delete next.reasoning_effort;
  delete next.thinking;
  delete next.include_reasoning;
  return next as T;
}

/** Anthropic thinking budgets keyed by effort level (minimum budget is 1024 tokens). */
export const ANTHROPIC_THINKING_BUDGETS: Record<Exclude<ReasoningEffort, "none">, number> = {
  minimal: 10240,
  low: 10240,
  medium: 40960,
  high: 81920,
  xhigh: 160000,
  max: 320000
};

/** Upper bounds accepted by current Anthropic models. Higher values are clamped. */
export const ANTHROPIC_MAX_THINKING_BUDGET = 60000;
export const ANTHROPIC_THINKING_OUTPUT_HEADROOM = 10240;
export const ANTHROPIC_MAX_OUTPUT_TOKENS = 64000;

/** Resolve the Anthropic thinking budget from an effort level or an explicit token budget. */
export function anthropicThinkingBudget(reasoning: ReasoningOverride): number {
  const requested = reasoning.budgetTokens ?? ANTHROPIC_THINKING_BUDGETS[reasoning.effort as Exclude<ReasoningEffort, "none">];
  return Math.min(ANTHROPIC_MAX_THINKING_BUDGET, Math.max(1024, requested));
}
