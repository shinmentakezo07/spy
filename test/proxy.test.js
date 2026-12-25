import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { loadConfig } from '../lib/config.js';
import { SybilClient } from '../lib/sybil.js';
import { buildApp } from '../server.js';

async function startMockSybil({
  failFirstHub401 = false,
  failFirst429 = false,
  alwaysError = null,
  maxRequestBytes = 1024 * 1024,
  expectedToken = null,
  validCookies = ['session=good'],
  limitedCookies = [],
  retryableLimitedCookies = [],
  streamErrorCookies = [],
  midStreamErrorCookies = [],
  truncateCookies = [],
  omitDoneCookies = [],
} = {}) {
  const stats = {
    sessionCalls: 0,
    hubCalls: 0,
    tokens: [],
    hubAuthorizations: [],
    sessionCookies: [],
    tokenCookies: {},
    lastHubBody: null,
    lastHubHeaders: null,
    lastSessionHeaders: null,
  };
  let tokenCounter = 0;
  let failed401 = false;
  let failed429 = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'POST' && req.url === '/api/inference/session') {
      stats.sessionCalls += 1;
      stats.lastSessionHeaders = req.headers;
      const cookie = req.headers.cookie || '';
      stats.sessionCookies.push(cookie);
      if (!validCookies.some((item) => cookie.includes(item))) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Sign in to continue.' } }));
        return;
      }
      const limited = limitedCookies.some((item) => cookie.includes(item));
      const retryLimited = retryableLimitedCookies.some((item) => cookie.includes(item));
      tokenCounter += 1;
      const token = `${limited ? 'limited' : retryLimited ? 'slow' : 'tok'}-${tokenCounter}`;
      stats.tokens.push(token);
      stats.tokenCookies[token] = cookie;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          endpoint: `http://127.0.0.1:${port}/hub/chat/completions`,
          token,
          expiresIn: 30,
          maxRequestBytes,
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/hub/chat/completions') {
      stats.hubCalls += 1;
      stats.lastHubHeaders = req.headers;
      try {
        stats.lastHubBody = JSON.parse(rawBody);
      } catch {
        stats.lastHubBody = null;
      }
      const auth = req.headers.authorization || '';
      stats.hubAuthorizations.push(auth);
      const authorized = expectedToken
        ? auth === `Bearer ${expectedToken}`
        : /^Bearer (tok|limited|slow)-\d+$/.test(auth);
      if (!authorized) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unauthorized', code: 'unauthorized' } }));
        return;
      }
      if (/^Bearer limited-\d+$/.test(auth)) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '300' });
        res.end(
          JSON.stringify({
            error: {
              message: 'Weekly limit reached.',
              code: 'plan_weekly_limit',
              metadata: {
                reason: 'plan_weekly_limit',
                resets_at: Math.floor(Date.now() / 1000) + 300,
              },
            },
          }),
        );
        return;
      }
      if (/^Bearer slow-\d+$/.test(auth)) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end(JSON.stringify({ error: { message: 'Slow down', code: 'rate_limit_exceeded' } }));
        return;
      }
      if (alwaysError) {
        res.writeHead(alwaysError.status, {
          'content-type': 'application/json',
          ...(alwaysError.headers || {}),
        });
        res.end(JSON.stringify(alwaysError.body));
        return;
      }
      if (failFirstHub401 && !failed401) {
        failed401 = true;
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Token expired', code: 'unauthorized' } }));
        return;
      }
      if (failFirst429 && !failed429) {
        failed429 = true;
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end(JSON.stringify({ error: { message: 'Slow down', code: 'rate_limit_exceeded' } }));
        return;
      }

      const body = stats.lastHubBody;
      if (!body || body.stream !== true) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stream required' } }));
        return;
      }

      const tokenCookie = stats.tokenCookies[auth.replace(/^Bearer /, '')] || '';
      if (streamErrorCookies.some((item) => tokenCookie.includes(item))) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'x-request-id': 'req_stream_err',
        });
        res.end('data: {"error":{"message":"Stream exploded","code":"upstream_error"}}\n\n');
        return;
      }
      const midStreamError = midStreamErrorCookies.some((item) => tokenCookie.includes(item));
      const truncateStream = truncateCookies.some((item) => tokenCookie.includes(item));
      const omitDone = omitDoneCookies.some((item) => tokenCookie.includes(item));

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        'x-request-id': 'req_test',
      });
      const base = {
        id: 'lease-test',
        object: 'chat.completion.chunk',
        created: 1798201877,
        model: body.model,
      };
      const emit = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const choice = (delta, finish_reason = null) => ({
        ...base,
        choices: [{ index: 0, delta, finish_reason }],
      });

      emit(choice({ role: 'assistant', content: '' }));
      if (midStreamError) {
        emit(choice({ content: 'Partial' }));
        await new Promise((resolve) => setTimeout(resolve, 30));
        res.write('data: {"error":{"message":"Mid-stream failure","code":"rate_limit_exceeded"}}\n\n');
        res.end();
        return;
      }
      emit(choice({ reasoning_content: 'Think ' }));
      emit(choice({ reasoning_content: 'hard.' }));
      emit(choice({ content: 'Hello' }));
      emit(choice({ content: ' world' }));
      if (truncateStream) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        res.destroy();
        return;
      }
      const tools = Array.isArray(body.tools) ? body.tools : [];
      if (tools.length) {
        const toolName = tools[0]?.function?.name || 'demo';
        emit(
          choice({
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: toolName, arguments: '' } },
            ],
          }),
        );
        emit(choice({ tool_calls: [{ index: 0, function: { arguments: '{"x":' } }] }));
        emit(choice({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }));
        emit(choice({}, 'tool_calls'));
      } else {
        emit(choice({}, 'stop'));
      }
      emit({
        ...base,
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      });
      res.end(omitDone ? '' : 'data: [DONE]\n\n');
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    stats,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startProxy({ mockUrl, configOverrides = {}, deps = {}, accounts = null, settings = null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sybil-proxy-'));
  const config = {
    ...loadConfig({}, dir),
    sybilBaseUrl: mockUrl,
    logLevel: 'silent',
    ...configOverrides,
  };
  if (accounts) {
    await fs.writeFile(
      config.accountsFile,
      JSON.stringify({ version: 1, ...(settings ? { settings } : {}), accounts }, null, 2),
      'utf8',
    );
  }
  const app = buildApp(config, {
    getCookie: async () => 'session=good',
    ...deps,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = app.server.address().port;
  return {
    app,
    config,
    accountsFile: config.accountsFile,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await app.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function parseAnthropicSSE(text) {
  const events = [];
  let event = null;
  let data = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    else if (line === '' && data.length) {
      events.push({ event, data: JSON.parse(data.join('\n')) });
      event = null;
      data = [];
    }
  }
  return events;
}

test('OpenAI chat completion non-stream aggregates upstream SSE', async (t) => {
  const mock = await startMockSybil();
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.object, 'chat.completion');
  assert.equal(json.model, 'mrfakename/DeepSeek-V4.1-Flash-1017-abliterated');
  const message = json.choices[0].message;
  assert.equal(message.content, 'Hello world');
  assert.equal(message.reasoning_content, 'Think hard.');
  assert.equal(json.choices[0].finish_reason, 'stop');
  assert.equal(json.usage.total_tokens, 15);

  assert.equal(mock.stats.hubCalls, 1);
  assert.equal(mock.stats.lastHubBody.model, 'mrfakename/DeepSeek-V4.1-Flash-1017-abliterated');
  assert.equal(mock.stats.lastHubBody.stream, true);
  assert.deepEqual(mock.stats.lastHubBody.stream_options, { include_usage: true });
  assert.match(mock.stats.lastHubHeaders['x-session-id'], /^[0-9a-f-]{36}$/);
  assert.equal(mock.stats.lastSessionHeaders.cookie, 'session=good');
});

test('OpenAI chat completion stream passes upstream SSE through with headers', async (t) => {
  const mock = await startMockSybil();
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(
    `${proxy.baseUrl}/v1/chat/completions`,
    {
      model: 'mrfakename/GLM-5.3-Flash-abliterated',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    },
    { 'x-session-id': '11111111-2222-4333-8444-555555555555' },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(res.headers.get('x-request-id'), 'req_test');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const text = await res.text();
  assert.match(text, /"content":"Hello"/);
  assert.match(text, /"reasoning_content":"Think "/);
  assert.match(text, /data: \[DONE\]/);
  assert.equal(mock.stats.lastHubBody.model, 'mrfakename/GLM-5.3-Flash-abliterated');
  assert.equal(mock.stats.lastHubHeaders['x-session-id'], '11111111-2222-4333-8444-555555555555');
});

test('Anthropic messages stream translates to Messages SSE with tool_use', async (t) => {
  const mock = await startMockSybil();
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/messages?beta=true`, {
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 1024,
    stream: true,
    system: [{ type: 'text', text: 'You are helpful.' }],
    messages: [{ role: 'user', content: 'weather?' }],
    tools: [
      {
        name: 'get_weather',
        description: 'Get weather',
        input_schema: { type: 'object', properties: { x: { type: 'number' } } },
      },
    ],
    tool_choice: { type: 'auto' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');

  const text = await res.text();
  const events = parseAnthropicSSE(text);
  const byName = (name) => events.filter((e) => e.event === name);

  assert.equal(events[0].event, 'message_start');
  assert.equal(events[0].data.message.role, 'assistant');
  assert.equal(events[0].data.message.model, 'claude-sonnet-4-5-20250929');
  assert.ok(events[0].data.message.usage.input_tokens > 0);
  assert.equal(events[events.length - 1].event, 'message_stop');

  const starts = byName('content_block_start').map((e) => e.data);
  assert.deepEqual(
    starts.map((s) => [s.index, s.content_block.type]),
    [
      [0, 'thinking'],
      [1, 'text'],
      [2, 'tool_use'],
    ],
  );
  assert.equal(starts[2].content_block.id, 'call_1');
  assert.equal(starts[2].content_block.name, 'get_weather');

  const deltas = byName('content_block_delta').map((e) => e.data);
  assert.equal(deltas.filter((d) => d.delta.type === 'thinking_delta').map((d) => d.delta.thinking).join(''), 'Think hard.');
  assert.equal(deltas.filter((d) => d.delta.type === 'text_delta').map((d) => d.delta.text).join(''), 'Hello world');
  assert.equal(deltas.find((d) => d.delta.type === 'input_json_delta').delta.partial_json, '{"x":1}');

  const messageDelta = byName('message_delta')[0].data;
  assert.equal(messageDelta.delta.stop_reason, 'tool_use');
  assert.equal(messageDelta.usage.output_tokens, 5);
  assert.equal(messageDelta.usage.input_tokens, 6);
  assert.equal(messageDelta.usage.cache_read_input_tokens, 4);

  assert.equal(mock.stats.lastHubBody.model, 'mrfakename/DeepSeek-V4.1-Flash-1017-abliterated');
  assert.deepEqual(mock.stats.lastHubBody.messages[0], { role: 'system', content: 'You are helpful.' });
  assert.deepEqual(mock.stats.lastHubBody.messages[1], { role: 'user', content: 'weather?' });
  assert.equal(mock.stats.lastHubBody.tools[0].type, 'function');
  assert.equal(mock.stats.lastHubBody.tools[0].function.name, 'get_weather');
  assert.equal(mock.stats.lastHubBody.tool_choice, 'auto');
});

test('Anthropic messages non-stream returns a complete message', async (t) => {
  const mock = await startMockSybil();
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/messages`, {
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 512,
    stream: false,
    messages: [{ role: 'user', content: 'weather?' }],
    tools: [{ name: 'get_weather', input_schema: { type: 'object' } }],
  });
  assert.equal(res.status, 200);
  const msg = await res.json();
  assert.equal(msg.type, 'message');
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.model, 'claude-sonnet-4-5-20250929');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.deepEqual(
    msg.content.map((b) => b.type),
    ['thinking', 'text', 'tool_use'],
  );
  assert.equal(msg.content[1].text, 'Hello world');
  assert.deepEqual(msg.content[2], {
    type: 'tool_use',
    id: 'call_1',
    name: 'get_weather',
    input: { x: 1 },
  });
  assert.deepEqual(msg.usage, {
    input_tokens: 6,
    output_tokens: 5,
    cache_read_input_tokens: 4,
  });
});

test('hub 401 triggers one grant refresh and retry, then grant is cached', async (t) => {
  const mock = await startMockSybil({ failFirstHub401: true });
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const body = { model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: false };
  const first = await postJson(`${proxy.baseUrl}/v1/chat/completions`, body);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).choices[0].message.content, 'Hello world');
  assert.equal(mock.stats.hubCalls, 2);
  assert.equal(mock.stats.sessionCalls, 2);
  assert.deepEqual(mock.stats.tokens, ['tok-1', 'tok-2']);

  const second = await postJson(`${proxy.baseUrl}/v1/chat/completions`, body);
  assert.equal(second.status, 200);
  assert.equal(mock.stats.hubCalls, 3);
  assert.equal(mock.stats.sessionCalls, 2);
});

