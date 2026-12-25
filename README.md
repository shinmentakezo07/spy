# sybil-proxy

Fastify (Node) proxy that turns one or more logged-in **sybil.com** browser sessions into:

- an **OpenAI-compatible API** (`/v1/chat/completions`, `/v1/models`) — for any OpenAI SDK / CLI client;
- an **Anthropic-compatible Messages API** (`/v1/messages`, `/v1/messages/count_tokens`) — for **Claude Code** and Anthropic SDK clients;
- a small **accounts web UI** at `/accounts` — add, validate, enable/disable and delete Sybil accounts stored in `acc.json`.

It reproduces the flow captured in `sybil.com.har`:

1. `POST https://sybil.com/api/inference/session` (authenticated by an account cookie) returns a short-lived bearer token (30s) and the hub endpoint.
2. The proxy posts the chat request to `https://api.hub.sybil.com/hub/chat/completions` with `Authorization: Bearer <token>` and `X-Session-ID: <uuid>`, and receives an OpenAI-style SSE stream (including `reasoning_content` and tool calls).
3. Tokens are cached/refreshed per account; a hub `401` triggers one token refresh + retry. In the account pool `429`/`503` fail over to the next account immediately; in-client rate-limit retries (up to twice, honoring `Retry-After`) only run on the last candidate (or a single injected client).
4. Multiple accounts in `acc.json` are used in **sticky rotation**: each account serves `requestsPerAccount` consecutive requests (default **9**), then the next usable account takes over. The quota is editable in the UI (`Rotation` card) or via `PATCH /accounts/api/settings` and applies immediately — no restart; external edits to `acc.json` are hot-reloaded too. Invalid/expired accounts are marked `invalid` and skipped; 402/403/429 accounts go into `cooldown` (until `resets_at` / `Retry-After`) and the request fails over to the next account (which becomes active).

## Setup

```bash
cd /teamspace/studios/this_studio/syi1
npm install
npm start          # http://127.0.0.1:8787
```

### 1. Dashboard + accounts (web UI)

Open **http://127.0.0.1:8787/** for the live **dashboard**: proxy status/model/uptime, active account + `used/quota` progress, accounts table (status, requests, errors, last used, cooldown/last error), and the recent requests log (time, account used, result, duration). It auto-refreshes every 2s.

Open **http://127.0.0.1:8787/accounts** to add/manage accounts and change rotation settings (or forward port 8787; set `HOST=0.0.0.0` in `.env` if your port mapper needs it).

1. Click **sybil.com/chat**, sign in.
2. DevTools → **Network** → click any request to `sybil.com` → Request Headers → copy the `cookie` value.
3. Paste it into **Add account** (full Cookie header, `name=value`, or just the `__Host-sybilx-session` value), give it a label, submit.
4. The proxy validates the cookie against sybil.com before saving it to `acc.json`.

The same page lists each account with status (`ready` / `cooldown` / `invalid` / `disabled`), an `active` badge on the account currently serving requests, masked cookie preview, last error, and **Enable/Disable**, **Validate**, **Delete** buttons. The **Rotation** card sets **Requests per account** (default 9) and shows the active account + how many of its requests were used; saving applies immediately without a restart. If `PROXY_API_KEY` is set, enter it in the page's key field.

CLI equivalents:

```bash
# add / validate (cookie can be full header, name=value, or bare session value)
curl -s http://127.0.0.1:8787/accounts/api -H 'content-type: application/json' \
  -d '{"label":"main","cookie":"__Host-sybilx-session=PASTE_VALUE"}'

curl -s http://127.0.0.1:8787/accounts/api                       # list (cookies masked)
curl -s -X PATCH http://127.0.0.1:8787/accounts/api/<id> \
  -H 'content-type: application/json' -d '{"enabled":false}'      # or {"label":"..."} or {"cookie":"..."} to refresh
curl -s -X POST http://127.0.0.1:8787/accounts/api/<id>/validate
curl -s -X DELETE http://127.0.0.1:8787/accounts/api/<id>

# rotation quota (requests per account before switching), applied immediately
curl -s -X PATCH http://127.0.0.1:8787/accounts/api/settings \
  -H 'content-type: application/json' -d '{"requestsPerAccount":9}'
```

`acc.json` (chmod 600, gitignored) stores the credentials:

