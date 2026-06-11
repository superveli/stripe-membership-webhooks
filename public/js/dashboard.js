/* dashboard.js — Admin dashboard logic */

'use strict';

let currentTab = 'overview';
let currentWebhookFilter = '';
let currentTierFilter = '';
let searchDebounce;

// ── Tab navigation ──────────────────────────────────────────────

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
    document.getElementById(`tab-${tab}`).classList.add('active');
    currentTab = tab;

    const titles = {
      overview:  ['Overview', 'Stripe membership lifecycle — real-time state'],
      webhooks:  ['Webhook Events', 'Idempotency log — every Stripe event processed'],
      members:   ['Members', 'User accounts and subscription status'],
      history:   ['Tier History', 'Full audit trail of membership tier changes'],
      analytics: ['Analytics Log', 'Outbound events sent to tracking platforms'],
    };
    const [title, sub] = titles[tab] || ['', ''];
    document.getElementById('pageTitle').textContent = title;
    document.getElementById('pageSubtitle').textContent = sub;

    loadCurrentTab();
  });
});

// ── Filter buttons (webhooks) ────────────────────────────────────

document.querySelectorAll('[data-status]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-status]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentWebhookFilter = btn.dataset.status;
    loadWebhooks();
  });
});

// ── Filter buttons (members) ─────────────────────────────────────

document.querySelectorAll('[data-tier]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-tier]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentTierFilter = btn.dataset.tier;
    loadMembers();
  });
});

// ── Search (members) ─────────────────────────────────────────────

const searchInput = document.getElementById('memberSearch');
if (searchInput) {
  searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(loadMembers, 250);
  });
}

// ── Load functions ────────────────────────────────────────────────

function loadCurrentTab() {
  const loaders = { overview: loadOverview, webhooks: loadWebhooks, members: loadMembers, history: loadHistory, analytics: loadAnalytics };
  (loaders[currentTab] || loadOverview)();
}

