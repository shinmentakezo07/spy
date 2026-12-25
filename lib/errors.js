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

const RATE_LIMIT_CODES = new Set([
  'free_tier_rate_limit',
  'plan_rate_limit',
  'plan_weekly_limit',
  'plan_concurrency',
  'allowance_exhausted',
  'insufficient_balance',
  'billing_hold',
  'rate_limit_exceeded',
  'rate_limit',
  'too_many_requests',
]);

/** Maps an upstream in-stream `error` object to a ProxyError (429 for rate limits, 502 otherwise). */
export function proxyErrorFromUpstreamError(error) {
  const code =
    typeof error?.code === 'string' && error.code
      ? error.code
      : typeof error?.type === 'string' && error.type
        ? error.type
        : undefined;
  const message =
    typeof error?.message === 'string' && error.message ? error.message : 'Upstream stream error.';
  const status = code && (RATE_LIMIT_CODES.has(code) || /rate.?limit/i.test(code)) ? 429 : 502;
  return new ProxyError(message, status, code);
}
