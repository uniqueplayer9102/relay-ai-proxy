# Relay · OpenAI-compatible AI proxy

[![Node.js 22+](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)](https://fastify.dev/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Relay is a self-hosted Node.js gateway that exposes one OpenAI-compatible API in front of multiple AI providers. You add provider keys, map a public model name to an ordered list of upstream routes, and Relay falls back through them when a key or provider fails. A browser dashboard at `/admin` manages providers, key pools, routes, logs, and traffic.

![Relay architecture](docs/architecture.svg)

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full request lifecycle, subsystem table, storage layout, and background jobs.

## Features

- **OpenAI-compatible surface** at `/v1`, `/paid/v1`, and `/open/v1`: models, chat completions, responses, and embeddings.
- **Model-aware routing.** A public model name maps to an ordered list of provider/model routes.
- **Automatic failover.** Network errors, timeouts, auth failures, rate limits, unavailable models, and upstream 5xx responses move to the next key or provider.
- **Key leasing.** Each in-flight response leases one provider key and releases it when the response or stream finishes. The key with the smallest share of its per-minute limit is picked first, so a key that just served is skipped until the others catch up. The in-flight count breaks ties.
- **Per-key limits.** RPM, RPD and TPD can be set per key, per route, and per provider. Keys at their limit are skipped before the upstream call. Each key can also set a max concurrent requests value; a key at that cap is skipped until an in-flight request finishes.
- **Key health.** A key that fails authentication is disabled and kept out of the pool. A provider with one bad key in a working pool shows a warning instead of going offline.
- **Provider adapters.** OpenAI-compatible passthrough, Anthropic Messages translation, Responses-to-Chat translation, and Cloudflare Workers AI.
- **Streaming.** SSE passthrough, translated SSE for Anthropic and Responses-backed chat, and automatic continuation when a passthrough stream is cut mid-content.
- **Local plugins.** Provider-scoped hooks for base URLs, headers, request rewriting, and custom model discovery.
- **Prompt-cache accounting.** Cache read and write tokens from Anthropic and OpenAI/Responses usage objects are recorded per key, per model, and per request.
- **Audit trail.** The newest 500 requests are kept in memory with request ID, route, key index, latency, tokens, cache use, and outcome.
- **Admin dashboard.** Provider health, live running requests, disabled-key summary, connection tests, masked key pools, route editing, request trail, error log, saved conversations, and safe live settings edits.
- **Hugging Face export.** Upload the chat log on demand, or let Relay archive it automatically in numbered batches of 100 conversations.
- **Proxy pool and key minting.** Check proxies, import public lists, and mint Hanzo keys through idle proxies on demand or on a timer.
- **Optional HTTPS.** Built-in TLS from certificate files, or run behind a reverse proxy.

## Requirements

- Node.js **22 or newer**
- API keys for the providers you want to use

## Quick start

```sh
git clone https://github.com/uniqueplayer9102/relay-ai-proxy.git
cd relay-ai-proxy
npm install
cp settings.example.json settings.json
npm run build
npm start
```

On Windows PowerShell, replace `cp` with:

```powershell
Copy-Item settings.example.json settings.json
```

Open **http://127.0.0.1:8787/admin**.

The dashboard key is `server.proxyApiKey` in `settings.json`. The example value is `change-me`; **replace it before exposing the server**.

For development with TypeScript restarts:

```sh
npm run dev
```

## Configuration

Settings live in `settings.json`, which is ignored by Git because it contains provider keys.

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 8787,
    "proxyApiKey": "change-me",
    "timeoutMs": 120000
  },
  "providers": {
    "my-provider": {
      "enabled": true,
      "baseUrl": "https://api.example.com/v1",
      "apiKeys": ["provider-key"],
      "authHeader": "Bearer"
    }
  },
  "models": {
    "my-public-model": [
      { "provider": "my-provider", "model": "upstream-model-name", "enabled": true }
    ]
  }
}
```

Most edits made through the dashboard apply immediately. **Host and port changes require a restart.**

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `server.port` | Override the listening port |
| `AI_PROXY_HOST` | `server.host` | Override the listening host |
| `AI_PROXY_SETTINGS` | `settings.json` | Use a different settings file |
| `AI_PROXY_ERROR_LOG` | `errors.log` | Use a different error log path |
| `AI_PROXY_CONVERSATIONS_FILE` | `conversations.jsonl` | Use a different chat log path |
| `AI_PROXY_KEY_USAGE` | `key-usage.json` | Use a different usage file |
| `AI_PROXY_PLUGINS` | `plugins/` | Use a different local plugin directory |
| `AI_PROXY_MAX_KEYS` | `1000` | API-key pool ceiling per provider |
| `AI_PROXY_LOG_MAX_BYTES` | `52428800` | Rotate `errors.log` to `.1` past this size (minimum 1024) |
| `AI_PROXY_CONVERSATIONS_MAX_BYTES` | `52428800` | Rotate `conversations.jsonl` to `.1` past this size (minimum 1024) |
| `AI_PROXY_HF_ROLL_SIZE` | `100` | Conversations per automatic Hugging Face archive batch |
| `AI_PROXY_HF_COMMIT_TIMEOUT_MS` | `300000` | Timeout for the Hub commit that carries an archive upload |
| `AI_PROXY_HF_LFS_TIMEOUT_MS` | `600000` | Timeout for each raw LFS transfer request |
| `AI_PROXY_HF_ROLL_ROOT` | `tmp/hf-roll` | Local folder for numbered archive files |
| `AI_PROXY_MAX_CONTINUATIONS` | `5` | Maximum continuation requests for a cut passthrough stream |
| `AI_PROXY_AUTOMINT` | on | Set to `0` to turn off the auto-mint timer |
| `AI_PROXY_MINT_TARGET` | `12` | Healthy Hanzo key target for auto-mint |
| `AI_PROXY_TLS_CERT` | | HTTPS certificate chain path |
| `AI_PROXY_TLS_KEY` | | HTTPS private-key path |
| `HF_TOKEN` | | Hugging Face token for chat-log export |
| `HF_ENDPOINT` | `https://huggingface.co` | Hugging Face Hub base URL |
| `HF_HOME` | `~/.cache/huggingface` | Hugging Face cache directory; hfnode stores its token under it |
| `HF_TOKEN_PATH` | | Override the hfnode token file location |

