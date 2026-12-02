/**
 * Sam's endpoint, held to what it was verified to do live on 2026-12-01: typed errors, a
 * one-person score that takes up to Sam's 90 s, and a batch that can sit in `queued` forever.
 */
import './isolate-state.js'; // first, so a file run on its own never writes to the real .sam/
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.SAM_API_TOKEN ??= 'test-token';
process.env.SAM_API_BASE = 'http://127.0.0.1:9';   // a stub that misses must never reach the real Sam
const { SamApiError, explainSamError, waitForBatch, submitOne, registerJob, resultFor } = await import('../sam-integration/sam/client.js');
const { snapshotFromSamPayload } = await import('../sam-integration/ingest/samPayload.js');
// Every import before the first describe: an await after one lets the runner start, finish
// and restore the real fetch before the later tests are registered.
const { toSamApplicant } = await import('../sam-integration/ingest/applicationForm.js');
const { fetchJobDescription } = await import('../sam-integration/services/jobDescriptions.js');
const { createCallbackServer } = await import('../sam-integration/sam/callback.js');

const realFetch = globalThis.fetch;
let answer;
before(() => { globalThis.fetch = async (url, init) => answer(url, init); });
after(() => { globalThis.fetch = realFetch; });
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe("Sam's typed errors", () => {
  test("carry Sam's code, so a caller can act on which one it was", async () => {
    answer = () => reply(422, { error: 'resume_image_only', reason: 'The resume produced only 0 characters of readable text.' });
    const err = await submitOne({ samJobId: 'j', applicant: { source_person_id: 'p' } }).catch((e) => e);
    assert.ok(err instanceof SamApiError);
    assert.equal(err.code, 'resume_image_only');
  });

  test('are explained in plain words, and say whether trying again can help', () => {
    const scanned = explainSamError(Object.assign(new SamApiError('/api/v1/snapshots', 422, 'x'), { code: 'resume_image_only' }));
    assert.match(scanned.plain, /scan/i);
    assert.equal(scanned.retry, false, 'the same file fails the same way');
    assert.equal(explainSamError(Object.assign(new SamApiError('/x', 404, 'x'), { code: 'job_not_registered' })).retry, true);
    assert.equal(explainSamError(new Error('socket hang up')).retry, true, 'anything unrecognised is worth another pass');
  });

  test('a one-person score is given longer than Sam takes to answer', async () => {
    let signal;
    answer = (url, init) => { signal = init.signal; return reply(200, { snapshot: {} }); };
    await submitOne({ samJobId: 'j', applicant: { source_person_id: 'p' } });
    // AbortSignal.timeout does not expose its delay; a 60 s signal would already be aborted
    // after 61 s of fake time, so check it survives Sam's documented 90 s instead.
    assert.equal(signal.aborted, false);
    const { ONE_PERSON_TIMEOUT_MS } = await import('../sam-integration/sam/client.js');
    assert.ok(ONE_PERSON_TIMEOUT_MS > 90_000, `Sam allows 90 s per applicant; we wait ${ONE_PERSON_TIMEOUT_MS} ms`);
  });
});

describe('Waiting on a batch', () => {
  const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };
  const statuses = (...list) => { let i = 0; return async () => list[Math.min(i++, list.length - 1)]; };

  test('finishes when Sam says it is complete', async () => {
    const c = clock();
    const out = await waitForBatch('b', { ...c, status: statuses(
      { status: 'queued', started_at: null }, { status: 'running', started_at: 'x' },
      { status: 'completed', started_at: 'x', completed_at: 'y', applicant_results: [] }) });
    assert.equal(out.outcome, 'done');
    assert.equal(out.status.status, 'completed');
  });

  test('gives up on a batch that never starts, instead of waiting out the whole budget', async () => {
    const c = clock();
    const out = await waitForBatch('b', { ...c, startWithinMs: 120_000, status: statuses({ status: 'queued', started_at: null }) });
    assert.equal(out.outcome, 'never-started');
    assert.ok(c.now() <= 130_000, `stopped after ${c.now()} ms`);
  });

  test('gives up on a batch that starts and runs past its time', async () => {
    const c = clock();
    const out = await waitForBatch('b', { ...c, startWithinMs: 60_000, finishWithinMs: 300_000, status: statuses({ status: 'running', started_at: 'x' }) });
    assert.equal(out.outcome, 'timed-out');
  });
});

describe("Sam's payload version", () => {
  const payload = (v) => ({ schema_version: v, match: { percent: 70 }, role_anchors: { items: [] }, net_read: 'x' });
  const ashby = { candidate: { id: 'c', name: 'n' }, job: { title: 't' }, applicationId: 'a' };

  test('a version this integration was not written for is refused, not misread', () => {
    assert.throws(() => snapshotFromSamPayload(payload(2), ashby), /schema_version: expected 1, got 2/);
  });

  test('version 1, as Sam sends today, is read', () => {
    assert.doesNotThrow(() => snapshotFromSamPayload(payload(1), ashby));
  });
});

