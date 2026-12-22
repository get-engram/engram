// Self-contained admin dashboard HTML — served at GET /admin
// Auth is handled client-side: user enters ADMIN_SECRET, stored in sessionStorage.
//
// The page runs under a hash-based Content-Security-Policy (engram#514, see
// adminConsoleSecurityPolicy at the bottom): keep ALL script in the one
// <script> block and ALL styling in the one <style> block. No on*= handlers
// (controls carry data-action and are dispatched by one delegated listener)
// and no style= attributes (classes only), in markup or in HTML built at
// runtime — the browser would refuse them.

import { inlineHashSources } from "../middleware/security-headers.js";

export const dashboardHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Engram Admin</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg: #0a0a0a; --surface: #141414; --border: #262626;
    --text: #e5e5e5; --muted: #737373; --accent: #3b82f6;
    --green: #22c55e; --red: #ef4444; --yellow: #eab308; --purple: #a855f7;
  }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  a { color: var(--accent); text-decoration: none; }

  /* Login */
  .login-wrap { display: flex; align-items: center; justify-content: center; min-height: 100vh; }
  .login-box { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 2rem; width: 360px; }
  .login-box h1 { font-size: 1.25rem; margin-bottom: 1rem; }
  .login-box input { width: 100%; padding: .6rem .8rem; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--text); font-size: .9rem; margin-bottom: 1rem; }
  .login-box input:focus { outline: none; border-color: var(--accent); }
  .login-box .error { color: var(--red); font-size: .85rem; margin-bottom: .75rem; display: none; }

  /* Layout */
  .app { display: none; max-width: 1200px; margin: 0 auto; padding: 1.5rem; }
  .header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 1.5rem; }
  .header h1 { font-size: 1.25rem; font-weight: 600; }
  .header-actions { display: flex; gap: .5rem; align-items: center; }
  .header-actions label { font-size: .8rem; color: var(--muted); display: flex; align-items: center; gap: .3rem; }

  /* Buttons */
  .btn { padding: .4rem .8rem; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); cursor: pointer; font-size: .8rem; transition: background .15s; }
  .btn:hover { background: var(--border); }
  .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn-primary:hover { background: #2563eb; }
  .btn-danger { color: var(--red); }
  .btn-danger:hover { background: rgba(239,68,68,.15); }
  .btn-sm { padding: .25rem .5rem; font-size: .75rem; }

  /* Cards */
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: .75rem; margin-bottom: 1.5rem; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 1rem; }
  .card .label { font-size: .7rem; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin-bottom: .25rem; }
  .card .value { font-size: 1.5rem; font-weight: 700; font-variant-numeric: tabular-nums; }
  .card .value.green { color: var(--green); }
  .card .value.blue { color: var(--accent); }
  .card .value.purple { color: var(--purple); }

  /* Sections */
  .section { margin-bottom: 2rem; }
  .section-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: .75rem; }
  .section-header h2 { font-size: 1rem; font-weight: 600; }

  /* Tags */
  .tags { display: flex; flex-wrap: wrap; gap: .4rem; margin-bottom: 1.5rem; }
  .tag { display: inline-flex; align-items: center; gap: .3rem; padding: .25rem .6rem; background: var(--surface); border: 1px solid var(--border); border-radius: 99px; font-size: .75rem; }
  .tag .count { font-weight: 700; }

  /* Tables */
  .table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: .85rem; }
  th, td { padding: .5rem .75rem; text-align: left; border-bottom: 1px solid var(--border); white-space: nowrap; }
  th { background: var(--surface); font-weight: 600; font-size: .75rem; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); cursor: pointer; user-select: none; }
  th:hover { color: var(--text); }
  th.active { color: var(--accent); }
  tr:last-child td { border-bottom: none; }
  tr:hover td { background: rgba(255,255,255,.02); }

  /* Tier select */
  .tier-select { padding: .2rem .4rem; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--text); font-size: .8rem; cursor: pointer; }
  .tier-select:focus { outline: none; border-color: var(--accent); }

  /* Tier badges */
  .tier-badge { display: inline-block; padding: .1rem .4rem; border-radius: 4px; font-size: .7rem; font-weight: 600; text-transform: uppercase; }
  .tier-free { background: rgba(115,115,115,.2); color: var(--muted); }
  .tier-pro { background: rgba(59,130,246,.15); color: var(--accent); }
  /* Student is Pro entitlements at a student price, so it reads as a paid
     plan but must be distinguishable at a glance from Pro. */
  .tier-student { background: rgba(34,197,94,.15); color: var(--green, #22c55e); }
  .tier-team { background: rgba(168,85,247,.15); color: var(--purple); }
  .tier-enterprise { background: rgba(234,179,8,.15); color: var(--yellow); }

  /* Pagination */
  .pagination { display: flex; align-items: center; justify-content: space-between; padding: .75rem; background: var(--surface); border-top: 1px solid var(--border); font-size: .8rem; color: var(--muted); }
  .pagination .page-info { font-variant-numeric: tabular-nums; }
  .pagination .page-btns { display: flex; gap: .4rem; }

  /* Audit */
  .audit-input { display: flex; gap: .5rem; margin-bottom: .75rem; }
  .audit-input input { flex: 1; padding: .4rem .6rem; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--text); font-size: .85rem; }
  .audit-input input:focus { outline: none; border-color: var(--accent); }

  /* Status */
  .status-bar { position: fixed; bottom: 0; left: 0; right: 0; padding: .4rem 1rem; font-size: .75rem; color: var(--muted); background: var(--surface); border-top: 1px solid var(--border); text-align: center; transition: opacity .3s; opacity: 0; }

  /* Stripe modal. Its markup is built at runtime; every rule lives here so
     the page needs no style attributes (engram#514). */
  .modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,.6); display: flex; align-items: center; justify-content: center; z-index: 1000; padding: 1rem; }
  .modal { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 1.5rem; max-width: 600px; margin: 0 auto; max-height: 80vh; overflow-y: auto; }
  .modal h3 { margin-bottom: 1rem; }
  .modal h4 { margin: .75rem 0 .5rem; }
  .modal-actions { margin-top: 1rem; text-align: right; }
  .mismatch { background: rgba(239,68,68,.15); border: 1px solid var(--red); border-radius: 6px; padding: .75rem; margin-bottom: 1rem; }
  .kv { width: 100%; font-size: .85rem; }
  .kv td { padding: .3rem .5rem; }
  .sub { border: 1px solid var(--border); border-radius: 6px; padding: .75rem; margin-bottom: .5rem; font-size: .8rem; }

  /* Utilities */
  [hidden] { display: none !important; }
  .btn-block { width: 100%; }
  .muted { color: var(--muted); }
  .green { color: var(--green); }
  .red { color: var(--red); }
  .blue { color: var(--accent); }
  .small { font-size: .8rem; }
  .mono { font-family: monospace; font-size: .8rem; }
  .note { color: var(--muted); font-size: .85rem; }
  .mt { margin-top: .75rem; }
  .mt-sm { margin-top: .5rem; }
  .mt-xs { margin-top: .3rem; }
  td.empty { text-align: center; color: var(--muted); padding: 1rem; }
  td.details { max-width: 300px; overflow: hidden; text-overflow: ellipsis; }

  /* Responsive */
  @media (max-width: 640px) {
    .cards { grid-template-columns: repeat(2, 1fr); }
    .app { padding: 1rem; }
  }