## Dashboard

### Overview

Shows model, provider, route, key and chat counts, plus the newest saved chats and errors. A line under the summary lists every provider with disabled keys, split into automatic and manual disables. A second line totals prompt-cache tokens read and written today. The top-models table includes a cached read/write column.

Repeated upstream failures are surfaced on the provider card with a status link.

### Providers

- Add any OpenAI-compatible provider with a unique ID, endpoint URL, authentication mode, title, description, and visibility.
- Store multiple API keys per provider (up to `AI_PROXY_MAX_KEYS`, 1000 by default). Saved keys are never returned to the browser; fields are replace-only.
- Disable or enable each saved key in the key pool. A disabled key shows its reason and disable time. The setting persists in `providers.<name>.disabledKeys` in `settings.json`.
- Set RPM, RPD and TPD limits per key, per provider, and per model route. A key without its own limit uses the route limit, then the provider default. Each key also has a **Concurrent** limit for in-flight requests on that key; 0 or empty means no limit. A key at its concurrent limit is skipped. If every usable key for the model is at the limit, the request waits for a slot to free on any of them, for up to 60 seconds; a release wakes it at once to re-check limits and key state. A wait that times out returns HTTP 429 `key_limits_reached` with `Retry-After: 5`. Rate limits and hard cooldowns still return 429 immediately. This does not disable the key.
- See rolling usage and prompt-cache totals per key and per provider in the dashboard. Counts persist in `key-usage.json` across restarts; keys idle for more than 24 hours are pruned on save.
- Test connections and fetch model lists without spending generation credits.
- Remove any provider, including the bundled Stealth provider. Its catalog and routes are cleaned up atomically when saved.

A key that returns HTTP 401 or 403, or a clear expired or invalid-key error, is disabled at once and the same request moves to the next key. Disabled keys are skipped before any request is made, and auto-minting does not count them as healthy stock. A disabled key comes back only when you enable it by hand or when an explicit connection test succeeds.

A key that reaches its request or token limit is skipped before the upstream call. The same request moves to the next key. If every key is at a rate or token limit, the proxy returns HTTP 429 with code `key_limits_reached` and does not wait for a window to reset. Only a full concurrent pool makes a request wait (up to 60 seconds).

**Provider health** tracks failures per key. When some enabled keys are failing and others still work, the provider shows as a warning (`1 of 2 keys are failing`). It shows offline only when every enabled key is failing, and switches back to warning after 10 consecutive errors. A success clears that key's failure streak.

**Visibility does not remove authentication.** Private providers are hidden from `/v1/models`, but their models can still be called directly by name with the proxy key.

For the Hanzo provider the editor also has an **Auto-mint keys for this provider** switch (`providers.hanzo.autoMint`).

