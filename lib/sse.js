/**
 * Minimal SSE parser for upstream fetch() bodies.
 * Yields the joined `data:` payload of each event; ignores comments and other fields.
 */
export async function* parseSSE(stream, signal) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return null;
    const payload = dataLines.join('\n');
    dataLines = [];
    return payload;
  };

  const handleLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return flushEvent();
    if (line.startsWith(':')) return null;
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    return null;
  };

  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      let nl;
      while ((nl = buffer.indexOf('\n', start)) >= 0) {
        const event = handleLine(buffer.slice(start, nl));
        start = nl + 1;
        if (event !== null) yield event;
      }
      if (start > 0) buffer = buffer.slice(start);
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const event = handleLine(buffer);
      if (event !== null) yield event;
      buffer = '';
    }
    const tail = flushEvent();
    if (tail !== null) yield tail;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Returns the upstream `error` object when a single SSE line is a complete `data:` event
 * carrying an OpenAI-style error payload; otherwise null.
 */
export function streamErrorFromLine(rawLine) {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).replace(/^ /, '');
  if (!payload.includes('"error"')) return null;
  try {
    const parsed = JSON.parse(payload);
    const error = parsed?.error;
    if (error && typeof error === 'object') return error;
  } catch {
    // partial or non-JSON payload
  }
  return null;
}

function writeFrame(res, chunk) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  if (res.write(chunk)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve(!res.destroyed && !res.writableEnded);
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

/** Writes an Anthropic-style SSE event, honoring backpressure. Resolves false when the socket is gone. */
export function writeSSEEvent(res, event, data) {
  return writeFrame(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Writes an OpenAI-style `data:` frame (objects JSON-encoded, strings raw, e.g. `[DONE]`). */
export function writeSSEData(res, data) {
  return writeFrame(res, `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}
