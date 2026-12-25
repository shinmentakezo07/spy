import assert from 'node:assert/strict';
import http from 'node:http';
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
} = {}) {
  const stats = {
    sessionCalls: 0,
    hubCalls: 0,
    tokens: [],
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
      if (req.headers.cookie !== 'session=good') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Sign in to continue.' } }));
        return;
      }
      tokenCounter += 1;
      const token = `tok-${tokenCounter}`;
      stats.tokens.push(token);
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
      const authorized = expectedToken
        ? req.headers.authorization === `Bearer ${expectedToken}`
        : /^Bearer tok-\d+$/.test(req.headers.authorization || '');
      if (!authorized) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unauthorized', code: 'unauthorized' } }));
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
      emit(choice({ reasoning_content: 'Think ' }));
      emit(choice({ reasoning_content: 'hard.' }));
      emit(choice({ content: 'Hello' }));
      emit(choice({ content: ' world' }));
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
      res.end('data: [DONE]\n\n');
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

async function startProxy({ mockUrl, configOverrides = {}, deps = {} } = {}) {
  const config = {
    ...loadConfig({}, '/tmp'),
    sybilBaseUrl: mockUrl,
    logLevel: 'silent',
    ...configOverrides,
  };
  const app = buildApp(config, {
    getCookie: async () => 'session=good',
    ...deps,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = app.server.address().port;
  return {
    app,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => app.close(),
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
  const proxy = await startProxy({ mockUrl: mock.baseUrl });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const openAI = await postJson(`${proxy.baseUrl}/v1/chat/completions`, {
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

  const anthropic = await postJson(`${proxy.baseUrl}/v1/messages`, {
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

test('invalid sybil cookie returns 401 and missing cookie returns 500', async (t) => {
  const mock = await startMockSybil();
  const bad = await startProxy({
    mockUrl: mock.baseUrl,
    deps: { getCookie: async () => 'session=bad' },
  });
  t.after(async () => {
    await bad.close();
    await mock.close();
  });

  const res = await postJson(`${bad.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.status, 401);
  const json = await res.json();
  assert.equal(json.error.code, 'signed_out');
  assert.equal(json.error.type, 'authentication_error');

  const anthropicRes = await postJson(`${bad.baseUrl}/v1/messages`, {
    model: 'claude-sonnet-4-5',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(anthropicRes.status, 401);
  const anthropicJson = await anthropicRes.json();
  assert.equal(anthropicJson.type, 'error');
  assert.equal(anthropicJson.error.type, 'authentication_error');

  const missing = await startProxy({
    mockUrl: mock.baseUrl,
    deps: { getCookie: async () => '' },
  });
  t.after(() => missing.close());
  const missingRes = await postJson(`${missing.baseUrl}/v1/chat/completions`, {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(missingRes.status, 500);
  const missingJson = await missingRes.json();
  assert.equal(missingJson.error.code, 'sybil_cookie_missing');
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
