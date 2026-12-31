# Architecture

Relay is a single Node.js process that puts one OpenAI-compatible API in front of several AI providers. It handles model aliasing, ordered failover, per-key leasing and limits, format translation, streaming, and the `/admin` dashboard from the same Fastify app.

![Relay architecture](docs/architecture.svg)

The diagram above is hand-authored SVG ([source](docs/architecture.svg)); edit it directly if the system changes.

## Request lifecycle

Every `/v1`, `/paid/v1`, or `/open/v1` call goes through the same pipeline:

```mermaid
sequenceDiagram
    autonumber
    participant C as Client (SDK or curl)
    participant A as Fastify app
    participant P as ProxyService
    participant K as KeyLeaseManager
    participant U as KeyUsageTracker
    participant S as SettingsStore
    participant F as Provider

    C->>A: POST /v1/chat/completions (proxy key, public model)
    A->>A: onRequest: socket no-delay, admin origin check, token match
    A->>P: forward(endpoint, request, reply)
    P->>S: get() settings snapshot
    P->>P: resolve model route list, reasoning override, secrets (cached by revision)
    loop up to 3 rounds
        loop each route in order
            P->>K: acquire least-used enabled key
            P->>U: canUse(key limits) + recordRequest
            P->>P: prompt rewrites, then translate or rewrite request (Anthropic, Responses, reasoning, plugins)
            P->>F: POST upstream (hard timeout, then idle timeout)
            alt non-2xx
                P->>P: classify auth, cooldown 402/429, record error + audit attempt
                P->>S: disableKey on auth failure
            else 2xx
                P-->>C: JSON, translated stream, or raw SSE with continuation
                P->>U: recordTokens + cache read/write
                P->>P: save conversation, finalize audit entry
            end
        end
    end
```

Key points about the pipeline:

- **Auth first.** `authorize()` compares a SHA-256 digest of the bearer token with the configured proxy key. Admin writes from another origin are rejected separately in an `onRequest` hook.
- **Routing is data.** `settings.models[publicModel]` is an ordered list of routes. `routeAvailable()` and `routeSupportsEndpoint()` filter routes for the provider switch, per-model availability, and upstream API (`chat/completions`, `responses`, `anthropic`).
- **Failover happens before any byte reaches the client.** Auth errors, 404/422, 408, 409, 429, and 5xx release the key and try the next enabled key, then the next route. A non-retryable status (for example 400) is returned once every key on that route has been tried.
- **Cooldowns have two strengths.** A 402 or a 429 with `Retry-After` is a hard cooldown: the same request will not retry that key. A bare 429 is a soft cooldown: other requests skip the key for a minute, but the current request may retry it after the backoff. `hasRetryCandidate()` ignores hard-cooled keys when deciding whether another round is worth starting.
- **Concurrency limits wait, not fail.** A per-model limit (`modelConcurrent.<publicModel>`) counts each request from acceptance until its response ends, including time spent waiting for a key, and applies across every provider and key. A per-key `concurrent` limit applies on top. When either limit is full the request waits (woken on release, 60 s bound) and returns 429 `key_limits_reached` with `Retry-After: 5` on timeout. Rate and token limits still fail at once. The wait aborts on client disconnect and shutdown.
- **Prompt rewrites run before translation and logging.** `applyPromptRewrites()` in `src/prompt-rewrites.ts` checks each rule in `settings.promptRewrites` against system and developer prompts (chat messages, Anthropic-inbound system text, Responses `instructions` and `input` messages). A matching block is replaced; unrelated text around it stays. The rewrite happens once before the answer cache key, conversation record, and per-route translation, so every provider and route sends the rewritten prompt and saved conversations record what was actually sent upstream. Missing `promptRewrites` in an old settings file loads the default rule list.
- **Streams take over the reply.** Translated Anthropic and Responses streams stay on the Fastify reply path. OpenAI-compatible SSE is hijacked, written through a heartbeat and idle watchdog, and continues automatically when the upstream drops mid-content (up to `AI_PROXY_MAX_CONTINUATIONS`, default 5). The key lease stays held until the stream closes.
- **Prompt cache tokens are tracked.** Anthropic `cache_read_input_tokens` / `cache_creation_input_tokens` and OpenAI/Responses `prompt_tokens_details.cached_tokens` become a per-request breakdown, per-key and per-model rolling totals in `key-usage.json`, and the prompt-cache columns in the Requests and Overview views.

## Subsystems

