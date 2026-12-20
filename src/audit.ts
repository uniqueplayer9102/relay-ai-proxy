/**
 * In-memory per-request audit trail exposed via /admin/audit and the dashboard.
 * Keeps the newest entries in a bounded ring buffer; reset on restart or via
 * POST /admin/audit/reset. No keys or prompt/response bodies are stored.
 */
export interface AuditTokens {
  prompt?: number;
  completion?: number;
  total?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export type AuditOutcome = "success" | "interrupted" | "failed" | "client_error" | "key_limits" | "no_provider";

export interface AuditAttempt {
  provider: string;
  model: string;
  keyIndex?: number;
  status: number;
  latencyMs: number;
  message?: string;
}

export interface AuditEntry {
  requestId: string;
  at: string;
  endpoint: string;
  model: string;
  stream: boolean;
  outcome: AuditOutcome;
  status: number;
  latencyMs: number;
  provider?: string;
  upstreamModel?: string;
  keyIndex?: number;
  rounds?: number;
  tokens?: AuditTokens;
  /** Estimated USD for this request at list prices. */
  costUsd?: number;
  attempts?: AuditAttempt[];
  error?: string;
}

const MAX_ENTRIES = 500;
const entries: AuditEntry[] = [];

function clone(entry: AuditEntry): AuditEntry {
  return {
    ...entry,
    ...(entry.tokens ? { tokens: { ...entry.tokens } } : {}),
    ...(entry.attempts ? { attempts: entry.attempts.map((attempt) => ({ ...attempt })) } : {})
  };
}

export function recordAudit(entry: AuditEntry): void {
  entries.push(clone(entry));
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
}

/** Newest first. Filter by outcome, endpoint, provider or model substring. */
export function listAudit(options: { limit?: number; outcome?: string; provider?: string; model?: string } = {}): AuditEntry[] {
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 100) || 100, MAX_ENTRIES));
  const result: AuditEntry[] = [];
  const modelFilter = options.model?.toLowerCase();
  for (let index = entries.length - 1; index >= 0 && result.length < limit; index -= 1) {
    const entry = entries[index];
    if (options.outcome && entry.outcome !== options.outcome) continue;
    if (options.provider && entry.provider !== options.provider) continue;
    if (modelFilter && !entry.model.toLowerCase().includes(modelFilter)) continue;
    result.push(clone(entry));
  }
  return result;
}

export function resetAudit(): void {
  entries.length = 0;
}
