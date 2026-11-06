/**
 * The page a candidate lands on from the invitation email, and the only thing that records
 * their answer.
 *
 *   GET  /talent-pool/consent?t=<signed>&a=yes|no   shows the question; records nothing
 *   POST /talent-pool/consent   t, a                 records the answer, then redirects back
 *   GET  /health
 *
 * Public by design: it has to be reachable from a candidate's phone. So it holds no Ashby key
 * and reads nothing from Ashby — the signed link is the whole of its authority, and all it can
 * do with one is append "yes" or "no" for that one application.
 *
 *   SAM_PUBLIC_URL=https://talent.launchsam.com SAM_INVITE_SECRET=… npm run consent
 */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { readToken, recordReply, latestReply, INVITE_QUESTION } from './delivery/invite.js';

const MAX_BODY = 4 * 1024;

/**
 * Nothing on the page loads from anywhere, may be framed, or may leak the link in a Referer:
 * the token in the URL is the candidate's answer key.
 */
const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const escape = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escape(title)}</title><style>
:root{--bg:#f6f8f7;--card:#fff;--ink:#1d2a26;--soft:#4a5753;--line:#dfe5e3;--go:#1f6f5c;--go-ink:#fff;--alt:#eef1f0}
@media (prefers-color-scheme:dark){:root{--bg:#121816;--card:#1a2220;--ink:#e6ecea;--soft:#a3b0ac;--line:#2c3734;--go:#4fb596;--go-ink:#0d1412;--alt:#26302d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 -apple-system,Segoe UI,Helvetica,Arial,sans-serif}
main{max-width:520px;margin:0 auto;padding:40px 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
h1{font-size:22px;line-height:1.3;margin:0 0 12px}p{margin:0 0 14px}.soft{color:var(--soft);font-size:14px}
form{display:inline}button{font:inherit;font-weight:600;border:0;border-radius:10px;padding:13px 22px;margin:6px 8px 6px 0;cursor:pointer;background:var(--alt);color:var(--ink)}
button.go{background:var(--go);color:var(--go-ink)}button:focus-visible{outline:3px solid var(--go);outline-offset:2px}
.done{border-left:4px solid var(--go);padding-left:12px}
</style></head><body><main><div class="card">${body}</div><p class="soft" style="text-align:center;margin-top:16px">Sam</p></main></body></html>`;

const choice = (token, answer, label, primary) => `<form method="post" action="consent">`
  + `<input type="hidden" name="t" value="${escape(token)}"><input type="hidden" name="a" value="${answer}">`
  + `<button type="submit"${primary ? ' class="go"' : ''}>${label}</button></form>`;

/** The question, with the button they clicked in the email first, and what they said last time. */
function questionPage(token, { preselect, latest, saved }) {
  const said = latest ? `You said <strong>${latest.answer === 'yes' ? 'yes' : 'no'}</strong> on ${escape(latest.at.slice(0, 10))}.` : '';
  const head = saved && latest
    ? `<p class="done">Thanks — ${latest.answer === 'yes' ? 'Sam will consider you for other roles.' : "Sam won't keep your details for other roles."}</p>`
    : '';
  const yesFirst = preselect !== 'no';
  const buttons = yesFirst
    ? choice(token, 'yes', 'Yes, consider me', true) + choice(token, 'no', 'No thanks', false)
    : choice(token, 'no', 'No thanks', true) + choice(token, 'yes', 'Yes, consider me', false);
  return page(INVITE_QUESTION, `${head}<h1>${escape(INVITE_QUESTION)}</h1>
<p>If you say yes, Sam keeps your name, contact details, résumé and the answers you gave in your application, and looks at your strengths and gaps so you can be matched to other openings.</p>
<p>If you say no, Sam won't keep your details for other roles. Either way, the application you made is not affected.</p>
${said && !saved ? `<p class="soft">${said} You can change it here at any time.</p>` : ''}
<div>${buttons}</div>
${saved ? '<p class="soft">You can change this at any time with the link in the email.</p>' : ''}`);
}

const invalid = () => page('Link not valid', '<h1>This link isn’t valid</h1><p>It may have been copied incompletely. Please use the button in the email again.</p>');

function reply(res, status, html, extra = {}) {
  res.writeHead(status, { ...HEADERS, 'content-length': Buffer.byteLength(html), ...extra });
  res.end(html);
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (ch) => {
    size += ch.length;
    // Refused with a 413 the browser can show; the rest of the upload is read and dropped.
    if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); return; }
    chunks.push(ch);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

/**
 * @param {{secret: string}} config  the same SAM_INVITE_SECRET the pass signs links with
 */
export function consentHandler({ secret }) {
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://consent.local');

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"status":"ok"}');
    }
    if (url.pathname !== '/talent-pool/consent') return reply(res, 404, page('Not found', '<h1>Not found</h1>'));

    if (req.method === 'GET') {
      const token = url.searchParams.get('t');
      const ids = readToken(token, secret);
      if (!ids) return reply(res, 400, invalid());
      const a = url.searchParams.get('a');
      return reply(res, 200, questionPage(token, {
        preselect: a === 'yes' || a === 'no' ? a : null,
        latest: latestReply(ids.companyId, ids.applicationId),
        saved: url.searchParams.has('saved'),
      }));
    }

    if (req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const token = form.get('t');
      const answer = form.get('a');
      const ids = readToken(token, secret);
      if (!ids || (answer !== 'yes' && answer !== 'no')) return reply(res, 400, invalid());
      recordReply({ ...ids, answer });
      // Post/Redirect/Get: a refresh shows the answer instead of submitting it again.
      const back = `consent?t=${encodeURIComponent(token)}&saved=1`;
      res.writeHead(303, { location: back, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      return res.end();
    }

    return reply(res, 405, page('Not allowed', '<h1>Not allowed</h1>'), { allow: 'GET, POST' });
  };
}

/** Nothing a request does may take the page down for everyone else. */
export function createConsentServer(config) {
  const handle = consentHandler(config);
  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      process.stderr.write(`[consent] ${err.status === 413 ? 'body too large' : (err.stack ?? err.message)}\n`);
      if (!res.headersSent) {
        reply(res, err.status === 413 ? 413 : 500, page('Something went wrong', '<h1>Something went wrong</h1><p>Your answer was not saved. Please try again.</p>'),
          err.status === 413 ? { connection: 'close' } : {});
      }
      else res.destroy();
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const secret = process.env.SAM_INVITE_SECRET ?? '';
  if (secret.length < 32) {
    console.error('SAM_INVITE_SECRET is not set (32+ characters). It must be the same one the talent-pool pass signs links with.');
    process.exit(1);
  }
  const port = Number(process.env.SAM_CONSENT_PORT ?? 3002);
  createConsentServer({ secret }).listen(port, () => console.log(`[consent] listening on :${port} · GET/POST /talent-pool/consent`));
}
