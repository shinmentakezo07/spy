export const DASHBOARD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sybil proxy dashboard</title>
<style>
  :root { color-scheme: light dark; --border: #8884; --muted: #888; --danger: #d33; --ok: #2a8; --warn: #c80; }
  * { box-sizing: border-box; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px; }
  main { max-width: 1000px; margin: 0 auto; display: grid; gap: 14px; }
  h1 { margin: 0; font-size: 22px; }
  h2 { margin: 8px 0 0; font-size: 16px; }
  a { color: inherit; }
  .card { border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .header { justify-content: space-between; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  .big { font-size: 20px; font-weight: 600; margin: 2px 0; }
  .muted { color: var(--muted); }
  .ok { color: var(--ok); }
  .warn { color: var(--warn); }
  .err { color: var(--danger); }
  .progress { height: 6px; border-radius: 999px; border: 1px solid var(--border); overflow: hidden; margin-top: 6px; }
  .progress > div { height: 100%; width: 0; background: currentColor; opacity: 0.35; }
  input { font: inherit; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; width: 100%; }
  label { display: grid; gap: 4px; margin: 0; width: 340px; max-width: 100%; }
  button { font: inherit; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; background: transparent; }
  .table-wrap { overflow-x: auto; padding: 4px 8px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { font-size: 12px; color: var(--muted); font-weight: 600; }
  tbody tr:last-child td { border-bottom: none; }
  tr.active-row td { background: rgba(128, 128, 128, 0.12); }
  .badge { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--border); white-space: nowrap; }
  .badge.ready { color: var(--ok); }
  .badge.active { color: var(--ok); border-color: var(--ok); font-weight: 600; }
  .badge.cooldown { color: var(--warn); }
  .badge.invalid { color: var(--danger); }
  .badge.disabled { color: var(--muted); }
  code { font-size: 12px; }
</style>
</head>
<body>
<main>
  <div class="row header">
    <h1>Sybil proxy dashboard</h1>
    <div class="row">
      <a href="/accounts">Accounts &amp; rotation settings</a>
      <button id="refresh" type="button">Refresh</button>
    </div>
  </div>

  <div class="card row">
    <label>Proxy API key (only if PROXY_API_KEY is set)
      <input id="key" type="password" placeholder="optional" autocomplete="off">
    </label>
    <span id="updated" class="muted"></span>
  </div>

  <div id="error" class="err"></div>

  <div class="cards">
    <div class="card">
      <div class="muted">Proxy</div>
      <div class="big"><span id="proxy-status">…</span></div>
      <div class="muted">model: <span id="model">—</span></div>
      <div class="muted">uptime: <span id="uptime">—</span></div>
    </div>
    <div class="card">
      <div class="muted">Active account</div>
      <div class="big"><span id="active-label">—</span> <span id="active-badge"></span></div>
      <div id="active-count" class="muted">—</div>
      <div class="progress"><div id="active-bar"></div></div>
    </div>
    <div class="card">
      <div class="muted">Rotation</div>
      <div class="big"><span id="quota">9</span> <span class="muted" style="font-size:14px;font-weight:400">requests / account</span></div>
      <div class="muted">change it on the <a href="/accounts">Accounts page</a> (applies live)</div>
    </div>
    <div class="card">
      <div class="muted">Accounts</div>
      <div class="big" id="accounts-summary">—</div>
      <div class="muted">ready / total</div>
    </div>
  </div>

  <h2>Accounts</h2>
  <div class="card table-wrap">
    <table>
      <thead>
        <tr><th>Account</th><th>Status</th><th>Used now</th><th>Requests</th><th>Errors</th><th>Last used</th><th>Notes</th></tr>
      </thead>
      <tbody id="accounts-body"><tr><td colspan="7" class="muted">Loading…</td></tr></tbody>
    </table>
  </div>

  <h2>Recent requests</h2>
  <div class="card table-wrap">
    <table>
      <thead>
        <tr><th>Time</th><th>Account</th><th>Result</th><th>Duration</th></tr>
      </thead>
      <tbody id="recent-body"><tr><td colspan="4" class="muted">No requests yet.</td></tr></tbody>
    </table>
  </div>
</main>
<script>
(() => {
  const keyInput = document.getElementById('key');
  keyInput.value = localStorage.getItem('sybilProxyKey') || '';
  keyInput.addEventListener('change', () => {
    localStorage.setItem('sybilProxyKey', keyInput.value);
    load();
  });

  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }

  function fmtAgo(iso) {
    if (!iso) return 'never';
    const sec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (sec < 2) return 'just now';
    if (sec < 60) return sec + 's ago';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + 'h ago';
    return Math.floor(hr / 24) + 'd ago';
  }

  function fmtUptime(sec) {
    if (!Number.isFinite(sec)) return '—';
    if (sec < 60) return sec + 's';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ' + (sec % 60) + 's';
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + 'h ' + (min % 60) + 'm';
    return Math.floor(hr / 24) + 'd ' + (hr % 24) + 'h';
  }

  function fmtDuration(ms) {
    if (!Number.isFinite(ms)) return '—';
    return ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(1) + 's';
  }

  function render(data) {
    const settings = data.settings || {};
    const quota = settings.requestsPerAccount || 9;
    document.getElementById('proxy-status').textContent = data.ok ? 'online' : 'offline';
    document.getElementById('proxy-status').className = data.ok ? 'ok' : 'err';
    document.getElementById('model').textContent = data.model || '—';
    document.getElementById('uptime').textContent = fmtUptime(data.uptimeSeconds);
    document.getElementById('quota').textContent = String(quota);

    const activeLabel = document.getElementById('active-label');
    const activeCount = document.getElementById('active-count');
    const activeBar = document.getElementById('active-bar');
    const activeBadge = document.getElementById('active-badge');
    if (settings.activeAccountId) {
      activeLabel.textContent = settings.activeLabel;
      activeCount.textContent = settings.servedByActive + ' / ' + quota + ' requests used before rotating';
      activeBar.style.width = Math.min(100, Math.round((settings.servedByActive / quota) * 100)) + '%';
      activeBadge.replaceChildren(el('span', 'active', 'badge active'));
    } else {
      activeLabel.textContent = '—';
      activeCount.textContent = 'No active account yet — the next request starts the rotation.';
      activeBar.style.width = '0%';
      activeBadge.replaceChildren();
    }

    const accounts = data.accounts || [];
    const ready = accounts.filter((a) => a.status === 'ready').length;
    document.getElementById('accounts-summary').textContent = ready + ' / ' + accounts.length;

    const body = document.getElementById('accounts-body');
    body.replaceChildren();
    if (!accounts.length) {
      const row = el('tr');
      const cell = el('td', 'No accounts configured. Add one on the Accounts page.', 'muted');
      cell.colSpan = 7;
      row.append(cell);
      body.append(row);
    }
    for (const acc of accounts) {
      const row = el('tr');
      if (acc.active) row.className = 'active-row';
      const nameCell = el('td');
      nameCell.append(el('strong', acc.label));
      if (acc.active) nameCell.append(' ', el('span', 'active', 'badge active'));
      nameCell.append(el('div', acc.id, 'muted'));
      row.append(nameCell);
      const statusCell = el('td');
      statusCell.append(el('span', acc.status, 'badge ' + acc.status));
      row.append(statusCell);
      row.append(el('td', acc.active ? settings.servedByActive + '/' + quota : '—'));
      row.append(el('td', String(acc.requests || 0)));
      row.append(el('td', String(acc.errors || 0), acc.errors ? 'err' : ''));
      const lastCell = el('td', fmtAgo(acc.lastUsedAt));
      if (acc.lastUsedAt) lastCell.title = acc.lastUsedAt;
      row.append(lastCell);
      const notes = el('td');
      if (acc.cooldownUntil) notes.append(el('div', 'cooldown until ' + acc.cooldownUntil, 'warn'));
      if (acc.lastError) notes.append(el('div', acc.lastError, 'err'));
      if (!acc.cooldownUntil && !acc.lastError) notes.append(el('span', '—', 'muted'));
      row.append(notes);
      body.append(row);
    }

    const recentBody = document.getElementById('recent-body');
    recentBody.replaceChildren();
    const recent = (data.recent || []).slice(0, 25);
    if (!recent.length) {
      const row = el('tr');
      const cell = el('td', 'No requests yet.', 'muted');
      cell.colSpan = 4;
      row.append(cell);
      recentBody.append(row);
    }
    for (const item of recent) {
      const row = el('tr');
      const timeCell = el('td', new Date(item.time).toLocaleTimeString());
      timeCell.title = item.time;
      row.append(timeCell);
      row.append(el('td', item.accountLabel || item.accountId));
      const resultCell = el('td');
      if (item.ok) {
        resultCell.append(el('span', 'OK ' + (item.status || 200), 'ok'));
      } else {
        const text = (item.status || 'error') + (item.code ? ' ' + item.code : '') + (item.error ? ' — ' + item.error : '');
        resultCell.append(el('span', text, 'err'));
        if (item.error) resultCell.title = item.error;
      }
      row.append(resultCell);
      row.append(el('td', fmtDuration(item.durationMs)));
      recentBody.append(row);
    }
  }

  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    const errBox = document.getElementById('error');
    try {
      const headers = {};
      const key = keyInput.value.trim();
      if (key) headers.authorization = 'Bearer ' + key;
      const res = await fetch('/dashboard/api', { headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401) {
          throw new Error('Unauthorized — enter the Proxy API key if PROXY_API_KEY is set.');
        }
        throw new Error((data.error && data.error.message) || ('HTTP ' + res.status));
      }
      errBox.textContent = '';
      render(data);
      document.getElementById('updated').textContent = 'updated ' + new Date().toLocaleTimeString();
    } catch (err) {
      errBox.textContent = String(err.message || err);
      document.getElementById('proxy-status').textContent = 'unreachable';
      document.getElementById('proxy-status').className = 'err';
    } finally {
      loading = false;
    }
  }

  document.getElementById('refresh').addEventListener('click', load);
  load();
  setInterval(load, 2000);
})();
</script>
</body>
</html>`;