```json
{
  "version": 1,
  "settings": { "requestsPerAccount": 9 },
  "accounts": [
    { "id": "acc_ab12cd34ef56", "label": "main", "cookie": "__Host-sybilx-session=...", "enabled": true, "addedAt": "..." }
  ]
}
```

You can edit `acc.json` directly while the proxy runs; it reloads when the file changes. If `acc.json` has no accounts, a legacy `SYBIL_COOKIE` / `.sybil-cookie` is imported into it once on startup.

### 2. Use with Claude Code

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=sk-local   # any value; must equal PROXY_API_KEY if you set one
claude
```

`ANTHROPIC_API_KEY=sk-local` also works (the proxy accepts `x-api-key` or `Authorization: Bearer`).
Claude Code sends Anthropic model names like `claude-sonnet-4-5-...`; the proxy maps those to `SYBIL_MODEL`.
`/v1/messages` supports streaming + non-streaming, tool use (`tool_use` / `tool_result`), thinking blocks (mapped from `reasoning_content`), and `/v1/messages/count_tokens` (rough estimate; text by characters, images/documents by fixed cost, base64 data ignored).

### 3. Use with any OpenAI-compatible client

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=sk-local   # any value; must equal PROXY_API_KEY if you set one
```

```bash
# streaming
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"mrfakename/DeepSeek-V4.1-Flash-1017-abliterated","stream":true,"messages":[{"role":"user","content":"hello"}]}'

# non-streaming (proxy aggregates the upstream stream)
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"stream":false,"messages":[{"role":"user","content":"hello"}]}'

curl http://127.0.0.1:8787/v1/models
```