</style>
</head>
<body>

<!-- Login Screen -->
<div id="login" class="login-wrap">
  <div class="login-box">
    <h1>Engram Admin</h1>
    <div id="login-error" class="error"></div>
    <input type="password" id="secret-input" placeholder="Admin secret" autofocus>
    <button class="btn btn-primary btn-block" data-action="login">Sign in</button>
  </div>
</div>

<!-- Dashboard -->
<div id="app" class="app">
  <div class="header">
    <h1>Engram Admin</h1>
    <div class="header-actions">
      <label><input type="checkbox" id="auto-refresh"> Auto-refresh</label>
      <button class="btn" data-action="refresh">Refresh</button>
      <button class="btn btn-danger" data-action="logout">Logout</button>
    </div>
  </div>

  <!-- Metric Cards -->
  <div id="cards" class="cards"></div>

  <!-- Tier + Referral Breakdown -->
  <div class="section">
    <div class="section-header"><h2>Tiers</h2></div>
    <div id="tiers" class="tags"></div>
    <div class="section-header"><h2>Referral Sources</h2></div>
    <div id="referrals" class="tags"></div>
  </div>

  <!-- Today's Signups -->
  <div class="section">
    <div class="section-header"><h2>Today's Signups</h2></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Name</th><th>Email</th><th>Tier</th><th>Referral</th><th>Created</th></tr></thead>
        <tbody id="today-body"></tbody>
      </table>
    </div>
  </div>

  <!-- All Users -->
  <div class="section">
    <div class="section-header">
      <h2>All Users</h2>
      <span id="user-count" class="muted small"></span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th data-sort="created_at" class="active">Created</th>
            <th>Name</th>
            <th data-sort="email">Email</th>
            <th>Tier</th>
            <th>Referral</th>
            <th>Stripe</th>
            <th data-sort="conversations">Convs</th>
            <th data-sort="total_messages">Msgs</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="users-body"></tbody>
      </table>
      <div class="pagination">
        <span class="page-info" id="page-info"></span>
        <div class="page-btns">
          <button class="btn btn-sm" id="prev-btn" data-action="prev-page">Prev</button>
          <button class="btn btn-sm" id="next-btn" data-action="next-page">Next</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Audit Logs -->
  <div class="section">
    <div class="section-header"><h2>Audit Logs</h2></div>
    <div class="audit-input">
      <input type="text" id="audit-org-input" placeholder="Organization ID">
      <button class="btn" data-action="load-audit">Load</button>
    </div>
    <div class="table-wrap" id="audit-wrap" hidden>
      <table>
        <thead><tr><th>Action</th><th>Actor</th><th>Details</th><th>Time</th></tr></thead>
        <tbody id="audit-body"></tbody>
      </table>
    </div>
  </div>

  <div class="section">
    <div class="section-header"><h2>API Keys</h2></div>
    <div class="audit-input">
      <input type="text" id="keys-org-input" placeholder="Organization ID">
      <button class="btn" data-action="load-keys">Load</button>
    </div>
    <div class="table-wrap" id="keys-wrap" hidden>
      <table>
        <thead><tr><th>Prefix</th><th>Name</th><th>Scopes</th><th>Seat</th><th>Last used</th><th>Created</th><th>State</th><th></th></tr></thead>
        <tbody id="keys-body"></tbody>
      </table>
    </div>
  </div>
