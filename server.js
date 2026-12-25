import Fastify from 'fastify';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { AccountPool } from './lib/accounts.js';
import { ACCOUNTS_PAGE } from './lib/accounts-ui.js';
import { DASHBOARD_PAGE } from './lib/dashboard-ui.js';
import { createCookieProvider, createModelResolver, loadConfig } from './lib/config.js';
import { ProxyError, isAbortError } from './lib/errors.js';
import { parseSSE, writeSSEData, writeSSEEvent } from './lib/sse.js';
import { SybilClient } from './lib/sybil.js';
import {
  aggregateOpenAIStream,
  anthropicToOpenAI,
  estimateInputTokens,
  openAIToAnthropicMessage,
  translateOpenAIToAnthropicStream,
} from './lib/translate.js';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, x-api-key, anthropic-version, anthropic-beta, x-session-id',
};

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
  'access-control-allow-origin': '*',
};

const PASSTHROUGH_HEADERS = ['x-request-id', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset'];

function openAIErrorType(status) {
  switch (status) {
    case 400:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 413:
      return 'invalid_request_error';
    case 429:
      return 'rate_limit_error';
    default:
      return status >= 500 ? 'server_error' : 'invalid_request_error';
  }
}

function anthropicErrorType(status) {
  switch (status) {
    case 400:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 413:
      return 'request_too_large';
    case 429:
      return 'rate_limit_error';
    case 529:
      return 'overloaded_error';
    default:
      return status >= 500 ? 'api_error' : 'invalid_request_error';
  }
}

function extractApiKey(headers) {
  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) return xApiKey.trim();
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  return '';
}

function keysMatch(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function resolveSessionId(config, req) {
  const header = req.headers['x-session-id'];
  if (typeof header === 'string' && header.trim()) return header.trim().slice(0, 128);
  return config.sessionId || randomUUID();
}

function createAbortSignal(req, reply) {
  const ac = new AbortController();
  const abort = () => {
    if (!ac.signal.aborted) ac.abort(new DOMException('Client disconnected', 'AbortError'));
  };
  req.raw.once('aborted', abort);
  reply.raw.once('close', () => {
    if (!reply.raw.writableEnded) abort();
  });
  return ac.signal;
}

function waitForDrain(res) {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

/**
 * Pipes an OpenAI SSE stream through verbatim while tracking whether the upstream sent `[DONE]`
 * or an error event. A mid-stream upstream failure emits an OpenAI-shaped error chunk, and a
 * stream that ends without `[DONE]` always gets the sentinel so clients are not left hanging.
 */
async function pipeOpenAIStream(webBody, res, signal) {
  const reader = webBody.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let sawDone = false;
  let sawError = false;
  let cleanEof = false;

  const scanLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }
    if (payload.includes('"error"')) {
      try {
        if (JSON.parse(payload)?.error) sawError = true;
      } catch {
        // partial or non-JSON payload
      }
    }
  };

  const scan = (text) => {
    pending += text;
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) {
      scanLine(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
    }
    if (pending.length > 64 * 1024) pending = pending.slice(-1024);
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        cleanEof = true;
        break;
      }
      if (res.destroyed || res.writableEnded) break;
      scan(decoder.decode(value, { stream: true }));
      if (!res.write(value)) await waitForDrain(res);
    }
  } catch (err) {
    if (!signal?.aborted && !res.destroyed && !res.writableEnded && !sawError) {
      const status = err instanceof ProxyError ? err.status : 502;
      await writeSSEData(res, {
        error: {
          message: err?.message || 'Upstream stream failed.',
          type: openAIErrorType(status),
          param: null,
          code: err?.code || 'upstream_stream_error',
        },
      });
      sawError = true;
    }
  } finally {
    if (signal?.aborted || !cleanEof) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    if (!res.writableEnded && !res.destroyed) {
      if (!signal?.aborted) {
        if (pending) {
          scanLine(pending);
          pending = '';
        }
        if (!sawDone) await writeSSEData(res, '[DONE]');
      }
      res.end();
    }
  }
}

