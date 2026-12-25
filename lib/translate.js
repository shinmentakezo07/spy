import { randomUUID } from 'node:crypto';
import { ProxyError } from './errors.js';

const shortId = () => randomUUID().replaceAll('-', '').slice(0, 24);

// ---------------------------------------------------------------------------
// OpenAI stream aggregation (for stream:false clients)
// ---------------------------------------------------------------------------

function appendToolCall(slot, tc, position) {
  const index = typeof tc?.index === 'number' ? tc.index : position;
  let entry = slot.toolCalls.get(index);
  if (!entry) {
    entry = { id: '', type: 'function', function: { name: '', arguments: '' } };
    slot.toolCalls.set(index, entry);
  }
  if (typeof tc?.id === 'string' && tc.id && !entry.id) entry.id = tc.id;
  if (typeof tc?.type === 'string' && tc.type) entry.type = tc.type;
  const fn = tc?.function;
  if (typeof fn?.name === 'string' && fn.name && !entry.function.name) entry.function.name = fn.name;
  if (typeof fn?.arguments === 'string') entry.function.arguments += fn.arguments;
  else if (fn?.arguments && typeof fn.arguments === 'object') {
    entry.function.arguments += JSON.stringify(fn.arguments);
  }
}

/** Consumes parsed SSE data payloads and returns a single OpenAI chat.completion object. */
export async function aggregateOpenAIStream(iterable) {
  let id = null;
  let created = null;
  let model = null;
  let usage = null;
  const choices = new Map();

  for await (const data of iterable) {
    if (data === '[DONE]') continue;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk?.error) {
      throw new ProxyError(chunk.error.message || 'Upstream stream error.', 502, chunk.error.code || chunk.error.type);
    }
    if (chunk.id && !id) id = chunk.id;
    if (typeof chunk.created === 'number' && created === null) created = chunk.created;
    if (chunk.model && !model) model = chunk.model;
    if (chunk.usage) usage = chunk.usage;

    for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
      const index = typeof choice?.index === 'number' ? choice.index : 0;
      let slot = choices.get(index);
      if (!slot) {
        slot = { content: '', reasoning: '', toolCalls: new Map(), finishReason: null };
        choices.set(index, slot);
      }
      const delta = choice?.delta || {};
      if (typeof delta.content === 'string') slot.content += delta.content;
      if (typeof delta.reasoning_content === 'string') slot.reasoning += delta.reasoning_content;
      else if (typeof delta.reasoning === 'string') slot.reasoning += delta.reasoning;
      if (Array.isArray(delta.tool_calls)) {
        for (const [position, tc] of delta.tool_calls.entries()) appendToolCall(slot, tc, position);
      }
      if (choice?.finish_reason) slot.finishReason = choice.finish_reason;
    }
  }

  if (choices.size === 0) {
    choices.set(0, { content: '', reasoning: '', toolCalls: new Map(), finishReason: null });
  }

  const resultChoices = [...choices.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, slot]) => {
      const toolCalls = [...slot.toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, tc]) => ({ ...tc, id: tc.id || `call_${shortId()}` }));
      const message = {
        role: 'assistant',
        content: slot.content || (toolCalls.length ? null : ''),
      };
      if (slot.reasoning) message.reasoning_content = slot.reasoning;
      if (toolCalls.length) message.tool_calls = toolCalls;
      return {
        index,
        message,
        logprobs: null,
        finish_reason: slot.finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
      };
    });

  const result = {
    id: id || `chatcmpl-${shortId()}`,
    object: 'chat.completion',
    created: created ?? Math.floor(Date.now() / 1000),
    model: model || '',
    choices: resultChoices,
  };
  if (usage) result.usage = usage;
  return result;
}

// ---------------------------------------------------------------------------
// Anthropic Messages -> OpenAI Chat Completions
// ---------------------------------------------------------------------------

function flattenText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block?.type === 'text' && typeof block.text === 'string') return block.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block?.type === 'text') return block.text ?? '';
        if (block?.type === 'image') return '[image omitted]';
        return '';
      })
      .filter((s) => s !== '')
      .join('\n');
  }
  return JSON.stringify(content);
}