</div>

<div id="status-bar" class="status-bar"></div>

<script>
const BASE = location.origin;
let secret = '';
let sortField = 'created_at';
let sortOrder = 'desc';
let currentOffset = 0;
const PAGE_SIZE = 50;
let totalUsers = 0;
let refreshTimer = null;

// Rows from the last render, keyed by id. A control carries only an id in
// its data-id; anything shown to the operator afterwards (a name in a
// confirm box) is looked up here rather than threaded through markup
// (engram#512).
const USERS = new Map();
const KEYS = new Map();

// The only value that may be interpolated into a data-id / data-org
// attribute. Ids are server-minted (org_..., key_...) and never contain a
// quote; anything else is not an id, and '' makes the control a no-op (the
// dispatcher checks again before an id becomes part of a URL).
function idAttr(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : '';
}

function getHeaders() {
  return { 'Authorization': 'Bearer ' + secret, 'Content-Type': 'application/json' };
}

async function api(path, opts = {}) {
  const res = await fetch(BASE + '/admin' + path, { headers: getHeaders(), ...opts });
  if (res.status === 401) { logout(); throw new Error('Unauthorized'); }
  return res.json();
}

function status(msg) {
  const bar = document.getElementById('status-bar');
  bar.textContent = msg;
  bar.style.opacity = '1';
  setTimeout(() => bar.style.opacity = '0', 2000);
}

// HTML-escapes for text AND attribute context. The old textContent-to-
// innerHTML trick left both quote characters alone, which is right for a
// text node and wrong inside title="..." (engram#512).
function esc(s) {
  if (s == null) return '<span class="muted">-</span>';
  return String(s).replace(/[&<>"']/g, ch =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;');
}

function tierBadge(tier) {
  const t = esc(tier || 'free');
  return '<span class="tier-badge tier-' + t + '">' + t + '</span>';
}

function shortTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso + (iso.endsWith('Z') ? '' : 'Z'));
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' +
         d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

function tierSelect(userId, currentTier) {
  const tiers = ['free', 'pro', 'student', 'team', 'enterprise'];
  let html = '<select class="tier-select" data-id="' + idAttr(userId) + '">';
  for (const t of tiers) {
    html += '<option value="' + t + '"' + (t === (currentTier || 'free') ? ' selected' : '') + '>' + t + '</option>';
  }
  html += '</select>';
  return html;
}

// ---- Login ----
async function doLogin() {
  secret = document.getElementById('secret-input').value.trim();
  if (!secret) return;
  try {
    await api('/metrics');
    sessionStorage.setItem('engram_admin', secret);
    showApp();
    refresh();
  } catch {
    document.getElementById('login-error').textContent = 'Invalid secret';
    document.getElementById('login-error').style.display = 'block';
    secret = '';
  }
}

document.getElementById('secret-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doLogin();
});

