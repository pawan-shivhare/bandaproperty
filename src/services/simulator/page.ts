/** The /dev/chat page: buyer and owner panes side by side, polling the simulated chat log. */
import { esc } from '../../core/http';

export function chatPage(o: { buyer: string; owner: string; prefill: string }): string {
  return `<!doctype html>
<html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>WhatsApp simulator · Banda Property (local)</title>
<style>
  *{box-sizing:border-box} body{margin:0;font:14px/1.4 system-ui,sans-serif;background:#ece5dd;color:#111}
  header{background:#075e54;color:#fff;padding:10px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
  header b{font-size:16px} header button{background:#128c7e;color:#fff;border:0;border-radius:6px;padding:6px 10px;cursor:pointer}
  header a{color:#dcf8c6} #status{font-size:12px;opacity:.85}
  main{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:12px;height:calc(100vh - 52px)}
  @media(max-width:800px){main{grid-template-columns:1fr;height:auto}}
  .pane{background:#fff;border-radius:10px;display:flex;flex-direction:column;min-height:420px;overflow:hidden}
  .top{padding:8px 10px;border-bottom:1px solid #ddd;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
  .top input{width:140px} .top .who{font-weight:600;margin-right:auto}
  .log{flex:1;overflow-y:auto;padding:10px;background:#e5ddd5;display:flex;flex-direction:column;gap:6px}
  .m{max-width:80%;padding:6px 9px;border-radius:8px;white-space:pre-wrap;word-wrap:break-word;box-shadow:0 1px 1px #0002}
  .in{align-self:flex-end;background:#dcf8c6} .out{align-self:flex-start;background:#fff}
  .m small{display:block;font-size:11px;color:#666;margin-top:2px} .m img,.m video{max-width:240px;border-radius:6px;display:block}
  .btns{display:flex;gap:4px;flex-wrap:wrap;margin-top:6px} .btns button{border:1px solid #128c7e;background:#fff;color:#128c7e;border-radius:14px;padding:3px 10px;cursor:pointer}
  .tag{font-size:11px;color:#075e54;font-weight:600}
  form{display:flex;gap:6px;padding:8px;border-top:1px solid #ddd;align-items:center;flex-wrap:wrap}
  form textarea{flex:1;min-width:160px;resize:vertical;min-height:38px;padding:6px}
  form button{background:#128c7e;color:#fff;border:0;border-radius:6px;padding:8px 12px;cursor:pointer}
  .small{font-size:12px;color:#555}
</style></head><body>
<header><b>WhatsApp simulator</b><span class="small" style="color:#dcf8c6">local only · DRY_RUN · nothing is sent</span>
  <button data-cron="*/10 * * * *">Run 10-min cron</button><button data-cron="30 3 * * *">Run daily cron</button>
  <a href="/" target="_blank">Open site</a><span id="status"></span></header>
<main>
  ${pane('buyer', 'Buyer', o.buyer, o.prefill)}
  ${pane('owner', 'Owner (Rajaram ji)', o.owner, '')}
</main>
<script>
const $ = (s, el = document) => el.querySelector(s);
const status = (t) => { $('#status').textContent = t; };
const panes = [...document.querySelectorAll('.pane')];
const seen = new Map();

function render(m) {
  const b = m.body || {}, div = document.createElement('div');
  div.className = 'm ' + m.direction;
  const add = (el) => div.appendChild(el);
  const p = (t) => { const s = document.createElement('div'); s.textContent = t; return s; };
  switch (b.kind) {
    case 'text': add(p(b.body)); break;
    case 'buttons': {
      add(p(b.body));
      const row = document.createElement('div'); row.className = 'btns';
      for (const x of b.buttons || []) { const bt = document.createElement('button'); bt.textContent = x.title; bt.onclick = () => send(div.closest('.pane'), { buttonId: x.id, text: x.title }); row.appendChild(bt); }
      add(row); break;
    }
    case 'button': add(p('▶ ' + b.body)); break;
    case 'image': case 'video': {
      if (b.url) { const el = document.createElement(b.kind === 'image' ? 'img' : 'video'); el.src = b.url; if (b.kind === 'video') el.controls = true; add(el); }
      if (b.caption) add(p(b.caption)); break;
    }
    case 'audio': { const t = document.createElement('div'); t.className = 'tag'; t.textContent = b.voice ? '🎤 voice note' : '🎵 audio'; add(t); if (b.url) { const a = document.createElement('audio'); a.controls = true; a.src = b.url; add(a); } break; }
    case 'document': add(p('📄 ' + (b.filename || 'document'))); break;
    case 'contact': add(p('👤 ' + b.name + '\\n' + b.phone)); break;
    case 'template': { const t = document.createElement('div'); t.className = 'tag'; t.textContent = 'template: ' + b.name; add(t); add(p((b.params || []).join('\\n'))); break; }
    default: add(p(JSON.stringify(b)));
  }
  const s = document.createElement('small'); s.textContent = new Date(m.created_at).toLocaleTimeString(); add(s);
  return div;
}

async function poll(pane) {
  const phone = $('.phone', pane).value.replace(/\\D/g, '');
  if (!phone) return;
  const key = pane.dataset.role + phone;
  try {
    const res = await fetch('/dev/chat/messages?phone=' + phone);
    if (!res.ok) return;
    const msgs = await res.json(), log = $('.log', pane);
    if (seen.get(key + ':phone') !== phone) { log.innerHTML = ''; seen.set(key + ':phone', phone); seen.set(key, 0); }
    const n = seen.get(key) || 0;
    if (msgs.length < n) { log.innerHTML = ''; seen.set(key, 0); return poll(pane); }
    for (const m of msgs.slice(n)) log.appendChild(render(m));
    if (msgs.length > n) log.scrollTop = log.scrollHeight;
    seen.set(key, msgs.length);
  } catch (e) { status('poll failed: ' + e.message); }
}

async function send(pane, extra) {
  const fd = new FormData();
  fd.set('phone', $('.phone', pane).value);
  fd.set('name', pane.dataset.role === 'owner' ? 'Rajaram' : 'Test Buyer');
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) fd.set(k, v);
  status('sending…');
  const res = await fetch('/dev/chat/send', { method: 'POST', body: fd });
  status(res.ok ? 'sent, bot replies in a few seconds' : 'error ' + res.status + ': ' + (await res.text()));
  poll(pane);
}

for (const pane of panes) {
  const form = $('form', pane), ta = $('textarea', pane), file = $('.file', pane);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = file.files[0];
    if (f) await send(pane, { file: f, text: ta.value, voice: $('.voice', pane).checked ? '1' : '0' });
    else if (ta.value.trim()) await send(pane, { text: ta.value });
    ta.value = ''; file.value = '';
  };
  ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } };
  $('.reset', pane).onclick = async () => {
    const fd = new FormData(); fd.set('phone', $('.phone', pane).value);
    await fetch('/dev/chat/reset', { method: 'POST', body: fd }); poll(pane);
  };
  $('.phone', pane).onchange = () => poll(pane);
  poll(pane);
}
setInterval(() => panes.forEach(poll), 1500);

for (const b of document.querySelectorAll('[data-cron]')) b.onclick = async () => {
  status('running cron ' + b.dataset.cron + '…');
  const res = await fetch('/__scheduled?cron=' + encodeURIComponent(b.dataset.cron));
  status(res.ok ? 'cron ' + b.dataset.cron + ' done' : 'cron failed: ' + res.status);
  panes.forEach(poll);
};
</script></body></html>`;
}

function pane(role: string, title: string, phone: string, prefill: string): string {
  return `<section class="pane" data-role="${role}">
    <div class="top"><span class="who">${esc(title)}</span>
      <label class="small">phone <input class="phone" value="${esc(phone)}"></label>
      <button type="button" class="reset" title="Clear this chat log">Clear</button></div>
    <div class="log"></div>
    <form><textarea placeholder="Type a message (Enter to send)">${esc(prefill)}</textarea>
      <input type="file" class="file" accept="image/*,video/*,audio/*,application/pdf">
      <label class="small"><input type="checkbox" class="voice" checked> audio as voice note</label>
      <button>Send</button></form>
  </section>`;
}