async function loadOverview() {
  try {
    const res = await fetch('/api/stats');
    const data = await res.json();
    renderMetrics(data);
    renderActivity(data.recentActivity || []);
    renderWebhookSummary(data.webhooks || {});
    document.getElementById('activityCount').textContent = (data.recentActivity || []).length;
    document.getElementById('lastUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch (e) {
    console.error('Failed to load overview', e);
  }
}

function renderMetrics(data) {
  const { membership, conversions, webhooks } = data;
  const premium = membership?.premiumCount ?? 0;
  const total = membership?.totalUsers ?? 0;
  const pct = total ? Math.round(premium / total * 100) : 0;

  document.getElementById('metricGrid').innerHTML = `
    <div class="metric-card">
      <div class="metric-label">Total Members</div>
      <div class="metric-value">${total}</div>
      <div class="metric-sub">Active accounts</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Premium Members</div>
      <div class="metric-value metric-accent">${premium}</div>
      <div class="metric-sub">${pct}% conversion rate</div>
    </div>
    <div class="metric-card amber">
      <div class="metric-label">Subscriptions Created</div>
      <div class="metric-value">${conversions?.total ?? 0}</div>
      <div class="metric-sub">${conversions?.renewals ?? 0} renewals processed</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Events Processed</div>
      <div class="metric-value">${webhooks?.processed ?? 0}</div>
      <div class="metric-sub">${webhooks?.failed ?? 0} failed · ${webhooks?.skipped ?? 0} skipped</div>
    </div>
  `;
}

function renderActivity(activity) {
  const el = document.getElementById('recentActivity');
  if (!activity.length) {
    el.innerHTML = '<p style="color:var(--text-faint);font-size:13px;text-align:center;padding:20px 0">No membership changes yet</p>';
    return;
  }

  el.innerHTML = activity.map(a => {
    const isUpgrade = a.to_tier === 'premium';
    const dotClass = isUpgrade ? 'dot-upgrade' : 'dot-downgrade';
    const changeLabel = isUpgrade ? '→ Premium' : '→ Free';
    return `
      <div class="activity-item">
        <div class="activity-dot ${dotClass}"></div>
        <div class="activity-info">
          <div class="activity-name">${escHtml(a.name || a.email)}</div>
          <div class="activity-meta">${escHtml(a.from_tier)} ${changeLabel} · ${escHtml(a.reason || '')}</div>
        </div>
        <div class="activity-time">${relTime(a.created_at)}</div>
      </div>
    `;
  }).join('');
}

function renderWebhookSummary(stats) {
  const el = document.getElementById('webhookSummary');
  el.innerHTML = `
    <div class="stat-row"><span class="stat-label">Total events received</span><span class="stat-value">${stats.total ?? 0}</span></div>
    <div class="stat-row"><span class="stat-label">Successfully processed</span><span class="stat-value" style="color:var(--green-text)">${stats.processed ?? 0}</span></div>
    <div class="stat-row"><span class="stat-label">Failed (will retry)</span><span class="stat-value" style="color:var(--red-text)">${stats.failed ?? 0}</span></div>
    <div class="stat-row"><span class="stat-label">Skipped (unhandled type)</span><span class="stat-value" style="color:var(--text-faint)">${stats.skipped ?? 0}</span></div>
  `;
}

async function loadWebhooks() {
  const url = '/api/webhook-events' + (currentWebhookFilter ? `?status=${currentWebhookFilter}` : '');
  try {
    const res = await fetch(url);
    const { events } = await res.json();
    const tbody = document.getElementById('webhookTableBody');
    if (!events.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">No events found</td></tr>'; return; }

    tbody.innerHTML = events.map(e => `
      <tr>
        <td><span class="event-id" title="${escHtml(e.event_id)}">${escHtml(e.event_id)}</span></td>
        <td><span class="event-type">${escHtml(e.event_type)}</span></td>
        <td>${statusBadge(e.status)}</td>
        <td class="timestamp">${e.duration_ms != null ? e.duration_ms + 'ms' : '—'}</td>
        <td class="timestamp">${relTime(e.processed_at)}</td>
      </tr>
    `).join('');
    document.getElementById('lastUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch(err) { console.error(err); }
}

async function loadMembers() {
  const params = new URLSearchParams();
  if (currentTierFilter) params.set('tier', currentTierFilter);
  const search = document.getElementById('memberSearch')?.value.trim();
  if (search) params.set('search', search);

  try {
    const res = await fetch('/api/users?' + params);
    const { users } = await res.json();
    const tbody = document.getElementById('memberTableBody');
    if (!users.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">No members found</td></tr>'; return; }

    tbody.innerHTML = users.map(u => `
      <tr>
        <td>
          <div class="member-info">
            <span class="member-name">${escHtml(u.name)}</span>
            <span class="member-email">${escHtml(u.email)}</span>
          </div>
        </td>
        <td>${tierBadge(u.tier)}</td>
        <td>${u.subscription_status ? statusBadge(u.subscription_status) : '<span style="color:var(--text-faint)">—</span>'}</td>
        <td class="timestamp">${u.current_period_end ? unixToDate(u.current_period_end) : '—'}</td>
        <td class="timestamp">${u.premium_since ? unixToDate(u.premium_since) : '—'}</td>
      </tr>
    `).join('');
    document.getElementById('lastUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch(err) { console.error(err); }
}

async function loadHistory() {
  try {
    const res = await fetch('/api/membership-history');
    const { history } = await res.json();
    const tbody = document.getElementById('historyTableBody');
    if (!history.length) { tbody.innerHTML = '<tr><td colspan="4" class="empty">No tier changes recorded yet</td></tr>'; return; }

    tbody.innerHTML = history.map(h => `
      <tr>
        <td>
          <div class="member-info">
            <span class="member-name">${escHtml(h.name || '—')}</span>
            <span class="member-email">${escHtml(h.email || '—')}</span>
          </div>
        </td>
        <td>
          <div class="tier-change">
            ${tierBadge(h.from_tier)}
            <span class="tier-arrow">→</span>
            ${tierBadge(h.to_tier)}
          </div>
        </td>
        <td><span class="event-type">${escHtml(h.reason || '—')}</span></td>
        <td class="timestamp">${relTime(h.created_at)}</td>
      </tr>
    `).join('');
    document.getElementById('lastUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch(err) { console.error(err); }
}

async function loadAnalytics() {
  try {
    const res = await fetch('/api/analytics-events');
    const { events } = await res.json();
    const tbody = document.getElementById('analyticsTableBody');
    if (!events.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">No analytics events recorded yet</td></tr>'; return; }

    tbody.innerHTML = events.map(e => {
      let props = '';
      try {
        const p = JSON.parse(e.properties || '{}');
        props = Object.entries(p).filter(([k]) => k !== 'timestamp').slice(0, 3).map(([k,v]) => `${k}: ${v}`).join(', ');
      } catch(_) {}
      return `
        <tr>
          <td><span class="event-type">${escHtml(e.event_name)}</span></td>
          <td>
            <div class="member-info">
              <span class="member-name">${escHtml(e.name || '—')}</span>
              <span class="member-email">${escHtml(e.email || '—')}</span>
            </div>
          </td>
          <td><span class="props-cell" title="${escHtml(e.properties || '')}">${escHtml(props)}</span></td>
          <td>${statusBadge(e.status)}</td>
          <td class="timestamp">${relTime(e.sent_at)}</td>
        </tr>
      `;
    }).join('');
    document.getElementById('lastUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch(err) { console.error(err); }
}

// ── Helpers ──────────────────────────────────────────────────────

function escHtml(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function relTime(ts) {
  if (!ts) return '—';
  const sec = Math.floor(Date.now() / 1000) - Number(ts);
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec/60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec/3600)}h ago`;
  return new Date(Number(ts) * 1000).toLocaleDateString();
}

function unixToDate(ts) {
  return new Date(Number(ts) * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function statusBadge(status) {
  const map = {
    processed: 'green', active: 'green', trialing: 'blue',
    failed: 'red', past_due: 'red', unpaid: 'red', canceled: 'red',
    skipped: 'gray', queued: 'gray', incomplete: 'gray',
    sent: 'green', processing: 'blue',
    'cancel_at_period_end': 'amber',
  };
  const cls = map[status] || 'gray';
  return `<span class="badge badge-${cls}">${escHtml(status)}</span>`;
}

function tierBadge(tier) {
  return tier === 'premium'
    ? '<span class="badge badge-amber">premium</span>'
    : '<span class="badge badge-gray">free</span>';
}

// ── Init ─────────────────────────────────────────────────────────

loadOverview();
// Auto-refresh every 15 seconds
setInterval(loadCurrentTab, 15000);