function logout() {
  secret = '';
  sessionStorage.removeItem('engram_admin');
  document.getElementById('app').style.display = 'none';
  document.getElementById('login').style.display = 'flex';
  document.getElementById('secret-input').value = '';
  document.getElementById('login-error').style.display = 'none';
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
}

function showApp() {
  document.getElementById('login').style.display = 'none';
  document.getElementById('app').style.display = 'block';
}

// ---- Metrics ----
async function loadMetrics() {
  const m = await api('/metrics');

  const cards = [
    { label: 'Total Users', value: m.signups.total, color: '' },
    { label: 'Last 24h', value: m.signups.last_1d, color: 'green' },
    { label: 'Last 7d', value: m.signups.last_7d, color: 'green' },
    { label: 'Last 30d', value: m.signups.last_30d, color: 'green' },
    { label: 'Active (30d)', value: m.active_users_30d, color: 'blue' },
    { label: 'Conversations', value: m.storage.conversations.toLocaleString(), color: '' },
    { label: 'Messages', value: m.storage.messages.toLocaleString(), color: '' },
    { label: 'Chunks', value: m.storage.chunks.toLocaleString(), color: '' },
    { label: 'API Keys', value: m.storage.api_keys, color: 'purple' },
  ];

  document.getElementById('cards').innerHTML = cards.map(c =>
    '<div class="card"><div class="label">' + c.label + '</div><div class="value ' + c.color + '">' + c.value + '</div></div>'
  ).join('');

  // Tiers
  document.getElementById('tiers').innerHTML = Object.entries(m.tiers).map(([t, n]) =>
    '<span class="tag">' + tierBadge(t) + ' <span class="count">' + n + '</span></span>'
  ).join('');

  // Referrals
  document.getElementById('referrals').innerHTML = Object.entries(m.referrals).map(([s, n]) =>
    '<span class="tag">' + esc(s) + ' <span class="count">' + n + '</span></span>'
  ).join('');

  // Today's signups
  document.getElementById('today-body').innerHTML = (m.today_signups || []).map(u =>
    '<tr><td>' + esc(u.name) + '</td><td>' + esc(u.email) + '</td><td>' + tierBadge(u.tier) +
    '</td><td>' + esc(u.referral_source) + '</td><td>' + shortTime(u.created_at) + '</td></tr>'
  ).join('') || '<tr><td colspan="5" class="empty">No signups today</td></tr>';
}

// ---- Users ----
async function loadUsers() {
  const params = '?sort=' + sortField + '&order=' + sortOrder + '&limit=' + PAGE_SIZE + '&offset=' + currentOffset;
  const data = await api('/users' + params);
  totalUsers = data.total;
  USERS.clear();
  for (const u of data.users || []) USERS.set(u.id, u);

  document.getElementById('user-count').textContent = totalUsers + ' total';

  document.getElementById('users-body').innerHTML = data.users.map(u =>
    '<tr>' +
    '<td>' + shortTime(u.created_at) + '</td>' +
    '<td>' + esc(u.name) + '</td>' +
    '<td>' + esc(u.email) + '</td>' +
    '<td>' + tierSelect(u.id, u.tier) + '</td>' +
    '<td>' + esc(u.referral_source) + '</td>' +
    '<td>' + (u.stripe_customer_id ? '<span class="green" title="' + esc(u.stripe_customer_id) + '">Yes</span>' : '<span class="muted">-</span>') + '</td>' +
    '<td>' + u.conversations + '</td>' +
    '<td>' + u.total_messages + '</td>' +
    '<td><button class="btn btn-sm" data-action="stripe" data-id="' + idAttr(u.id) + '">Stripe</button>' +
    ' <button class="btn btn-sm btn-danger" data-action="delete" data-id="' + idAttr(u.id) + '">Del</button>' +
    ' <button class="btn btn-sm" data-action="audit" data-id="' + idAttr(u.id) + '">Audit</button>' +
    ' <button class="btn btn-sm" data-action="keys" data-id="' + idAttr(u.id) + '">Keys</button></td>' +
    '</tr>'
  ).join('') || '<tr><td colspan="9" class="empty">No users</td></tr>';

  const page = Math.floor(currentOffset / PAGE_SIZE) + 1;
  const pages = Math.ceil(totalUsers / PAGE_SIZE);
  document.getElementById('page-info').textContent = 'Page ' + page + ' of ' + pages + ' (' + totalUsers + ' users)';
  document.getElementById('prev-btn').disabled = currentOffset === 0;
  document.getElementById('next-btn').disabled = currentOffset + PAGE_SIZE >= totalUsers;

  // Update sort header styling
  document.querySelectorAll('th[data-sort]').forEach(th => {
    th.classList.toggle('active', th.dataset.sort === sortField);
    th.textContent = th.textContent.replace(/ [\\u25B2\\u25BC]$/, '');
    if (th.dataset.sort === sortField) {
      th.textContent += sortOrder === 'asc' ? ' \\u25B2' : ' \\u25BC';
    }
  });
}

