export const ACCOUNTS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sybil accounts</title>
<style>
  :root { color-scheme: light dark; --border: #8884; --muted: #888; --danger: #d33; --ok: #2a8; --warn: #c80; }
  * { box-sizing: border-box; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px; }
  main { max-width: 760px; margin: 0 auto; display: grid; gap: 16px; }
  h1 { margin: 0; font-size: 22px; }
  h2 { margin: 0 0 8px; font-size: 16px; }
  .card, .account { border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
  .account { display: grid; gap: 4px; margin-bottom: 8px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  label { display: grid; gap: 4px; margin-bottom: 8px; }
  input, textarea { font: inherit; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; width: 100%; }
  button { font: inherit; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; background: transparent; }
  button.primary { font-weight: 600; }
  button.danger { color: var(--danger); }
  .muted { color: var(--muted); }
  .err { color: var(--danger); }
  .badge { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--border); }
  .badge.ready { color: var(--ok); }
  .badge.active { color: var(--ok); border-color: var(--ok); font-weight: 600; }
  .badge.cooldown { color: var(--warn); }
  .badge.invalid { color: var(--danger); }
  .badge.disabled { color: var(--muted); }
  input[type="number"] { width: 110px; }
  code { font-size: 12px; }
  ol { margin: 0; padding-left: 20px; }
</style>
</head>
<body>
<main>
  <div class="row" style="justify-content:space-between;width:100%">
    <h1>Sybil accounts</h1>
    <a href="/dashboard">Dashboard</a>
  </div>
  <div class="card">
    <p>Add logged-in sybil.com accounts. Credentials are stored in <code>acc.json</code> (chmod 600) and used round-robin; rate-limited or expired accounts are skipped automatically.</p>
    <ol>
      <li>Open <a href="https://sybil.com/chat" target="_blank" rel="noreferrer noopener">sybil.com/chat</a> and sign in.</li>
      <li>DevTools → Network → click any request to <code>sybil.com</code> → Request Headers → copy the <code>cookie</code> value.</li>
      <li>Paste it below (full Cookie header, <code>name=value</code>, or just the <code>__Host-sybilx-session</code> value) and add.</li>
    </ol>
  </div>

  <div class="card">
    <h2>Add account</h2>
    <form id="add-form">
      <label>Label <input id="label" type="text" placeholder="main" autocomplete="off"></label>
      <label>Cookie <textarea id="cookie" rows="3" placeholder="__Host-sybilx-session=..." required></textarea></label>
      <label>Proxy API key (only if PROXY_API_KEY is set) <input id="key" type="password" autocomplete="off"></label>
      <div class="row">
        <button class="primary" type="submit">Validate &amp; add</button>
        <span id="add-status" class="muted"></span>
      </div>
    </form>
  </div>

  <div class="card">
    <h2>Rotation</h2>
    <p class="muted">Each account serves this many requests in a row, then the next account takes over. Changes apply immediately (no restart) and are saved to <code>acc.json</code>.</p>
    <form id="rotation-form" class="row">
      <label style="margin:0">Requests per account <input id="quota" type="number" min="1" step="1" value="9"></label>
      <button type="submit">Save</button>
      <span id="rotation-status" class="muted"></span>
    </form>
    <div id="rotation-info" class="muted" style="margin-top:8px"></div>
  </div>

  <div>
    <h2>Accounts (<span id="count">0</span>)</h2>
    <div id="accounts"><span class="muted">Loading…</span></div>
  </div>
</main>
<script>
(() => {
  const keyInput = document.getElementById('key');
  keyInput.value = localStorage.getItem('sybilProxyKey') || '';
  keyInput.addEventListener('change', () => localStorage.setItem('sybilProxyKey', keyInput.value));

  function headers(extra, hasBody) {
    const h = hasBody ? { 'content-type': 'application/json' } : {};
    Object.assign(h, extra || {});
    const key = keyInput.value.trim();
    if (key) h.authorization = 'Bearer ' + key;
    return h;
  }

  async function api(path, opts) {
    const options = { ...(opts || {}) };
    const hasBody = options.body !== undefined && options.body !== null;
    const res = await fetch(path, { ...options, headers: headers(options.headers, hasBody) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status));
    return data;
  }

  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }

  async function load() {
    const list = document.getElementById('accounts');
    let data;
    try {
      data = await api('/accounts/api');
    } catch (err) {
      list.replaceChildren(el('p', err.message, 'err'));
      return;
    }
    const settings = data.settings || {};
    const quotaInput = document.getElementById('quota');
    if (document.activeElement !== quotaInput) quotaInput.value = String(settings.requestsPerAccount || 9);
    const rotationInfo = document.getElementById('rotation-info');
    if (settings.activeAccountId) {
      rotationInfo.textContent =
        'Active account: ' + settings.activeLabel + ' — ' + settings.servedByActive + '/' +
        settings.requestsPerAccount + ' requests before rotating.';
    } else {
      rotationInfo.textContent = 'No active account yet; the next request starts the rotation.';
    }
    list.replaceChildren();
    document.getElementById('count').textContent = String(data.accounts.length);
    if (!data.accounts.length) {
      list.append(el('p', 'No accounts yet. Add one above.', 'muted'));
      return;
    }
    for (const acc of data.accounts) {
      const card = el('div', null, 'account');
      const head = el('div', null, 'row');
      head.append(el('strong', acc.label), el('span', acc.status, 'badge ' + acc.status));
      if (acc.id === settings.activeAccountId) head.append(el('span', 'active', 'badge active'));
      head.append(el('span', acc.id, 'muted'));
      card.append(head);
      card.append(el('div', acc.cookiePreview, 'muted'));
      if (acc.lastError) card.append(el('div', 'Last error: ' + acc.lastError, 'err'));
      if (acc.cooldownUntil) card.append(el('div', 'Cooldown until ' + acc.cooldownUntil, 'muted'));
      if (acc.lastUsedAt) card.append(el('div', 'Last used ' + acc.lastUsedAt, 'muted'));

      const actions = el('div', null, 'row');
      const button = (text, handler, cls) => {
        const btn = el('button', text, cls);
        btn.type = 'button';
        btn.addEventListener('click', async () => {
          try {
            await handler();
            await load();
          } catch (err) {
            alert(err.message);
          }
        });
        return btn;
      };
      actions.append(
        button(acc.enabled ? 'Disable' : 'Enable', () =>
          api('/accounts/api/' + encodeURIComponent(acc.id), {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !acc.enabled }),
          }),
        ),
      );
      actions.append(
        button('Validate', () =>
          api('/accounts/api/' + encodeURIComponent(acc.id) + '/validate', { method: 'POST' }),
        ),
      );
      actions.append(
        button(
          'Delete',
          () => {
            if (!confirm('Remove ' + acc.label + '?')) return Promise.resolve();
            return api('/accounts/api/' + encodeURIComponent(acc.id), { method: 'DELETE' });
          },
          'danger',
        ),
      );
      card.append(actions);
      list.append(card);
    }
  }

  document.getElementById('rotation-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = document.getElementById('rotation-status');
    status.textContent = 'Saving…';
    try {
      const quota = Number(document.getElementById('quota').value);
      await api('/accounts/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ requestsPerAccount: quota }),
      });
      status.textContent = 'Saved.';
      await load();
    } catch (err) {
      status.textContent = err.message;
    }
  });

  document.getElementById('add-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = document.getElementById('add-status');
    status.textContent = 'Validating…';
    try {
      await api('/accounts/api', {
        method: 'POST',
        body: JSON.stringify({
          label: document.getElementById('label').value,
          cookie: document.getElementById('cookie').value,
        }),
      });
      document.getElementById('cookie').value = '';
      status.textContent = 'Added.';
      await load();
    } catch (err) {
      status.textContent = err.message;
    }
  });

  load();
})();
</script>
</body>
</html>`;
