import { randomUUID } from 'node:crypto';
import { ProxyError, isAbortError, proxyErrorFromUpstreamError } from './errors.js';
import { streamErrorFromLine } from './sse.js';

const DEFAULT_MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_RATE_RETRIES = 2;
// Sybil's own client does not retry these 429 variants.
const NON_RETRYABLE_CODES = new Set([
  'free_tier_rate_limit',
  'plan_rate_limit',
  'plan_weekly_limit',
  'plan_concurrency',
  'allowance_exhausted',
  'insufficient_balance',
  'billing_hold',
]);

function retryAfterMs(headerValue) {
  const seconds = Number(headerValue);
  if (!Number.isFinite(seconds) || seconds <= 0) return 2000;
  return 1000 * Math.min(Math.max(seconds, 1), 10);
}

function parseTokenExpiry(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseResetAt(error, retryAfterHeader, nowMs) {
  const maxAhead = nowMs + 31622400000; // 366 days, matches Sybil's client bound
  const valid = (ms) => (Number.isFinite(ms) && ms > nowMs && ms <= maxAhead ? ms : undefined);
  const raw = error?.metadata?.resets_at;
  if (raw !== undefined && raw !== null) {
    let ms;
    if (typeof raw === 'number') ms = raw > 1e12 ? raw : raw * 1000;
    else if (typeof raw === 'string' && raw.trim()) {
      const trimmed = raw.trim();
      ms = /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed);
    }
    const parsed = valid(ms);
    if (parsed) return parsed;
  }
  const retryAfter = typeof retryAfterHeader === 'string' ? retryAfterHeader.trim() : '';
  if (retryAfter) {
    const ms = /^\d+(\.\d+)?$/.test(retryAfter)
      ? nowMs + 1000 * Number(retryAfter)
      : Date.parse(retryAfter);
    return valid(ms);
  }
  return undefined;
}

async function readErrorResponse(res, nowMs) {
  let json = null;
  let text = '';
  try {
    text = await res.text();
    if (text) json = JSON.parse(text);
  } catch {
    // non-JSON error body
  }
  const error = json?.error && typeof json.error === 'object' ? json.error : json;
  const message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof json?.message === 'string' && json.message) ||
    (text.trim() ? text.trim().slice(0, 500) : `Sybil request failed (${res.status}).`);
  const code =
    (typeof error?.metadata?.reason === 'string' && error.metadata.reason) ||
    (typeof error?.code === 'string' && error.code) ||
    (typeof error?.type === 'string' && error.type) ||
    undefined;
  const retryAfter = res.headers.get('retry-after');
  const resetAt = parseResetAt(error, retryAfter, nowMs);
  return { message, code, retryAfter, resetAt };
}

export class SybilClient {
  #grant = null; // { grant, at }
  #inflight = null;

  constructor({
    baseUrl,
    getCookie,
    userAgent,
    fetchImpl = fetch,
    now = () => Date.now(),
    sleepImpl = sleep,
    staticToken = '',
    staticEndpoint = 'https://api.hub.sybil.com/hub/chat/completions',
  }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.getCookie = getCookie;
    this.userAgent = userAgent;
    this.fetch = fetchImpl;
    this.now = now;
    this.sleep = sleepImpl;
    this.staticToken = staticToken;
    this.staticEndpoint = staticEndpoint;
    this.staticExpiresAt = parseTokenExpiry(staticToken);
  }

  /** A manually supplied hub token (SYBIL_TOKEN), used while it has not expired. */
  getStaticGrant() {
    if (!this.staticToken) return null;
    if (this.staticExpiresAt !== null && this.now() >= this.staticExpiresAt) return null;
    return {
      endpoint: this.staticEndpoint,
      token: this.staticToken,
      expiresIn: 30,
      maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
    };
  }

