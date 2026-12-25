import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSSE } from '../lib/sse.js';
import {
  aggregateOpenAIStream,
  anthropicToOpenAI,
  estimateInputTokens,
  openAIToAnthropicMessage,
  translateOpenAIToAnthropicStream,
} from '../lib/translate.js';

function streamOf(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function chunk(delta, extra = {}) {
  return JSON.stringify({
    id: 'lease-abc',
    object: 'chat.completion.chunk',
    created: 1798201877,
    model: 'sybil/model',
    choices: [{ index: 0, delta, finish_reason: extra.finish_reason ?? null }],
    ...(extra.usage ? { usage: extra.usage } : {}),
  });
}

const usageChunk = JSON.stringify({
  id: 'lease-abc',
  object: 'chat.completion.chunk',
  created: 1798201877,
  model: 'sybil/model',
  choices: [],
  usage: {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 4 },
  },
});

test('parseSSE reassembles split chunks, CRLF, comments and multi-line data', async () => {
  const stream = streamOf([
    ': keepalive\r\n\r\ndata: {"a":',
    '1}\r\n\r\nevent: x\ndata: line1\ndata: line2\n\n',
    'data: [DONE]\n',
  ]);
  const events = [];
  for await (const data of parseSSE(stream)) events.push(data);
  assert.deepEqual(events, ['{"a":1}', 'line1\nline2', '[DONE]']);
});

test('aggregateOpenAIStream builds content, reasoning, tool calls and usage', async () => {
  const data = [
    chunk({ role: 'assistant', content: '' }),
    chunk({ reasoning_content: 'Think ' }),
    chunk({ reasoning_content: 'hard.' }),
    chunk({ content: 'Hello' }),
    chunk({ content: ' world' }),
    chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":"Paris"}' } }] }),
    chunk({}, { finish_reason: 'tool_calls' }),
    usageChunk,
    '[DONE]',
  ];
  const result = await aggregateOpenAIStream(data);
  assert.equal(result.id, 'lease-abc');
  assert.equal(result.object, 'chat.completion');
  assert.equal(result.model, 'sybil/model');
  const message = result.choices[0].message;
  assert.equal(message.role, 'assistant');
  assert.equal(message.content, 'Hello world');
  assert.equal(message.reasoning_content, 'Think hard.');
  assert.deepEqual(message.tool_calls, [
    {
      id: 'call_1',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
    },
  ]);
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.equal(result.usage.total_tokens, 15);
});

test('anthropicToOpenAI converts system, tool use/result history, tools and options', () => {
  const body = {
    model: 'claude-sonnet-4-5-20250929',
    system: [
      { type: 'text', text: 'Sys A' },
      { type: 'text', text: 'Sys B' },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig' },
          { type: 'text', text: 'calling' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/x' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' },
          { type: 'text', text: 'now explain' },
        ],
      },
    ],
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { file_path: { type: 'string' } } },
      },
    ],
    tool_choice: { type: 'auto' },
    max_tokens: 1024,
    temperature: 0.2,
    stop_sequences: ['STOP'],
  };
  const resolveModel = (m) => (m.includes('/') ? m : 'sybil/default');
  const out = anthropicToOpenAI(body, { resolveModel });

  assert.equal(out.model, 'sybil/default');
  assert.equal(out.stream, true);
  assert.deepEqual(out.stream_options, { include_usage: true });
  assert.equal(out.max_tokens, 1024);
  assert.equal(out.temperature, 0.2);
  assert.deepEqual(out.stop, ['STOP']);
  assert.deepEqual(out.tool_choice, 'auto');
  assert.deepEqual(out.tools, [
    {
      type: 'function',
      function: {
        name: 'Read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      },
    },
  ]);

  assert.deepEqual(out.messages[0], { role: 'system', content: 'Sys A\nSys B' });
  assert.deepEqual(out.messages[1], { role: 'user', content: 'hi' });
  assert.deepEqual(out.messages[2], {
    role: 'assistant',
    content: 'calling',
    tool_calls: [
      {
        id: 'toolu_1',
        type: 'function',
        function: { name: 'Read', arguments: '{"file_path":"/x"}' },
      },
    ],
  });
  assert.deepEqual(out.messages[3], { role: 'tool', tool_call_id: 'toolu_1', content: 'file body' });
  assert.deepEqual(out.messages[4], { role: 'user', content: 'now explain' });
  assert.equal(out.messages.length, 5);
});

