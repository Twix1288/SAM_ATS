/**
 * The email route to Sam's talent pool: the candidate is asked by email when the form did not
 * ask, answers on a page we serve, and the next pass acts on what they clicked.
 */
import './isolate-state.js'; // first, so a file run on its own never writes to the real .sam/
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  signToken, readToken, composeInvite, isDeliverable, sendInvite, recordReply, readReplies, inviteConfig, consentLink,
} from '../sam-integration/delivery/invite.js';
import { createConsentServer } from '../sam-integration/consentServer.js';
import { talentPoolPass, resetTalentPool, TALENT } from '../sam-integration/delivery/talentPool.js';
import { MAX_ATTEMPTS } from '../sam-integration/delivery/ledger.js';
import { listAlerts, resetAlerts } from '../sam-integration/delivery/alerts.js';
import { appInfo, candidateInfo, ashby, sam } from './fixtures/talentPool.js';

const SECRET = 's'.repeat(40);
const CONFIG = {
  publicUrl: 'https://talent.example', secret: SECRET, from: 'Sam <talent@launchsam.example>', clientName: 'Acme',
  smtpUrl: '', outbox: '', testTo: '', since: '2026-01-01T00:00:00.000Z',
};
const clearReplies = () => writeFileSync(process.env.SAM_TALENT_POOL_REPLIES, '');

/** A mailer that records what it was asked to send. */
const mailer = () => {
  const sent = [];
  return { sent, sendInvite: async (to, message) => { sent.push({ to, message }); return { messageId: `m${sent.length}`, to }; } };
};

/** A Sam that keeps the whole profile, not just the key. */
const fullSam = () => {
  const profiles = []; const removed = [];
  return { profiles, removed, upsert: async (p) => { profiles.push(p); }, remove: async (key) => { removed.push(key); } };
};

/** One pass with the email route switched on; anything passed overrides. */
const pass = (apps, over = {}) => talentPoolPass({
  ...ashby(apps), ...sam(), companyId: 'acme', invites: 'send', write: true, inviteConfig: CONFIG, ...over,
});

const later = (ms) => new Date(Date.now() + ms).toISOString();

describe('The signed link', () => {
  test('names the company and the application, and nothing else', () => {
    const token = signToken({ companyId: 'acme', applicationId: 'app-1' }, SECRET);
    assert.deepEqual(readToken(token, SECRET), { companyId: 'acme', applicationId: 'app-1' });
    assert.ok(!/p1@|Person/.test(Buffer.from(token.split('.')[1], 'base64url').toString()), 'no name or email in a URL');
  });

  test('an edited, re-signed or garbage link is refused', () => {
    const token = signToken({ companyId: 'acme', applicationId: 'app-1' }, SECRET);
    const [v, , sig] = token.split('.');
    const forged = `${v}.${Buffer.from(JSON.stringify({ c: 'acme', a: 'app-2' })).toString('base64url')}.${sig}`;
    assert.equal(readToken(forged, SECRET), null, 'another application under the same signature');
    assert.equal(readToken(token, 'w'.repeat(40)), null, 'signed with another secret');
    for (const junk of ['', 'v1', 'v1..', 'v2.a.b', null, 'x'.repeat(600)]) assert.equal(readToken(junk, SECRET), null);
  });

  test('the pass puts a link in the email that the page will accept', () => {
    const link = consentLink(CONFIG, { companyId: 'acme', applicationId: 'app-7' });
    assert.ok(link.startsWith('https://talent.example/talent-pool/consent?t='));
    assert.deepEqual(readToken(new URL(link).searchParams.get('t'), SECRET), { companyId: 'acme', applicationId: 'app-7' });
  });
});

