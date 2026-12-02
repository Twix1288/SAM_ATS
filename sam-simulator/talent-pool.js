/**
 * HALF 2 — stands in for Sam's talent-pool API, which is not live yet (404 on 2026-11-05).
 *
 * Accepts exactly the two calls docs/talent-pool-contract.md asks Sam to build, with the same
 * bearer token and the same checks, so the integration runs here exactly as it will against
 * app.launchsam.com:
 *
 *   PUT    /api/v1/talent-pool/profiles          upsert, keyed on `key`
 *   DELETE /api/v1/talent-pool/profiles/{key}    404 when absent, which the client treats as done
 *
 * And a page that shows the pool filling, live: GET /. Grading is Sam's engine and is not
 * imitated here — the page says where it happens instead of inventing a score.
 *
 * Profiles hold candidates' résumés and contact details, so this listens on 127.0.0.1 only,
 * keeps everything in memory, and the page builds its DOM from text, never from HTML.
 */
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createAgent } from './chat.js';

const MAX_BODY = 25 * 1024 * 1024;   // a base64 résumé of ~18 MB
const PROFILES = '/api/v1/talent-pool/profiles';

/**
 * @param {object} options
 * @param {string} options.token        the bearer token the integration sends
 * @param {string} [options.applyUrl]   shown on the page: where to apply
 * @param {object} [options.ashby]      chat edits also go to Ashby — see chat.js
 */
export function createTalentPoolServer({ token, applyUrl = null, ashby = null }) {
  if (!token) throw new Error('The stand-in needs the bearer token the integration will send.');
  const pool = new Map();     // key → { profile, receivedAt, updates, notes }
  const events = [];          // newest last: { at, kind, key, name, job, via, detail }

  const authorised = (req) => {
    const given = Buffer.from(String(req.headers.authorization ?? ''));
    const want = Buffer.from(`Bearer ${token}`);
    return given.length === want.length && timingSafeEqual(given, want);
  };
  const log = (kind, key, profile, via, detail = null) => {
    events.push({ at: new Date().toISOString(), kind, key, name: profile?.person_name ?? null, job: profile?.applied_for?.title ?? null, via, detail });
    if (events.length > 200) events.shift();
  };

  // One store, written by the API and by the chat alike, behind the same validation.
  const store = (incoming, via, detail) => {
    const { notes, ...profile } = incoming;
    const reason = invalid(profile);
    if (reason) throw Object.assign(new Error(reason), { status: 400 });
    const was = pool.get(profile.key);
    pool.set(profile.key, {
      profile,
      receivedAt: new Date().toISOString(),
      updates: (was?.updates ?? 0) + (was ? 1 : 0),
      notes: notes ?? was?.notes ?? [],
    });
    log(was ? 'updated' : 'stored', profile.key, profile, via, detail);
    return !was;
  };
  const drop = (key, via, detail) => {
    const was = pool.get(key);
    if (!was) return false;
    pool.delete(key);
    log('removed', key, was.profile, via, detail);
    return true;
  };
  const agent = createAgent({
    ashby,
    people: () => [...pool.values()].map((e) => ({ ...e.profile, notes: e.notes })),
    upsert: (profile, detail) => store(profile, 'chat', detail),
    remove: (key, detail) => drop(key, 'chat', detail),
    addNote: (key, text) => {
      const e = pool.get(key);
      pool.set(key, { ...e, notes: [...e.notes, { text, at: new Date().toISOString() }] });
      log('updated', key, e.profile, 'chat', `note: ${text}`);
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');   // throws on "//": answered below, not fatal
      if (url.pathname.startsWith('/api/v1/')) {
        if (!authorised(req)) return json(res, 401, { error: 'unauthorized', reason: 'bearer token missing or wrong' });
        const key = url.pathname.startsWith(`${PROFILES}/`) ? decodeURIComponent(url.pathname.slice(PROFILES.length + 1)) : null;
        if (req.method === 'PUT' && url.pathname === PROFILES) {
          const profile = await readJson(req);
          const reason = invalid(profile);
          if (reason) return json(res, 400, { error: 'invalid_profile', reason });
          const created = store(profile, 'integration');
          return json(res, 200, { key: profile.key, stored: true, created });
        }
        if (req.method === 'DELETE' && key) {
          agent.forget(key);
          return drop(key, 'integration')
            ? json(res, 200, { key, removed: true })
            : json(res, 404, { error: 'not_found', reason: 'no profile with that key' });
        }
        // Not in the contract Sam was asked for; here so a demo can show the store changed.
        if (req.method === 'GET' && key) {
          const e = pool.get(key);
          return e ? json(res, 200, view(e))
            : json(res, 404, { error: 'not_found', reason: 'no profile with that key' });
        }
        return json(res, 404, { error: 'not_found', reason: `${req.method} ${url.pathname}` });
      }

      // The page and the chat are for this machine only. A page on another site can still make
      // the browser send requests here, so the chat takes only JSON from this page's own origin:
      // a cross-site form cannot send JSON, and a cross-site fetch carries its own Origin.
      if (!sameHost(req)) return json(res, 403, { error: 'forbidden', reason: 'open this page at localhost' });
      if (req.method === 'POST' && url.pathname === '/chat') {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'forbidden', reason: 'cross-origin' });
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(res, 415, { error: 'json_only' });
        const { message } = await readJson(req, 4096);
        if (typeof message !== 'string' || !message.trim()) return json(res, 400, { error: 'empty' });
        return json(res, 200, { reply: await agent.handle(message.slice(0, 500)) });
      }
      if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
      if (url.pathname === '/') return send(res, 200, 'text/html; charset=utf-8', PAGE);
      if (url.pathname === '/app.js') return send(res, 200, 'text/javascript; charset=utf-8', APP);
      if (url.pathname === '/state') return json(res, 200, { applyUrl, pool: [...pool.values()].map(view), events });
      if (url.pathname === '/resume') return resume(res, pool.get(url.searchParams.get('key') ?? ''));
      return send(res, 404, 'text/plain', 'Not found');
    } catch (err) {
      return json(res, err.status ?? (err.code === 'ERR_INVALID_URL' ? 400 : 500), { error: 'bad_request', reason: err.message });
    }
  });
  return server;
}

