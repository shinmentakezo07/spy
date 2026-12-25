import path from 'node:path';

export const DEFAULT_MODEL = 'mrfakename/DeepSeek-V4.1-Flash-1017-abliterated';
export const DEFAULT_MODELS = [
  DEFAULT_MODEL,
  'mrfakename/GLM-5.3-Flash-abliterated',
];

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

export function loadConfig(env = process.env, cwd = process.cwd()) {
  const model = (env.SYBIL_MODEL || '').trim() || DEFAULT_MODEL;
  const extraModels = (env.SYBIL_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const models = [...new Set([model, ...DEFAULT_MODELS, ...extraModels])];

  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT) || 8787,
    sybilBaseUrl: (env.SYBIL_BASE_URL || 'https://sybil.com').replace(/\/+$/, ''),
    sybilCookie: (env.SYBIL_COOKIE || '').trim(),
    sybilCookieFile: env.SYBIL_COOKIE_FILE || path.join(cwd, '.sybil-cookie'),
    sybilToken: (env.SYBIL_TOKEN || '').trim(),
    sybilEndpoint: (env.SYBIL_ENDPOINT || 'https://api.hub.sybil.com/hub/chat/completions').trim(),
    accountsFile: env.ACCOUNTS_FILE || path.join(cwd, 'acc.json'),
    model,
    models,
    proxyApiKey: (env.PROXY_API_KEY || '').trim(),
    sessionId: (env.SYBIL_SESSION_ID || '').trim(),
    userAgent: env.SYBIL_USER_AGENT || BROWSER_UA,
    maxBodyBytes: Number(env.MAX_BODY_BYTES) || 32 * 1024 * 1024,
    logLevel: env.LOG_LEVEL || 'info',
  };
}

/** Cookie header value, normalized from env or a cookie file. */
export function normalizeCookie(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return '';
  if (/^cookie\s*:/i.test(value)) value = value.replace(/^cookie\s*:/i, '').trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

export function createCookieProvider(config, fs) {
  const staticCookie = normalizeCookie(config.sybilCookie);
  return async () => {
    if (staticCookie) return staticCookie;
    try {
      return normalizeCookie(await fs.readFile(config.sybilCookieFile, 'utf8'));
    } catch {
      return '';
    }
  };
}

export function createModelResolver(config) {
  const known = new Set(config.models);
  return (requested) => {
    const name = typeof requested === 'string' ? requested.trim() : '';
    if (!name) return config.model;
    if (known.has(name)) return name;
    // Sybil model ids are "owner/name"; anything else (e.g. gpt-4o, claude-*) maps to SYBIL_MODEL.
    if (name.includes('/')) return name;
    return config.model;
  };
}