### Models

- Browse provider tabs and search fetched model catalogs.
- Enable or disable one model, every model in a provider, or every known model globally.
- Rename an upstream model to a friendly public ID such as `gemini-3.2`.
- Build ordered fallback chains and add routes manually when a provider has no discovery endpoint.
- Set a **Concurrent requests** limit on a model card. It caps requests in flight for that public model across every provider and key. Empty or 0 means no limit. The limit counts a request from acceptance until it finishes, fails or the client aborts, including time spent waiting for a key. A request over the cap waits for a free slot (up to 60 seconds, woken on release); a wait that times out returns HTTP 429 `key_limits_reached` with `Retry-After: 5`. The per-key concurrent limit still applies on top of it.

Disabling a catalog model blocks every route using that provider/model pair. Enabling one creates or enables its public route. Click **Save changes** to persist selections.

### Requests

The **Requests** page shows the newest 500 finished requests from process memory. Each row has time, request ID, public model, route (`provider · upstream model · key N`), outcome, HTTP status, latency, total tokens, and cache read/write tokens. Outcomes are `succeeded`, `stream interrupted`, `failed`, `client error`, `key limits`, and `no provider`. Use the outcome filter to narrow the list, **Refresh** to reload, and **Clear trail** to reset it. Prompts and replies are not stored in the audit ring.

The trail resets on restart. `GET /admin/audit` returns the same data.

### Logs

The **Logs** page reads the newest entries from `errors.log`, a JSON-lines file with restricted permissions. Provider failures record status, provider, upstream model, request path, request ID, and a masked message. API keys are never written to it. The page supports manual refresh and clearing the log.

The file rotates to `errors.log.1` at 50 MB (`AI_PROXY_LOG_MAX_BYTES`), and the reader walks backward from the end of the file in 64 KB chunks instead of loading the whole log.

### Proxies

Proxies are used to mint Hanzo free-account keys.

- Add proxies one per line, or import public lists. Addresses must be `host:port` or a URL with `http`, `https`, `socks4`, `socks4a`, `socks5`, or `socks5a` and an explicit port. Anything else is rejected with HTTP 400.
- **Check all**, **Import lists**, **Import SOCKS**, and **Mint keys** start background jobs and return at once. The page polls `GET /admin/proxies/jobs` and shows the last result of each job. Only one job of each kind runs at a time; a second start returns HTTP 409.
- The auto-mint line shows whether auto-mint is on, why it is idle, and the outcome of the last run: when, minted count, capped count, errors, or the skip reason.
- Auto-mint runs every minute while the Hanzo pool has fewer healthy keys than `AI_PROXY_MINT_TARGET`. It skips the run when `AI_PROXY_AUTOMINT=0`, the Hanzo provider is missing or disabled, `providers.hanzo.autoMint` is `false`, or no proxy is ready.
- Proxies parked by `wallet_signup_capped` return to the candidate list once their wait expires.

### Proxies

- **Check all** starts a background sweep of every saved proxy and answers at once (`POST /admin/proxies/check`, HTTP 202). Poll `GET /admin/proxies/jobs` for the result. Import lists, import SOCKS, and Mint keys behave the same way.
- **Continuous background checker**: a timer (every `AI_PROXY_CHECK_INTERVAL_SEC`, default 30 s) checks the proxies that are due — alive ones older than `AI_PROXY_CHECK_TTL_SEC` (default 10 min), dead ones older than `AI_PROXY_CHECK_DEAD_TTL_SEC` (default 30 min), never-checked ones first — with at most `AI_PROXY_CHECK_CONCURRENCY` (default 16) at a time and an 8 s timeout each. One atomic save per batch merges into `proxies-state.json` under the same lock as mint and auto-mint, so capped/minted state is never lost; entries for proxies no longer in `settings.proxies` are pruned. `AI_PROXY_AUTOMINT=0` and `AI_PROXY_CHECK=0` switch the timers off. The Proxies page shows the checker line and refreshes while open.

### Chats and Hugging Face export

**No-log mode.** Clear **Save chats to the conversation log** in settings -> Server (`server.logConversations: false`) to stop new chat records. Every endpoint still works, nothing is appended to `conversations.jsonl`, and the Chats page and chat export show no new entries. Saved chats stay readable and exportable. The answer cache is off while no-log is on. Stats, key usage, error summaries and the audit trail still update without message content.

The **Chats** page lists saved conversations from `conversations.jsonl`, newest first, with bodies loaded only when you open a row. The list is backed by an in-memory byte-range index. When the file only grew, only the appended bytes are parsed, and an external append is picked up the next time the list is requested. At 50 MB (`AI_PROXY_CONVERSATIONS_MAX_BYTES`) the active file rotates to `.1`.