  async #selectGrant() {
    const staticGrant = this.getStaticGrant();
    if (staticGrant) return staticGrant;
    if (this.staticToken) {
      const cookie = await this.getCookie();
      if (!cookie) {
        throw new ProxyError(
          'SYBIL_TOKEN is expired and no Sybil cookie is configured. Set SYBIL_COOKIE or write .sybil-cookie to mint tokens automatically.',
          401,
          'signed_out',
        );
      }
    }
    return this.getGrant();
  }

  async #fetchGrant() {
    const cookie = await this.getCookie();
    if (!cookie) {
      throw new ProxyError(
        'Sybil cookie is not configured. Set SYBIL_COOKIE or write the cookie header to .sybil-cookie.',
        500,
        'sybil_cookie_missing',
      );
    }
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}/api/inference/session`, {
        method: 'POST',
        headers: {
          accept: '*/*',
          cookie,
          origin: 'https://sybil.com',
          referer: 'https://sybil.com/chat',
          'user-agent': this.userAgent,
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      throw new ProxyError(`Could not reach sybil.com: ${err?.message || err}`, 502, 'session_unreachable');
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      // handled below
    }
    if (res.status === 401) {
      throw new ProxyError(
        'Sybil session expired or cookie is invalid. Update SYBIL_COOKIE / .sybil-cookie with a fresh cookie from sybil.com.',
        401,
        'signed_out',
      );
    }
    if (!res.ok || !json?.token || !json?.endpoint) {
      const message =
        (typeof json?.error?.message === 'string' && json.error.message) ||
        `Sybil session request failed (${res.status}).`;
      throw new ProxyError(message, res.ok ? 502 : res.status, 'session_failed');
    }
    const expiresIn = Number(json.expiresIn) || 30;
    return {
      endpoint: String(json.endpoint),
      token: String(json.token),
      expiresIn,
      maxRequestBytes: Number(json.maxRequestBytes) || DEFAULT_MAX_REQUEST_BYTES,
    };
  }

  async getGrant(force = false) {
    if (force) this.#grant = null;
    if (!force && this.#grant) {
      const ttl = Math.min(20000, this.#grant.grant.expiresIn * 1000 - 5000);
      if (this.now() - this.#grant.at < ttl) return this.#grant.grant;
    }
    if (!this.#inflight) {
      this.#inflight = this.#fetchGrant()
        .then((grant) => {
          this.#grant = { grant, at: this.now() };
          return grant;
        })
        .finally(() => {
          this.#inflight = null;
        });
    }
    return this.#inflight;
  }

  /**
   * Reads the first upstream chunk before resolving so an empty stream or an immediate
   * in-stream error can still fail over in the account pool instead of becoming an empty 200.
   */
  async #peekStream(res, signal) {
    const reader = res.body.getReader();
    let first;
    try {
      first = await reader.read();
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      if (isAbortError(err, signal)) throw err;
      throw new ProxyError(
        `Sybil stream failed before first chunk: ${err?.message || err}`,
        502,
        'upstream_stream_error',
      );
    }
    if (first.done) {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      throw new ProxyError('Sybil returned an empty response stream.', 502, 'empty_stream');
    }
    const text = new TextDecoder().decode(first.value);
    for (const line of text.split('\n')) {
      const error = streamErrorFromLine(line);
      if (error) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw proxyErrorFromUpstreamError(error);
      }
    }
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(first.value);
      },
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } catch {
          // ignore
        }
      },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  /**
   * Sends an OpenAI-chat request to Sybil's hub and resolves with a successful fetch Response
   * whose body is an SSE stream. Retries auth once and retryable rate limits up to
   * `maxRateRetries` times (default 2); pooled accounts pass 0 for non-final candidates so the
   * pool can fail over immediately.
   */
  async streamChat(body, { sessionId, signal, maxRateRetries = MAX_RATE_RETRIES } = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const byteLength = Buffer.byteLength(payload);
    const retryLimit = Math.max(0, Math.floor(Number(maxRateRetries) || 0));
    let authRetried = false;
    let rateRetries = 0;

    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const grant = await this.#selectGrant();
      if (grant.maxRequestBytes && byteLength > grant.maxRequestBytes) {
        throw new ProxyError(
          `Request is too large: ${(byteLength / 1048576).toFixed(1)} MiB exceeds Sybil's ${Math.round(grant.maxRequestBytes / 1048576)} MiB limit.`,
          413,
          'request_too_large',
        );
      }
      const headers = {
        accept: 'text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${grant.token}`,
      };
      if (sessionId) headers['x-session-id'] = sessionId;

      let res;
      try {
        res = await this.fetch(grant.endpoint, { method: 'POST', headers, body: payload, signal });
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        throw new ProxyError(`Could not reach Sybil hub: ${err?.message || err}`, 502, 'upstream_unreachable');
      }

      if (res.ok) {
        if (!res.body) throw new ProxyError('Sybil returned an empty response stream.', 502, 'empty_stream');
        return this.#peekStream(res, signal);
      }

      const info = await readErrorResponse(res, this.now());
      if (res.status === 401 && !authRetried) {
        authRetried = true;
        if (this.getStaticGrant()) {
          // The static token was rejected; only cookie-minted grants can continue.
          const cookie = await this.getCookie();
          if (!cookie) throw new ProxyError(info.message, res.status, info.code || 'invalid_api_key');
          this.staticToken = '';
          this.staticExpiresAt = null;
        }
        try {
          await this.getGrant(true);
        } catch (err) {
          if (err instanceof ProxyError && err.code === 'sybil_cookie_missing') {
            throw new ProxyError(info.message, res.status, info.code || 'invalid_api_key');
          }
          throw err;
        }
        continue;
      }
      if (
        (res.status === 429 || res.status === 503) &&
        !(info.code && NON_RETRYABLE_CODES.has(info.code)) &&
        rateRetries < retryLimit
      ) {
        rateRetries += 1;
        await this.sleep(retryAfterMs(info.retryAfter), signal);
        continue;
      }
      throw new ProxyError(info.message, res.status, info.code, {
        retryAfter: info.retryAfter || undefined,
        resetAt: info.resetAt,
      });
    }
  }
}

export function newSessionId(configSessionId) {
  return configSessionId || randomUUID();
}
