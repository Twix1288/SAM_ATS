/**
 * The email route to Sam's talent pool: no setup for the client.
 *
 *   a candidate applies to any job, through any form
 *   → the talent-pool pass emails them once: "Can Sam consider you for other roles?"
 *   → the link opens a page this integration serves (consentServer.js)
 *   → their click is recorded in the replies file
 *   → the next pass acts on it: Yes sends their profile, No takes them out
 *
 * THE LINK RECORDS NOTHING BY ITSELF. Mail security scanners (Outlook Safe Links, Mimecast,
 * Gmail's own) open every link in an email before the person does. A GET that recorded a Yes
 * would put people in the pool who never clicked anything. The page asks; only the button —
 * a POST — answers.
 *
 * THE LINK IS SIGNED, not looked up. It names the company and the application, with an HMAC
 * over both, so the page needs no Ashby key and no database, and a guessed or edited link is
 * refused. It carries no name or email: links end up in proxy logs and browser history.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTransport } from 'nodemailer';
import { appendRow } from './files.js';

/** The question, word for word, as the email and the page ask it and as Sam's profile records it. */
export const INVITE_QUESTION = 'Can Sam consider you for other roles?';

const REPLIES = () => process.env.SAM_TALENT_POOL_REPLIES ?? '.sam/talent-pool-replies.jsonl';
const TOKEN_VERSION = 'v1';
const MIN_SECRET = 32;

/**
 * What sending needs, read once and checked whole: every missing setting is named in one
 * error, rather than the first one found and then the next one on the next attempt.
 *
 * @param {boolean} sending  a dry run only needs enough to show what the email would say
 */