**Repeated-history deltas.** Agent loops resend the whole chat history on every step, so consecutive saved conversations share long message prefixes. When a new conversation starts with the messages of an earlier saved one (matched by a hash of the prefix at checkpoints, and only when the messages are at least 4 KB), Relay stores only the new suffix plus `messagesBase: { id, count }`; the API, the Chats button and the Hugging Face snapshots merge the chain back into the full `messages` array. A delta is never used when the append would rotate the file, and kept delta rows are materialized if their base gets archived. Old full records already in the log still work. In a simulated agent loop this cut the log by ~78%.

The **Hugging Face export** card uploads chats to a dataset repo:

- Set the dataset repo (for example `username/relay-chats`) and an optional path in the repo (default `conversations.jsonl`).
- **Create the repo if it is missing** is on by default, and the new repo is **private** by default. Both can be changed.
- The token comes from the saved token field, then `HF_TOKEN`, then the token stored by [hfnode](https://github.com/uniqueplayer9102/hfnode) or `huggingface_hub` (`~/.cache/huggingface/stored_tokens` or `token`). The token is never returned to the browser or printed in logs.
- **Upload conversations** answers at once and uploads a snapshot of the active log in the background through the vendored hfnode Hub protocol (preupload, LFS when the Hub asks for it, then one commit). The snapshot is copied to `tmp/hf` inside the proxy folder, removed when the upload ends, and the proxy checks free space there first.
- **Archive one batch** runs the batch roll-up described below immediately.
- The card shows upload status, size, commit, and a link to the repo or commit. The line under it shows the batch size, how many batches are archived, whether automatic archiving is on, when the last batch ran, and the last roll error if any.
- Failures name the step that failed (repo create, list repo files, preupload, LFS batch, LFS upload, LFS verify, commit) and the underlying network cause (`ENOTFOUND`, `UND_ERR_CONNECT_TIMEOUT`, TLS codes, …), with presigned URLs and the token removed. The manual roll endpoint answers 502 for upstream/network failures, 429 for Hub rate limits, 504 for timeouts, 507 for a full disk, 409 while another roll-up is running, and 400 for missing configuration.

**Anthropic Messages.** `POST /v1/messages` (also on `/paid/v1` and `/open/v1`) speaks the Anthropic Messages format, so Claude Code and the Anthropic SDKs can point `ANTHROPIC_BASE_URL` at Relay: requests use `x-api-key` or `Authorization: Bearer <proxy key>`, and replies and SSE streams are translated from the OpenAI-shaped upstream into Anthropic `message_start` / `content_block_delta` / `message_stop` events. Tools, `tool_use` / `tool_result` blocks, images, `system`, `stop_sequences`, `thinking`, and `max_tokens` are translated both ways.

**CORS.** Set `server.corsOrigins` (settings -> Server, comma-separated origins, or `*`) to allow browser clients on other hosts to call `/v1/*`; the preflight also allows the `x-api-key` and `anthropic-version` headers. The dashboard is same-origin and does not need it.

**Answer cache.** Set `server.answerCacheTtlSec` (settings -> Server) to replay the stored reply for an identical non-streaming request for that many seconds; responses carry `x-ai-proxy-cache: hit|miss`. Off by default; streaming requests and failed responses are never cached, and nothing is cached while `server.logConversations` is off. The key is the endpoint, model and request body (stream flags ignored), so any change to messages or sampling parameters is a miss.

**Per-chat cost.** Saved conversations record the upstream usage block and an estimated USD figure (`costUsd`) from `server.pricing` (falling back to a small built-in list-price table); the Chats tab shows it in the Cost column. These are estimates at list prices, not a bill.

**Playground.** The Playground tab sends one prompt through the normal proxy path and reports the provider, upstream model, latency and whether the answer came from cache, along with the reply text.

**Client rate limit.** `server.rateLimitRpm` (settings → Server) caps requests per minute per client address across the proxy routes; `0` or blank turns it off. Over the cap the proxy answers `429` with `code: "client_rate_limited"` and a `Retry-After` header. Behind a reverse proxy every request shares the proxy's socket address, so turn on **Trust X-Forwarded-For** (`server.trustProxy`) to derive the client from the forwarded header instead. It only trusts the header from loopback, link-local and private peers, so a public client connecting directly cannot forge its address to skip the limit.

**Upstream 429s.** When an upstream answers 429, Relay parks that key for the upstream's `Retry-After` (or 60s when it sends none). If every usable key is parked that way, the caller gets a `429` with `code: "key_limits_reached"` and a `Retry-After` matching the shortest wait, instead of a generic 502.

**Automatic batch archiving.** Once export is configured (repo and token) and the active `conversations.jsonl` holds at least `AI_PROXY_HF_ROLL_SIZE` conversations (100 by default), Relay moves the oldest 100 out of the active log and uploads them to `<repo folder>/00001.jsonl`. The next 100 become `00002.jsonl`, and so on. The number is the highest existing local file or repo file plus one, so numbers never repeat. After a short delay triggered by proxy traffic, and also on a 5-minute timer, Relay checks the count and archives any full batch. A failed upload is retried with exponential backoff instead of on every request.

Archiving is ordered so nothing is lost. Relay takes the batch out of the active log under the same serialization used for new appends as a non-numbered pending snapshot, uploads it, and renames it to `0000N.jsonl` only after the upload commits (the commit message is `Archive some stuff`; manual uploads use `Upload conversations.jsonl from relay ai-proxy`). If the upload fails or the Hub ignores the file, the batch is put back at the front of the active log and the next attempt reuses the same number. If `conversations.jsonl` would rotate at its 50 MB cap while chats still need archiving, Relay archives them first (any remaining count, not just a full batch); if that upload fails the rotation is postponed so the chats are not lost. Pending snapshots left by a crash or restart are restored on the next roll. Completed local copies stay in `tmp/hf-roll/` (override with `AI_PROXY_HF_ROLL_ROOT`) as a durable record and number counter. The manual **Upload conversations** button still uploads the whole active log to the configured path and does not touch archived batches.

Settings shape (`settings.json`, optional; the card writes it through the API):

```json
"huggingFace": {
  "repoId": "username/relay-chats",
  "path": "conversations.jsonl",
  "private": true,
  "create": true,
  "token": "hf_..."
}
```

`repoId` is required when the block exists; a saved token cannot contain whitespace or control characters, is never returned by the API, and is cleared by sending `token: ""` or `null`. `HF_TOKEN` and hfnode's saved token are used when no token is saved here. `HF_ENDPOINT` overrides the Hub URL and must be an http(s) URL without credentials, query or fragment.

Admin API:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/admin/export/huggingface` | Safe config (no token), token source, upload status, `roll` status (`enabled`, `batch`, `archived`, `pending`, `state`, `prefix`, `lastArchivedAt`, `lastError`, `archiveFolder`) and the settings `revision` |
| `PUT` | `/admin/export/huggingface` | Save repo, path, privacy, create flag, and an optional token (`""` or `null` clears it) |
| `POST` | `/admin/export/huggingface` | Start a background upload (HTTP 202, 409 if one is already running) |
| `POST` | `/admin/export/huggingface/roll` | Archive one batch now (409 if a roll-up is already running or a concurrent take changed the log, 400 when export is not configured) |
| `GET` | `/admin/active` | Live snapshot of proxy requests in flight: `count` and `requests` sorted by start time, each with id, endpoint, model, provider, masked key label, stream flag, attempt and read-time duration |

### Settings

Server host, port, per-attempt upstream timeout, the default reasoning effort, the theme toggle, and the proxy API key live here. **Download settings** exports a copy without keys, tokens, or the proxy key.

### Restart

The **Restart** button in the top bar sends `POST /admin/restart` with the proxy key. The proxy then:

1. Waits for queued conversations, settings, error-log, and proxy-pool writes.
2. Closes the HTTP listener and waits for in-flight requests to finish, which releases the port.
3. Starts a detached copy of the same Node command with the same arguments, working directory, and environment.
4. Exits the old process.

The dashboard waits for `/health` to answer, then reloads. Logs explain each step. If the new process cannot start, the old process exits with code 1 and the error is logged.

Limits: a request that never finishes can delay the close step. A restart does not pick up shell environment changes outside the process. If another process takes the port during the restart, the new process fails with `EADDRINUSE` in its logs. The child inherits standard output and standard error, so no process manager is needed.

## API endpoints

`/v1`, `/paid/v1`, and `/open/v1` expose the same surface:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/v1` | API metadata |
| `GET` | `/v1/models` | List available public models |
| `GET` | `/v1/models/:model` | Get one available model |
| `POST` | `/v1/chat/completions` | Chat Completions |
| `POST` | `/v1/responses` | Responses API |
| `POST` | `/v1/embeddings` | Embeddings |

Send your **proxy key**, not a provider key:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer YOUR_PROXY_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "my-public-model",
    "messages": [{ "role": "user", "content": "Hello" }]
  }'