test('anthropicToOpenAI maps tool_choice variants and preserves sybil model ids', () => {
  const resolveModel = (m) => (typeof m === 'string' && m.includes('/') ? m : 'sybil/default');
  const base = { messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', input_schema: { type: 'object' } }] };

  const any = anthropicToOpenAI({ ...base, model: 'mrfakename/GLM-5.3-Flash-abliterated', tool_choice: { type: 'any' } }, { resolveModel });
  assert.equal(any.model, 'mrfakename/GLM-5.3-Flash-abliterated');
  assert.equal(any.tool_choice, 'required');

  const forced = anthropicToOpenAI({ ...base, tool_choice: { type: 'tool', name: 't' } }, { resolveModel });
  assert.deepEqual(forced.tool_choice, { type: 'function', function: { name: 't' } });

  const none = anthropicToOpenAI({ ...base, tool_choice: { type: 'none' } }, { resolveModel });
  assert.equal(none.tool_choice, 'none');
});

test('translateOpenAIToAnthropicStream emits thinking, text and buffered tool blocks', async () => {
  const data = [
    chunk({ role: 'assistant', content: '' }, { usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4 } } }),
    chunk({ reasoning_content: 'Think ' }),
    chunk({ reasoning_content: 'hard.' }),
    chunk({ content: 'Hello' }),
    chunk({ content: ' world' }),
    chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }),
    chunk({}, { finish_reason: 'tool_calls' }),
    usageChunk,
    '[DONE]',
  ];
  const events = [];
  const send = async (event, payload) => events.push([event, payload]);
  await translateOpenAIToAnthropicStream(data, send, { requestedModel: 'claude-sonnet-4-5' });

  const names = events.map(([event]) => event);
  assert.deepEqual(names, [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);

  const start = events[0][1];
  assert.equal(start.message.model, 'claude-sonnet-4-5');
  assert.equal(start.message.usage.input_tokens, 6);
  assert.equal(start.message.usage.cache_read_input_tokens, 4);

  assert.deepEqual(events[1][1], {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  });
  assert.deepEqual(events[2][1].delta, { type: 'thinking_delta', thinking: 'Think ' });
  assert.deepEqual(events[5][1], {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'text', text: '' },
  });
  assert.equal(events[6][1].delta.text, 'Hello');
  assert.deepEqual(events[9][1], {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'tool_use', id: 'call_1', name: 'get_weather', input: {} },
  });
  assert.deepEqual(events[10][1].delta, {
    type: 'input_json_delta',
    partial_json: '{"city":"Paris"}',
  });
  const delta = events[12][1];
  assert.equal(delta.delta.stop_reason, 'tool_use');
  assert.equal(delta.usage.output_tokens, 5);
  assert.equal(delta.usage.input_tokens, 6);
  assert.deepEqual(events[13][1], { type: 'message_stop' });
});

test('translateOpenAIToAnthropicStream maps length to max_tokens and ignores empty chunks', async () => {
  const data = [
    chunk({ content: 'cut off' }),
    chunk({}, { finish_reason: 'length' }),
    '[DONE]',
  ];
  const events = [];
  await translateOpenAIToAnthropicStream(data, async (event, payload) => events.push([event, payload]));
  const delta = events.find(([event]) => event === 'message_delta')[1];
  assert.equal(delta.delta.stop_reason, 'max_tokens');
  assert.equal(delta.usage.output_tokens, 0);
});

test('openAIToAnthropicMessage converts aggregated response with usage', () => {
  const aggregated = {
    id: 'chatcmpl-1',
    model: 'sybil/model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: 'Hi',
          reasoning_content: 'Plan',
          tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: {
      prompt_tokens: 20,
      completion_tokens: 7,
      prompt_tokens_details: { cached_tokens: 8 },
    },
  };
  const msg = openAIToAnthropicMessage(aggregated, { requestedModel: 'claude-opus-4' });
  assert.equal(msg.type, 'message');
  assert.equal(msg.model, 'claude-opus-4');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.deepEqual(msg.content, [
    { type: 'thinking', thinking: 'Plan', signature: '' },
    { type: 'text', text: 'Hi' },
    { type: 'tool_use', id: 'call_9', name: 'Bash', input: { command: 'ls' } },
  ]);
  assert.deepEqual(msg.usage, {
    input_tokens: 12,
    output_tokens: 7,
    cache_read_input_tokens: 8,
  });
});

test('estimateInputTokens is positive and scales with input', () => {
  const small = estimateInputTokens({ messages: [{ role: 'user', content: 'hi' }] });
  const large = estimateInputTokens({ messages: [{ role: 'user', content: 'x'.repeat(4000) }] });
  assert.ok(small > 0);
  assert.ok(large > small);
});

test('estimateInputTokens ignores base64 image/document payloads', () => {
  const textOnly = estimateInputTokens({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  });
  const hugeImage = estimateInputTokens({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(400000) } },
        ],
      },
    ],
  });
  assert.ok(hugeImage > textOnly);
  assert.ok(hugeImage < 2000);

  const hugeDocument = estimateInputTokens({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'B'.repeat(400000) } },
        ],
      },
    ],
  });
  assert.ok(hugeDocument < 2000);
});

test('anthropicToOpenAI forwards tool_result errors, documents and disable_parallel_tool_use', () => {
  const out = anthropicToOpenAI(
    {
      model: 'claude-sonnet-4-5',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'boom' },
            { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'doc body' } },
            {
              type: 'document',
              title: 'spec.pdf',
              source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' },
            },
          ],
        },
      ],
      tools: [{ name: 't', input_schema: { type: 'object' } }],
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    },
    { resolveModel: () => 'sybil/default' },
  );

  assert.deepEqual(out.messages[0], { role: 'tool', tool_call_id: 't1', content: '[tool_error]\nboom' });
  assert.deepEqual(out.messages[1], {
    role: 'user',
    content: 'doc body\n[document omitted: spec.pdf (application/pdf)]',
  });
  assert.equal(out.parallel_tool_calls, false);
});

test('openAIToAnthropicMessage maps content_filter to refusal', () => {
  const msg = openAIToAnthropicMessage({
    choices: [{ index: 0, message: { role: 'assistant', content: 'partial' }, finish_reason: 'content_filter' }],
  });
  assert.equal(msg.stop_reason, 'refusal');
});

test('translateOpenAIToAnthropicStream seeds message_start usage from the estimate until usage arrives', async () => {
  const data = [chunk({ content: 'Hi' }), usageChunk, '[DONE]'];
  const events = [];
  await translateOpenAIToAnthropicStream(
    data,
    async (event, payload) => events.push([event, payload]),
    { estimatedInputTokens: 123 },
  );
  const start = events.find(([event]) => event === 'message_start')[1];
  assert.equal(start.message.usage.input_tokens, 123);
  const delta = events.find(([event]) => event === 'message_delta')[1];
  assert.equal(delta.usage.input_tokens, 6);
  assert.equal(delta.usage.output_tokens, 5);
});