// Sort
document.querySelectorAll('th[data-sort]').forEach(th => {
  th.addEventListener('click', () => {
    if (sortField === th.dataset.sort) {
      sortOrder = sortOrder === 'desc' ? 'asc' : 'desc';
    } else {
      sortField = th.dataset.sort;
      sortOrder = 'desc';
    }
    currentOffset = 0;
    loadUsers();
  });
});

function prevPage() { currentOffset = Math.max(0, currentOffset - PAGE_SIZE); loadUsers(); }
function nextPage() { if (currentOffset + PAGE_SIZE < totalUsers) { currentOffset += PAGE_SIZE; loadUsers(); } }

// ---- Actions ----
async function changeTier(userId, tier) {
  await api('/users/' + userId, { method: 'PATCH', body: JSON.stringify({ tier }) });
  status('Tier updated to ' + tier);
}

async function deleteUser(userId) {
  const u = USERS.get(userId);
  const name = u && u.name ? u.name : userId;
  if (!confirm('Delete user "' + name + '"? This is a soft delete.')) return;
  await api('/users/' + userId, { method: 'DELETE' });
  status('User deleted');
  refresh();
}

// ---- Audit ----
async function loadAuditFor(orgId) {
  document.getElementById('audit-org-input').value = orgId;
  loadAudit();
  document.getElementById('audit-wrap').scrollIntoView({ behavior: 'smooth' });
}

async function loadAudit() {
  const orgId = document.getElementById('audit-org-input').value.trim();
  if (!orgId) return;
  const data = await api('/audit/' + orgId);
  document.getElementById('audit-wrap').hidden = false;
  document.getElementById('audit-body').innerHTML = (data.logs || []).map(l =>
    '<tr><td>' + esc(l.action) + '</td><td>' + esc(l.actor_id) + '</td><td class="details">' +
    esc(typeof l.details === 'string' ? l.details : JSON.stringify(l.details)) +
    '</td><td>' + shortTime(l.created_at) + '</td></tr>'
  ).join('') || '<tr><td colspan="4" class="empty">No audit logs</td></tr>';
}

// ---- API keys (engram#506) ----
async function loadKeysFor(orgId) {
  document.getElementById('keys-org-input').value = orgId;
  await loadKeys();
  document.getElementById('keys-wrap').scrollIntoView({ behavior: 'smooth' });
}

async function loadKeys() {
  const orgId = document.getElementById('keys-org-input').value.trim();
  if (!orgId) return;
  const data = await api('/users/' + orgId + '/keys');
  KEYS.clear();
  for (const k of data.keys || []) KEYS.set(k.id, k);
  document.getElementById('keys-wrap').hidden = false;
  document.getElementById('keys-body').innerHTML = (data.keys || []).map(k =>
    '<tr><td><code>' + esc(k.prefix || '') + '…</code></td>' +
    '<td>' + esc(k.name || '') + '</td>' +
    '<td>' + esc(k.scopes || '') + '</td>' +
    '<td>' + (k.seat_id ? esc(k.seat_id) : k.minted_seat_id ? '<span class="muted">removed seat ' + esc(k.minted_seat_id) + '</span>' : '<span class="muted">owner</span>') + '</td>' +
    '<td>' + (k.last_used_at ? shortTime(k.last_used_at) : '<span class="muted">never</span>') + '</td>' +
    '<td>' + shortTime(k.created_at) + '</td>' +
    '<td>' + (k.revoked_at ? '<span class="muted">revoked ' + shortTime(k.revoked_at) + '</span>' : '<span class="green">active</span>') + '</td>' +
    '<td>' + (k.revoked_at ? '' : '<button class="btn btn-sm btn-danger" data-action="revoke" data-org="' + idAttr(orgId) + '" data-id="' + idAttr(k.id) + '">Revoke</button>') + '</td></tr>'
  ).join('') || '<tr><td colspan="8" class="empty">No keys</td></tr>';
}