```

OpenAI SDK:

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:8787/v1",
  apiKey: "YOUR_PROXY_KEY"
});

const response = await client.chat.completions.create({
  model: "my-public-model",
  messages: [{ role: "user", content: "Hello" }]
});
```

Other endpoints:

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | none | Uptime, model count, providers by state, saved/disabled/cooling key counts, disabled-key reasons by provider, cache token totals, request totals |
| `GET` | `/admin/status` | proxy key | Per-provider health with key pool counts, failing key count, cooled count, and disabled-key indexes and sources |
| `GET` | `/admin/stats` | proxy key | Request, attempt, error, failover, stream, continuation, and cache counters plus cooled keys per provider |
| `GET` | `/admin/audit` | proxy key | Newest audit entries; query `limit`, `outcome`, `provider`, `model` |
| `POST` | `/admin/audit/reset` | proxy key | Clear the audit ring |
| `GET` | `/admin/revision` | proxy key | Current settings revision (the dashboard resyncs it after background key auto-disable or HF config saves) |
| `GET` | `/admin/proxies` | proxy key | Proxy list, pool state, key stock, job status, auto-mint state |
| `GET` | `/admin/proxies/jobs` | proxy key | Status of the proxy check, proxy import, and mint jobs |

## Prompt cache accounting

