export class ProxyError extends Error {
  constructor(message, status = 502, code, extra = {}) {
    super(message);
    this.name = 'ProxyError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

export function isAbortError(err, signal) {
  return Boolean(signal?.aborted) || err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}