/** Guards against DNS rebinding: a hostile name pointed at 127.0.0.1 arrives with its own Host. */
const sameHost = (req) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(String(req.headers.host ?? ''));

/** What Sam would refuse. Mirrors the contract: a key, a person, and a real Yes. */
function invalid(p) {
  if (!p || typeof p !== 'object') return 'body must be a JSON object';
  if (typeof p.key !== 'string' || !/^ashby:[^:]+:.+$/.test(p.key)) return 'key must be ashby:{company}:{person}';
  if (p.consent?.answered_yes !== true) return 'consent.answered_yes must be true — Sam keeps only people who said yes';
  if (!p.consent?.question || !p.consent?.answered_at) return 'consent must say which question was answered, and when';
  if (p.resume && (typeof p.resume.base64 !== 'string' || !p.resume.sha256)) return 'resume needs base64 and sha256';
  return null;
}

/** The page's view of a profile: everything but the résumé bytes. */
const view = ({ profile, receivedAt, updates, notes }) => ({
  ...profile,
  notes,
  resume: profile.resume ? { ...profile.resume, base64: undefined, bytes: Buffer.from(profile.resume.base64, 'base64').length } : null,
  receivedAt,
  updates,
});

function resume(res, entry) {
  const r = entry?.profile.resume;
  if (!r) return send(res, 404, 'text/plain', 'No résumé');
  const pdf = r.content_type === 'application/pdf';
  const filename = String(r.filename ?? 'resume').replace(/[^\w.\- ]+/g, '_');
  res.writeHead(200, {
    'content-type': pdf ? 'application/pdf' : 'application/octet-stream',
    'content-disposition': `${pdf ? 'inline' : 'attachment'}; filename="${filename}"`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  res.end(Buffer.from(r.base64, 'base64'));
}

function readJson(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    // An oversized body is drained, not cut off, so the client still gets its 413.
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= max) chunks.push(c); });
    req.on('end', () => {
      if (size > max) return reject(Object.assign(new Error('body too large'), { status: 413 }));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('body is not JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};
const send = (res, status, type, body) => { res.writeHead(status, { 'content-type': type, ...HEADERS }); res.end(body); };
const json = (res, status, body) => send(res, status, 'application/json', JSON.stringify(body));

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Sam · Talent pool</title>
<style>
  :root{--ink:#14201c;--soft:#51605b;--faint:#8a9792;--rule:#e3e8e6;--bg:#f6f8f7;--card:#fff;
    --sam:#0f766e;--sam-soft:#e6f4f1;--out:#b42318;--out-soft:#fdecea;--new:#fff8e1}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}
  header{background:#0b2e2a;color:#fff;padding:16px 28px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
  .logo{width:34px;height:34px;border-radius:9px;background:var(--sam);display:grid;place-items:center;font-weight:700}
  header h1{margin:0;font-size:18px} header .sub{color:#a7c4bf;font-size:12.5px}
  .live{margin-left:auto;display:flex;align-items:center;gap:8px;font-size:12.5px;color:#cfe3df}
  .dot{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 0 0 #34d39988;animation:pulse 2s infinite}
  @keyframes pulse{70%{box-shadow:0 0 0 8px #34d39900}100%{box-shadow:0 0 0 0 #34d39900}}
  main{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:24px;padding:24px 28px;max-width:1400px;margin:0 auto}
  @media (max-width:900px){main{grid-template-columns:1fr;padding:16px}}
  .stats{display:flex;gap:12px;margin-bottom:18px;flex-wrap:wrap}
  .stat{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:10px 16px;min-width:130px}
  .stat b{display:block;font-size:24px;line-height:1.2} .stat span{color:var(--soft);font-size:12px}
  .apply{background:var(--sam-soft);border:1px solid #b9ddd6;border-radius:10px;padding:10px 16px;font-size:13px;flex:1;min-width:260px}
  .apply a{color:var(--sam);font-weight:600;word-break:break-all}
  .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:16px}
  .card{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:18px;transition:background 1.5s,box-shadow 1.5s}
  .card.fresh{background:var(--new);box-shadow:0 0 0 3px #f5c54266}
  .who{display:flex;gap:12px;align-items:center}
  .av{width:42px;height:42px;border-radius:50%;background:var(--sam-soft);color:var(--sam);display:grid;place-items:center;font-weight:700;flex:none}
  .who h2{margin:0;font-size:16px} .who .role{color:var(--soft);font-size:12.5px}
  .consent{margin:12px 0;background:var(--sam-soft);color:#0b4f49;border-radius:8px;padding:8px 10px;font-size:12.5px}
  .consent b{color:var(--sam)}
  dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;margin:0;font-size:12.5px}
  dt{color:var(--faint)} dd{margin:0;word-break:break-word}
  .answers{margin-top:10px;border-top:1px solid var(--rule);padding-top:10px}
  .resume{display:flex;align-items:center;gap:8px;margin-top:12px;font-size:12.5px}
  .resume a{color:var(--sam);font-weight:600;text-decoration:none} .mono{font-family:ui-monospace,Menlo,monospace;color:var(--faint);font-size:11px}
  .grade{margin-top:12px;border:1px dashed var(--rule);border-radius:8px;padding:8px 10px;color:var(--soft);font-size:12px}
  .empty{background:var(--card);border:1px dashed var(--rule);border-radius:12px;padding:40px;text-align:center;color:var(--soft)}
  aside h3{margin:0 0 10px;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--soft)}
  .feed{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
  .feed li{background:var(--card);border:1px solid var(--rule);border-left:4px solid var(--sam);border-radius:8px;padding:8px 12px;font-size:12.5px}
  .feed li.removed{border-left-color:var(--out);background:var(--out-soft)}
  .feed .t{color:var(--faint);font-size:11px} .feed .k{font-weight:600}
  .call{font-family:ui-monospace,Menlo,monospace;font-size:11px;color:var(--soft)}
  .chat{background:var(--card);border:1px solid var(--rule);border-radius:12px;margin-bottom:22px;display:flex;flex-direction:column;overflow:hidden}
  .chat .log{max-height:340px;min-height:120px;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px}
  .msg{max-width:92%;padding:8px 11px;border-radius:10px;font-size:13px;white-space:pre-wrap;word-break:break-word}
  .msg.me{align-self:flex-end;background:var(--sam);color:#fff;border-bottom-right-radius:3px}
  .msg.sam{align-self:flex-start;background:var(--sam-soft);color:#0b4f49;border-bottom-left-radius:3px}
  .chips{display:flex;gap:6px;flex-wrap:wrap;padding:0 12px 10px}
  .chips button{border:1px solid var(--rule);background:#fff;border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;color:var(--soft);cursor:pointer}
  .chips button:hover{border-color:var(--sam);color:var(--sam)}
  .chat form{display:flex;border-top:1px solid var(--rule)}
  .chat input{flex:1;border:0;padding:12px;font:inherit;font-size:13.5px;outline:none;min-width:0}
  .chat form button{border:0;background:var(--sam);color:#fff;padding:0 16px;font:inherit;font-weight:600;cursor:pointer}
  .notes{margin-top:10px;display:flex;flex-direction:column;gap:6px}
  .note{background:#fff8e1;border:1px solid #f3e2a9;border-radius:8px;padding:6px 10px;font-size:12.5px}
  .note .t{color:var(--faint);font-size:11px}
  .feed li.chat{border-left-color:#7c5cdb}
  footer{color:var(--faint);font-size:11.5px;padding:0 28px 24px;max-width:1400px;margin:0 auto}
</style></head><body>
<header><div class="logo">S</div><div><h1>Sam · Talent pool</h1>
<div class="sub">Candidates who said yes to being considered for other roles</div></div>
<div class="live"><span class="dot"></span><span id="ago">live</span></div></header>
<main><section>
  <div class="stats">
    <div class="stat"><b id="n-pool">0</b><span>in the pool</span></div>
    <div class="stat"><b id="n-in">0</b><span>profiles received</span></div>
    <div class="stat"><b id="n-out">0</b><span>taken back out</span></div>
    <div class="apply" id="apply" hidden>Apply, and answer <b>Yes</b> to <i>Let Sam consider me for other roles</i>:<br><a id="apply-link" target="_blank" rel="noopener"></a></div>
  </div>
  <div class="cards" id="cards"></div>
</section>
<aside>
  <h3>Talk to Sam</h3>
  <div class="chat">
    <div class="log" id="log" aria-live="polite"></div>
    <div class="chips" id="chips"></div>
    <form id="ask" autocomplete="off"><input id="q" maxlength="500" placeholder="Ask, or tell Sam something…" aria-label="Message to Sam"><button>Send</button></form>
  </div>
  <h3>What arrived, as it arrived</h3><ul class="feed" id="feed"></ul>
</aside></main>
<footer>Stand-in for Sam's talent-pool API (PUT and DELETE /api/v1/talent-pool/profiles). It receives exactly what
the integration sends in production; the integration does not know it is a stand-in. Nothing is stored on disk.</footer>
<script src="/app.js"></script></body></html>`;

const APP = `'use strict';
const $ = (id) => document.getElementById(id);
const h = (tag, attrs, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid != null) el.append(kid instanceof Node ? kid : String(kid));
  return el;
};
const when = (iso) => iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
const size = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? Math.round(n / 1024) + ' KB' : n + ' B';
const initials = (name) => String(name || '?').split(/\\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const value = (a) => typeof a.value === 'boolean' ? (a.value ? 'Yes' : 'No') : Array.isArray(a.value) ? a.value.join(', ') : String(a.value);
const seenKeys = new Set(); let first = true; let lastOk = Date.now();

function card(p) {
  const via = p.consent.via === 'email' ? 'by email' : 'on the application form';
  const contact = [['Email', (p.emails || []).join(', ')], ['Phone', (p.phones || []).join(', ')], ['Location', p.location], ['Links', (p.links || []).join(' · ')]]
    .filter(([, v]) => v);
  const fresh = !first && !seenKeys.has(p.key);
  // A LinkedIn question repeats a link already shown above.
  const bare = (u) => String(u).trim().toLowerCase().replace(/\\/+$/, '');
  const answers = (p.answers || []).filter((a) => !(p.links || []).some((l) => bare(l) === bare(a.value)));
  const el = h('article', { class: 'card' + (fresh ? ' fresh' : '') },
    h('div', { class: 'who' }, h('div', { class: 'av' }, initials(p.person_name)),
      h('div', {}, h('h2', {}, p.person_name || 'Unnamed'), h('div', { class: 'role' }, 'Applied for ' + ((p.applied_for && p.applied_for.title) || 'a role') + (p.updates ? ' · updated ' + p.updates + '×' : '')))),
    h('div', { class: 'consent' }, h('b', {}, '✓ Said yes'), ' to “' + p.consent.question + '” ' + via + ', ' + when(p.consent.answered_at)),
    h('dl', {}, contact.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
    answers.length ? h('dl', { class: 'answers' }, answers.flatMap((a) => [h('dt', {}, a.title), h('dd', {}, value(a))])) : null,
    p.resume
      ? h('div', { class: 'resume' }, '📄', h('a', { href: '/resume?key=' + encodeURIComponent(p.key), target: '_blank', rel: 'noopener' }, p.resume.filename),
          h('span', { class: 'mono' }, size(p.resume.bytes) + ' · sha256 ' + p.resume.sha256.slice(0, 10) + '…'))
      : h('div', { class: 'resume' }, 'No résumé on file'),
    (p.notes || []).length ? h('div', { class: 'notes' }, p.notes.map((n) => h('div', { class: 'note' }, h('div', { class: 't' }, 'Team note · ' + when(n.at)), n.text))) : null,
    h('div', { class: 'grade' }, 'Next: Sam grades their strengths and gaps across every open role.'));
  if (fresh) setTimeout(() => el.classList.remove('fresh'), 6000);
  return el;
}

function render(state) {
  const pool = state.pool.slice().sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
  $('cards').replaceChildren(...(pool.length ? pool.map(card) : [h('div', { class: 'empty' }, 'Nobody in the pool yet. Candidates appear here the moment they say yes.')]));
  for (const p of pool) seenKeys.add(p.key);
  $('n-pool').textContent = pool.length;
  $('n-in').textContent = state.events.filter((e) => e.kind !== 'removed' && e.via !== 'chat').length;
  $('n-out').textContent = state.events.filter((e) => e.kind === 'removed').length;
  if (state.applyUrl) { $('apply').hidden = false; $('apply-link').href = state.applyUrl; $('apply-link').textContent = state.applyUrl; }
  const label = { stored: 'Added to the pool', updated: 'Profile updated', removed: 'Taken out of the pool' };
  const call = { stored: 'PUT /talent-pool/profiles', updated: 'PUT /talent-pool/profiles', removed: 'DELETE /talent-pool/profiles/{key}' };
  $('feed').replaceChildren(...state.events.slice().reverse().map((e) => h('li', { class: e.kind + (e.via === 'chat' ? ' chat' : '') },
    h('div', { class: 't' }, when(e.at)), h('div', {}, h('span', { class: 'k' }, label[e.kind] + ': '), e.name || e.key),
    e.job ? h('div', { class: 't' }, 'applied for ' + e.job) : null,
    h('div', { class: 'call' }, e.via === 'chat' ? 'from the chat · ' + (e.detail || '') : 'from Ashby · ' + call[e.kind]))));
  // The suggestions name whoever is at the top of the pool, so they always work as typed.
  const lead = ((pool[0] && pool[0].person_name) || 'Rishit').split(' ')[0];
  if (lead !== chipsFor) chips(lead);
  first = false;
}

// The chat. Replies are text, shown as text. One message at a time: an edit waits on Ashby.
let chipsFor = null; let busy = false;
const say = (who, text) => { const m = h('div', { class: 'msg ' + who }, text); $('log').append(m); $('log').scrollTop = $('log').scrollHeight; return m; };
async function ask(message) {
  if (busy) return;
  busy = true; $('q').disabled = true;
  say('me', message);
  const reply = say('sam', '…');
  try {
    const res = await fetch('/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) });
    const body = await res.json();
    reply.textContent = body.reply || body.reason || 'Something went wrong.';
  } catch { reply.textContent = 'Could not reach Sam. Is the demo still running?'; }
  $('log').scrollTop = $('log').scrollHeight;
  busy = false; $('q').disabled = false; $('q').focus();
  tick();
}
function chips(name) {
  chipsFor = name;
  const examples = ["Who's in the pool?", 'Tell me about ' + name, name + ' moved to New York', 'Note for ' + name + ': strong on enterprise deals', 'help'];
  $('chips').replaceChildren(...examples.map((x) => { const b = h('button', { type: 'button' }, x); b.onclick = () => ask(x); return b; }));
}
$('ask').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const message = $('q').value.trim();
  if (!message || busy) return;
  $('q').value = '';
  ask(message);
});
say('sam', "Hi, I'm Sam. Ask me who's in the talent pool, or tell me something about a candidate and I'll update their profile. Type “help” for everything I can do.");

async function tick() {
  try { render(await (await fetch('/state', { cache: 'no-store' })).json()); lastOk = Date.now(); } catch {}
  const s = Math.round((Date.now() - lastOk) / 1000);
  $('ago').textContent = s < 5 ? 'live' : 'reconnecting… ' + s + 's';
}
tick(); setInterval(tick, 1500);
`;

// Run directly: SAM_API_TOKEN=… node sam-simulator/talent-pool.js
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.SAM_POOL_PORT ?? 3199);
  createTalentPoolServer({ token: process.env.SAM_API_TOKEN, applyUrl: process.env.SAM_DEMO_APPLY_URL ?? null })
    .listen(port, '127.0.0.1', () => console.log(`[Sam] talent pool stand-in on http://localhost:${port}`));
}