describe('The email', () => {
  const message = composeInvite({
    name: 'Jordan <b>Example</b>', jobTitle: '<img src=x onerror=alert(1)>Engineer', clientName: 'Acme & Co', link: 'https://t.example/c?t=abc',
  });

  test('asks one question, with a yes link and a no link', () => {
    assert.equal(message.subject, 'Can Sam consider you for other roles?');
    assert.match(message.text, /Yes, consider me: https:\/\/t\.example\/c\?t=abc&a=yes/);
    assert.match(message.text, /No thanks: https:\/\/t\.example\/c\?t=abc&a=no/);
  });

  test('says what is kept, that no reply keeps nothing, and that their application is unaffected', () => {
    assert.match(message.text, /résumé/);
    assert.match(message.text, /don't reply, Sam won't keep your details/);
    assert.match(message.text, /is not affected/);
  });

  test('every value from Ashby is escaped in the HTML', () => {
    assert.ok(!message.html.includes('<img src=x'), 'a job title must not become markup');
    assert.ok(!message.html.includes('<b>Example'), 'nor a name');
    assert.ok(message.html.includes('Acme &amp; Co'));
  });

  test('without a client name it still reads properly', () => {
    const m = composeInvite({ name: 'Jordan', jobTitle: 'Engineer', clientName: null, link: 'https://t.example/c?t=abc' });
    assert.match(m.text, /Thanks for applying for Engineer\./);
    assert.match(m.text, /\n\nSam$/);
  });
});

describe('Who an email can be sent to', () => {
  test('a plain address, and nothing a parser could read two ways', () => {
    assert.equal(isDeliverable('jordan.example+jobs@mail.example.com'), true);
    for (const bad of ['Jordan <j@x.com>', 'j@x.com, k@y.com', 'j@x.com (comment)', '"a@b"@x.com', 'j@x.com\r\nBcc: k@y.com',
      'j@bücher.de', 'j@localhost', '@x.com', 'j@', '', null, `${'a'.repeat(65)}@x.com`]) {
      assert.equal(isDeliverable(bad), false, JSON.stringify(bad));
    }
  });
});

describe('Sending', () => {
  const msg = { subject: 'Can Sam consider you for other roles?', text: 'hello', html: '<p>hello</p>' };

  test('with no SMTP server, the email is written to the outbox folder instead', async () => {
    const outbox = mkdtempSync(join(tmpdir(), 'outbox-'));
    const r = await sendInvite({ to: 'jordan@example.com', message: msg }, { ...CONFIG, outbox });
    const eml = readFileSync(r.outboxFile, 'utf8');
    assert.match(eml, /^To: jordan@example\.com$/m);
    assert.match(eml, /^From: Sam <talent@launchsam\.example>$/m);
    assert.equal(readdirSync(outbox).length, 1);
  });

  test('a test address receives every invitation instead of the candidate', async () => {
    const outbox = mkdtempSync(join(tmpdir(), 'outbox-'));
    const r = await sendInvite({ to: 'jordan@example.com', message: msg }, { ...CONFIG, outbox, testTo: 'tester@launchsam.example' });
    const eml = readFileSync(r.outboxFile, 'utf8');
    assert.match(eml, /^To: tester@launchsam\.example$/m);
    assert.ok(!/^To: .*jordan/m.test(eml));
    assert.equal(r.to, 'tester@launchsam.example');
  });

  test('an address that is not plain is refused before the mailer sees it, as permanent', async () => {
    await assert.rejects(sendInvite({ to: 'J <j@x.com>', message: msg }, { ...CONFIG, outbox: tmpdir() }), (err) => err.permanent === true);
  });

  test('over real SMTP, to the candidate, from us', async () => {
    const smtp = await fakeSmtp();
    try {
      await sendInvite({ to: 'jordan@example.com', message: msg }, { ...CONFIG, smtpUrl: `smtp://127.0.0.1:${smtp.port}` });
      assert.deepEqual(smtp.rcpt, ['RCPT TO:<jordan@example.com>']);
      assert.match(smtp.from, /<talent@launchsam\.example>/);
      assert.match(smtp.data, /^Subject: Can Sam consider you for other roles\?$/m);
    } finally { smtp.close(); }
  });

  test('a mailbox the server refuses is permanent, so the pass settles it instead of retrying', async () => {
    resetTalentPool(); clearReplies();
    const smtp = await fakeSmtp({ refuse: true });
    try {
      const config = { ...CONFIG, smtpUrl: `smtp://127.0.0.1:${smtp.port}` };
      const a = ashby([appInfo(1)]);
      const first = await talentPoolPass({ ...a, ...sam(), companyId: 'acme', invites: 'send', write: true, inviteConfig: config });
      assert.equal(first.invited, 0);
      assert.match(first.results[0].detail, /email refused/);
      const second = await talentPoolPass({ ...a, ...sam(), companyId: 'acme', invites: 'send', write: true, inviteConfig: config });
      assert.equal(second.alreadyChecked, 1, 'not retried');
      assert.equal(smtp.rcpt.length, 1);
    } finally { smtp.close(); }
  });

  test('sending refuses to start with any setting missing, and names them all', () => {
    assert.throws(() => inviteConfig({}, { sending: true }), (err) =>
      ['SAM_PUBLIC_URL', 'SAM_INVITE_SECRET', 'SAM_INVITE_FROM', 'SAM_SMTP_URL'].every((k) => err.message.includes(k)));
    assert.throws(() => inviteConfig({ ...env(), SAM_INVITE_SECRET: 'short' }, { sending: true }), /SAM_INVITE_SECRET/);
    assert.doesNotThrow(() => inviteConfig(env(), { sending: true }));
    assert.doesNotThrow(() => inviteConfig({}), 'a dry run needs none of it');
  });
});