async function revokeKey(orgId, keyId) {
  const k = KEYS.get(keyId);
  const prefix = k && k.prefix ? k.prefix : keyId;
  if (!confirm('Revoke key ' + prefix + '…? Anything still using it stops authenticating immediately.')) return;
  await api('/users/' + orgId + '/keys/' + keyId, { method: 'DELETE' });
  status('Key revoked');
  loadKeys();
}

// ---- Stripe Check ----
async function checkStripe(userId) {
  status('Checking Stripe...');
  try {
    const data = await api('/users/' + userId + '/stripe');
    let html = '<div class="modal">';
    html += '<h3>Stripe Status: ' + esc(data.db.name) + '</h3>';

    if (data.mismatch) {
      html += '<div class="mismatch">';
      html += '<strong class="red">MISMATCH:</strong> DB says <strong>' + esc(data.db.tier) + '</strong> but Stripe says <strong>' + esc(data.expected_tier) + '</strong>';
      html += '<br><button class="btn btn-primary btn-sm mt-sm" data-action="sync-stripe" data-id="' + idAttr(userId) + '">Sync from Stripe</button>';
      html += '</div>';
    }

    html += '<table class="kv"><tbody>';
    html += '<tr><td class="muted">DB Tier</td><td>' + tierBadge(data.db.tier) + '</td></tr>';
    html += '<tr><td class="muted">Stripe Customer</td><td class="mono">' + esc(data.db.stripe_customer_id) + '</td></tr>';
    html += '<tr><td class="muted">Stripe Sub ID</td><td class="mono">' + esc(data.db.stripe_subscription_id) + '</td></tr>';
    html += '</tbody></table>';

    if (data.stripe && data.stripe.subscriptions) {
      html += '<h4>Stripe Subscriptions (' + data.stripe.subscriptions.length + ')</h4>';
      if (data.stripe.subscriptions.length === 0) {
        html += '<p class="note">No subscriptions found in Stripe</p>';
      }
      for (const sub of data.stripe.subscriptions) {
        const statusClass = sub.status === 'active' ? 'green' : sub.status === 'trialing' ? 'blue' : sub.status === 'canceled' ? 'red' : 'muted';
        html += '<div class="sub">';
        html += '<div><strong class="' + statusClass + '">' + esc(String(sub.status || '').toUpperCase()) + '</strong> <span class="muted mono">' + esc(sub.id) + '</span></div>';
        html += '<div class="mt-xs">Price: <code>' + esc(sub.price_id) + '</code> x' + esc(sub.quantity) + '</div>';
        html += '<div>Created: ' + shortTime(sub.created) + '</div>';
        if (sub.trial_start) html += '<div>Trial: ' + shortTime(sub.trial_start) + ' - ' + shortTime(sub.trial_end) + '</div>';
        if (sub.metadata && Object.keys(sub.metadata).length) html += '<div>Metadata: ' + esc(JSON.stringify(sub.metadata)) + '</div>';
        html += '</div>';
      }
    } else if (!data.db.stripe_customer_id) {
      html += '<p class="note mt">No Stripe customer linked</p>';
    }

    html += '<div class="modal-actions"><button class="btn" data-action="close-modal">Close</button></div>';
    html += '</div>';
    showModal(html);
  } catch (e) {
    status('Error: ' + e.message);
  }
}

async function syncStripe(userId) {
  status('Syncing from Stripe...');
  try {
    const data = await api('/users/' + userId + '/sync-stripe', { method: 'POST' });
    status('Synced: tier=' + data.tier + ' sub=' + (data.subscription_id || 'none'));
    closeModal();
    refresh();
  } catch (e) {
    status('Sync error: ' + e.message);
  }
}

