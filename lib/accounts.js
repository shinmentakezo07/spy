import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { normalizeCookie } from './config.js';
import { ProxyError, isAbortError, proxyErrorFromUpstreamError } from './errors.js';
import { streamErrorFromLine } from './sse.js';

const LONG_COOLDOWN_CODES = new Set([
  'allowance_exhausted',
  'plan_weekly_limit',
  'insufficient_balance',
  'billing_hold',
]);
const MAX_COOLDOWN_MS = 8 * 24 * 60 * 60 * 1000;

export function newAccountId(seed = '') {
  if (seed) return `acc_${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;
  return `acc_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

/** Accepts a full Cookie header, `name=value`, or a bare __Host-sybilx-session value. */
export function normalizeAccountCookie(raw) {
  let value = normalizeCookie(raw);
  if (!value) return '';
  if (!value.includes('=')) value = `__Host-sybilx-session=${value}`;
  return value;
}

export function maskCookie(cookie) {
  if (!cookie) return '';
  const pairs = cookie
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  const session = pairs.find((part) => part.startsWith('__Host-sybilx-session='));
  const raw = session ? session.slice('__Host-sybilx-session='.length) : pairs[0] || '';
  if (raw.length <= 12) return '***';
  const prefix = session ? '__Host-sybilx-session=' : '';
  return `${prefix}${raw.slice(0, 6)}…${raw.slice(-4)}`;
}

function shouldFailover(err) {
  if (!(err instanceof ProxyError)) return false;
  if (err.status === 401 || err.status === 402 || err.status === 403 || err.status === 429) return true;
  return err.status >= 500 && err.status <= 599;
}

export class AccountPool {
  constructor({
    filePath,
    legacyClient = null,
    legacyCookieProvider = async () => '',
    createClient,
    validateCookie = null,
    now = () => Date.now(),
    log = null,
  }) {
    this.filePath = filePath;
    this.legacyClient = legacyClient;
    this.legacyCookieProvider = legacyCookieProvider;
    this.createClient = createClient;
    this.validateCookie = validateCookie;
    this.now = now;
    this.log = log;

    this.accounts = [];
    this.clients = new Map(); // id -> { cookie, client }
    this.status = new Map(); // id -> { status, cooldownUntil, lastError, lastUsedAt }
    this.requestsPerAccount = 9;
    this.activeAccountId = null;
    this.servedByActive = 0;
    this.recentRequests = [];
    this.maxRecentRequests = 50;
    this.fileStamp = null;
    this.initPromise = null;
    this.writeChain = Promise.resolve();
    this.opsChain = Promise.resolve();
    this.pendingMutations = 0;
  }

  /** Serializes read-modify-write mutations so concurrent API calls cannot lose accounts. */
  #serialize(task) {
    this.pendingMutations += 1;
    const run = async () => {
      try {
        return await task();
      } finally {
        this.pendingMutations -= 1;
      }
    };
    const result = this.opsChain.then(run, run);
    this.opsChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  ensureReady() {
    if (!this.initPromise) this.initPromise = this.#init();
    return this.initPromise;
  }

  async #init() {
    await this.loadFromDisk({ allowMissing: true });
    if (this.accounts.length === 0) {
      const legacyCookie = normalizeAccountCookie(await this.legacyCookieProvider());
      if (legacyCookie) {
        this.accounts.push({
          id: newAccountId(),
          label: 'default',
          cookie: legacyCookie,
          enabled: true,
          addedAt: new Date(this.now()).toISOString(),
        });
        await this.save();
      }
    }
    await this.recordStamp();
  }

  async recordStamp() {
    try {
      const st = await fsp.stat(this.filePath);
      this.fileStamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      this.fileStamp = null;
    }
  }

  async loadFromDisk({ allowMissing = false } = {}) {
    let text;
    try {
      text = await fsp.readFile(this.filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT' && allowMissing) {
        this.accounts = [];
        this.reconcileRuntime();
        return;
      }
      throw new ProxyError(`Could not read ${this.filePath}: ${err?.message || err}`, 500, 'accounts_file_error');
    }
    if (!text.trim()) {
      this.accounts = [];
      this.reconcileRuntime();
      return;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new ProxyError(`${this.filePath} is not valid JSON: ${err?.message || err}`, 500, 'accounts_file_invalid');
    }
    if (data && !Array.isArray(data)) {
      const rawQuota = data.settings?.requestsPerAccount;
      if (rawQuota !== undefined && rawQuota !== null) {
        const quota = Number(rawQuota);
        if (Number.isInteger(quota) && quota >= 1 && quota <= 100000) this.requestsPerAccount = quota;
      }
    }
    const rawAccounts = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : [];
    const seen = new Set();
    const accounts = [];
    for (const raw of rawAccounts) {
      if (!raw || typeof raw.cookie !== 'string') continue;
      const cookie = normalizeAccountCookie(raw.cookie);
      if (!cookie) continue;
      let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newAccountId(cookie);
      if (seen.has(id)) id = newAccountId();
      seen.add(id);
      accounts.push({
        id,
        label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id,
        cookie,
        enabled: raw.enabled !== false,
        addedAt: typeof raw.addedAt === 'string' ? raw.addedAt : new Date(this.now()).toISOString(),
      });
    }
    this.accounts = accounts;
    this.reconcileRuntime();
  }

  reconcileRuntime() {
    const ids = new Set(this.accounts.map((acc) => acc.id));
    if (this.activeAccountId && !ids.has(this.activeAccountId)) {
      this.activeAccountId = null;
      this.servedByActive = 0;
    }
    for (const id of [...this.clients.keys()]) {
      if (!ids.has(id)) this.clients.delete(id);
    }
    for (const id of [...this.status.keys()]) {
      if (!ids.has(id)) this.status.delete(id);
    }
    for (const acc of this.accounts) {
      const entry = this.clients.get(acc.id);
      if (entry && entry.cookie !== acc.cookie) this.clients.delete(acc.id);
    }
  }

  async maybeReload() {
    // Do not reload underneath an in-flight mutation; the mutation re-reads and saves the file itself.
    if (this.pendingMutations > 0) return;
    let stamp = null;
    try {
      const st = await fsp.stat(this.filePath);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      stamp = null;
    }
    if (stamp === this.fileStamp) return;
    if (this.pendingMutations > 0) return;
    try {
      await this.loadFromDisk({ allowMissing: true });
      this.fileStamp = stamp;
    } catch (err) {
      this.log?.warn?.({ err }, 'Failed to reload accounts file; keeping current accounts');
    }
  }

  save() {
    const payload =
      JSON.stringify(
        {
          version: 1,
          settings: { requestsPerAccount: this.requestsPerAccount },
          accounts: this.accounts.map((acc) => ({
            id: acc.id,
            label: acc.label,
            cookie: acc.cookie,
            enabled: acc.enabled !== false,
            addedAt: acc.addedAt,
          })),
        },
        null,
        2,
      ) + '\n';
    const run = async () => {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await fsp.writeFile(tmp, payload, { mode: 0o600 });
      await fsp.rename(tmp, this.filePath);
      try {
        await fsp.chmod(this.filePath, 0o600);
      } catch {
        // best effort on filesystems without chmod
      }
      await this.recordStamp();
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  #status(acc) {
    let st = this.status.get(acc.id);
    if (!st) {
      st = { status: 'ready', cooldownUntil: null, lastError: null, lastUsedAt: null, requests: 0, errors: 0 };
      this.status.set(acc.id, st);
    }
    return st;
  }

  usable(acc) {
    if (acc.enabled === false) return false;
    const st = this.#status(acc);
    if (st.status === 'invalid') return false;
    if (st.status === 'cooldown') {
      if (st.cooldownUntil && st.cooldownUntil > this.now()) return false;
      st.status = 'ready';
      st.cooldownUntil = null;
      st.lastError = null;
    }
    return true;
  }

  sanitize(acc) {
    const st = this.status.get(acc.id);
    let status = acc.enabled === false ? 'disabled' : st?.status || 'ready';
    if (status === 'cooldown' && (!st?.cooldownUntil || st.cooldownUntil <= this.now())) status = 'ready';
    return {
      id: acc.id,
      label: acc.label,
      enabled: acc.enabled !== false,
      status,
      cookiePreview: maskCookie(acc.cookie),
      addedAt: acc.addedAt,
      lastUsedAt: st?.lastUsedAt ? new Date(st.lastUsedAt).toISOString() : null,
      cooldownUntil: status === 'cooldown' && st?.cooldownUntil ? new Date(st.cooldownUntil).toISOString() : null,
      lastError: st?.lastError || null,
      requests: st?.requests || 0,
      errors: st?.errors || 0,
    };
  }

  getRotationState() {
    const active = this.activeAccountId
      ? this.accounts.find((acc) => acc.id === this.activeAccountId) || null
      : null;
    const activeUsable = active ? this.usable(active) : false;
    return {
      requestsPerAccount: this.requestsPerAccount,
      activeAccountId: active && activeUsable ? active.id : null,
      activeLabel: active && activeUsable ? active.label : null,
      servedByActive: active && activeUsable ? this.servedByActive : 0,
    };
  }

  async updateSettings(patch = {}) {
    await this.ensureReady();
    return this.#serialize(async () => {
      await this.loadFromDisk({ allowMissing: true });
      if (patch.requestsPerAccount !== undefined) {
        const quota = Number(patch.requestsPerAccount);
        if (!Number.isInteger(quota) || quota < 1 || quota > 100000) {
          throw new ProxyError(
            '`requestsPerAccount` must be an integer between 1 and 100000.',
            400,
            'invalid_request',
          );
        }
        this.requestsPerAccount = quota;
        await this.save();
      }
      this.reconcileRuntime();
      return this.getRotationState();
    });
  }

  async listAccounts() {
    await this.ensureReady();
    await this.maybeReload();
    return this.accounts.map((acc) => this.sanitize(acc));
  }

  async #probe(cookie) {
    if (!this.validateCookie) return;
    try {
      await this.validateCookie(cookie);
    } catch (err) {
      if (err instanceof ProxyError) {
        if (err.status === 401 || err.code === 'signed_out') {
          throw new ProxyError('Cookie is invalid or expired.', 400, 'invalid_cookie');
        }
        throw err;
      }
      throw new ProxyError(`Could not validate cookie: ${err?.message || err}`, 502, 'cookie_validation_failed');
    }
  }

  async addAccount({ label, cookie, validate = true }) {
    await this.ensureReady();
    const normalized = normalizeAccountCookie(cookie);
    if (!normalized) throw new ProxyError('Cookie is required.', 400, 'invalid_request');
    return this.#serialize(async () => {
      await this.loadFromDisk({ allowMissing: true });
      if (validate !== false) await this.#probe(normalized);

      const existing = this.accounts.find((acc) => acc.cookie === normalized);
      if (existing) {
        existing.enabled = true;
        if (typeof label === 'string' && label.trim()) existing.label = label.trim();
        this.status.delete(existing.id);
        await this.save();
        this.reconcileRuntime();
        return this.sanitize(existing);
      }

      const acc = {
        id: newAccountId(),
        label: (typeof label === 'string' && label.trim()) || `account-${this.accounts.length + 1}`,
        cookie: normalized,
        enabled: true,
        addedAt: new Date(this.now()).toISOString(),
      };
      this.accounts.push(acc);
      this.status.delete(acc.id);
      await this.save();
      this.reconcileRuntime();
      return this.sanitize(acc);
    });
  }

  async updateAccount(id, patch = {}) {
    await this.ensureReady();
    return this.#serialize(async () => {
      await this.loadFromDisk({ allowMissing: true });
      const acc = this.accounts.find((item) => item.id === id);
      if (!acc) throw new ProxyError('Account not found.', 404, 'account_not_found');
      let changed = false;

      if (typeof patch.label === 'string' && patch.label.trim()) {
        acc.label = patch.label.trim();
        changed = true;
      }
      if (patch.enabled === true || patch.enabled === false) {
        acc.enabled = patch.enabled;
        changed = true;
        const st = this.status.get(acc.id);
        if (patch.enabled && st && (st.status === 'invalid' || st.status === 'cooldown')) {
          this.status.delete(acc.id);
        }
      }
      if (typeof patch.cookie === 'string' && patch.cookie.trim()) {
        const normalized = normalizeAccountCookie(patch.cookie);
        if (patch.validate !== false) await this.#probe(normalized);
        acc.cookie = normalized;
        acc.enabled = true;
        this.clients.delete(acc.id);
        this.status.delete(acc.id);
        changed = true;
      }
      if (changed) await this.save();
      this.reconcileRuntime();
      return this.sanitize(acc);
    });
  }

  async removeAccount(id) {
    await this.ensureReady();
    return this.#serialize(async () => {
      await this.loadFromDisk({ allowMissing: true });
      const before = this.accounts.length;
      this.accounts = this.accounts.filter((acc) => acc.id !== id);
      if (this.accounts.length === before) throw new ProxyError('Account not found.', 404, 'account_not_found');
      this.clients.delete(id);
      this.status.delete(id);
      await this.save();
      this.reconcileRuntime();
      return { ok: true, id };
    });
  }

  async validateAccount(id) {
    await this.ensureReady();
    await this.maybeReload();
    const acc = this.accounts.find((item) => item.id === id);
    if (!acc) throw new ProxyError('Account not found.', 404, 'account_not_found');
    const prev = this.status.get(acc.id) || {};
    try {
      await this.#probe(acc.cookie);
      this.status.set(acc.id, { ...prev, status: 'ready', cooldownUntil: null, lastError: null });
    } catch (err) {
      if (err instanceof ProxyError && (err.code === 'invalid_cookie' || err.status === 401)) {
        this.status.set(acc.id, { ...prev, status: 'invalid', cooldownUntil: null, lastError: err.message });
        return this.sanitize(acc);
      }
      throw err;
    }
    return this.sanitize(acc);
  }

  clientFor(acc) {
    let entry = this.clients.get(acc.id);
    if (entry && entry.cookie !== acc.cookie) {
      entry = null;
      this.clients.delete(acc.id);
    }
    if (!entry) {
      const client = this.createClient({ getCookie: async () => acc.cookie });
      entry = { cookie: acc.cookie, client };
      this.clients.set(acc.id, entry);
    }
    return entry.client;
  }

  #noUsableError() {
    const now = this.now();
    const enabled = this.accounts.filter((acc) => acc.enabled !== false);
    const cooldowns = enabled
      .map((acc) => this.status.get(acc.id))
      .filter((st) => st?.status === 'cooldown' && st.cooldownUntil > now);
    if (cooldowns.length > 0) {
      const earliest = Math.min(...cooldowns.map((st) => st.cooldownUntil));
      const seconds = Math.max(1, Math.ceil((earliest - now) / 1000));
      return new ProxyError(
        `All Sybil accounts are rate-limited. Retry in ~${seconds}s.`,
        429,
        'all_accounts_rate_limited',
        { retryAfter: String(seconds) },
      );
    }
    return new ProxyError(
      'No enabled, valid Sybil accounts. Add or re-enable one at /accounts or in acc.json.',
      503,
      'no_usable_accounts',
    );
  }

  #cooldownUntil(err) {
    const now = this.now();
    if (Number.isFinite(err.resetAt) && err.resetAt > now && err.resetAt - now <= MAX_COOLDOWN_MS) {
      return err.resetAt;
    }
    const retryAfter = Number(err.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 600) {
      return now + retryAfter * 1000;
    }
    return now + (LONG_COOLDOWN_CODES.has(err.code) ? 10 * 60 * 1000 : 30 * 1000);
  }

  markSuccess(acc) {
    const st = this.#status(acc);
    st.status = 'ready';
    st.cooldownUntil = null;
    st.lastError = null;
    st.lastUsedAt = this.now();
  }

  recordRequest(acc, entry) {
    const st = this.#status(acc);
    if (entry.ok) st.requests += 1;
    else st.errors += 1;
    this.recentRequests.unshift({
      time: new Date(this.now()).toISOString(),
      accountId: acc.id,
      accountLabel: acc.label,
      ok: entry.ok,
      status: entry.status,
      code: entry.code || null,
      error: entry.error || null,
      durationMs: entry.durationMs,
    });
    if (this.recentRequests.length > this.maxRecentRequests) {
      this.recentRequests.length = this.maxRecentRequests;
    }
  }

  getRecentRequests() {
    return [...this.recentRequests];
  }

  markFailure(acc, err) {
    const st = this.#status(acc);
    st.lastError = err.message;
    if (err.status === 401 || err.code === 'signed_out') {
      st.status = 'invalid';
      st.cooldownUntil = null;
      return;
    }
    if (err.status === 402 || err.status === 403 || err.status === 429) {
      st.status = 'cooldown';
      st.cooldownUntil = this.#cooldownUntil(err);
    }
  }

  /**
   * Sticky rotation: the active account serves up to requestsPerAccount requests,
   * then the next usable account (in acc.json order, wrapping) becomes active.
   * Returns [primary, ...failover candidates].
   */
  #selectCandidates() {
    const usable = this.accounts.filter((acc) => this.usable(acc));
    if (usable.length === 0) return [];
    const usableById = new Map(usable.map((acc) => [acc.id, acc]));
    const n = this.accounts.length;
    const activeIndex = this.activeAccountId
      ? this.accounts.findIndex((acc) => acc.id === this.activeAccountId)
      : -1;
    let primary = null;

    if (
      activeIndex >= 0 &&
      usableById.has(this.activeAccountId) &&
      this.servedByActive < this.requestsPerAccount
    ) {
      primary = usableById.get(this.activeAccountId);
      this.servedByActive += 1;
    } else {
      const start = activeIndex >= 0 ? (activeIndex + 1) % n : 0;
      let nextIndex = -1;
      for (let i = 0; i < n; i++) {
        const idx = (start + i) % n;
        const acc = this.accounts[idx];
        if (usableById.has(acc.id) && acc.id !== this.activeAccountId) {
          nextIndex = idx;
          break;
        }
      }
      if (nextIndex === -1) {
        primary =
          activeIndex >= 0 && usableById.has(this.activeAccountId)
            ? usableById.get(this.activeAccountId)
            : usable[0];
      } else {
        primary = this.accounts[nextIndex];
      }
      this.activeAccountId = primary.id;
      this.servedByActive = 1;
    }

    const primaryIndex = this.accounts.findIndex((acc) => acc.id === primary.id);
    const ordered = [primary];
    for (let i = 1; i < n; i++) {
      const acc = this.accounts[(primaryIndex + i) % n];
      if (acc.id !== primary.id && usableById.has(acc.id)) ordered.push(acc);
    }
    return ordered;
  }

  async streamChat(body, options = {}) {
    await this.ensureReady();
    await this.maybeReload();
    const { signal } = options;

    if (this.accounts.length === 0) {
      const legacyUsable =
        this.legacyClient && (this.legacyClient.staticToken || this.legacyClient.getStaticGrant());
      if (legacyUsable) return this.legacyClient.streamChat(body, options);
      const legacyCookie = normalizeAccountCookie(await this.legacyCookieProvider());
      if (legacyCookie) {
        // File changed after init or was removed; seed and continue with the pool.
        this.accounts.push({
          id: newAccountId(),
          label: 'default',
          cookie: legacyCookie,
          enabled: true,
          addedAt: new Date(this.now()).toISOString(),
        });
        await this.save();
      } else {
        throw new ProxyError(
          'No Sybil accounts configured. Add one at /accounts or in acc.json (or set SYBIL_COOKIE).',
          503,
          'no_accounts_configured',
        );
      }
    }

    const candidates = this.#selectCandidates();
    if (candidates.length === 0) throw this.#noUsableError();

    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const acc = candidates[i];
      const isLast = i === candidates.length - 1;
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const startedAt = this.now();
      try {
        // Non-final candidates fail over immediately instead of sleeping on in-client 429 retries.
        const res = await this.clientFor(acc).streamChat(
          body,
          isLast ? options : { ...options, maxRateRetries: 0 },
        );
        if (acc.id !== this.activeAccountId) {
          // Failover landed on another account; make it the active one.
          this.activeAccountId = acc.id;
          this.servedByActive = 1;
        }
        this.markSuccess(acc);
        this.recordRequest(acc, {
          ok: true,
          status: res?.status || 200,
          durationMs: this.now() - startedAt,
        });
        return this.#monitorStream(res, acc, signal, startedAt);
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        this.recordRequest(acc, {
          ok: false,
          status: err.status || err.statusCode || 500,
          code: err.code,
          error: err.message,
          durationMs: this.now() - startedAt,
        });
        if (!shouldFailover(err)) throw err;
        this.markFailure(acc, err);
        this.log?.warn?.(
          { account: acc.id, label: acc.label, status: err.status, code: err.code, msg: err.message },
          'Account attempt failed; trying next account',
        );
        lastErr = err;
      }
    }
    throw lastErr || new ProxyError('All Sybil accounts failed.', 502, 'all_accounts_failed');
  }

  /**
   * Passes the upstream body through while watching SSE lines for in-stream error payloads or
   * mid-stream failures, recording them against the account that served the request.
   */
  #monitorStream(res, acc, signal, startedAt) {
    if (!res?.body) return res;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let reported = false;
    const report = (info) => {
      if (reported) return;
      reported = true;
      const err = proxyErrorFromUpstreamError(info);
      this.markFailure(acc, err);
      this.recordRequest(acc, {
        ok: false,
        status: err.status,
        code: err.code,
        error: err.message,
        durationMs: this.now() - startedAt,
      });
      this.log?.warn?.(
        { account: acc.id, label: acc.label, status: err.status, code: err.code, msg: err.message },
        'Upstream stream error; recorded against account',
      );
    };
    const scan = (text) => {
      pending += text;
      let nl;
      while (!reported && (nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        const info = streamErrorFromLine(line);
        if (info) report(info);
      }
      if (pending.length > 64 * 1024) pending = pending.slice(-1024);
    };
    const stream = new ReadableStream({
      async pull(controller) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          if (!reported && !isAbortError(err, signal)) {
            report({
              message: `Upstream stream failed: ${err?.message || err}`,
              code: 'upstream_stream_error',
            });
          }
          controller.error(err);
          return;
        }
        if (chunk.done) {
          controller.close();
          return;
        }
        if (!reported && !signal?.aborted) scan(decoder.decode(chunk.value, { stream: true }));
        controller.enqueue(chunk.value);
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } catch {
          // ignore
        }
      },
    });
    return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
}