Relay records provider prompt-cache usage alongside normal token usage:

- **Anthropic.** `cache_read_input_tokens` and `cache_creation_input_tokens` from `message_start` (and the final message) become `usage.prompt_tokens_details.cached_tokens` and `cache_creation_tokens` in translated chat responses and stream usage chunks.
- **Responses.** `usage.input_tokens_details.cached_tokens` becomes `usage.prompt_tokens_details.cached_tokens` in translated chat responses and stream usage chunks.
- **OpenAI-compatible passthrough.** The upstream `usage` object is forwarded unchanged, and `prompt_tokens_details.cached_tokens` / `cache_creation_tokens` are read when present.

Cache tokens are stored in the rolling day buckets of `key-usage.json` for each key and each public model, shown on the Providers and Overview pages, exposed on each key state as `cache: { cacheRead, cacheWrite }`, and listed per request in the Requests view and `/admin/audit`. Process-wide totals appear in `/admin/stats` as `cacheReadTokens` and `cacheWriteTokens` and in `/health` as `cache.readTokens` and `cache.writeTokens`.

## Reasoning effort

A client can ask for more or less reasoning per request. Accepted fields:

- `reasoning_effort`: `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`
- `reasoning: { "effort": "..." }`: same values (Responses API shape)
- `reasoning: { "max_tokens": N }`: a token budget (N ≥ 1024) for providers that take one
- `thinking`: `true`/`false`, `{ "type": "disabled" }`, or `{ "type": "enabled", "budget_tokens": N }`

Each provider gets the value in its own format: `reasoning_effort` for OpenAI-compatible chat, `reasoning: { effort }` for Responses, and `thinking: { type: "enabled", budget_tokens }` for Anthropic. Effort alone gives these Anthropic budgets: minimal/low 10240, medium 40960, high 81920, xhigh 160000, max 320000. Budgets are clamped to 60000 thinking tokens, and the Anthropic output `max_tokens` is raised to at least budget + 10240, clamped to 64000.

`reasoning.max_tokens` is an optional explicit budget. For Anthropic it becomes the thinking budget directly (clamped to 60000). Other providers receive the matching effort level: up to 10240 low, 40960 medium, 81920 high, 160000 xhigh, above that max. Unknown values return HTTP 400.

Set a server-wide default with `server.reasoningEffort` in `settings.json` or the Settings page. A request value overrides it.

Each model can override that default. Set `modelReasoning.<publicModel>` in `settings.json`, or use the **Reasoning effort** dropdown on a model card in the Models page. A model with no entry inherits `server.reasoningEffort`; the dropdown shows the inherited value. The order is: request value, then the model value, then the server default, then the provider default. The override applies to streaming and non-streaming chat requests and to `/v1/messages`, and is skipped for embeddings.

### Reasoning in responses

Translated providers expose their thinking as OpenAI-compatible `reasoning_content`:

- Anthropic `thinking` blocks and `thinking_delta` stream events become `message.reasoning_content` or `delta.reasoning_content`.
- Responses `reasoning` output items and reasoning stream deltas become `message.reasoning_content` or `delta.reasoning_content`.