const env = () => ({
  SAM_PUBLIC_URL: 'https://talent.example', SAM_INVITE_SECRET: SECRET, SAM_INVITE_FROM: 'Sam <t@x.example>', SAM_SMTP_URL: 'smtp://x',
});

describe('The consent page', () => {
  beforeEach(clearReplies);
  const token = signToken({ companyId: 'acme', applicationId: 'app-1' }, SECRET);

  test('opening the link records nothing — a mail scanner opens it before the person does', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/talent-pool/consent?t=${token}&a=yes`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /<form method="post" action="consent">/);
      assert.match(html, /Yes, consider me/);
      assert.equal(readReplies().length, 0);
    });
  });

  test('pressing a button records the answer once, then shows it', async () => {
    await withServer(async (base) => {
      const res = await post(base, { t: token, a: 'yes' });
      assert.equal(res.status, 303, 'post/redirect/get, so a refresh cannot answer twice');
      const [reply] = readReplies();
      assert.deepEqual({ companyId: reply.companyId, applicationId: reply.applicationId, answer: reply.answer },
        { companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
      assert.deepEqual(Object.keys(reply).sort(), ['answer', 'applicationId', 'at', 'companyId', 'id'], 'no IP, no browser');
      const after = await (await fetch(new URL(res.headers.get('location'), `${base}/talent-pool/`))).text();
      assert.match(after, /Thanks — Sam will consider you for other roles/);
    });
  });

  test('changing their mind is just pressing the other button', async () => {
    await withServer(async (base) => {
      await post(base, { t: token, a: 'yes' });
      await post(base, { t: token, a: 'no' });
      assert.deepEqual(readReplies().map((r) => r.answer), ['yes', 'no']);
      const page = await (await fetch(`${base}/talent-pool/consent?t=${token}`)).text();
      assert.match(page, /You said <strong>no<\/strong>/);
    });
  });

  test('a forged link or a made-up answer records nothing', async () => {
    await withServer(async (base) => {
      const forged = signToken({ companyId: 'acme', applicationId: 'app-1' }, 'w'.repeat(40));
      assert.equal((await fetch(`${base}/talent-pool/consent?t=${forged}`)).status, 400);
      assert.equal((await post(base, { t: forged, a: 'yes' })).status, 400);
      assert.equal((await post(base, { t: token, a: 'maybe' })).status, 400);
      assert.equal(readReplies().length, 0);
    });
  });

  test('cannot be framed, loads nothing, and never leaks the link in a Referer', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/talent-pool/consent?t=${token}`);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.match(res.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });
  });

  test('an oversized post is refused, and the page stays up for everyone else', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/talent-pool/consent`, { method: 'POST', body: 'x'.repeat(64 * 1024), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      assert.equal(res.status, 413);
      assert.equal((await fetch(`${base}/health`)).status, 200);
      assert.equal((await fetch(`${base}/anything-else`)).status, 404);
      assert.equal((await fetch(`${base}/talent-pool/consent`, { method: 'PUT' })).status, 405);
    });
  });
});

describe('The pass, emailing', () => {
  beforeEach(() => { resetTalentPool(); clearReplies(); resetAlerts(); });

  test('emails each applicant the form did not ask — once per person, however often they apply', async () => {
    const m = mailer();
    const again = appInfo(2, { over: { candidate: { id: 'cand-1', name: 'Person 1' } } });
    const first = await pass([appInfo(1), again, appInfo(3)], m);
    assert.deepEqual(m.sent.map((s) => s.to), ['p1@example.com', 'p3@example.com']);
    assert.equal(first.invited, 2);
    assert.match(m.sent[0].message.text, /Thanks for applying for Account Executive at Acme\./);

    const second = await pass([appInfo(1), again, appInfo(3)], m);
    assert.equal(m.sent.length, 2, 'nobody is emailed twice');
    assert.equal(second.alreadyChecked, 3);
  });

  test('never emails someone who answered on a form, was added by the team, or has no usable address', async () => {
    const m = mailer();
    const answeredNo = appInfo(1, { consent: false });
    const sameOnAnotherJob = appInfo(2, { over: { candidate: { id: 'cand-1', name: 'Person 1' } } });
    const sourced = appInfo(3, { over: { applicationFormSubmissions: [] } });
    const noEmail = appInfo(4);
    const oddEmail = appInfo(5);
    const a = ashby([answeredNo, sameOnAnotherJob, sourced, noEmail, oddEmail]);
    a.readCandidate = async (id) => ({
      ...candidateInfo(id.replace('cand-', '')),
      ...(id === 'cand-4' ? { primaryEmailAddress: null } : {}),
      ...(id === 'cand-5' ? { primaryEmailAddress: { value: 'Five <p5@example.com>' } } : {}),
    });
    const r = await talentPoolPass({ ...a, ...sam(), ...m, companyId: 'acme', invites: 'send', write: true, inviteConfig: CONFIG });
    assert.deepEqual(m.sent, []);
    assert.deepEqual(r.results.map((x) => x.detail).filter(Boolean).sort(),
      ['added by the team, not an applicant', 'already answered on a form', 'email address not usable', 'no email address'].sort());
  });

  test('two records with one inbox get one email', async () => {
    const m = mailer();
    const a = ashby([appInfo(1), appInfo(2)]);
    a.readCandidate = async (id) => ({ ...candidateInfo(id.replace('cand-', '')), primaryEmailAddress: { value: 'Same@Example.com' } });
    await talentPoolPass({ ...a, ...sam(), ...m, companyId: 'acme', invites: 'send', write: true, inviteConfig: CONFIG });
    assert.equal(m.sent.length, 1);
  });

  test('the first run that emails starts the clock: the existing pipeline is not mailed, new applicants are', async () => {
    const m = mailer();
    const config = { ...CONFIG, since: null };
    const first = await pass([appInfo(1), appInfo(2)], { ...m, inviteConfig: config });
    assert.equal(m.sent.length, 0);
    assert.equal(first.notYetInvited, 2);

    const fresh = appInfo(3, { over: { createdAt: later(60_000) } });
    await pass([appInfo(1), appInfo(2), fresh], { ...m, inviteConfig: config });
    assert.deepEqual(m.sent.map((s) => s.to), ['p3@example.com']);
  });

  test('SAM_INVITE_SINCE still reaches back after runs without it', async () => {
    const m = mailer();
    await pass([appInfo(1), appInfo(2)], { ...m, inviteConfig: { ...CONFIG, since: null } });
    assert.equal(m.sent.length, 0);
    await pass([appInfo(1), appInfo(2)], { ...m, inviteConfig: { ...CONFIG, since: '2026-01-01' } });
    assert.equal(m.sent.length, 2);
  });

  test('a run that only sends profiles does not stop a later run from emailing new applicants', async () => {
    const m = mailer();
    const fresh = appInfo(1, { over: { createdAt: later(60_000) } });
    await pass([fresh], { ...m, invites: 'off' });
    await pass([fresh], { ...m, inviteConfig: { ...CONFIG, since: null } });
    assert.equal(m.sent.length, 1);
  });

  test('an older application is not emailed when a newer one answered the question on the form', async () => {
    const m = mailer();
    const answered = appInfo(2, { consent: true, over: { candidate: { id: 'cand-1', name: 'Person 1' } } });
    await pass([appInfo(1), answered], { ...m, write: false });
    await pass([appInfo(1), answered], m);
    assert.deepEqual(m.sent, []);
  });

  test('a dry run emails nobody and remembers nothing', async () => {
    const m = mailer();
    const dry = await pass([appInfo(1)], { ...m, invites: 'dry', write: false });
    assert.equal(dry.wouldInvite, 1);
    assert.match(dry.results[0].message.subject, /other roles/);
    assert.equal(m.sent.length, 0);
    const real = await pass([appInfo(1)], m);
    assert.equal(real.invited, 1);
  });

  test('a dry run counts a repeat applicant once, as the real run would email them once', async () => {
    const again = appInfo(2, { over: { candidate: { id: 'cand-1', name: 'Person 1' } } });
    const dry = await pass([appInfo(1), again], { ...mailer(), invites: 'dry', write: false });
    assert.equal(dry.wouldInvite, 1);
  });

  test('a send that fails is retried, and after the cap a person is told', async () => {
    let tries = 0;
    const failing = { sendInvite: async () => { tries++; throw new Error('SMTP 421 try later'); } };
    for (let i = 0; i < MAX_ATTEMPTS; i++) await pass([appInfo(1)], failing);
    const after = await pass([appInfo(1)], failing);
    assert.equal(tries, MAX_ATTEMPTS);
    assert.equal(after.needsAHuman, 1);
    assert.ok(listAlerts().some((x) => /no longer retried/.test(x.message)));
  });
});

describe('The pass, acting on what they clicked', () => {
  beforeEach(() => { resetTalentPool(); clearReplies(); });

  test('a Yes sends their profile, recording that consent came by email — once', async () => {
    const s = fullSam();
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    const r = await pass([appInfo(1)], { ...mailer(), ...s });
    assert.equal(r.sent, 1);
    const [p] = s.profiles;
    assert.equal(p.key, 'ashby:acme:cand-1');
    assert.equal(p.consent.via, 'email');
    assert.equal(p.consent.question, 'Can Sam consider you for other roles?');
    assert.equal(p.consent.application_id, 'app-1');
    assert.equal(p.resume.filename, 'person_1.pdf');

    await pass([appInfo(1)], { ...mailer(), ...s });
    assert.equal(s.profiles.length, 1, 'a click is acted on once');
  });

  test('a No sends nothing, and a No after a Yes takes them out', async () => {
    const s = fullSam();
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'no' });
    const no = await pass([appInfo(1)], s);
    assert.equal(no.declined, 1);
    assert.equal(s.profiles.length, 0);

    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    await pass([appInfo(1)], s);
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'no' });
    const out = await pass([appInfo(1)], s);
    assert.deepEqual(s.removed, ['ashby:acme:cand-1']);
    assert.equal(out.withdrawn, 1);
  });

  test('another company\'s clicks are not this company\'s', async () => {
    const s = fullSam();
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'other', applicationId: 'app-1', answer: 'yes' });
    await pass([appInfo(1)], s);
    assert.equal(s.profiles.length, 0);
  });

  test('before Sam is live, invitations go out and the Yes answers wait — then go on the first run that sends', async () => {
    const s = fullSam();
    await pass([appInfo(1)], { ...mailer(), write: false });
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    const a = ashby([appInfo(1)]);
    await talentPoolPass({ ...a, ...mailer(), ...s, companyId: 'acme', invites: 'send', write: false, inviteConfig: CONFIG });
    assert.equal(s.profiles.length, 0, 'an invitations-only run sends no profile');
    assert.equal(a.calls.resume, 0, 'nor downloads a résumé it cannot send, every run, for every waiting Yes');

    const live = await pass([appInfo(1)], { ...s, invites: 'off', write: true });
    assert.equal(live.sent, 1);
  });

  test('a newer answer on a form outranks an older click', async () => {
    const s = fullSam();
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    const laterNo = appInfo(2, { consent: false, over: { candidate: { id: 'cand-1', name: 'Person 1' }, createdAt: later(3_600_000) } });
    const r = await pass([appInfo(1), laterNo], s);
    assert.equal(s.profiles.length, 0);
    assert.equal(r.superseded, 1);
  });

  test('a click made before a merge lands on the surviving record', async () => {
    const s = fullSam();
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    await pass([appInfo(1)], s);

    const m = mailer();
    const merged = appInfo(1, { over: { candidate: { id: 'cand-9', name: 'Person 1' } } });
    await pass([merged], { ...m, ...s });
    assert.deepEqual(s.removed, ['ashby:acme:cand-1'], 'the retired id is taken out');
    assert.deepEqual(s.profiles.map((p) => p.key), ['ashby:acme:cand-1', 'ashby:acme:cand-9'], 'and the survivor is stored');
    assert.equal(m.sent.length, 0, 'and not emailed again');
  });

  test('a merge seen by an invitations-only run waits for a run that can take the old profile out', async () => {
    const s = fullSam();
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    await pass([appInfo(1)], s);
    const merged = appInfo(1, { over: { candidate: { id: 'cand-9', name: 'Person 1' } } });
    await pass([merged], { ...mailer(), ...s, write: false });
    assert.deepEqual(s.removed, []);
    await pass([merged], s);
    assert.deepEqual(s.removed, ['ashby:acme:cand-1'], 'the next run that sends still sees the merge');
  });

  test('a Yes that Sam fails to take is sent on the next pass, not dropped', async () => {
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    const down = await pass([appInfo(1)], { upsert: async () => { throw new Error('Sam 503'); }, remove: async () => {} });
    assert.equal(down.failed, 1);
    const s = fullSam();
    const up = await pass([appInfo(1)], s);
    assert.equal(up.sent, 1);
    assert.equal(s.profiles.length, 1);
  });

  test('a No whose removal fails is retried until they are out', async () => {
    const s = fullSam();
    await pass([appInfo(1)], mailer());
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'yes' });
    await pass([appInfo(1)], s);
    recordReply({ companyId: 'acme', applicationId: 'app-1', answer: 'no' });
    await pass([appInfo(1)], { upsert: s.upsert, remove: async () => { throw new Error('Sam 503'); } });
    await pass([appInfo(1)], s);
    assert.deepEqual(s.removed, ['ashby:acme:cand-1']);
  });

  test('a click for an application Ashby no longer lists does nothing, and fails nothing', async () => {
    recordReply({ companyId: 'acme', applicationId: 'app-gone', answer: 'yes' });
    const s = fullSam();
    const r = await pass([appInfo(1)], { ...mailer(), ...s });
    assert.equal(s.profiles.length, 0);
    assert.equal(r.failed, 0);
  });
});

// ── helpers ──────────────────────────────────────────────────────────────────────────────

async function withServer(fn) {
  const server = createConsentServer({ secret: SECRET });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); server.closeAllConnections?.(); }
}

const post = (base, fields) => fetch(`${base}/talent-pool/consent`, {
  method: 'POST', redirect: 'manual', body: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' },
});

/** Just enough SMTP to accept, or refuse, one message — so the real wire protocol is exercised. */
function fakeSmtp({ refuse = false } = {}) {
  const got = { rcpt: [], from: '', data: '' };
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.write('220 fake ESMTP\r\n');
    let buf = ''; let inData = false;
    sock.on('data', (chunk) => {
      buf += chunk;
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; sock.write('250 2.0.0 queued\r\n'); } else got.data += `${line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 fake\r\n');
        else if (cmd === 'MAIL') { got.from = line; sock.write('250 2.1.0 ok\r\n'); }
        else if (cmd === 'RCPT') { got.rcpt.push(line); sock.write(refuse ? '550 5.1.1 no such user\r\n' : '250 2.1.5 ok\r\n'); }
        else if (cmd === 'DATA') { inData = true; sock.write('354 go ahead\r\n'); }
        else if (cmd === 'QUIT') sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(got, {
    port: server.address().port,
    close: () => server.close(),
  }))));
}