function documentText(block) {
  const src = block.source;
  if (src?.type === 'text' && typeof src.data === 'string') return src.data;
  if (src?.type === 'content' && Array.isArray(src.content)) {
    return src.content
      .map((part) => (part?.type === 'text' ? part.text ?? '' : ''))
      .filter(Boolean)
      .join('\n');
  }
  const mediaType = src?.media_type || 'application/octet-stream';
  const title = typeof block.title === 'string' && block.title.trim() ? `: ${block.title.trim()}` : '';
  return `[document omitted${title} (${mediaType})]`;
}

function convertUserMessage(msg, out) {
  if (typeof msg.content === 'string') {
    out.push({ role: 'user', content: msg.content });
    return;
  }
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  if (blocks.length === 0) {
    out.push({ role: 'user', content: '' });
    return;
  }
  let pending = [];
  const flush = () => {
    if (pending.length === 0) return;
    const onlyText = pending.every((part) => part.type === 'text');
    out.push({
      role: 'user',
      content: onlyText ? pending.map((part) => part.text).join('\n') : pending,
    });
    pending = [];
  };
  for (const block of blocks) {
    if (!block) continue;
    if (block.type === 'tool_result') {
      flush();
      const text = toolResultText(block.content);
      out.push({
        role: 'tool',
        tool_call_id: block.tool_use_id || '',
        // OpenAI tool messages have no error flag; keep the signal visible to the model.
        content: block.is_error === true ? `[tool_error]\n${text}` : text,
      });
    } else if (block.type === 'text') {
      pending.push({ type: 'text', text: block.text ?? '' });
    } else if (block.type === 'document') {
      pending.push({ type: 'text', text: documentText(block) });
    } else if (block.type === 'image') {
      const src = block.source;
      if (src?.type === 'base64' && src.data) {
        pending.push({
          type: 'image_url',
          image_url: { url: `data:${src.media_type || 'image/png'};base64,${src.data}` },
        });
      } else if (src?.type === 'url' && src.url) {
        pending.push({ type: 'image_url', image_url: { url: src.url } });
      }
    }
    // thinking / redacted_thinking / server tool blocks are not forwarded
  }
  flush();
}