The normal answer stays in `content` / `delta.content`; reasoning is never mixed into it. OpenAI-compatible pass-through providers keep their own response format, so reasoning is shown only if that provider sends it (for example `reasoning_content`).

Reasoning is on by default. To turn it off, send `include_reasoning: false` or `reasoning: { exclude: true }` in the request. Those options are removed before the request goes upstream.

## System prompt rewrites

Relay can rewrite system prompts before it sends a request upstream. Rules live in the optional top-level `promptRewrites` array in `settings.json`:

```json
"promptRewrites": [
  {
    "enabled": true,
    "match": ["hosted by Void AI", "https://void-ai.tech"],
    "replacement": "You are {model} in inferhub.sh. ..."
  }
]
```

- `match` is one marker or a list of markers. A rule matches when every marker appears in a system prompt, ignoring case and repeated whitespace.
- `replacement` replaces only the matching block (the blank-line separated paragraph that holds the markers). Other text in the system prompt stays as is. `{model}` becomes the public model id from the request.
- `enabled: false` keeps a rule listed but skips it. An empty array turns rewriting off.
- When `promptRewrites` is missing, Relay uses the built-in default rule list (the Void AI identity rule). Old settings files load unchanged with that default.
- Rewriting covers chat/completions and `/v1/messages` system or developer messages (string content or content-part arrays), Responses `instructions`, and system or developer messages in Responses `input`. It runs for every route and provider, streaming or not, before translation.
- Saved conversations and the answer cache see the rewritten request, so `conversations.jsonl` records the system prompt that was actually sent upstream.

## Routing and failover

Routes are tried in order:

```json
{
  "my-model": [
    { "provider": "provider-a", "model": "large-model", "enabled": true },
    { "provider": "provider-b", "model": "backup-model", "enabled": true }
  ]
}
```

Within a route, provider keys are leased by recent usage: the key with the smallest share of its RPM limit (`used / limit`) is picked, and a key that served in the last minute is picked again only after every usable key has served. A key at its concurrent request limit is left out of the picker before ranking, and a streaming request holds its slot until the stream ends. When every usable key of every candidate route is at its concurrent limit, the request waits for the first released slot (bounded at 60 seconds) instead of failing at once. A per-model concurrent limit (`modelConcurrent.<publicModel>`, set on the model card) wraps the whole request: it is checked first, counts the request while it waits for a key, and holds its slot until the response ends. Both the model limit and the key limit must allow the request. The in-flight count, then the per-key last-used time, break ties. Any upstream error releases the key and retries another enabled key on the same route. Retryable failures then continue to the next provider route. A full pass over the routes is retried up to three rounds with exponential backoff (200 ms, 400 ms), and only while some route still has an enabled, non-rejected key that is not in a hard cooldown and is under its limits.

Cooldowns after rate-limit or quota responses have two strengths:

| Response | Cooldown | Retry in the same request |
| --- | --- | --- |
| `402` | 30 minutes | No (hard) |
| `429` with `Retry-After` | Header value, clamped to 1 s – 5 h | No (hard) |
| `429` without `Retry-After` | 60 seconds | Yes, after backoff (soft) |

`Retry-After` accepts seconds or an HTTP date. Cooled keys are skipped by other requests while the cooldown lasts, and `/admin/stats` reports how many keys per provider are parked.

Failover only happens **before** a stream starts. For OpenAI-compatible passthrough streams, if the upstream drops mid-content before a tool call begins, Relay re-asks the model to continue from the partial text and forwards the continuation as one client stream (up to `AI_PROXY_MAX_CONTINUATIONS` times, default 5). A stream idle longer than `server.timeoutMs` is aborted. Client disconnects cancel upstream work. Translated Anthropic and Responses streams close instead of continuing.

## Provider compatibility

### OpenAI-compatible

Use the provider's `/v1` base URL. Chat, Responses, and Embeddings are forwarded when the provider supports them.

### Anthropic Messages

Select **Anthropic Messages · translated** and use `https://api.anthropic.com/v1`. OpenAI-style chat requests are translated to `/v1/messages`, including system messages, tools, tool results, images, and SSE streaming. Replies are translated back to OpenAI format. Anthropic providers are excluded from Responses and Embeddings.

### Responses with Chat translation

If a provider only supports Responses, enable **Accept Chat Completions · translate to Responses**. Chat-completion clients then work without calling the upstream chat endpoint.

### Cloudflare Workers AI

Enter the Cloudflare account ID and an API token with Workers AI access. The base URL is generated as:

