# Relay · OpenAI-compatible AI proxy

[![Node.js 22+](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)](https://fastify.dev/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted Node.js gateway that exposes **one OpenAI-compatible API** in front of multiple AI providers. Add provider keys, map public model names to upstream models, and get ordered fallback when a provider fails.

The dashboard makes providers, model catalogs, API-key pools, and routes manageable from a browser.

```text
OpenAI SDK / client
        │
        ▼
  ┌───────────────┐
  │  Relay proxy  │  proxy API key · model alias · failover · key leasing
  └───────┬───────┘
          │
    ┌─────┼──────────┬──────────────┐
    ▼     ▼          ▼              ▼
 OpenAI  Anthropic  Responses    Cloudflare
 compat.  native     native       Workers AI
```

## Features

- **OpenAI-compatible surface** at `/v1`, `/paid/v1`, and `/open/v1`: models, chat completions, responses, and embeddings.
- **Model-aware routing:** a public model name maps to an ordered list of provider/model routes.
- **Automatic failover:** network errors, timeouts, auth failures, rate limits, unavailable models, and upstream 5xx responses move to another key or provider.
- **Key leasing:** each in-flight response leases one provider key and releases it when the response finishes, including when a stream closes. Concurrent responses rotate across the least-busy keys instead of waiting.
- **Live model catalogs:** fetch provider models, enable/disable individual models or whole providers, and create routes directly from the catalog.
- **Provider adapters:** OpenAI-compatible APIs, native Anthropic Messages translation, Responses-to-Chat translation, and Cloudflare Workers AI.
- **Local plugins:** provider-scoped hooks for base URLs, headers, request rewriting, and custom model discovery.
- **Streaming:** SSE pass-through, plus SSE translation for Anthropic and Responses-backed chat completions.
- **Private or public providers:** private models stay callable by name but are hidden from model discovery.
- **Admin dashboard:** provider health, connection tests, masked key pools, route editing, an error log viewer, and safe live settings reloads.
- **Bounded request retries:** failed upstream rounds are retried with backoff before the final error is returned.
- **Optional HTTPS:** built-in TLS from certificate files, or run behind a reverse proxy.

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

| Variable | Purpose |
| --- | --- |
| `PORT` | Override the listening port |
| `AI_PROXY_HOST` | Override the listening host |
| `AI_PROXY_SETTINGS` | Use a different settings file |
| `AI_PROXY_ERROR_LOG` | Use a different `errors.log` path |
| `AI_PROXY_PLUGINS` | Use a different local plugin directory |
| `AI_PROXY_MAX_KEYS` | API-key pool ceiling per provider (default 1000) |
| `AI_PROXY_TLS_CERT` | HTTPS certificate chain path |
| `AI_PROXY_TLS_KEY` | HTTPS private-key path |
| `HF_TOKEN` | Hugging Face token for chat-log export (overrides a token saved by hfnode) |
| `HF_ENDPOINT` | Hugging Face Hub base URL (default `https://huggingface.co`) |
| `HF_HOME` | Hugging Face cache directory; hfnode stores its token under it |
| `HF_TOKEN_PATH` | Override the hfnode token file location |

## Dashboard

### Overview

Shows provider health, configured model counts, active fallback routes, and the client base URL. Repeated upstream failures are surfaced here with a provider status link.

### Providers

- Add any OpenAI-compatible provider with a unique ID, endpoint URL, authentication mode, title, description, and visibility.
- Store multiple API keys per provider (up to `AI_PROXY_MAX_KEYS`, 1000 by default). Saved keys are masked and never returned to the browser; fields are replace-only.
- Disable or enable each saved key in the key pool. A disabled key shows its reason and disable time. The setting persists in `providers.<name>.disabledKeys` in `settings.json`.
- Set RPM, RPD and TPD limits per key, per provider, and per model route. A key without its own limit uses the route limit, then the provider default.
- See current key usage and provider/model totals in the dashboard. Counts persist in `key-usage.json` across restarts.
- Test connections and fetch model lists without spending generation credits.
- Remove any provider, including the bundled Stealth provider. Its catalog and routes are cleaned up atomically when saved.

A key that returns HTTP 401 or 403, or a clear expired/invalid-key error, is disabled at once. The same request moves to the next key without waiting. The proxy skips disabled keys before trying them, and auto-minting does not count them as healthy stock. A disabled key comes back only when you enable it by hand or when an explicit connection test succeeds. A timer alone never re-enables it.

A key that reaches its request or token limit is skipped before the upstream call. The same request moves to the next key. If every key is at a limit, the proxy returns HTTP 429 with code `key_limits_reached`. It never waits for a window to reset.

**Visibility does not remove authentication.** Private providers are hidden from `/v1/models`, but their models can still be called directly by name with the proxy key.

### Errors

The **Errors** page reads the newest entries from `errors.log`, a JSON-lines file written with restricted permissions. Provider failures are recorded with status, provider, upstream model, request path, request ID, and a masked message. API keys are never written to it. The page supports manual refresh and clearing the log.

### Hugging Face export

On the **Chats** page, the **Hugging Face export** card uploads `conversations.jsonl` to a dataset repo:

- Set the dataset repo (for example `username/relay-chats`) and an optional path in the repo (default `conversations.jsonl`).
- **Create the repo if it is missing** is on by default, and the new repo is **private** by default. Both can be changed.
- The token comes from the saved token field, then `HF_TOKEN`, then the token stored by [hfnode](https://github.com/uniqueplayer9102/hfnode) or `huggingface_hub` (`~/.cache/huggingface/stored_tokens` or `token`). The token is never returned to the browser or printed in logs.
- Click **Upload conversations**. The proxy answers at once and uploads in the background through the vendored hfnode Hub protocol (preupload, LFS when the Hub asks for it, then one commit). Proxy traffic keeps flowing.
- The card shows status, size, commit, and a link to the repo or commit.

The upload reads a temporary snapshot of the log, so new chats can keep appending during the upload. The snapshot is copied to `tmp/hf` inside the proxy folder, then removed when the upload ends. The proxy checks free space there first and reports a clear error if the copy will not fit. The upload code is vendored from [hfnode](https://github.com/uniqueplayer9102/hfnode) (MIT), so no Python or extra runtime is needed.

Admin API:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/admin/export/huggingface` | Safe config (no token), token source, and upload status |
| `PUT` | `/admin/export/huggingface` | Save repo, path, privacy, create flag, and an optional token |
| `POST` | `/admin/export/huggingface` | Start a background upload (HTTP 202) |

### Models

- Browse provider tabs and search fetched model catalogs.
- Enable or disable one model, every model in a provider, or every known model globally.
- Rename an upstream model to a friendly public ID such as `gemini-3.2`.
- Build ordered fallback chains and add routes manually when a provider has no discovery endpoint.

Disabling a catalog model blocks every route using that provider/model pair. Enabling one creates or enables its public route. Click **Save changes** to persist selections.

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

## Reasoning effort

A client can ask for more or less reasoning per request. Accepted fields:

- `reasoning_effort`: `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`
- `reasoning: { "effort": "..." }`: same values (Responses API shape)
- `reasoning: { "max_tokens": N }`: a token budget (N ≥ 1024) for providers that take one
- `thinking`: `true`/`false`, `{ "type": "disabled" }`, or `{ "type": "enabled", "budget_tokens": N }`

Each provider gets the value in its own format: `reasoning_effort` for OpenAI-compatible chat, `reasoning: { effort }` for Responses, and `thinking: { type: "enabled", budget_tokens }` for Anthropic. Effort alone gives generous Anthropic budgets: minimal/low 10240, medium 40960, high 81920, xhigh 160000, max 320000. Budgets are clamped to 60000 thinking tokens, and the Anthropic output `max_tokens` is raised to at least budget + 10240, clamped to 64000.

`reasoning.max_tokens` is an optional explicit budget. For Anthropic it becomes the thinking budget directly (clamped to 60000). Other providers receive the matching effort level: up to 10240 low, 40960 medium, 81920 high, 160000 xhigh, above that max. Unknown values return HTTP 400.

Set a server-wide default with `server.reasoningEffort` in `settings.json` or the Settings page. A request value overrides it.

### Reasoning in responses

Translated providers expose their thinking as OpenAI-compatible `reasoning_content`:

- Anthropic `thinking` blocks and `thinking_delta` stream events become `message.reasoning_content` or `delta.reasoning_content`.
- Responses `reasoning` output items and reasoning stream deltas become `message.reasoning_content` or `delta.reasoning_content`.

The normal answer stays in `content` / `delta.content`; reasoning is never mixed into it. OpenAI-compatible pass-through providers keep their own response format, so reasoning is shown only if that provider sends it (for example `reasoning_content`).

Reasoning is on by default. To turn it off, send `include_reasoning: false` or `reasoning: { exclude: true }` in the request. Those options are removed before the request goes upstream.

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

Within a route, provider keys are leased in rotation. Any upstream error releases the key and retries another key. Retryable failures then continue to the next provider route.

Failover only happens **before** a stream starts. If an upstream stream breaks after data has been sent, the proxy closes the stream instead of mixing two models in one response. Client disconnects cancel upstream work.

## Provider compatibility

### OpenAI-compatible

Use the provider’s `/v1` base URL. Chat, Responses, and Embeddings are forwarded when the provider supports them.

### Anthropic Messages

Select **Anthropic Messages · translated** and use `https://api.anthropic.com/v1`. OpenAI-style chat requests are translated to `/v1/messages`, including system messages, tools, tool results, images, and SSE streaming. Replies are translated back to OpenAI format. Anthropic providers are excluded from Responses and Embeddings.

### Responses with Chat translation

If a provider only supports Responses, enable **Accept Chat Completions · translate to Responses**. Chat-completion clients then work without calling the deprecated upstream chat endpoint.

### Cloudflare Workers AI

Enter the Cloudflare account ID and an API token with Workers AI access. The base URL is generated as:

```text
https://api.cloudflare.com/client/v4/accounts/<accountId>/ai/v1
```

Model discovery uses Workers AI’s native `/ai/models/search` endpoint. Use `@cf/...` model names, such as `@cf/meta/llama-3.1-8b-instruct`.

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

Tests cover authentication, secret masking, model aliases, routing and failover, key leasing, provider warnings, streaming, Anthropic and Responses translation, Cloudflare URLs, settings validation, live reloads, and dashboard assets.

### Project layout

```text
src/
  server.ts      startup and shutdown
  app.ts         routes, admin API, provider tests
  proxy.ts       routing, failover, streaming handoff
  settings.ts    validation, atomic persistence, revisions
  providers.ts   provider URLs, headers, endpoint compatibility
  key-pool.ts    per-response key leasing
  plugins.ts     local provider plugin loader and hooks
  anthropic.ts   Anthropic ↔ OpenAI translation
  responses.ts   Responses ↔ Chat translation
  admin.*        dashboard HTML, CSS, JavaScript
test/            integration and unit tests
scripts/         asset copying and key generation
```

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Please do not commit real API keys, certificates, private keys, logs, or personal deployment settings.

## License

[MIT](LICENSE)