| Module | Responsibility |
| --- | --- |
| `src/server.ts` | Loads settings, TLS, plugins, and the error log; starts the listener; handles graceful shutdown and the detached restart. |
| `src/app.ts` | Fastify wiring: auth, security headers, API routes, admin API, provider connection tests, proxy pool jobs, background batch roll-up scheduling, auto-mint timer. |
| `src/proxy.ts` | `ProxyService.forward` with `tryRoute`, `runAttempt`, translated-stream helpers, pass-through stream pump, usage settlement, and audit finalization. |
| `src/providers.ts` | Key pool helpers, auth-failure classification, route compatibility, secret masking, base URL and header construction, proxy address validation. |
| `src/settings.ts` | Strict validation of `settings.json`, atomic writes, revision counter, `disableKey` / `enableKey` queue, public settings projection with masked key states. |
| `src/prompt-rewrites.ts` | System prompt rewrite rules: marker matching, block replacement with `{model}`, and the default rule list. |
| `src/active-requests.ts` | In-memory registry of proxy requests in flight, with masked key labels and read-time durations. No prompts, replies, tokens or client addresses. |
| `src/key-pool.ts` | `KeyLeaseManager`: usage-balanced leasing by share of the key's RPM limit, in-flight and last-used tiebreaks, soft/hard cooldown parking, cooled counts, and the shared `waitForFreeSlot` waiter. |
| `src/model-limits.ts` | `ModelConcurrencyLimiter`: per-public-model in-flight counts and the model-level capacity wait. |
| `src/key-usage.ts` | Rolling per-key and per-model request/token/cache buckets in `key-usage.json`, with idle-key pruning and dirty-only persistence. |
| `src/anthropic.ts` | OpenAI Chat ↔ Anthropic Messages translation, including streaming, tools, images, thinking, and cache usage fields. |
| `src/responses.ts` | OpenAI Chat ↔ Responses API translation for providers that only speak Responses. |
| `src/reasoning.ts` | Reasoning effort and budget normalization across the three upstream shapes. |
| `src/plugins.ts` | Trusted local ES-module plugins for base URL, headers, request rewriting, and model discovery. |
| `src/conversations.ts` | Append-only `conversations.jsonl` with a byte-range index cache, append-only re-indexing, size rotation to `.1`, and snapshot take/restore used by batch archiving. |
| `src/hf-export.ts` | Manual background upload of `conversations.jsonl` and automatic batch archiving (`00001.jsonl`, `00002.jsonl`, … every `AI_PROXY_HF_ROLL_SIZE` conversations, default 100) over the vendored Hub client in `src/hfnode.ts`. |
| `src/proxy-pool.ts` | Proxy liveness checks, public-list imports, SOCKS tunneling, and Hanzo account minting. |
| `src/background-job.ts` | One-at-a-time background job state used by proxy check, proxy import, and manual minting. |
| `src/error-log.ts` | `errors.log` with serialized append, size rotation to `.1`, and backward chunked tail reads. |
| `src/audit.ts` | In-memory ring buffer of the newest 500 request audit entries, exposed at `/admin/audit`. |
| `src/stats.ts` | Process-wide counters (requests, attempts, errors, failovers, streams, continuations, cache tokens). |
| `src/hfnode.ts` | Vendored Hugging Face Hub protocol: repo creation, preupload, LFS, commit, file listing. |
| `src/render` | Not a module: `admin.html`, `admin.css`, `admin.js` make up the dashboard, served with a strict CSP. |

## State and storage

| Store | Location | Lifetime | Bounded by |
| --- | --- | --- | --- |
| Settings | `settings.json` | Persistent | Validated on write; atomic rename |
| Key usage | `key-usage.json` | Persistent | Rolling minute/day buckets; idle keys dropped after 24 h; written only when dirty |
| Conversations | `conversations.jsonl` | Persistent | Rotates to `.1` at 50 MB (`AI_PROXY_CONVERSATIONS_MAX_BYTES`) |
| Error log | `errors.log` | Persistent | Rotates to `.1` at 50 MB (`AI_PROXY_LOG_MAX_BYTES`); reads walk backward in 64 KB chunks |
| Proxy pool state | `proxies-state.json` | Persistent | Per-proxy liveness, cap timer, minted count, key allowance |
| HF archive snapshots | `tmp/hf-roll/00001.jsonl`, … | Persistent | Local numbered copies double as the next-number counter |
| HF upload temp | `tmp/hf/export-*/` | Per upload | Removed in `finally` |
| Health, leases, model limits, stats, audit | Process memory | Until restart | Audit holds the newest 500 entries |