```text
https://api.cloudflare.com/client/v4/accounts/<accountId>/ai/v1
```

Model discovery uses Workers AI's native `/ai/models/search` endpoint. Use `@cf/...` model names, such as `@cf/meta/llama-3.1-8b-instruct`.

## Plugins

Plugins are trusted ES modules loaded at startup from `plugins/` (or `AI_PROXY_PLUGINS`). They run with full server privileges, so install only code you trust. A plugin can target one provider, several providers, or every provider:

```js
export default {
  name: "my-provider-quirks",
  provider: "my-provider",
  hooks: {
    baseUrl: ({ provider }) => provider.baseUrl.replace(/\/$/, ""),
    headers: () => ({ "X-Custom-Header": "value" }),
    prepareRequest: ({ body }) => ({ body: { ...body, custom_option: true } }),
    discoverModels: async ({ fetch, provider, apiKey, timeoutMs }) => {
      // Return undefined to fall back to the normal /models discovery.
      return { models: ["model-a", "model-b"], message: "Connected via plugin." };
    }
  }
};
```

See [plugins/README.md](plugins/README.md) and `plugins/example-provider.mjs.example`. Request hooks run after model mapping and format translation. Discovery hooks receive the key currently being tested; they must never log or return it.

## HTTPS

HTTPS is optional. For hosting panels without environment variables, copy `tls.example.json` to `tls.json`:

```json
{
  "enabled": true,
  "certFile": "certs/fullchain.pem",
  "keyFile": "certs/privkey.pem"
}
```

Relative paths are resolved from the `tls.json` directory. With TLS enabled, a missing or invalid certificate stops startup rather than silently falling back to HTTP.

Alternatively:

```sh
AI_PROXY_TLS_CERT=/path/fullchain.pem \
AI_PROXY_TLS_KEY=/path/privkey.pem \
AI_PROXY_HOST=0.0.0.0 PORT=8787 npm start
```

The certificate must cover the hostname clients use. Do not disable certificate verification. For public deployments, use a trusted certificate and a reverse proxy or ACME client that renews it; this project does not issue certificates automatically.

## Security

- Replace `change-me` with a long random proxy key before binding to a non-loopback address.
- `settings.json`, `tls.json`, certificate files, and logs are excluded from Git.
- The settings API never returns saved provider keys.
- Admin routes and API routes use the same proxy key; restrict `/admin` at your reverse proxy or VPN if the API is public.
- Keep the private TLS key readable only by the service account.
- Server-side SDKs can connect without CORS. Browser clients on another origin need an explicit CORS policy, which this project does not enable by default.

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Development

```sh
npm install
npm run check   # JavaScript syntax + TypeScript
npm test        # Node test runner
npm run build   # compile to dist/ and copy dashboard assets
```

Tests cover authentication, secret masking, model aliases, routing and failover, key leasing, soft and hard cooldowns, per-key provider health, disabled-key reporting, proxy validation, log rotation and tail reads, conversation index and rotation, usage pruning and cache tokens, Anthropic and Responses translation including cache fields, the audit trail, background proxy jobs, auto-mint state, batch archiving and restore, streaming, Cloudflare URLs, settings validation, live reloads, and dashboard assets.

### Project layout

```text
src/
  server.ts          startup, shutdown, detached restart
  app.ts             routes, admin API, provider tests, background jobs
  proxy.ts           routing, failover, leases, streaming handoff, usage settlement
  settings.ts        validation, atomic persistence, revisions
  providers.ts       provider URLs, headers, endpoint compatibility, proxy validation
  key-pool.ts        per-response key leasing and cooldowns
  key-usage.ts       rolling usage and cache buckets
  audit.ts           in-memory request audit ring
  background-job.ts  one-at-a-time background job state
  conversations.ts   chat log, byte-range index, rotation, batch take/restore
  error-log.ts       rotating error log with tail reads
  hf-export.ts       manual upload and automatic batch archiving
  hfnode.ts          vendored Hugging Face Hub protocol
  proxy-pool.ts      proxy checks, imports, SOCKS, account minting
  plugins.ts         local provider plugin loader and hooks
  anthropic.ts       Anthropic ↔ OpenAI translation
  responses.ts       Responses ↔ Chat translation
  reasoning.ts       reasoning effort and budget normalization
  stats.ts           process-wide counters
  admin.*            dashboard HTML, CSS, JavaScript
docs/                architecture diagram
test/                integration and unit tests
scripts/             asset copying and key generation
```

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Please do not commit real API keys, certificates, private keys, logs, or personal deployment settings.

## License

[MIT](LICENSE)