export function buildApp(config, deps = {}) {
  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: config.maxBodyBytes,
  });

  const getCookie = deps.getCookie || createCookieProvider(config, { readFile });
  const resolveModel = createModelResolver(config);
  const legacyClient =
    deps.client ||
    new SybilClient({
      baseUrl: config.sybilBaseUrl,
      getCookie,
      userAgent: config.userAgent,
      fetchImpl: deps.fetchImpl,
      staticToken: config.sybilToken || '',
      staticEndpoint: config.sybilEndpoint || undefined,
    });
  const makeClient = (cookieFn) =>
    new SybilClient({
      baseUrl: config.sybilBaseUrl,
      getCookie: cookieFn,
      userAgent: config.userAgent,
      fetchImpl: deps.fetchImpl,
    });
  const pool =
    deps.pool ||
    (deps.client
      ? null
      : new AccountPool({
          filePath: config.accountsFile,
          legacyClient,
          legacyCookieProvider: getCookie,
          createClient: ({ getCookie: cookieFn }) => makeClient(cookieFn),
          validateCookie: async (cookie) => makeClient(async () => cookie).getGrant(true),
          log: app.log,
        }));
  const client = pool || legacyClient;
  const requirePool = () => {
    if (!pool) throw new ProxyError('Accounts API is unavailable with an injected client.', 501, 'not_supported');
    return pool;
  };
  const startedAt = Math.floor(Date.now() / 1000);

  app.addHook('onRequest', async (req, reply) => {
    for (const [name, value] of Object.entries(CORS_HEADERS)) reply.header(name, value);
  });

  app.options('/*', async (req, reply) => reply.code(204).send());

  function requireAuth(req) {
    if (!config.proxyApiKey) return;
    const key = extractApiKey(req.headers);
    if (!key || !keysMatch(key, config.proxyApiKey)) {
      throw new ProxyError('Invalid API key.', 401, 'invalid_api_key');
    }
  }

  app.get('/', async (req, reply) => reply.type('text/html; charset=utf-8').send(DASHBOARD_PAGE));
  app.get('/dashboard', async (req, reply) => reply.type('text/html; charset=utf-8').send(DASHBOARD_PAGE));

  app.get('/dashboard/api', { preHandler: async (req) => requireAuth(req) }, async () => {
    const poolInstance = requirePool();
    const accounts = await poolInstance.listAccounts();
    const settings = poolInstance.getRotationState();
    return {
      ok: true,
      model: config.model,
      models: config.models,
      uptimeSeconds: Math.floor(Date.now() / 1000) - startedAt,
      settings,
      accounts: accounts.map((acc) => ({ ...acc, active: acc.id === settings.activeAccountId })),
      recent: poolInstance.getRecentRequests(),
    };
  });

  app.get('/accounts', async (req, reply) => reply.type('text/html; charset=utf-8').send(ACCOUNTS_PAGE));

  app.get('/accounts/api', { preHandler: async (req) => requireAuth(req) }, async () => {
    const poolInstance = requirePool();
    const accounts = await poolInstance.listAccounts();
    return { accounts, settings: poolInstance.getRotationState() };
  });

  app.patch('/accounts/api/settings', { preHandler: async (req) => requireAuth(req) }, async (req) => {
    const poolInstance = requirePool();
    const settings = await poolInstance.updateSettings(req.body || {});
    return { settings };
  });

  app.post('/accounts/api', { preHandler: async (req) => requireAuth(req) }, async (req, reply) => {
    const body = req.body || {};
    const account = await requirePool().addAccount({
      label: body.label,
      cookie: body.cookie,
      validate: body.validate !== false,
    });
    return reply.code(201).send({ account });
  });

  app.patch('/accounts/api/:id', { preHandler: async (req) => requireAuth(req) }, async (req) => {
    const body = req.body || {};
    const account = await requirePool().updateAccount(req.params.id, body);
    return { account };
  });

  app.delete('/accounts/api/:id', { preHandler: async (req) => requireAuth(req) }, async (req) => {
    return requirePool().removeAccount(req.params.id);
  });

  app.post('/accounts/api/:id/validate', { preHandler: async (req) => requireAuth(req) }, async (req) => {
    const account = await requirePool().validateAccount(req.params.id);
    return { account };
  });

  app.get('/health', async () => ({ ok: true, model: config.model, models: config.models }));

  app.get('/v1/models', { preHandler: async (req) => requireAuth(req) }, async () => ({
    object: 'list',
    data: config.models.map((id) => ({
      id,
      object: 'model',
      created: startedAt,
      owned_by: 'sybil',
    })),
  }));

  app.post('/v1/chat/completions', { preHandler: async (req) => requireAuth(req) }, async (req, reply) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProxyError('Request body must be a JSON object.', 400, 'invalid_request');
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw new ProxyError('`messages` must be a non-empty array.', 400, 'invalid_request');
    }
    const wantStream = body.stream === true;
    const upstreamBody = {
      ...body,
      model: resolveModel(body.model),
      stream: true,
    };
    if (!wantStream) upstreamBody.stream_options = { ...(body.stream_options || {}), include_usage: true };

    const signal = createAbortSignal(req, reply);
    const upstream = await client.streamChat(upstreamBody, {
      sessionId: resolveSessionId(config, req),
      signal,
    });

    if (wantStream) {
      const headers = { ...SSE_HEADERS };
      for (const name of PASSTHROUGH_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      reply.hijack();
      reply.raw.writeHead(200, headers);
      await pipeOpenAIStream(upstream.body, reply.raw, signal);
      return reply;
    }

    const aggregated = await aggregateOpenAIStream(parseSSE(upstream.body, signal));
    return reply.send(aggregated);
  });

  app.post('/v1/messages', { preHandler: async (req) => requireAuth(req) }, async (req, reply) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProxyError('Request body must be a JSON object.', 400, 'invalid_request');
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw new ProxyError('`messages` must be a non-empty array.', 400, 'invalid_request');
    }
    const requestedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : config.model;
    const wantStream = body.stream === true;
    const upstreamBody = anthropicToOpenAI({ ...body, model: requestedModel }, { resolveModel });
    const estimatedInputTokens = estimateInputTokens(body);

    const signal = createAbortSignal(req, reply);
    const upstream = await client.streamChat(upstreamBody, {
      sessionId: resolveSessionId(config, req),
      signal,
    });

    if (wantStream) {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, SSE_HEADERS);
      const send = (event, data) => writeSSEEvent(res, event, data);
      try {
        await translateOpenAIToAnthropicStream(parseSSE(upstream.body, signal), send, {
          requestedModel,
          estimatedInputTokens,
        });
      } catch (err) {
        if (!res.destroyed && !res.writableEnded && !isAbortError(err, signal)) {
          const status = err instanceof ProxyError ? err.status : 500;
          await writeSSEEvent(res, 'error', {
            type: 'error',
            error: {
              type: anthropicErrorType(status),
              message: err?.message || 'Stream failed.',
            },
          });
        }
      } finally {
        if (!res.writableEnded) res.end();
      }
      return reply;
    }

    const aggregated = await aggregateOpenAIStream(parseSSE(upstream.body, signal));
    return reply.send(openAIToAnthropicMessage(aggregated, { requestedModel, estimatedInputTokens }));
  });

  app.post('/v1/messages/count_tokens', { preHandler: async (req) => requireAuth(req) }, async (req) => {
    return { input_tokens: estimateInputTokens(req.body || {}) };
  });

  app.setErrorHandler((err, req, reply) => {
    if (reply.raw.writableEnded || reply.raw.destroyed) return;

    let status = 500;
    let message = 'Internal server error.';
    let code;
    if (err instanceof ProxyError) {
      status = err.status;
      message = err.message;
      code = err.code;
    } else if (err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || err?.statusCode === 413) {
      status = 413;
      message = 'Request body is too large.';
      code = 'request_too_large';
    } else if (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      status = err.statusCode;
      message = err?.message || 'Invalid request.';
      code = err?.code;
    } else {
      req.log?.error({ err }, 'Unhandled request error');
      if (err?.message) message = err.message;
      code = err?.code;
    }

    if (err instanceof ProxyError && err.retryAfter && /^\d+$/.test(String(err.retryAfter))) {
      reply.header('retry-after', String(err.retryAfter));
    }

    if (req.url?.startsWith('/v1/messages')) {
      reply.code(status).send({
        type: 'error',
        error: { type: anthropicErrorType(status), message },
      });
      return;
    }
    reply.code(status).send({
      error: {
        message,
        type: openAIErrorType(status),
        param: null,
        code: code || null,
      },
    });
  });

  return app;
}

async function main() {
  const config = loadConfig();
  const app = buildApp(config);
  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info(`Sybil proxy ready on http://${config.host}:${config.port} | model: ${config.model}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