function showModal(html) {
  let overlay = document.getElementById('modal-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'modal-overlay';
    overlay.className = 'modal-overlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = html;
  overlay.style.display = 'flex';
}

function closeModal() {
  const overlay = document.getElementById('modal-overlay');
  if (overlay) overlay.style.display = 'none';
}

// ---- Refresh ----
async function refresh() {
  status('Loading...');
  try {
    await Promise.all([loadMetrics(), loadUsers()]);
    status('Updated ' + new Date().toLocaleTimeString());
  } catch (e) {
    status('Error: ' + e.message);
  }
}

document.getElementById('auto-refresh').addEventListener('change', (e) => {
  if (e.target.checked) {
    refreshTimer = setInterval(refresh, 30000);
  } else {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
});

// ---- Event delegation (engram#514) ----
// The CSP allows only this script block, by hash, so the page has no inline
// handlers: a control names what it does in data-action and the ids it needs
// in data-id / data-org, and one listener per event type dispatches it.
const ACTIONS = {
  'login': () => doLogin(),
  'refresh': () => refresh(),
  'logout': () => logout(),
  'prev-page': () => prevPage(),
  'next-page': () => nextPage(),
  'load-audit': () => loadAudit(),
  'load-keys': () => loadKeys(),
  'close-modal': () => closeModal(),
  'stripe': (id) => checkStripe(id),
  'delete': (id) => deleteUser(id),
  'audit': (id) => loadAuditFor(id),
  'keys': (id) => loadKeysFor(id),
  'sync-stripe': (id) => syncStripe(id),
  'revoke': (id, org) => revokeKey(org, id),
};
const NEEDS_ID = new Set(['stripe', 'delete', 'audit', 'keys', 'sync-stripe', 'revoke']);

document.addEventListener('click', (e) => {
  const el = e.target instanceof Element ? e.target.closest('[data-action]') : null;
  if (!el) return;
  const action = el.dataset.action;
  if (!Object.prototype.hasOwnProperty.call(ACTIONS, action)) return;
  // Validated again here, the last step before an id becomes a URL segment.
  const id = idAttr(el.dataset.id);
  const org = idAttr(el.dataset.org);
  if (NEEDS_ID.has(action) && !id) return;
  if (action === 'revoke' && !org) return;
  e.preventDefault();
  ACTIONS[action](id, org);
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLSelectElement) || !el.classList.contains('tier-select')) return;
  const id = idAttr(el.dataset.id);
  if (id) changeTier(id, el.value);
});

// ---- Init ----
const saved = sessionStorage.getItem('engram_admin');
if (saved) {
  secret = saved;
  api('/metrics').then(() => { showApp(); refresh(); }).catch(() => {
    sessionStorage.removeItem('engram_admin');
    secret = '';
  });
}
</script>
</body>
</html>`;

/**
 * Content-Security-Policy for the console (engram#514).
 *
 * The page is one inline <script> and one inline <style>, each allowed by its
 * SHA-256 hash rather than by 'unsafe-inline'. A script or style attribute
 * that reaches the page any other way — through a future escaping bug in the
 * rendering above, say — is refused by the browser. That is why the page has
 * no on*= handlers (one delegated listener dispatches data-action controls)
 * and no style= attributes (classes only; CSSOM writes such as
 * el.style.display are not subject to CSP). Everything else is as tight as
 * the shared HTML policy: nothing loads from anywhere, the page may only talk
 * to its own origin, cannot be framed, cannot submit a form, cannot have its
 * base URL rewritten.
 *
 * The hashes are computed from the served template on the first request and
 * memoised, not at module load: the worker must boot without doing work
 * (engram#528), and a failure here must fail /admin, not the whole worker.
 */
let policy: Promise<string> | undefined;

export function adminConsoleSecurityPolicy(): Promise<string> {
  if (!policy) {
    policy = buildAdminConsolePolicy().catch((err: unknown) => {
      policy = undefined;
      throw err;
    });
  }
  return policy;
}

async function buildAdminConsolePolicy(): Promise<string> {
  const [script, style] = await Promise.all([
    inlineHashSources(dashboardHtml, "script"),
    inlineHashSources(dashboardHtml, "style"),
  ]);
  return [
    "default-src 'none'",
    `script-src ${script}`,
    `style-src ${style}`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