// ── Ash's handoff, Part 1 (2 Dec 2026): the new fields, the batch result shape, the callback ──


const CONSENT_PATH = '6a702baa-d281-43ab-aa38-d826a11e2c32';
const form = {
  sections: [{ fields: [
    { field: { path: '_systemfield_name', type: 'String', title: 'Name' } },
    { field: { path: '_systemfield_resume', type: 'File', title: 'Resume' } },
    { field: { path: 'years_of_experience', type: 'Number', title: 'Years of Experience' } },
    { field: { path: CONSENT_PATH, type: 'Boolean', title: 'Let Sam consider me for other roles' } },
  ] }],
};

describe('What each applicant carries to Sam', () => {
  const candidate = {
    id: 'cand-1', name: 'Dana Example',
    primaryEmailAddress: { value: 'dana@example.com' },
    phoneNumbers: [{ value: '+1 555 0100', isPrimary: true }],
  };
  const application = {
    id: 'app-1', createdAt: '2026-11-30T10:00:00.000Z',
    submitterClientIp: '203.0.113.9', submitterUserAgent: 'Mozilla/5.0 secret',
    applicationFormSubmissions: [{ id: 's1', formDefinition: form,
      submittedValues: { _systemfield_name: 'Dana Example', years_of_experience: 6, [CONSENT_PATH]: true } }],
  };
  const resume = { bytes: Buffer.from('%PDF-1.4 x') };

  test("carries Ash's new fields, with Ashby's own question ids and titles", () => {
    const a = toSamApplicant({ candidate, application, resume });
    assert.equal(a.source_person_id, 'cand-1');
    assert.equal(a.person_email, 'dana@example.com');
    assert.equal(a.person_phone, '+1 555 0100');
    assert.equal(a.source_application_id, 'app-1');
    assert.equal(a.applied_at, '2026-11-30T10:00:00.000Z');
    assert.deepEqual(a.answers, [
      { question_id: 'years_of_experience', question_text: 'Years of Experience', answer: 6 },
      { question_id: CONSENT_PATH, question_text: 'Let Sam consider me for other roles', answer: true },
    ]);
    assert.equal(a.resume_pdf_base64, resume.bytes.toString('base64'));
  });

  test("never carries the applicant's IP address or browser", () => {
    const json = JSON.stringify(toSamApplicant({ candidate, application, resume }));
    assert.doesNotMatch(json, /203\.0\.113\.9|Mozilla/);
  });

  test('leaves out what Ashby does not have, rather than sending null', () => {
    const a = toSamApplicant({ candidate: { id: 'c', name: 'No Email' }, application: { id: 'a' }, resume });
    assert.equal('person_email' in a, false);
    assert.equal('applied_at' in a, false);
  });
});

describe("The job's consent question", () => {
  const fake = (posting) => async (endpoint) => (endpoint === '/job.info'
    ? { id: 'job-1', title: 'Account Executive', jobPostingIds: ['post-1'] }
    : { descriptionPlain: 'A long enough description. '.repeat(20), ...posting });

  test("is found on the posting's form, by its wording, and sent with the job", async () => {
    const d = await fetchJobDescription('job-1', { post: fake({ applicationFormDefinition: form }) });
    assert.equal(d.consentQuestionId, CONSENT_PATH);

    let sent;
    answer = (url, init) => { sent = JSON.parse(init.body); return reply(200, { job_id: 'sam-1', anchors: [], anchor_set_changed: false }); };
    await registerJob({ ashbyJobId: 'job-1', companyId: 'acme', title: 't', description: 'd', consentQuestionId: d.consentQuestionId });
    assert.equal(sent.consent_question_id, CONSENT_PATH);
  });

  test('is left out for a job whose form does not ask it', async () => {
    const d = await fetchJobDescription('job-1', { post: fake({ applicationFormDefinition: { sections: [] } }) });
    assert.equal(d.consentQuestionId, null);
    let sent;
    answer = (url, init) => { sent = JSON.parse(init.body); return reply(200, { job_id: 'sam-1', anchors: [] }); };
    await registerJob({ ashbyJobId: 'job-1', companyId: 'acme', title: 't', description: 'd', consentQuestionId: null });
    assert.equal('consent_question_id' in sent, false);
  });
});

describe("A finished batch, in the shape Ash's Part 2 documents", () => {
  const status = {
    batch_id: 'b1', status: 'completed',
    applicant_results: [
      { source_person_id: 'cand-1', status: 'completed', snapshot_id: 'snap-1' },
      { source_person_id: 'cand-2', status: 'failed', error: 'The resume produced only 0 characters.', error_code: 'resume_image_only' },
    ],
    snapshots: [{ assets: { snapshot_url: 'https://app.launchsam.com/snapshot/snap-1' }, match: { percent: 70 } }],
  };

  test("finds each person's snapshot through their result row", () => {
    assert.equal(resultFor(status, 'cand-1').snapshot.match.percent, 70);
  });

  test("reports a failed person with Sam's code, and nobody else", () => {
    const r = resultFor(status, 'cand-2');
    assert.equal(r.snapshot, undefined);
    assert.equal(r.error.code, 'resume_image_only');
  });

  test('says nothing came back for someone Sam does not mention', () => {
    assert.equal(resultFor(status, 'cand-9'), null);
  });
});

