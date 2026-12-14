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
| `AI_PROXY_TLS_CERT` | HTTPS certificate chain path |
| `AI_PROXY_TLS_KEY` | HTTPS private-key path |

## Dashboard

### Overview

Shows provider health, configured model counts, active fallback routes, and the client base URL. Repeated upstream failures are surfaced here with a provider status link.

### Providers

- Add any OpenAI-compatible provider with a unique ID, endpoint URL, authentication mode, title, description, and visibility.
- Store multiple API keys per provider. Saved keys are masked and never returned to the browser; fields are replace-only.
- Test connections and fetch model lists without spending generation credits.
- Remove any provider, including the bundled Stealth provider. Its catalog and routes are cleaned up atomically when saved.

**Visibility does not remove authentication.** Private providers are hidden from `/v1/models`, but their models can still be called directly by name with the proxy key.

### Errors

The **Errors** page reads the newest entries from `errors.log`, a JSON-lines file written with restricted permissions. Provider failures are recorded with status, provider, upstream model, request path, request ID, and a masked message. API keys are never written to it. The page supports manual refresh and clearing the log.

### Models

- Browse provider tabs and search fetched model catalogs.
- Enable or disable one model, every model in a provider, or every known model globally.
- Rename an upstream model to a friendly public ID such as `gemini-3.2`.
- Build ordered fallback chains and add routes manually when a provider has no discovery endpoint.

Disabling a catalog model blocks every route using that provider/model pair. Enabling one creates or enables its public route. Click **Save changes** to persist selections.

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
