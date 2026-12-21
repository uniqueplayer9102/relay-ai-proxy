# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The primary user is a developer running Relay on their own machine or a small private server. They already pay for or collect API keys from several AI providers and want one endpoint that their existing OpenAI-compatible tools can call without knowing which provider answers. They check the dashboard from a browser on the same machine or over a VPN.

## Product Purpose

Relay exposes one OpenAI-compatible API (`/v1`, `/paid/v1`, `/open/v1`) in front of multiple providers. A public model name maps to an ordered list of provider/model routes. Provider keys are pooled, limits are enforced per key, and failed upstream calls move to the next key or provider. A single-file dashboard manages providers, keys, routes, and logs, and shows live health. Success means a local client can use one base URL and one proxy key while the proxy handles aliasing, key rotation, rate limits, format translation, and failover.

## Positioning

The proxy is self-hosted and runs as a single Node.js process with no database. Provider-specific differences (Anthropic Messages, Responses-only gateways, Cloudflare Workers AI, local plugins) are translated at the edge so the client always speaks OpenAI-style Chat Completions, Responses, or Embeddings. Key-pool management, per-key limits, conversation archival, and proxy-based account minting live in the same tool instead of a separate stack.

## Operating Context

- Run with `npm run build` and `npm start`, or `npm run dev` for tsx watch.
- Configuration is `settings.json` next to the project, editable in the dashboard or by hand.
- The dashboard at `/admin` signs in with the proxy API key, stores it in sessionStorage for the tab, and talks only to the same origin.
- Operator workflows: add provider and keys, test connection, build fallback routes from model catalogs, watch health and errors, review saved conversations, optionally archive chats to Hugging Face.
- Runtime files (`conversations.jsonl`, `errors.log`, `key-usage.json`, `proxies-state.json`) sit beside the settings file and are gitignored.

## Capabilities and Constraints

- OpenAI-compatible surface: `GET /v1/models`, `GET /v1/models/:model`, `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/embeddings`, mirrored under `/paid/v1` and `/open/v1`.
- Ordered route failover with up to three retry rounds. Auth failures disable the key. 402 and `Retry-After` 429s are hard cooldowns. Other 429s are soft cooldowns.
- Per-key usage-balanced leasing: smallest share of the key's RPM limit, then fewest in-flight requests; keys are released when a response or stream ends.
- Per-key, per-route, and per-provider RPM/RPD/TPD limits. All keys at a limit returns HTTP 429 `key_limits_reached`.
- Anthropic Messages translation, Responses translation for chat, Cloudflare Workers AI URL generation, and local provider plugins.
- Prompt-cache token accounting for Anthropic and OpenAI/Responses usage shapes.
- Newest-first error log, saved conversations list with detail view, in-memory per-request audit trail, and provider health that distinguishes a single failing key from a failing provider.
- Background jobs for proxy checks, proxy imports, and manual key minting. Automatic Hugging Face batch archiving at 100 conversations per file (`00001.jsonl`, `00002.jsonl`, …).
- Single process only. In-memory state is not shared across workers.
- Settings API and admin API require the proxy key. Saved provider keys are never returned to the browser.

## Brand Commitments

- Product name: Relay. Short plain title, no marketing voice in the UI.
- Dashboard visual language: dark-by-default dense instrument panel, three surfaces, hairline borders, one accent (`#7aa2ff` dark / `#1f4fd8` light), monospace for data and identifiers. Light theme available from a header toggle. No decorative illustration or icons other than small inline SVG glyphs.
- Copy in the UI is direct and factual. Controls name their action.

## Evidence on Hand

- Existing dashboard: `src/admin.html`, `src/admin.css`, `src/admin.js`.
- Architecture diagram and subsystem tables: `docs/architecture.svg`, `ARCHITECTURE.md`.
- Integration tests: `test/proxy.test.ts`.

## Product Principles

- One request, one public model name, many providers behind it.
- Never block proxy traffic for slow admin work.
- Saved keys stay inside the proxy.
- Show what happened: every request leaves a trace an operator can read.
- Bounded state: logs rotate, usage prunes idle keys, audit keeps the newest entries.

## Accessibility & Inclusion

- Keyboard-focus outlines use the accent color; interactive controls are native buttons, inputs, and selects.
- The dashboard has a light and dark theme with tuned contrast tokens.
- No formal accessibility audit has been recorded yet.
