# Backlog

Open work and ideas for Relay. Keep this list short; move items out when they ship.

## Needs a decision or credentials

- **Hanzo keys are dead server-side.** Every saved `sk-live-…` key answers 401 `IAM error: the entity does not exist`, and the old `hanzo-keys.json` keys do too. Wallet-only signup now needs an email (`web3: an email address is required`), and disposable domains are rejected (`Disposable or anonymous email domains are not allowed`). To mint again, either:
  - sign in with an email you control (a `you+hanzoN@gmail.com` alias usually passes the disposable check), read the 6-digit code, then `POST /v1/iam/verification-codes` → `POST /v1/iam/login` → `POST /v1/iam/oauth/token` → `POST /v1/account/keys`; or
  - mint one key by hand on platform.hanzo.ai and paste it into the Hanzo provider.
  Wiring the email-code flow into `mintAccount()` in `src/proxy-pool.ts` would take a small mail reader (IMAP or a webhook inbox) plus a per-run email source.
- **Hugging Face export is not configured**, so automatic batch archiving is off (`huggingFace` is absent from `settings.json`). Set a repo like `username/relay-chats` and a token in Chats → Hugging Face export, or set `HF_TOKEN`.
- **`AI_PROXY_CONVERSATIONS_MAX_BYTES` rotation** drops the old `.1` when a new rotation happens; there is no archive chain of rotated logs, only the single `.1`. Decide whether rotated logs should be kept or uploaded.

## Ideas that use spare CPU (no local models)

- **Usage analytics rollups**: scheduled aggregation of `conversations.jsonl` and `key-usage.json` into per-hour/model/provider rollups (latency percentiles, token and cache ratios, cost estimates) cached in memory for new dashboard panels.
- **BM25 chat search**: pure-JS tokenization and inverted index over saved conversations for full-text search in the Chats view, updated incrementally.
- **Response checks**: deterministic heuristics over saved chats (JSON repair checks, schema validation, secret/PII scanning, prompt-injection patterns) to flag suspicious rows in Chats and Logs.
- **Bulk key sweep**: periodically call each provider key's light endpoint to refresh health and auto-disable dead keys sooner.

## Small polish

- `GET /admin/audit` only keeps the newest 500 requests in memory; consider persisting a rotated `audit.jsonl` if history is wanted.
- Show per-batch upload history for Hugging Face archiving (filename, size, commit) instead of only the count.
