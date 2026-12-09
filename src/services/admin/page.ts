/** The /admin dashboard: one static page that reads /admin/api/* and renders with plain DOM + SVG. */
import { esc } from '../../core/http';

export function loginPage(error = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Banda Property marketing</title>
<style>body{font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f4f5f7}
form{background:#fff;padding:24px;border-radius:12px;box-shadow:0 2px 10px #0001;display:grid;gap:10px;width:300px}
input,button{font:inherit;padding:8px;border-radius:6px;border:1px solid #ccc}button{background:#0b6e4f;color:#fff;border:0;cursor:pointer}
.err{color:#b00020}</style></head><body>
<form method="post" action="/admin/login"><b>Banda Property marketing</b>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<input type="password" name="token" placeholder="Admin token" autocomplete="current-password" required>
<button>Sign in</button></form></body></html>`;
}

export function dashboardPage(o: { dryRun: boolean; environment: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Marketing · Banda Property</title>
<style>
  :root{--ink:#1d2433;--muted:#667085;--line:#e4e7ec;--bg:#f6f7f9;--card:#fff;--brand:#0b6e4f;--warn:#b54708;--bad:#b42318}
  *{box-sizing:border-box} body{margin:0;font:14px/1.45 system-ui,sans-serif;color:var(--ink);background:var(--bg)}
  header{background:var(--card);border-bottom:1px solid var(--line);padding:12px 20px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;position:sticky;top:0;z-index:2}
  header h1{font-size:17px;margin:0;margin-right:auto} .pill{font-size:12px;padding:2px 8px;border-radius:99px;background:#fef0c7;color:var(--warn)}
  .pill.live{background:#d1fadf;color:var(--brand)} select,button,input{font:inherit;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:#fff}
  button{cursor:pointer} button.primary{background:var(--brand);color:#fff;border-color:var(--brand)} button:disabled{opacity:.5;cursor:default}
  main{padding:20px;display:grid;gap:16px;max-width:1300px;margin:0 auto}
  .kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px}
  .kpi,.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}
  .kpi .v{font-size:24px;font-weight:650} .kpi .l{color:var(--muted);font-size:12px}
  .grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px} @media(max-width:900px){.grid2{grid-template-columns:1fr}}
  h2{font-size:15px;margin:0 0 10px} table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top} th{color:var(--muted);font-weight:500}
  td.n,th.n{text-align:right;font-variant-numeric:tabular-nums} .muted{color:var(--muted)} .bad{color:var(--bad)}
  .st{font-size:12px;padding:1px 7px;border-radius:99px;background:#eef2f6} .st.active,.st.published{background:#d1fadf;color:var(--brand)}
  .st.awaiting_approval,.st.scheduled{background:#fef0c7;color:var(--warn)} .st.failed,.st.rejected{background:#fee4e2;color:var(--bad)}
  .actions button{padding:3px 8px;font-size:12px;margin:1px} .funnel{display:grid;gap:6px}
  .bar{height:22px;background:var(--brand);border-radius:6px;color:#fff;font-size:12px;padding:2px 8px;white-space:nowrap;min-width:fit-content}
  svg text{font-size:10px;fill:var(--muted)} #toast{position:fixed;bottom:16px;right:16px;background:var(--ink);color:#fff;padding:10px 14px;border-radius:8px;display:none;max-width:420px}
  form.inline{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
</style></head><body>
<header><h1>Banda Property · Marketing</h1>
  <span class="pill ${o.dryRun ? '' : 'live'}">${o.dryRun ? 'DRY RUN: nothing is published or spent' : 'LIVE'}</span>
  <span class="muted">${esc(o.environment)}</span>
  <select id="days"><option value="7">Last 7 days</option><option value="30" selected>Last 30 days</option><option value="90">Last 90 days</option></select>
  <button id="refresh">Refresh</button>
</header>
<main>
  <section class="kpis" id="kpis"></section>
  <section class="grid2">
    <div class="card"><h2>Leads per day</h2><div id="leadChart"></div></div>
    <div class="card"><h2>Ad spend per day (₹)</h2><div id="spendChart"></div></div>
  </section>
  <section class="grid2">
    <div class="card"><h2>Funnel</h2><div class="funnel" id="funnel"></div></div>
    <div class="card"><h2>Leads by channel</h2><table id="channels"></table></div>
  </section>
  <section class="card">
    <h2>Campaigns (Click-to-WhatsApp)</h2>
    <form class="inline" id="propose"><label>Listing <select id="ref"></select></label>
      <label>₹/day <input id="budget" type="number" min="50" step="10" style="width:90px" placeholder="auto"></label>
      <label>days <input id="adDays" type="number" min="1" max="30" style="width:70px" placeholder="7"></label>
      <button class="primary">Propose ad</button>
      <span class="muted" id="cap"></span>
      <span style="margin-left:auto"></span><button type="button" id="guard">Run ads check now</button></form>
    <div style="overflow-x:auto;margin-top:10px"><table id="campaigns"></table></div>
  </section>
  <section class="grid2">
    <div class="card"><h2>Social posts by platform</h2><table id="social"></table>
      <div style="margin-top:10px"><button id="publish">Publish due posts now</button></div></div>
    <div class="card"><h2>Top listings by leads</h2><table id="listings"></table></div>
  </section>
  <section class="card"><h2>Recent posts</h2><div style="overflow-x:auto"><table id="recent"></table></div></section>
  <section class="grid2">
    <div class="card"><h2>WhatsApp</h2><div id="wa"></div></div>
    <div class="card"><h2>AI usage</h2><table id="ai"></table></div>
  </section>
</main>
<div id="toast"></div>
<script>
const $ = (s) => document.querySelector(s);
const inr = (v) => v == null ? '–' : '₹' + Math.round(v).toLocaleString('en-IN');
const num = (v) => (v ?? 0).toLocaleString('en-IN');
const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => (t.style.display = 'none'), 4000); }
async function api(path, opts = {}) {
  const res = await fetch('/admin/api' + path, { ...opts, headers: { 'content-type': 'application/json', 'x-admin': '1', ...(opts.headers || {}) } });
  if (res.status === 401) { location.reload(); throw new Error('signed out'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok && data.message) toast(data.message);
  return data;
}
function table(el, head, rows) {
  el.innerHTML = '<tr>' + head.map((h) => '<th' + (h.n ? ' class="n"' : '') + '>' + h.t + '</th>').join('') + '</tr>' +
    (rows.length ? rows.map((r) => '<tr>' + r.map((c, i) => '<td' + (head[i].n ? ' class="n"' : '') + '>' + c + '</td>').join('') + '</tr>').join('') : '<tr><td colspan="' + head.length + '" class="muted">No data yet</td></tr>');
}
function bars(el, series, key, label) {
  if (!series.length) { el.innerHTML = '<div class="muted">No data yet</div>'; return; }
  const W = 560, H = 150, pad = 22, max = Math.max(1, ...series.map((d) => d[key]));
  const bw = (W - pad) / series.length;
  const rects = series.map((d, i) => {
    const h = (d[key] / max) * (H - pad);
    return '<rect x="' + (pad + i * bw + 1) + '" y="' + (H - pad - h) + '" width="' + Math.max(1, bw - 2) + '" height="' + h + '" fill="#0b6e4f" rx="2"><title>' + d.date + ': ' + label(d[key]) + '</title></rect>';
  }).join('');
  const first = series[0].date, last = series[series.length - 1].date;
  el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img">' + rects +
    '<text x="' + pad + '" y="' + (H - 6) + '">' + first + '</text><text x="' + (W - 60) + '" y="' + (H - 6) + '">' + last + '</text>' +
    '<text x="0" y="10">' + label(max) + '</text></svg>';
}
function actionButtons(c) {
  const b = [];
  if (c.status === 'awaiting_approval' && c.approvalId) b.push(['approve', 'Approve'], ['reject', 'Reject']);
  if (c.status === 'active') b.push(['pause', 'Pause']);
  if (c.status === 'paused') b.push(['resume', 'Resume']);
  return b.map(([a, t]) => '<button data-id="' + c.id + '" data-act="' + a + '">' + t + '</button>').join('');
}
async function load() {
  const days = $('#days').value;
  const o = await api('/overview?days=' + days);
  const a = o.ads, l = o.leads;
  $('#kpis').innerHTML = [
    ['Leads', num(l.total)], ['Hot (handed off)', num(l.hot)], ['Closed', num(l.closed)], ['New contacts', num(o.contacts.new)],
    ['Ad spend', inr(a.spendInr)], ['Ad chats', num(a.conversations)], ['Cost per lead', inr(a.costPerLeadInr)],
    ['Posts published', num(o.social.byPlatform.reduce((s, p) => s + p.published, 0))],
  ].map(([k, v]) => '<div class="kpi"><div class="v">' + v + '</div><div class="l">' + k + '</div></div>').join('');
  bars($('#leadChart'), l.daily, 'leads', (v) => v + ' leads');
  bars($('#spendChart'), a.daily, 'spendInr', inr);
  const f = o.funnel, steps = [['Contacts', f.contacts], ['Leads', f.leads], ['Qualified', f.qualified], ['Handed off', f.handedOff], ['Closed', f.closed]];
  const fmax = Math.max(1, ...steps.map((s) => s[1]));
  $('#funnel').innerHTML = steps.map(([k, v]) => '<div class="bar" style="width:' + Math.max(8, (v / fmax) * 100) + '%">' + k + ': ' + num(v) + '</div>').join('');
  table($('#channels'), [{ t: 'Channel' }, { t: 'Leads', n: 1 }, { t: 'Hot', n: 1 }, { t: 'Closed', n: 1 }, { t: 'Hot rate', n: 1 }],
    l.byChannel.map((c) => [escH(c.channel), num(c.leads), num(c.hot), num(c.closed), c.leads ? Math.round((100 * c.hot) / c.leads) + '%' : '–']));
  table($('#listings'), [{ t: 'Listing' }, { t: 'Leads', n: 1 }, { t: 'Hot', n: 1 }], l.topListings.map((r) => [escH(r.listingRef), num(r.leads), num(r.hot)]));
  table($('#social'), [{ t: 'Platform' }, { t: 'Published', n: 1 }, { t: 'Scheduled', n: 1 }, { t: 'Dry run', n: 1 }, { t: 'Skipped', n: 1 }, { t: 'Failed', n: 1 }],
    o.social.byPlatform.map((p) => [escH(p.platform), num(p.published), num(p.scheduled), num(p.dryRun), num(p.skipped), p.failed ? '<span class="bad">' + p.failed + '</span>' : '0']));
  table($('#recent'), [{ t: 'When' }, { t: 'Listing' }, { t: 'Platform' }, { t: 'Kind' }, { t: 'Status' }, { t: 'Note' }],
    o.social.recent.map((p) => [escH((p.at || '').slice(0, 16).replace('T', ' ')), escH(p.listingRef), escH(p.platform), escH(p.kind),
      '<span class="st ' + escH(p.status) + '">' + escH(p.status) + '</span>', p.permalink ? '<a href="' + escH(p.permalink) + '" target="_blank" rel="noopener">open</a>' : '<span class="muted">' + escH(p.error || '') + '</span>']));
  $('#cap').textContent = 'Budget in use ' + inr(a.committedDailyInr) + ' of ' + inr(a.capDailyInr) + '/day';
  table($('#campaigns'), [{ t: 'Listing' }, { t: 'Headline' }, { t: 'Status' }, { t: '₹/day', n: 1 }, { t: 'Days', n: 1 }, { t: 'Spend', n: 1 }, { t: 'Chats', n: 1 }, { t: 'Leads', n: 1 }, { t: 'Hot', n: 1 }, { t: 'CPL', n: 1 }, { t: 'Ends' }, { t: '' }],
    a.campaigns.map((c) => [escH(c.listingRef), escH(c.headline), '<span class="st ' + escH(c.status) + '">' + escH(c.status) + '</span>' + (c.pauseReason || c.error ? '<div class="muted">' + escH(c.pauseReason || c.error) + '</div>' : ''),
      num(c.dailyBudgetInr), num(c.days), inr(c.spendInr), num(c.conversations), num(c.leads), num(c.hotLeads), inr(c.costPerLeadInr), escH((c.endsAt || '').slice(0, 10)), '<span class="actions">' + actionButtons(c) + '</span>']));
  $('#wa').innerHTML = 'Template messages this month: <b>' + num(o.whatsapp.templatesThisMonth) + '</b> of ' + num(o.whatsapp.templateCap) + '<br>Send failures in period: <b>' + num(o.whatsapp.sendFailures) + '</b><br>Opted in to alerts: <b>' + num(o.contacts.optedIn) + '</b> · Sent STOP: <b>' + num(o.contacts.stopped) + '</b>';
  table($('#ai'), [{ t: 'Provider' }, { t: 'Calls', n: 1 }, { t: 'Failed', n: 1 }], o.ai.byProvider.map((p) => [escH(p.provider), num(p.calls), num(p.failed)]));
}
async function loadListings() {
  const ls = await api('/listings');
  $('#ref').innerHTML = ls.map((l) => '<option value="' + escH(l.ref) + '">' + escH(l.ref + ' · ' + (l.title || '') + (l.photos ? '' : ' (no photo)')) + '</option>').join('');
}
$('#campaigns').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  if (b.dataset.act === 'approve' && !confirm('Approve this campaign? With DRY RUN off it starts spending.')) return;
  b.disabled = true;
  const r = await api('/campaigns/' + b.dataset.id + '/' + b.dataset.act, { method: 'POST' });
  toast(r.message || (r.ok ? 'done' : 'failed')); load();
});
$('#propose').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { ref: $('#ref').value, dailyBudgetInr: Number($('#budget').value) || undefined, days: Number($('#adDays').value) || undefined };
  const r = await api('/ads/propose', { method: 'POST', body: JSON.stringify(body) });
  toast(r.message || 'done'); load();
});
$('#guard').onclick = async () => { const r = await api('/ads/guard', { method: 'POST' }); toast(r.notes && r.notes.length ? r.notes.join(' | ') : 'Ads checked, nothing changed'); load(); };
$('#publish').onclick = async () => { const r = await api('/social/publish-due', { method: 'POST' }); toast('Published ' + (r.published ?? 0) + ', deferred ' + (r.deferred ?? 0) + ', failed ' + (r.failed ?? 0)); load(); };
$('#refresh').onclick = load; $('#days').onchange = load;
load(); loadListings();
</script></body></html>`;
}