Settings are read through `store.get()`, which returns a defensive clone. `store.revision` increases on every persisted change, and `ProxyService` uses it to cache the redaction secret list instead of rebuilding it per request.

## Background and periodic work

| Work | Trigger | Notes |
| --- | --- | --- |
| Proxy check | `POST /admin/proxies/check` | Returns 202; poll `GET /admin/proxies/jobs`. One check at a time. |
| Proxy import | `POST /admin/proxies/import` | Returns 202; same job endpoint. Source: `proxyscrape`, `geonode`, `both`, or `socks`. |
| Manual mint | `POST /admin/proxies/mint` | Returns 202; same job endpoint. |
| Auto-mint | Every 60 s | Skips when `AI_PROXY_AUTOMINT=0`, provider missing/disabled, `providers.hanzo.autoMint === false`, or the pool is healthy. Last outcome is shown on the Proxies page and in `GET /admin/proxies`. |
| Batch roll-up | ~200 ms after a successful proxy response, plus every 5 min | Archives the oldest 100 conversations to `<repo>/00001.jsonl` once the active log reaches 100. Uploads first, then confirms; a failed upload restores the batch to the front of the active log. Also runnable with `POST /admin/export/huggingface/roll`. |
| Manual HF upload | `POST /admin/export/huggingface` | Uploads a snapshot of the whole active `conversations.jsonl` to the configured repo path. |
| Health refresh (UI) | Every 15 s while visible | Updates provider dots, tooltips, and the disabled-key summary without re-rendering open provider editors. |

All timers are `unref()`d, and `onClose` clears intervals and aborts in-flight upstream requests.

## Health and disabled keys

`/admin/status` returns one report per provider:

```json
{
  "unorouter": {
    "name": "unorouter",
    "enabled": true,
    "state": "warning",
    "message": "1 of 2 keys are failing.",
    "consecutiveErrors": 1,
    "failingKeys": 1,
    "keys": { "saved": 3, "enabled": 1, "disabled": 2, "cooling": 0 },
    "disabledKeys": { "indexes": [1, 2], "count": 2, "auto": 1, "manual": 1, "latestAt": "…", "latestReason": "expired upstream" }
  }
}
```

- Failures are tracked per key (`failingKeys`), so one bad key in a working pool yields `warning`, not `offline`. A provider only reports `offline` when every enabled key is failing, and becomes `warning` again once the consecutive error count reaches 10.
- `/health` (unauthenticated) exposes aggregate counts only: providers by state, saved/disabled keys, `disabledKeys.{cooling, byProvider, reasons}`, cache token totals, and request totals. Key values never appear in either response.
- Disabled keys are listed by index, source (`auto` from a rejected credential, `manual` from the dashboard), and the newest reason. The dashboard shows the same counts per provider and on the Overview summary line.

## Admin API additions

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/admin/audit?limit=&outcome=&provider=&model=` | Newest audit entries (max 500, default 100), filterable |
| `POST` | `/admin/audit/reset` | Clear the in-memory audit ring |
| `GET` | `/admin/proxies/jobs` | Status of the check / import / mint background jobs |
| `GET` | `/admin/proxies` | Now also includes `jobs` and `autoMint` state |
| `POST` | `/admin/export/huggingface/roll` | Archive one batch immediately (409 if the roll-up is busy) |
| `GET` | `/admin/export/huggingface` | Now also includes `roll: { enabled, batch, archived, lastArchivedAt, archiveFolder }` |

## Single-process design

Health, leases, stats, and the audit ring live in process memory. Settings, usage, conversations, errors, and proxy state live on disk. Running multiple processes against the same folder would split the in-memory state and race on file writes, so run one process per settings file and scale vertically or put a reverse proxy in front for TLS and rate limiting.

## Environment reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `AI_PROXY_LOG_MAX_BYTES` | 50 MB | Rotate `errors.log` to `.1` past this size (min 1024) |
| `AI_PROXY_CONVERSATIONS_MAX_BYTES` | 50 MB | Rotate `conversations.jsonl` to `.1` past this size (min 1024) |
| `AI_PROXY_HF_ROLL_SIZE` | 100 | Conversations per automatic archive batch |
| `AI_PROXY_HF_ROLL_ROOT` | `tmp/hf-roll` | Local folder for numbered archive files |
| `AI_PROXY_MAX_CONTINUATIONS` | 5 | Maximum SSE continuation re-requests |
| `AI_PROXY_AUTOMINT` | on | Set to `0` to disable the auto-mint timer |
| `AI_PROXY_MINT_TARGET` | 12 | Healthy Hanzo key target for auto-mint |