OpenAI requests are forwarded as-is (tools, `tool_choice`, `temperature`, `max_tokens`, etc.) with `stream:true` forced upstream. Streaming responses are passed through byte-for-byte; non-streaming requests aggregate chunks into a single `chat.completion` (including `reasoning_content` and `tool_calls`). Model mapping: known Sybil ids or any `owner/name` id are forwarded; any other model name (e.g. `gpt-4o`, `claude-*`) maps to `SYBIL_MODEL`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` to expose to Studio port forwarding / LAN) |
| `PORT` | `8787` | Listen port |
| `ACCOUNTS_FILE` | `./acc.json` | Where accounts are stored |
| `SYBIL_COOKIE` | unset | Legacy single cookie; seeds `acc.json` when it has no accounts |
| `SYBIL_COOKIE_FILE` | `./.sybil-cookie` | Legacy cookie file; same seeding behavior |
| `SYBIL_TOKEN` / `SYBIL_ENDPOINT` | unset | Manual 30s hub JWT fallback used when `acc.json` is empty |
| `SYBIL_MODEL` | `mrfakename/DeepSeek-V4.1-Flash-1017-abliterated` | Default upstream model |
| `SYBIL_MODELS` | unset | Extra comma-separated model ids shown by `/v1/models` |
| `SYBIL_BASE_URL` | `https://sybil.com` | Session endpoint origin (override for mocks/tests) |
| `SYBIL_SESSION_ID` | random per request | Fixed `X-Session-ID`; clients can also send `x-session-id` |
| `PROXY_API_KEY` | unset | If set, require `Authorization: Bearer` or `x-api-key` on `/v1/*` and `/accounts/api` |
| `MAX_BODY_BYTES` | `33554432` | Fastify body limit (32 MiB; matches Sybil's request cap) |
| `LOG_LEVEL` | `info` | Fastify/pino log level (`silent` disables logs) |

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/`, `/dashboard` | Live dashboard UI (active account, usage, recent requests) |
| `GET` | `/dashboard/api` | Dashboard data (JSON; auth if `PROXY_API_KEY` set) |
| `GET` | `/accounts` | Web UI to add/manage accounts |
| `GET` | `/accounts/api` | List accounts (cookies masked) + runtime status |
| `POST` | `/accounts/api` | Add account `{label, cookie}` (validates cookie first) |
| `PATCH` | `/accounts/api/settings` | Update rotation `{requestsPerAccount}` (hot-applied, saved to `acc.json`) |
| `PATCH` | `/accounts/api/:id` | Update `{label?, enabled?, cookie?}` |
| `DELETE` | `/accounts/api/:id` | Remove account |
| `POST` | `/accounts/api/:id/validate` | Re-check the account cookie |
| `GET` | `/health` | Liveness + configured models (no auth) |
| `GET` | `/v1/models` | OpenAI model list |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions (stream + non-stream) |
| `POST` | `/v1/messages` | Anthropic Messages (stream + non-stream) for Claude Code |
| `POST` | `/v1/messages/count_tokens` | Approximate Anthropic token count |

CORS is permissive (`*`) so browser-based OpenAI clients can call it directly.

## Deploy (Docker / Railway)

Docker image: Node 22 Alpine, production deps only, binds `0.0.0.0`, healthcheck on `/health`, accounts stored in `/data/acc.json`.

```bash
docker build -t sybil-proxy .
docker run -d --name sybil-proxy -p 8787:8787 \
  -e PROXY_API_KEY=change-me \
  -e SYBIL_COOKIE='__Host-sybilx-session=PASTE_VALUE' \
  -v sybil-data:/data \
  sybil-proxy
```

### Railway

The repo includes `Dockerfile` and `railway.toml` (Dockerfile builder + `/health` healthcheck). See [`railway.md`](railway.md) for the full deployment runbook, current deployment IDs/URLs, and the steps to add new `spyN` services.

1. Push the repo to GitHub, then in Railway: **New Project → Deploy from GitHub repo**.
2. **Variables** (Railway → service → Variables):
   - `PROXY_API_KEY` — recommended; clients send it as `Authorization: Bearer <key>` or `x-api-key`, and you enter it in the UI key field.
   - One of:
     - `SYBIL_COOKIE="__Host-sybilx-session=..."` — simplest; seeds an account into `acc.json` on every boot.
     - Or attach a **Volume** mounted at `/data` (default `ACCOUNTS_FILE=/data/acc.json` in the image) and add/manage accounts in the UI; persists across redeploys. Combine with `SYBIL_COOKIE` if you want a seed account on a fresh volume.
   - Optional: `SYBIL_MODEL`. `PORT` is injected by Railway; `HOST=0.0.0.0` is set in the image.
3. **Settings → Networking → Generate Domain** (healthcheck path `/health` is in `railway.toml`).
4. Open the domain: `/` = dashboard, `/accounts` = add/manage accounts + rotation quota. Enter `PROXY_API_KEY` in the key field.
5. Point clients at the Railway domain:
   - OpenAI clients: `OPENAI_BASE_URL=https://<your-domain>/v1`, `OPENAI_API_KEY=<PROXY_API_KEY>`
   - Claude Code: `ANTHROPIC_BASE_URL=https://<your-domain>`, `ANTHROPIC_AUTH_TOKEN=<PROXY_API_KEY>`

Without a volume, accounts added via the UI are lost on redeploy/restart (`SYBIL_COOKIE` re-seeds one account on boot). `.dockerignore` excludes `.env`, `acc.json` and `.sybil-cookie` from the image.

## Notes / limits

- Usage is billed/rate-limited per **Sybil account** in `acc.json`; when an account's cookie expires, mark it or paste a fresh cookie via **Validate**/PATCH `{cookie}` (or delete + re-add) on `/accounts`.
- Rotation quota: default 9 consecutive requests per account. Change it live in the UI or `PATCH /accounts/api/settings`; edits to `acc.json` are reloaded on the next request. If the active account fails and the request fails over, the failover account becomes active.
- If every account is cooling down, requests return `429 all_accounts_rate_limited` with `Retry-After`; if none are enabled/valid, `503 no_usable_accounts`.
- Sybil's request cap is 32 MiB per request.
- `reasoning_content` from the upstream stream is passed through on the OpenAI endpoint and converted to thinking blocks on the Anthropic endpoint.
- Claude Code's `thinking` config, cache-control markers, and beta headers are accepted and ignored. Prompt caching is whatever Sybil's hub does automatically (cached tokens are reflected in `usage` / `cache_read_input_tokens`).
- Anthropic tool-use blocks are emitted at the end of a stream (in tool index order); text/thinking blocks stream incrementally.
- `acc.json` holds secrets: keep it gitignored and mode 600 (the proxy writes it that way). The web UI/API never returns full cookies.

## Tests

```bash
npm test
```

`test/translate.test.js` covers SSE parsing and both protocol translations. `test/proxy.test.js` runs the real Fastify server against a mock Sybil session/hub (stream + non-stream, 401 refresh, 429 retry, error mapping, auth, limits, account pool rotation/failover/cooldowns, accounts API + acc.json persistence). No Sybil credentials are needed for the tests.