describe("Sam's callback", () => {
  const TOKEN = 'callback-token-0123';
  let base; let server; let got;
  before(async () => {
    got = [];
    server = createCallbackServer({ token: TOKEN, onResult: async (body) => { got.push(body.batch_id); } });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  const send = (body, token = TOKEN) => realFetch(`${base}/sam/callback`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

  test("refuses anything not carrying Sam's token", async () => {
    assert.equal((await send({ batch_id: 'x' }, null)).status, 401);
    assert.equal((await send({ batch_id: 'x' }, 'wrong')).status, 401);
    assert.deepEqual(got, []);
  });

  test('acts on a batch once, however many times Sam delivers it', async () => {
    const body = { batch_id: 'b-twice', status: 'completed', delivery: { attempt: 1 } };
    assert.equal((await send(body)).status, 200);
    const again = await send({ ...body, delivery: { attempt: 2 } });
    assert.equal(again.status, 200, 'a 2xx, or Sam keeps retrying');
    assert.equal((await again.json()).duplicate, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(got, ['b-twice']);
  });
});

describe('A batch, from sent to written', () => {
  test('its people are in flight until it is delivered, then not', async () => {
    const { recordBatch, inFlight, isBatchDelivered, deliverBatch } = await import('../sam-integration/delivery/samResults.js');
    recordBatch({ batchId: 'b-flow', jobId: 'job-1', samJobId: 'sam-1', people: [
      { candidateId: 'cand-1', applicationId: 'app-1' },
      { candidateId: 'cand-2', applicationId: 'app-2' },
      { candidateId: 'cand-3', applicationId: 'app-3' },
    ] });
    assert.ok(inFlight().has('cand-1:job-1'), 'not sent again by an overlapping sweep');

    const wrote = [];
    const out = await deliverBatch({
      batch_id: 'b-flow', status: 'completed',
      applicant_results: [
        { source_person_id: 'cand-1', status: 'completed', snapshot_id: 's1' },
        { source_person_id: 'cand-2', status: 'failed', error: 'no text', error_code: 'resume_image_only' },
        { source_person_id: 'cand-3', status: 'completed', snapshot_id: 's3' },
      ],
      snapshots: [{ snapshot_id: 's1' }, { snapshot_id: 's3' }],
    }, {
      via: 'callback',
      deliver: async ({ candidateId, applicationId }) => { wrote.push([candidateId, applicationId]); return {}; },
      delivered: (candidateId) => candidateId === 'cand-3',   // already written by an earlier pass
    });

    assert.deepEqual(wrote, [['cand-1', 'app-1']], 'each person once, onto their own application');
    assert.deepEqual(out.results.map((r) => r.outcome), ['delivered', 'failed', 'already']);
    assert.equal(out.results[1].error.code, 'resume_image_only');
    assert.ok(isBatchDelivered('b-flow'));
    assert.equal(inFlight().has('cand-1:job-1'), false);
  });

  test('a batch this install never sent is left alone', async () => {
    const { deliverBatch } = await import('../sam-integration/delivery/samResults.js');
    const out = await deliverBatch({ batch_id: 'someone-elses' }, { via: 'callback', deliver: async () => assert.fail('wrote') });
    assert.equal(out.unknown, true);
  });
});

describe('The note on the candidate', () => {
  test("links both of Sam's hosted copies: the Snapshot page and its PDF", async () => {
    const { readFileSync } = await import('node:fs');
    const { composeNoteHtml, composeNote } = await import('../sam-integration/endpoints/candidate.createNote.js');
    const sam = JSON.parse(readFileSync(new URL('../docs/sam-snapshot-payload-example.json', import.meta.url), 'utf8'));
    // As the live endpoint sends them (verified 2026-12-01); the example predates `assets`.
    sam.assets = { snapshot_url: 'https://app.launchsam.com/snapshot/x', snapshot_pdf_url: 'https://app.launchsam.com/snapshot/x/pdf' };
    const snapshot = snapshotFromSamPayload(sam, { candidate: { id: 'c', name: 'Dana Example' }, job: { title: 'AE' }, applicationId: 'a' });
    assert.ok(snapshot.samPdfUrl, 'the example carries a PDF link');
    assert.ok(composeNoteHtml(snapshot, snapshot.samUrl).includes(`href="${snapshot.samPdfUrl}"`));
    assert.ok(composeNote(snapshot, snapshot.samUrl).includes(snapshot.samPdfUrl));
  });
});