export function inviteConfig(env = process.env, { sending = false } = {}) {
  const config = {
    publicUrl: (env.SAM_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    secret: env.SAM_INVITE_SECRET ?? '',
    from: env.SAM_INVITE_FROM ?? '',
    clientName: env.SAM_CLIENT_NAME?.trim() || null,
    smtpUrl: env.SAM_SMTP_URL ?? '',
    outbox: env.SAM_INVITE_OUTBOX ?? '',
    testTo: env.SAM_INVITE_TEST_TO ?? '',
    since: env.SAM_INVITE_SINCE ?? null,
  };
  if (!sending) return config;

  const missing = [];
  if (!/^https?:\/\/[^/\s]+/.test(config.publicUrl)) missing.push('SAM_PUBLIC_URL (where the consent page is served, e.g. https://talent.launchsam.com)');
  if (config.secret.length < MIN_SECRET) missing.push(`SAM_INVITE_SECRET (at least ${MIN_SECRET} characters; it signs every link)`);
  if (!config.from) missing.push('SAM_INVITE_FROM (e.g. "Sam <talent@launchsam.com>")');
  if (!config.smtpUrl && !config.outbox) missing.push('SAM_SMTP_URL (or SAM_INVITE_OUTBOX to write the emails to a folder instead)');
  if (config.testTo && !isDeliverable(config.testTo)) missing.push('SAM_INVITE_TEST_TO (not a plain email address)');
  if (config.since && Number.isNaN(Date.parse(config.since))) missing.push('SAM_INVITE_SINCE (not a date)');
  if (missing.length) throw new Error(`Cannot send invitations. Missing or invalid:\n  - ${missing.join('\n  - ')}`);
  return config;
}

// ── The signed link ───────────────────────────────────────────────────────────────────────

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const mac = (secret, body) => createHmac('sha256', secret).update(`${TOKEN_VERSION}.${body}`).digest();

/** @returns {string} opaque, URL-safe */
export function signToken({ companyId, applicationId }, secret) {
  const body = b64(JSON.stringify({ c: companyId, a: applicationId }));
  return `${TOKEN_VERSION}.${body}.${b64(mac(secret, body))}`;
}

/** @returns {{companyId: string, applicationId: string} | null} null for anything not signed by us */
export function readToken(token, secret) {
  if (typeof token !== 'string' || token.length > 512 || !secret) return null;
  const [version, body, sig] = token.split('.');
  if (version !== TOKEN_VERSION || !body || !sig) return null;
  const expected = mac(secret, body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { c, a } = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return typeof c === 'string' && typeof a === 'string' && c && a ? { companyId: c, applicationId: a } : null;
  } catch {
    return null;
  }
}

export const consentLink = (config, ids) => `${config.publicUrl || 'https://<SAM_PUBLIC_URL>'}/talent-pool/consent?t=${signToken(ids, config.secret || 'dry-run')}`;

// ── The email ─────────────────────────────────────────────────────────────────────────────

/**
 * Only a plain `local@domain` address is ever handed to the mailer.
 *
 * The address is whatever the candidate typed into the form. Nodemailer's address parser has
 * had a run of advisories in which display text, comments or quoting delivered mail to a
 * domain the header does not name. Refusing anything but a bare ASCII addr-spec — and passing
 * it as an object, so the parser never reads free text — takes that whole class off the table.
 * An internationalised address is refused rather than guessed at; it is reported, not lost.
 */
const ADDR = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const isDeliverable = (address) => typeof address === 'string' && ADDR.test(address);

const escape = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const firstName = (name) => String(name ?? '').trim().split(/\s+/)[0] || 'there';

/**
 * Subject, text and HTML. Every value from Ashby is escaped in the HTML: a job title or a
 * name is text an employer or a candidate typed, and both end up in someone's mail client.
 */
export function composeInvite({ name, jobTitle, clientName, link }) {
  const job = jobTitle || 'the role you applied for';
  const at = clientName ? ` at ${clientName}` : '';
  const yes = `${link}&a=yes`;
  const no = `${link}&a=no`;
  const kept = 'If you say yes, Sam keeps your name, contact details, résumé and the answers you gave in this '
    + 'application, and looks at your strengths and gaps so you can be matched to other openings. You can change '
    + 'your mind at any time with the same link.';
  const notKept = `If you say no, or don't reply, Sam won't keep your details for other roles. Either way, your `
    + `application for ${job} is not affected.`;
  const signoff = clientName ? `Sam, on behalf of ${clientName}` : 'Sam';

  const text = [
    `Hi ${firstName(name)},`,
    '',
    `Thanks for applying for ${job}${at}.`,
    '',
    'Would you like Sam to keep your application on file and consider you for other roles as well?',
    '',
    `Yes, consider me: ${yes}`,
    `No thanks: ${no}`,
    '',
    kept,
    '',
    notKept,
    '',
    signoff,
  ].join('\n');

  const button = (href, label, primary) => `<a href="${escape(href)}" style="display:inline-block;padding:12px 22px;margin:0 8px 8px 0;border-radius:8px;font-weight:600;text-decoration:none;${primary ? 'background:#1f6f5c;color:#ffffff' : 'background:#eef1f0;color:#1d2a26'}">${escape(label)}</a>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#ffffff;color:#1d2a26;font:16px/1.55 -apple-system,Segoe UI,Helvetica,Arial,sans-serif">
<div style="max-width:560px">
<p>Hi ${escape(firstName(name))},</p>
<p>Thanks for applying for <strong>${escape(job)}</strong>${escape(at)}.</p>
<p>Would you like Sam to keep your application on file and consider you for other roles as well?</p>
<p style="margin:24px 0">${button(yes, 'Yes, consider me', true)}${button(no, 'No thanks', false)}</p>
<p style="color:#4a5753;font-size:14px">${escape(kept)}</p>
<p style="color:#4a5753;font-size:14px">${escape(notKept)}</p>
<p>${escape(signoff)}</p>
</div></body></html>`;

  return { subject: INVITE_QUESTION, text, html };
}

/**
 * Sends one invitation, or writes it to the outbox folder when there is no SMTP server.
 *
 * SAM_INVITE_TEST_TO sends every invitation to that one address instead — for running against
 * a sandbox whose candidates have real-looking addresses that may belong to real people.
 *
 * @returns {Promise<{messageId: string, to: string, outboxFile?: string}>}
 */
export async function sendInvite({ to, message }, config, { transport } = {}) {
  if (!isDeliverable(to)) throw Object.assign(new Error(`not a deliverable address: ${JSON.stringify(to)}`), { permanent: true });
  const recipient = config.testTo || to;
  const mail = {
    from: config.from,
    to: { name: '', address: recipient },
    subject: config.testTo ? `[test · for ${to}] ${message.subject}` : message.subject,
    text: message.text,
    html: message.html,
    // Nothing from the message may be read from disk or fetched: it is built from candidate data.
    disableFileAccess: true,
    disableUrlAccess: true,
  };

  if (!config.smtpUrl && config.outbox) {
    const outbox = transport ?? createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    const info = await outbox.sendMail(mail);
    mkdirSync(config.outbox, { recursive: true });
    const file = join(config.outbox, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.eml`);
    writeFileSync(file, info.message);
    return { messageId: info.messageId, to: recipient, outboxFile: file };
  }
  const smtp = transport ?? smtpTransport(config.smtpUrl);
  const info = await smtp.sendMail(mail);
  return { messageId: info.messageId, to: recipient };
}

/** One pooled connection per URL for the life of the process; a pass sends many. */
const transports = new Map();
const smtpTransport = (url) => {
  if (!transports.has(url)) transports.set(url, createTransport(url, { disableFileAccess: true, disableUrlAccess: true }));
  return transports.get(url);
};

// ── The answers ───────────────────────────────────────────────────────────────────────────

/**
 * One row per click, newest last. Written by the consent page, read by the pass.
 *
 * Nothing about the request is kept — no IP address, no browser. The answer, which
 * application it was for, and when, is what consent needs and all it gets.
 */
export function recordReply({ companyId, applicationId, answer }) {
  if (answer !== 'yes' && answer !== 'no') throw new Error(`answer must be yes or no, not ${JSON.stringify(answer)}`);
  const row = { id: randomUUID(), companyId, applicationId, answer, at: new Date().toISOString() };
  appendRow(REPLIES(), row);
  return row;
}

/**
 * Every reply on file, oldest first. A torn last line is skipped; appendRow starts the next one clean.
 *
 * ponytail: read whole on every page view and every pass, and only signed-link holders can add to
 * it; one row per click is small. If it ever grows past a few MB, index it by application.
 */
export function readReplies() {
  let text = '';
  try { text = readFileSync(REPLIES(), 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn */ }
  }
  return rows;
}

/** The newest answer given through this link, or null. */
export const latestReply = (companyId, applicationId) => readReplies()
  .filter((r) => r.companyId === companyId && r.applicationId === applicationId).at(-1) ?? null;