function convertAssistantMessage(msg, out) {
  if (typeof msg.content === 'string') {
    out.push({ role: 'assistant', content: msg.content });
    return;
  }
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  let text = '';
  const toolCalls = [];
  for (const block of blocks) {
    if (!block) continue;
    if (block.type === 'text') {
      text += block.text ?? '';
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id || `call_${shortId()}`,
        type: 'function',
        function: {
          name: block.name || '',
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }
  const message = {
    role: 'assistant',
    content: text || (toolCalls.length ? null : ''),
  };
  if (toolCalls.length) message.tool_calls = toolCalls;
  out.push(message);
}

function convertTools(tools) {
  const out = [];
  for (const tool of tools) {
    if (!tool) continue;
    if (tool.type === 'function' && tool.function) {
      out.push(tool);
      continue;
    }
    if (typeof tool.name !== 'string' || !tool.name) continue;
    out.push({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema || tool.parameters || { type: 'object', properties: {} },
      },
    });
  }
  return out;
}

function convertToolChoice(choice) {
  if (!choice) return undefined;
  if (typeof choice === 'string') return choice;
  switch (choice.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool':
      return choice.name ? { type: 'function', function: { name: choice.name } } : 'required';
    default:
      return undefined;
  }
}

/** Converts an Anthropic /v1/messages request body to an OpenAI chat.completions body (streaming forced). */
export function anthropicToOpenAI(body, { resolveModel }) {
  const messages = [];
  const systemText = flattenText(body.system);
  if (systemText) messages.push({ role: 'system', content: systemText });

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg) continue;
    if (msg.role === 'assistant') convertAssistantMessage(msg, messages);
    else if (msg.role === 'user') convertUserMessage(msg, messages);
    else if (msg.role === 'system') {
      const text = flattenText(msg.content);
      if (text) messages.push({ role: 'system', content: text });
    }
  }

  const out = {
    model: resolveModel(body.model),
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (typeof body.max_tokens === 'number') out.max_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    out.stop = body.stop_sequences;
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = convertTools(body.tools);
    if (tools.length) {
      out.tools = tools;
      const toolChoice = convertToolChoice(body.tool_choice);
      if (toolChoice !== undefined) out.tool_choice = toolChoice;
      if (typeof body.tool_choice === 'object' && body.tool_choice?.disable_parallel_tool_use === true) {
        out.parallel_tool_calls = false;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// OpenAI -> Anthropic responses
// ---------------------------------------------------------------------------

function splitUsage(usage) {
  const prompt = Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : 0;
  const cached = Number.isFinite(usage?.prompt_tokens_details?.cached_tokens)
    ? usage.prompt_tokens_details.cached_tokens
    : 0;
  return { input: Math.max(0, prompt - cached), cached };
}

function stopReason(sawTool, finishReason) {
  if (sawTool || finishReason === 'tool_calls') return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function parseToolInput(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return JSON.parse(raw);
    } catch {
      return { _raw: raw };
    }
  }
  return {};
}

export function openAIToAnthropicMessage(aggregated, { requestedModel, estimatedInputTokens = 0 } = {}) {
  const choice = aggregated.choices?.[0];
  const message = choice?.message || {};
  const content = [];
  if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
    content.push({ type: 'thinking', thinking: message.reasoning_content, signature: '' });
  }
  if (typeof message.content === 'string' && message.content) {
    content.push({ type: 'text', text: message.content });
  }
  let sawTool = false;
  for (const tc of message.tool_calls || []) {
    sawTool = true;
    content.push({
      type: 'tool_use',
      id: tc.id || `toolu_${shortId()}`,
      name: tc.function?.name || '',
      input: parseToolInput(tc.function?.arguments),
    });
  }
  const usage = aggregated.usage || {};
  const split = splitUsage(usage);
  const outUsage = {
    input_tokens: Number.isFinite(usage.prompt_tokens) ? split.input : estimatedInputTokens,
    output_tokens: usage.completion_tokens || 0,
  };
  if (split.cached) outUsage.cache_read_input_tokens = split.cached;
  return {
    id: `msg_${shortId()}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel || aggregated.model || 'unknown',
    content,
    stop_reason: stopReason(sawTool, choice?.finish_reason),
    stop_sequence: null,
    usage: outUsage,
  };
}

/**
 * Translates upstream OpenAI SSE payloads into Anthropic Messages SSE events.
 * Text/thinking stream immediately; tool_use blocks are emitted in index order at stream end.
 */
export async function translateOpenAIToAnthropicStream(
  iterable,
  send,
  { requestedModel, estimatedInputTokens = 0 } = {},
) {
  let started = false;
  let nextIndex = 0;
  let openBlock = null; // { kind, index }
  let finishReason = null;
  let usage = null;
  const tools = new Map();

  const closeOpen = async () => {
    if (!openBlock) return;
    const { index } = openBlock;
    openBlock = null;
    await send('content_block_stop', { type: 'content_block_stop', index });
  };

  const open = async (kind, contentBlock) => {
    if (openBlock?.kind === kind) return openBlock.index;
    await closeOpen();
    const index = nextIndex++;
    openBlock = { kind, index };
    await send('content_block_start', { type: 'content_block_start', index, content_block: contentBlock });
    return index;
  };

  const start = async (chunk) => {
    if (started) return;
    started = true;
    const rawId = chunk?.id ? String(chunk.id) : '';
    const id = rawId ? (rawId.startsWith('msg_') ? rawId : `msg_${rawId}`) : `msg_${shortId()}`;
    const split = splitUsage(chunk?.usage);
    const messageUsage = {
      // Upstream usually reports usage only in the final chunk; seed message_start with an estimate.
      input_tokens: Number.isFinite(chunk?.usage?.prompt_tokens) ? split.input : estimatedInputTokens,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: split.cached,
    };
    await send('message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: requestedModel || chunk?.model || 'unknown',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: messageUsage,
      },
    });
  };

  for await (const data of iterable) {
    if (data === '[DONE]') break;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk?.error) {
      throw new ProxyError(chunk.error.message || 'Upstream stream error.', 502, chunk.error.code || chunk.error.type);
    }
    await start(chunk);
    if (chunk.usage) usage = chunk.usage;

    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || {};

    let reasoning = '';
    if (typeof delta.reasoning_content === 'string') reasoning = delta.reasoning_content;
    else if (typeof delta.reasoning === 'string') reasoning = delta.reasoning;
    if (reasoning) {
      const index = await open('thinking', { type: 'thinking', thinking: '', signature: '' });
      await send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: reasoning },
      });
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      const index = await open('text', { type: 'text', text: '' });
      await send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: delta.content },
      });
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      for (const [position, tc] of delta.tool_calls.entries()) {
        const idx = typeof tc?.index === 'number' ? tc.index : position;
        let slot = tools.get(idx);
        if (!slot) {
          slot = { id: '', name: '', arguments: '' };
          tools.set(idx, slot);
        }
        if (typeof tc?.id === 'string' && tc.id && !slot.id) slot.id = tc.id;
        const fn = tc?.function;
        if (typeof fn?.name === 'string' && fn.name && !slot.name) slot.name = fn.name;
        if (typeof fn?.arguments === 'string') slot.arguments += fn.arguments;
        else if (fn?.arguments && typeof fn.arguments === 'object') {
          slot.arguments += JSON.stringify(fn.arguments);
        }
      }
    }

    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  if (!started) {
    await start({});
  }
  await closeOpen();

  const sortedTools = [...tools.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, slot] of sortedTools) {
    const index = nextIndex++;
    await send('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: {
        type: 'tool_use',
        id: slot.id || `toolu_${shortId()}`,
        name: slot.name,
        input: {},
      },
    });
    await send('content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json: slot.arguments.trim() || '{}' },
    });
    await send('content_block_stop', { type: 'content_block_stop', index });
  }

  const sawTool = sortedTools.length > 0 || finishReason === 'tool_calls';
  const split = splitUsage(usage);
  const deltaUsage = {
    input_tokens: Number.isFinite(usage?.prompt_tokens) ? split.input : estimatedInputTokens,
    output_tokens: Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : 0,
  };
  if (split.cached) deltaUsage.cache_read_input_tokens = split.cached;
  await send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason(sawTool, finishReason), stop_sequence: null },
    usage: deltaUsage,
  });
  await send('message_stop', { type: 'message_stop' });
}

const IMAGE_TOKEN_ESTIMATE = 1024;
const DOCUMENT_TOKEN_ESTIMATE = 1024;

/**
 * Rough token count for Claude Code's /v1/messages/count_tokens endpoint. Counts text by
 * characters and images/documents by a fixed estimate, so base64 payloads are not counted
 * as text (a 1 MB screenshot is not ~250k tokens).
 */
export function estimateInputTokens(body) {
  let chars = 0;
  let extra = 0;

  const visitContent = (content) => {
    if (typeof content === 'string') {
      chars += content.length;
    } else if (Array.isArray(content)) {
      for (const block of content) visitBlock(block);
    }
  };

  const visitBlock = (block) => {
    if (typeof block === 'string') {
      chars += block.length;
      return;
    }
    if (!block || typeof block !== 'object') return;
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') chars += block.text.length;
        return;
      case 'thinking':
        if (typeof block.thinking === 'string') chars += block.thinking.length;
        return;
      case 'image':
      case 'image_url':
        extra += IMAGE_TOKEN_ESTIMATE;
        return;
      case 'document':
        extra += DOCUMENT_TOKEN_ESTIMATE;
        return;
      case 'tool_use':
        if (typeof block.name === 'string') chars += block.name.length;
        if (block.input !== undefined) chars += JSON.stringify(block.input).length;
        return;
      default:
        visitContent(block.content);
        return;
    }
  };

  const system = body?.system;
  if (typeof system === 'string') chars += system.length;
  else visitContent(system);
  for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
    visitContent(msg?.content);
  }
  for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
    if (tool) chars += JSON.stringify(tool).length;
  }
  return Math.max(1, Math.ceil(chars / 4) + extra);
}
