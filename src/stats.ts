/**
 * In-memory rolling counters for the proxy, exposed via /admin/stats.
 * Reset on process restart (and via POST /admin/stats/reset).
 */
export interface ProxyStats {
  startedAt: string;
  requests: number;
  byEndpoint: Record<string, number>;
  byModel: Record<string, number>;
  upstreamAttempts: number;
  upstreamErrors: Record<string, number>;
  keyFailovers: number;
  continuations: number;
  streams: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

function fresh(): ProxyStats {
  return {
    startedAt: new Date().toISOString(),
    requests: 0,
    byEndpoint: {},
    byModel: {},
    upstreamAttempts: 0,
    upstreamErrors: {},
    keyFailovers: 0,
    continuations: 0,
    streams: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
}

let current: ProxyStats = fresh();

export function recordRequest(endpoint: string, model: string): void {
  current.requests += 1;
  current.byEndpoint[endpoint] = (current.byEndpoint[endpoint] ?? 0) + 1;
  current.byModel[model] = (current.byModel[model] ?? 0) + 1;
}

export function recordUpstreamAttempt(): void {
  current.upstreamAttempts += 1;
}

export function recordUpstreamError(status: number): void {
  const key = String(status);
  current.upstreamErrors[key] = (current.upstreamErrors[key] ?? 0) + 1;
}

export function recordKeyFailover(): void {
  current.keyFailovers += 1;
}

export function recordContinuation(): void {
  current.continuations += 1;
}

export function recordStream(): void {
  current.streams += 1;
}

export function recordCacheTokens(cacheRead: number, cacheWrite: number): void {
  if (cacheRead > 0) current.cacheReadTokens += cacheRead;
  if (cacheWrite > 0) current.cacheWriteTokens += cacheWrite;
}

export function getStats(): ProxyStats {
  return {
    ...current,
    byEndpoint: { ...current.byEndpoint },
    byModel: { ...current.byModel },
    upstreamErrors: { ...current.upstreamErrors }
  };
}

export function resetStats(): void {
  current = fresh();
}