test('hub 429 retries with Retry-After, non-retryable 429 passes through', async (t) => {
  const mockRetry = await startMockSybil({ failFirst429: true });
  const client = new SybilClient({
    baseUrl: mockRetry.baseUrl,
    getCookie: async () => 'session=good',
    userAgent: 'test',
    sleepImpl: async () => {},
  });
  const proxyRetry = await startProxy({ mockUrl: mockRetry.baseUrl, deps: { client } });
  t.after(async () => {
    await proxyRetry.close();
    await mockRetry.close();
  });

  const ok = await postJson(`${proxyRetry.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  assert.equal(ok.status, 200);
  assert.equal(mockRetry.stats.hubCalls, 2);

  const mockLimit = await startMockSybil({
    alwaysError: {
      status: 429,
      headers: { 'retry-after': '1' },
      body: { error: { message: 'Weekly limit reached.', code: 'plan_weekly_limit' } },
    },
  });
  const clientLimit = new SybilClient({
    baseUrl: mockLimit.baseUrl,
    getCookie: async () => 'session=good',
    userAgent: 'test',
    sleepImpl: async () => {},
  });
  const proxyLimit = await startProxy({ mockUrl: mockLimit.baseUrl, deps: { client: clientLimit } });
  t.after(async () => {
    await proxyLimit.close();
    await mockLimit.close();
  });

  const limited = await postJson(`${proxyLimit.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  assert.equal(limited.status, 429);
  const limitedJson = await limited.json();
  assert.equal(limitedJson.error.code, 'plan_weekly_limit');
  assert.equal(limitedJson.error.type, 'rate_limit_error');
  assert.equal(mockLimit.stats.hubCalls, 1);
});

test('upstream errors map to OpenAI and Anthropic error formats', async (t) => {
  const mock = await startMockSybil({
    alwaysError: {
      status: 402,
      body: { error: { message: 'Out of credits.', code: 'insufficient_balance' } },
    },
  });
  const openAIProxy = await startProxy({ mockUrl: mock.baseUrl });
  const anthropicProxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await openAIProxy.close();
    await anthropicProxy.close();
    await mock.close();
  });

  const openAI = await postJson(`${openAIProxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(openAI.status, 402);
  assert.deepEqual(await openAI.json(), {
    error: {
      message: 'Out of credits.',
      type: 'invalid_request_error',
      param: null,
      code: 'insufficient_balance',
    },
  });

  const anthropic = await postJson(`${anthropicProxy.baseUrl}/v1/messages`, {
    model: 'claude-sonnet-4-5',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(anthropic.status, 402);
  assert.deepEqual(await anthropic.json(), {
    type: 'error',
    error: { type: 'invalid_request_error', message: 'Out of credits.' },
  });
});

test('invalid sybil cookie returns 401 and no accounts returns 503', async (t) => {
  const mock = await startMockSybil();
  const badOpenAI = await startProxy({
    mockUrl: mock.baseUrl,
    deps: { getCookie: async () => 'session=bad' },
  });
  const badAnthropic = await startProxy({
    mockUrl: mock.baseUrl,
    deps: { getCookie: async () => 'session=bad' },
  });
  const missing = await startProxy({
    mockUrl: mock.baseUrl,
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await badOpenAI.close();
    await badAnthropic.close();
    await missing.close();
    await mock.close();
  });

  const res = await postJson(`${badOpenAI.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.status, 401);
  const json = await res.json();
  assert.equal(json.error.code, 'signed_out');
  assert.equal(json.error.type, 'authentication_error');

  const anthropicRes = await postJson(`${badAnthropic.baseUrl}/v1/messages`, {
    model: 'claude-sonnet-4-5',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(anthropicRes.status, 401);
  const anthropicJson = await anthropicRes.json();
  assert.equal(anthropicJson.type, 'error');
  assert.equal(anthropicJson.error.type, 'authentication_error');

  const missingRes = await postJson(`${missing.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(missingRes.status, 503);
  const missingJson = await missingRes.json();
  assert.equal(missingJson.error.code, 'no_accounts_configured');
});

test('request exceeding grant maxRequestBytes returns 413', async (t) => {
  const mock = await startMockSybil({ maxRequestBytes: 120 });
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'x'.repeat(200) }],
  });
  assert.equal(res.status, 413);
  const json = await res.json();
  assert.equal(json.error.code, 'request_too_large');
  assert.equal(mock.stats.hubCalls, 0);
});

test('PROXY_API_KEY protects /v1 routes for both client styles', async (t) => {
  const mock = await startMockSybil();
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    configOverrides: { proxyApiKey: 'secret-key' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const noKey = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(noKey.status, 401);
  assert.equal((await noKey.json()).error.type, 'authentication_error');
  assert.equal(mock.stats.hubCalls, 0);

  const bearer = await postJson(
    `${proxy.baseUrl}/v1/chat/completions`,
    { messages: [{ role: 'user', content: 'hi' }] },
    { authorization: 'Bearer secret-key' },
  );
  assert.equal(bearer.status, 200);

  const wrong = await postJson(
    `${proxy.baseUrl}/v1/messages`,
    { model: 'claude-sonnet-4-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    { 'x-api-key': 'wrong' },
  );
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error.type, 'authentication_error');

  const xApiKey = await postJson(
    `${proxy.baseUrl}/v1/messages`,
    { model: 'claude-sonnet-4-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    { 'x-api-key': 'secret-key' },
  );
  assert.equal(xApiKey.status, 200);

  const models = await fetch(`${proxy.baseUrl}/v1/models`, {
    headers: { authorization: 'Bearer secret-key' },
  });
  assert.equal(models.status, 200);
  const list = await models.json();
  assert.equal(list.object, 'list');
  assert.ok(list.data.some((m) => m.id === 'mrfakename/DeepSeek-V4.1-Flash-1017-abliterated'));

  const health = await fetch(`${proxy.baseUrl}/health`);
  assert.equal(health.status, 200);

  const adminNoKey = await fetch(`${proxy.baseUrl}/accounts/api`);
  assert.equal(adminNoKey.status, 401);
  const adminWithKey = await fetch(`${proxy.baseUrl}/accounts/api`, {
    headers: { 'x-api-key': 'secret-key' },
  });
  assert.equal(adminWithKey.status, 200);
  assert.equal((await adminWithKey.json()).accounts.length, 1);

  const accountsPage = await fetch(`${proxy.baseUrl}/accounts`);
  assert.equal(accountsPage.status, 200);
  assert.match(await accountsPage.text(), /Add account/);

  const dashNoKey = await fetch(`${proxy.baseUrl}/dashboard/api`);
  assert.equal(dashNoKey.status, 401);
  const dashWithKey = await fetch(`${proxy.baseUrl}/dashboard/api`, {
    headers: { authorization: 'Bearer secret-key' },
  });
  assert.equal(dashWithKey.status, 200);
  assert.equal((await dashWithKey.json()).ok, true);

  const count = await postJson(
    `${proxy.baseUrl}/v1/messages/count_tokens`,
    { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hello world' }] },
    { 'x-api-key': 'secret-key' },
  );
  assert.equal(count.status, 200);
  const countJson = await count.json();
  assert.ok(countJson.input_tokens > 0);

  const preflight = await fetch(`${proxy.baseUrl}/v1/messages`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
});

function makeJwt(expOffsetSeconds) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: '1', iat: nowSec + expOffsetSeconds - 30, exp: nowSec + expOffsetSeconds }),
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

test('SYBIL_TOKEN static token is used directly without a cookie', async (t) => {
  const token = makeJwt(120);
  const mock = await startMockSybil({ expectedToken: token });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    configOverrides: { sybilToken: token, sybilEndpoint: `${mock.baseUrl}/hub/chat/completions` },
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, 'Hello world');
  assert.equal(mock.stats.sessionCalls, 0);
  assert.equal(mock.stats.hubCalls, 1);
  assert.equal(mock.stats.lastHubHeaders.authorization, `Bearer ${token}`);
});

test('expired SYBIL_TOKEN fails clearly without cookie and falls back to cookie when present', async (t) => {
  const token = makeJwt(-30);
  const mock = await startMockSybil();
  const noCookie = await startProxy({
    mockUrl: mock.baseUrl,
    configOverrides: { sybilToken: token, sybilEndpoint: `${mock.baseUrl}/hub/chat/completions` },
    deps: { getCookie: async () => '' },
  });
  const withCookie = await startProxy({
    mockUrl: mock.baseUrl,
    configOverrides: { sybilToken: token, sybilEndpoint: `${mock.baseUrl}/hub/chat/completions` },
  });
  t.after(async () => {
    await noCookie.close();
    await withCookie.close();
    await mock.close();
  });

  const res = await postJson(`${noCookie.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  assert.equal(res.status, 401);
  const json = await res.json();
  assert.equal(json.error.code, 'signed_out');
  assert.match(json.error.message, /SYBIL_TOKEN is expired/);
  assert.equal(mock.stats.hubCalls, 0);

  const res2 = await postJson(`${withCookie.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  assert.equal(res2.status, 200);
  assert.equal(mock.stats.sessionCalls, 1);
  assert.equal(mock.stats.hubCalls, 1);
});

test('rejected static token surfaces hub 401 when no cookie is available', async (t) => {
  const token = makeJwt(120);
  const mock = await startMockSybil({ expectedToken: 'some-other-token' });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    configOverrides: { sybilToken: token, sybilEndpoint: `${mock.baseUrl}/hub/chat/completions` },
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  assert.equal(res.status, 401);
  const json = await res.json();
  assert.equal(json.error.code, 'unauthorized');
  assert.equal(json.error.type, 'authentication_error');
  assert.equal(mock.stats.hubCalls, 1);
  assert.equal(mock.stats.sessionCalls, 0);
});

test('request validation and unknown route errors', async (t) => {
  const mock = await startMockSybil();
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const badMessages = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [],
  });
  assert.equal(badMessages.status, 400);
  const badJson = await badMessages.json();
  assert.equal(badJson.error.type, 'invalid_request_error');

  const badAnthropic = await postJson(`${proxy.baseUrl}/v1/messages`, {
    model: 'claude-sonnet-4-5',
    max_tokens: 10,
  });
  assert.equal(badAnthropic.status, 400);
  const badAnthropicJson = await badAnthropic.json();
  assert.equal(badAnthropicJson.type, 'error');
  assert.equal(badAnthropicJson.error.type, 'invalid_request_error');

  const invalidJson = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(invalidJson.status, 400);
  const invalidJsonBody = await invalidJson.json();
  assert.equal(invalidJsonBody.error.type, 'invalid_request_error');
});

async function cheapRequest(proxy) {
  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
  });
  return { res, json: await res.json() };
}

test('sticky rotation serves requestsPerAccount requests per account then rotates', async (t) => {
  const mock = await startMockSybil({ validCookies: ['session=accA', 'session=accB'] });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=accA' },
      { label: 'B', cookie: 'session=accB' },
    ],
    settings: { requestsPerAccount: 2 },
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  for (let i = 0; i < 5; i++) {
    const { res, json } = await cheapRequest(proxy);
    assert.equal(res.status, 200);
    assert.equal(json.choices[0].message.content, 'Hello world');
  }
  assert.equal(mock.stats.sessionCalls, 2);
  assert.deepEqual(mock.stats.sessionCookies, ['session=accA', 'session=accB']);
  assert.equal(mock.stats.hubCalls, 5);
  assert.deepEqual(mock.stats.hubAuthorizations, [
    'Bearer tok-1',
    'Bearer tok-1',
    'Bearer tok-2',
    'Bearer tok-2',
    'Bearer tok-1',
  ]);

  const list = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  assert.equal(list.accounts.length, 2);
  assert.deepEqual(
    list.accounts.map((a) => [a.label, a.status]).sort(),
    [
      ['A', 'ready'],
      ['B', 'ready'],
    ],
  );
  assert.ok(list.accounts.every((a) => a.lastUsedAt));
  assert.equal(list.settings.requestsPerAccount, 2);
  assert.equal(list.settings.activeLabel, 'A');
  assert.equal(list.settings.servedByActive, 1);
});

test('default rotation serves 9 requests per account before switching', async (t) => {
  const mock = await startMockSybil({ validCookies: ['session=accA', 'session=accB'] });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=accA' },
      { label: 'B', cookie: 'session=accB' },
    ],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  for (let i = 0; i < 10; i++) {
    const { res } = await cheapRequest(proxy);
    assert.equal(res.status, 200);
  }
  assert.equal(mock.stats.hubCalls, 10);
  assert.deepEqual(mock.stats.hubAuthorizations, [
    ...Array(9).fill('Bearer tok-1'),
    'Bearer tok-2',
  ]);
  assert.equal(mock.stats.sessionCalls, 2);

  const state = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  assert.equal(state.settings.requestsPerAccount, 9);
  assert.equal(state.settings.activeLabel, 'B');
  assert.equal(state.settings.servedByActive, 1);
});

test('dashboard page/API shows active account, usage counts and recent requests', async (t) => {
  const mock = await startMockSybil({ validCookies: ['session=accA', 'session=accB'] });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=accA' },
      { label: 'B', cookie: 'session=accB' },
    ],
    settings: { requestsPerAccount: 2 },
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const rootPage = await fetch(`${proxy.baseUrl}/`);
  assert.equal(rootPage.status, 200);
  assert.match(rootPage.headers.get('content-type'), /text\/html/);
  assert.match(await rootPage.text(), /Sybil proxy dashboard/);

  const dashboardPage = await fetch(`${proxy.baseUrl}/dashboard`);
  assert.equal(dashboardPage.status, 200);
  assert.match(await dashboardPage.text(), /Recent requests/);

  for (let i = 0; i < 3; i++) {
    const { res } = await cheapRequest(proxy);
    assert.equal(res.status, 200);
  }

  const res = await fetch(`${proxy.baseUrl}/dashboard/api`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.model, 'mrfakename/DeepSeek-V4.1-Flash-1017-abliterated');
  assert.ok(Number.isFinite(data.uptimeSeconds) && data.uptimeSeconds >= 0);
  assert.equal(data.settings.requestsPerAccount, 2);
  assert.equal(data.settings.activeLabel, 'B');
  assert.equal(data.settings.servedByActive, 1);

  const byLabel = Object.fromEntries(data.accounts.map((a) => [a.label, a]));
  assert.equal(byLabel.A.requests, 2);
  assert.equal(byLabel.A.active, false);
  assert.equal(byLabel.B.requests, 1);
  assert.equal(byLabel.B.active, true);
  assert.equal(byLabel.A.errors, 0);

  assert.equal(data.recent.length, 3);
  assert.deepEqual(
    data.recent.map((r) => [r.accountLabel, r.ok, r.status]),
    [
      ['B', true, 200],
      ['A', true, 200],
      ['A', true, 200],
    ],
  );
  assert.ok(data.recent.every((r) => typeof r.durationMs === 'number' && r.time));
});

test('rotation setting updates via API and acc.json hot reload without restart', async (t) => {
  const mock = await startMockSybil({ validCookies: ['session=accA', 'session=accB'] });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=accA' },
      { label: 'B', cookie: 'session=accB' },
    ],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const state = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  assert.equal(state.settings.requestsPerAccount, 9);

  const bad = await fetch(`${proxy.baseUrl}/accounts/api/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestsPerAccount: 0 }),
  });
  assert.equal(bad.status, 400);

  const saved = await fetch(`${proxy.baseUrl}/accounts/api/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestsPerAccount: 2 }),
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).settings.requestsPerAccount, 2);
  let file = JSON.parse(await fs.readFile(proxy.accountsFile, 'utf8'));
  assert.equal(file.settings.requestsPerAccount, 2);

  for (let i = 0; i < 3; i++) {
    const { res } = await cheapRequest(proxy);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(mock.stats.hubAuthorizations.slice(-3), [
    'Bearer tok-1',
    'Bearer tok-1',
    'Bearer tok-2',
  ]);

  // External edit to acc.json: quota 1, picked up on the next request (no restart).
  file = JSON.parse(await fs.readFile(proxy.accountsFile, 'utf8'));
  file.settings.requestsPerAccount = 1;
  await fs.writeFile(proxy.accountsFile, JSON.stringify(file, null, 2));
  const before = mock.stats.hubAuthorizations.length;
  for (let i = 0; i < 2; i++) {
    const { res } = await cheapRequest(proxy);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(mock.stats.hubAuthorizations.slice(before), ['Bearer tok-1', 'Bearer tok-2']);
});

test('rate-limited account goes into cooldown and request fails over to next account', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=limitedA', 'session=accB'],
    limitedCookies: ['session=limitedA'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=limitedA' },
      { label: 'B', cookie: 'session=accB' },
    ],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const first = await cheapRequest(proxy);
  assert.equal(first.res.status, 200);
  assert.equal(first.json.choices[0].message.content, 'Hello world');
  assert.equal(mock.stats.sessionCalls, 2);
  assert.deepEqual(mock.stats.sessionCookies, ['session=limitedA', 'session=accB']);
  assert.equal(mock.stats.hubCalls, 2);
  assert.deepEqual(mock.stats.hubAuthorizations, ['Bearer limited-1', 'Bearer tok-2']);

  const dash = await (await fetch(`${proxy.baseUrl}/dashboard/api`)).json();
  const dashByLabel = Object.fromEntries(dash.accounts.map((a) => [a.label, a]));
  assert.equal(dashByLabel.A.errors, 1);
  assert.equal(dashByLabel.A.requests, 0);
  assert.equal(dashByLabel.B.requests, 1);
  assert.equal(dashByLabel.B.active, true);
  assert.equal(dash.recent.length, 2);
  assert.deepEqual(
    dash.recent.map((r) => [r.accountLabel, r.ok, r.status]),
    [
      ['B', true, 200],
      ['A', false, 429],
    ],
  );
  assert.ok(dash.recent.every((r) => typeof r.durationMs === 'number' && r.time));

  const list = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  const byLabel = Object.fromEntries(list.accounts.map((a) => [a.label, a]));
  assert.equal(byLabel.A.status, 'cooldown');
  assert.ok(byLabel.A.cooldownUntil);
  assert.match(byLabel.A.lastError, /Weekly limit/);
  assert.equal(byLabel.B.status, 'ready');

  const second = await cheapRequest(proxy);
  assert.equal(second.res.status, 200);
  assert.equal(mock.stats.hubCalls, 3);
  assert.equal(mock.stats.sessionCalls, 2);
});

test('all accounts rate-limited returns 429 with Retry-After', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=limitedA', 'session=limitedB'],
    limitedCookies: ['session=limitedA', 'session=limitedB'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=limitedA' },
      { label: 'B', cookie: 'session=limitedB' },
    ],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const first = await cheapRequest(proxy);
  assert.equal(first.res.status, 429);
  assert.equal(mock.stats.hubCalls, 2);
  assert.equal(mock.stats.sessionCalls, 2);

  const second = await cheapRequest(proxy);
  assert.equal(second.res.status, 429);
  assert.equal(second.json.error.code, 'all_accounts_rate_limited');
  const retryAfter = second.res.headers.get('retry-after') || '';
  assert.match(retryAfter, /^\d+$/);
  assert.ok(Number(retryAfter) > 0);
  assert.equal(mock.stats.hubCalls, 2);
});

test('invalid account is skipped and a refreshed cookie restores it', async (t) => {
  const mock = await startMockSybil({ validCookies: ['session=good', 'session=good2'] });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'bad', cookie: 'session=bad' },
      { label: 'good', cookie: 'session=good' },
    ],
    settings: { requestsPerAccount: 1 },
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const first = await cheapRequest(proxy);
  assert.equal(first.res.status, 200);
  assert.equal(mock.stats.sessionCookies[0], 'session=bad');
  assert.equal(mock.stats.sessionCookies[1], 'session=good');
  assert.equal(mock.stats.hubCalls, 1);

  const list = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  const badAcc = list.accounts.find((a) => a.label === 'bad');
  assert.equal(badAcc.status, 'invalid');
  assert.ok(badAcc.lastError);

  const validateBad = await postJson(`${proxy.baseUrl}/accounts/api/${badAcc.id}/validate`, {});
  assert.equal(validateBad.status, 200);
  assert.equal((await validateBad.json()).account.status, 'invalid');

  const patchRes = await fetch(`${proxy.baseUrl}/accounts/api/${badAcc.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cookie: 'session=good2' }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).account;
  assert.equal(patched.status, 'ready');
  assert.equal(patched.label, 'bad');

  const file = JSON.parse(await fs.readFile(proxy.accountsFile, 'utf8'));
  assert.equal(file.accounts.find((a) => a.id === badAcc.id).cookie, 'session=good2');

  const third = await cheapRequest(proxy);
  assert.equal(third.res.status, 200);
  const fourth = await cheapRequest(proxy);
  assert.equal(fourth.res.status, 200);
  assert.ok(mock.stats.sessionCookies.includes('session=good2'));
});

test('accounts API adds, lists, disables, validates and deletes accounts in acc.json', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=good2', '__Host-sybilx-session=RAWTOKEN'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const empty = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  assert.deepEqual(empty.accounts, []);

  const bad = await postJson(`${proxy.baseUrl}/accounts/api`, { label: 'bad', cookie: 'session=bad' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'invalid_cookie');

  const added = await postJson(`${proxy.baseUrl}/accounts/api`, {
    label: 'main',
    cookie: 'session=good2',
  });
  assert.equal(added.status, 201);
  const main = (await added.json()).account;
  assert.equal(main.status, 'ready');
  assert.equal(main.label, 'main');
  assert.ok(!JSON.stringify(main).includes('session=good2'));

  const raw = await postJson(`${proxy.baseUrl}/accounts/api`, { label: 'raw', cookie: 'RAWTOKEN' });
  assert.equal(raw.status, 201);
  const rawAcc = (await raw.json()).account;

  let file = JSON.parse(await fs.readFile(proxy.accountsFile, 'utf8'));
  assert.equal(file.accounts.length, 2);
  assert.equal(
    file.accounts.find((a) => a.id === rawAcc.id).cookie,
    '__Host-sybilx-session=RAWTOKEN',
  );

  const listRes = await fetch(`${proxy.baseUrl}/accounts/api`);
  assert.equal(listRes.status, 200);
  const listText = await listRes.text();
  assert.ok(!listText.includes('RAWTOKEN'));
  assert.ok(!listText.includes('session=good2'));
  assert.equal(JSON.parse(listText).accounts.length, 2);

  const ok = await cheapRequest(proxy);
  assert.equal(ok.res.status, 200);

  for (const acc of [main, rawAcc]) {
    const res = await fetch(`${proxy.baseUrl}/accounts/api/${acc.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).account.status, 'disabled');
  }
  const none = await cheapRequest(proxy);
  assert.equal(none.res.status, 503);
  assert.equal(none.json.error.code, 'no_usable_accounts');

  const enableRes = await fetch(`${proxy.baseUrl}/accounts/api/${main.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  assert.equal((await enableRes.json()).account.status, 'ready');
  const ok2 = await cheapRequest(proxy);
  assert.equal(ok2.res.status, 200);

  const validate = await postJson(`${proxy.baseUrl}/accounts/api/${main.id}/validate`, {});
  assert.equal(validate.status, 200);
  assert.equal((await validate.json()).account.status, 'ready');

  const validateEmpty = await fetch(`${proxy.baseUrl}/accounts/api/${main.id}/validate`, { method: 'POST' });
  assert.equal(validateEmpty.status, 200);
  assert.equal((await validateEmpty.json()).account.status, 'ready');

  const del = await fetch(`${proxy.baseUrl}/accounts/api/${rawAcc.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const after = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  assert.equal(after.accounts.length, 1);
  file = JSON.parse(await fs.readFile(proxy.accountsFile, 'utf8'));
  assert.equal(file.accounts.length, 1);

  const page = await fetch(`${proxy.baseUrl}/accounts`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Add account/);
});

test('retryable 429 fails over to the next account without in-client retries', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=slowA', 'session=accB'],
    retryableLimitedCookies: ['session=slowA'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=slowA' },
      { label: 'B', cookie: 'session=accB' },
    ],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await cheapRequest(proxy);
  assert.equal(res.res.status, 200);
  assert.equal(res.json.choices[0].message.content, 'Hello world');
  assert.equal(mock.stats.sessionCalls, 2);
  assert.equal(mock.stats.hubCalls, 2);
  assert.deepEqual(mock.stats.sessionCookies, ['session=slowA', 'session=accB']);
  assert.deepEqual(mock.stats.hubAuthorizations, ['Bearer slow-1', 'Bearer tok-2']);

  const dash = await (await fetch(`${proxy.baseUrl}/dashboard/api`)).json();
  const byLabel = Object.fromEntries(dash.accounts.map((a) => [a.label, a]));
  assert.equal(byLabel.A.status, 'cooldown');
  assert.equal(byLabel.A.errors, 1);
  assert.equal(byLabel.B.requests, 1);
});

test('immediate in-stream error fails over to the next account', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=streamErr', 'session=accB'],
    streamErrorCookies: ['session=streamErr'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [
      { label: 'A', cookie: 'session=streamErr' },
      { label: 'B', cookie: 'session=accB' },
    ],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /"content":"Hello"/);
  assert.equal(mock.stats.sessionCalls, 2);
  assert.equal(mock.stats.hubCalls, 2);
  assert.deepEqual(mock.stats.sessionCookies, ['session=streamErr', 'session=accB']);

  const dash = await (await fetch(`${proxy.baseUrl}/dashboard/api`)).json();
  const byLabel = Object.fromEntries(dash.accounts.map((a) => [a.label, a]));
  assert.equal(byLabel.A.errors, 1);
  assert.equal(byLabel.B.requests, 1);
  assert.equal(byLabel.B.active, true);
});

test('mid-stream error is recorded against the serving account', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=mid'],
    midStreamErrorCookies: ['session=mid'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [{ label: 'M', cookie: 'session=mid' }],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /"content":"Partial"/);
  assert.match(text, /"error":\{"message":"Mid-stream failure"/);
  assert.ok(text.endsWith('data: [DONE]\n\n'));
  assert.equal(text.split('data: [DONE]').length - 1, 1);

  const dash = await (await fetch(`${proxy.baseUrl}/dashboard/api`)).json();
  const account = dash.accounts.find((a) => a.label === 'M');
  assert.equal(account.errors, 1);
  assert.equal(account.status, 'cooldown');
  assert.equal(dash.recent[0].ok, false);
  assert.equal(dash.recent[0].status, 429);
  assert.equal(dash.recent[0].code, 'rate_limit_exceeded');
});

test('truncated upstream emits an OpenAI error chunk and [DONE]', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=trunc'],
    truncateCookies: ['session=trunc'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [{ label: 'T', cookie: 'session=trunc' }],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /"content":"Hello"/);
  const errorLines = text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && line.includes('"error"'));
  assert.equal(errorLines.length, 1);
  const payload = JSON.parse(errorLines[0].slice('data: '.length));
  assert.equal(payload.error.type, 'server_error');
  assert.equal(payload.error.code, 'upstream_stream_error');
  assert.ok(text.endsWith('data: [DONE]\n\n'));
  assert.equal(text.split('data: [DONE]').length - 1, 1);
});

test('upstream stream without [DONE] still gets the sentinel', async (t) => {
  const mock = await startMockSybil({
    validCookies: ['session=omit'],
    omitDoneCookies: ['session=omit'],
  });
  const proxy = await startProxy({
    mockUrl: mock.baseUrl,
    accounts: [{ label: 'O', cookie: 'session=omit' }],
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const res = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /"content":"Hello"/);
  assert.ok(text.endsWith('data: [DONE]\n\n'));
  assert.equal(text.split('data: [DONE]').length - 1, 1);
  assert.ok(!text.includes('"error"'));
});

test('concurrent account additions are all persisted', async (t) => {
  const mock = await startMockSybil({ validCookies: ['session=c1', 'session=c2'] });
  const proxy = await startProxy({ mockUrl: mock.baseUrl, deps: { getCookie: async () => '' } });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const [a, b] = await Promise.all([
    postJson(`${proxy.baseUrl}/accounts/api`, { label: 'one', cookie: 'session=c1' }),
    postJson(`${proxy.baseUrl}/accounts/api`, { label: 'two', cookie: 'session=c2' }),
  ]);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  const file = JSON.parse(await fs.readFile(proxy.accountsFile, 'utf8'));
  assert.deepEqual(file.accounts.map((acc) => acc.label).sort(), ['one', 'two']);
  const list = await (await fetch(`${proxy.baseUrl}/accounts/api`)).json();
  assert.equal(list.accounts.length, 2);
});

test('legacy cookie seeds acc.json and later runs use acc.json only', async (t) => {
  const mock = await startMockSybil({ validCookies: ['session=seed'] });
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sybil-seed-'));
  const accountsFile = path.join(storeDir, 'acc.json');

  const first = await startProxy({
    mockUrl: mock.baseUrl,
    configOverrides: { accountsFile },
    deps: { getCookie: async () => 'session=seed' },
  });
  const r1 = await cheapRequest(first);
  assert.equal(r1.res.status, 200);
  const file = JSON.parse(await fs.readFile(accountsFile, 'utf8'));
  assert.equal(file.accounts.length, 1);
  assert.equal(file.accounts[0].cookie, 'session=seed');
  await first.close();

  const second = await startProxy({
    mockUrl: mock.baseUrl,
    configOverrides: { accountsFile },
    deps: { getCookie: async () => '' },
  });
  t.after(async () => {
    await second.close();
    await mock.close();
    await fs.rm(storeDir, { recursive: true, force: true });
  });
  const r2 = await cheapRequest(second);
  assert.equal(r2.res.status, 200);
  assert.equal(mock.stats.sessionCookies.at(-1), 'session=seed');
  assert.equal(mock.stats.hubCalls, 2);
});
