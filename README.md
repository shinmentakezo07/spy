# sybil-proxy

Fastify (Node) proxy that turns a logged-in **sybil.com** browser session into:

- an **OpenAI-compatible API** (`/v1/chat/completions`, `/v1/models`) — for any OpenAI SDK / CLI client;
- an **Anthropic-compatible Messages API** (`/v1/messages`, `/v1/messages/count_tokens`) — for **Claude Code** and Anthropic SDK clients.

It reproduces the flow captured in `sybil.com.har`:

1. `POST https://sybil.com/api/inference/session` (authenticated by your sybil.com cookie) returns a short-lived bearer token (30s) and the hub endpoint.
2. The proxy posts the chat request to `https://api.hub.sybil.com/hub/chat/completions` with `Authorization: Bearer <token>` and `X-Session-ID: <uuid>`, and receives an OpenAI-style SSE stream (including `reasoning_content` and tool calls).
3. Tokens are cached/refreshed automatically; a hub `401` triggers one token refresh + retry, and `429`/`503` retry up to twice honoring `Retry-After`.

## Setup

```bash
cd /teamspace/studios/this_studio/syi1
npm install
```

### 1. Get your sybil.com cookie

The HAR export redacted the cookie, so you must supply it once from a signed-in browser:

1. Open `https://sybil.com/chat` in a browser where you are signed in.
2. Open DevTools → **Network**, reload the page.
3. Click any request to `sybil.com` (e.g. `/chat` or `/api/inference/session`).
4. Under **Request Headers**, copy the full `cookie` value.
5. Save it (recommended — the proxy re-reads this file on every token refresh, so updating it does not require a restart):

```bash
echo 'PASTE_COOKIE_HEADER_HERE' > .sybil-cookie
```

Or use an environment variable: `export SYBIL_COOKIE='PASTE_COOKIE_HEADER_HERE'`.

Alternatively you can pass a short-lived hub token with `SYBIL_TOKEN=<jwt>` (it expires in ~30s and cannot refresh itself; a cookie is required for continuous use, otherwise each token must be pasted fresh).

### 2. Start the proxy

```bash
npm start
# or: PORT=8787 SYBIL_MODEL=mrfakename/DeepSeek-V4.1-Flash-1017-abliterated npm start
```

Defaults: `http://127.0.0.1:8787`, model `mrfakename/DeepSeek-V4.1-Flash-1017-abliterated`.
Check it is alive: `curl http://127.0.0.1:8787/health`.

## Use with Claude Code

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=sk-local   # any value; must equal PROXY_API_KEY if you set one
claude
```

`ANTHROPIC_API_KEY=sk-local` also works (the proxy accepts `x-api-key` or `Authorization: Bearer`).
Claude Code sends Anthropic model names like `claude-sonnet-4-5-...`; the proxy maps those to `SYBIL_MODEL`.
`/v1/messages` supports streaming + non-streaming, tool use (`tool_use` / `tool_result`), thinking blocks (mapped from `reasoning_content`), and `/v1/messages/count_tokens` (rough estimate).

## Use with any OpenAI-compatible client

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=sk-local   # any value; must equal PROXY_API_KEY if you set one
```

Test with curl:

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
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` to expose beyond localhost) |
| `PORT` | `8787` | Listen port |
| `SYBIL_COOKIE` | unset | Cookie header from a signed-in sybil.com session |
| `SYBIL_COOKIE_FILE` | `./.sybil-cookie` | File read when `SYBIL_COOKIE` is unset |
| `SYBIL_TOKEN` | unset | Manual hub bearer token (30s TTL). Used while unexpired; falls back to cookie grants when a cookie is available |
| `SYBIL_ENDPOINT` | `https://api.hub.sybil.com/hub/chat/completions` | Hub endpoint used together with `SYBIL_TOKEN` |
| `SYBIL_MODEL` | `mrfakename/DeepSeek-V4.1-Flash-1017-abliterated` | Default upstream model |
| `SYBIL_MODELS` | unset | Extra comma-separated model ids shown by `/v1/models` |
| `SYBIL_BASE_URL` | `https://sybil.com` | Session endpoint origin (override for mocks/tests) |
| `SYBIL_SESSION_ID` | random per request | Fixed `X-Session-ID`; clients can also send `x-session-id` |
| `PROXY_API_KEY` | unset | If set, require `Authorization: Bearer` or `x-api-key` on `/v1/*` |
| `MAX_BODY_BYTES` | `41943040` | Fastify body limit (40 MiB; Sybil's request cap is 32 MiB) |
| `LOG_LEVEL` | `info` | Fastify/pino log level (`silent` disables logs) |

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Liveness + configured models (no auth) |
| `GET` | `/v1/models` | OpenAI model list |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions (stream + non-stream) |
| `POST` | `/v1/messages` | Anthropic Messages (stream + non-stream) for Claude Code |
| `POST` | `/v1/messages/count_tokens` | Approximate Anthropic token count |

CORS is permissive (`*`) so browser-based OpenAI clients can call it directly.

## Notes / limits

- Usage is billed/rate-limited against **your sybil.com account**; the cookie expires eventually — when you see `401 signed_out` (or "Sybil session expired"), refresh `.sybil-cookie`.
- Sybil's request cap is 32 MiB per request.
- `reasoning_content` from the upstream stream is passed through on the OpenAI endpoint and converted to thinking blocks on the Anthropic endpoint.
- Claude Code's `thinking` config, cache-control markers, and beta headers are accepted and ignored. Prompt caching is whatever Sybil's hub does automatically (cached tokens are reflected in `usage` / `cache_read_input_tokens`).
- Anthropic tool-use blocks are emitted at the end of a stream (in tool index order); text/thinking blocks stream incrementally.
- The proxy binds to `127.0.0.1` by default and holds your Sybil cookie server-side; set `PROXY_API_KEY` before binding to `0.0.0.0`.

## Tests

```bash
npm test
```

`test/translate.test.js` covers SSE parsing and both protocol translations. `test/proxy.test.js` runs the real Fastify server against a mock Sybil session/hub (stream + non-stream, 401 refresh, 429 retry, error mapping, auth, limits). No Sybil credentials are needed for the tests.
