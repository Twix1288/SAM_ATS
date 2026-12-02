/**
 * The candidate's own "consider me for other roles" tick, and the profile it lets Sam keep.
 *
 * Shapes are the live ones: application.info with `expand: ["applicationFormSubmissions"]`,
 * verified against the sandbox on 2026-11-05 — one submission per application, Yes/No answers
 * as real booleans keyed by `field.path`, and the IP and user agent riding on the same object.
 */
import './isolate-state.js'; // first, so a file run on its own never writes to the real .sam/
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { consentOf, answersOf, toTalentProfile } from '../sam-integration/ingest/applicationForm.js';
import { talentPoolPass, resetTalentPool, TALENT } from '../sam-integration/delivery/talentPool.js';
import { SAM_TALENT_POOL_QUESTION } from '../shared/ashby-contract.js';
import { MAX_ATTEMPTS } from '../sam-integration/delivery/ledger.js';
import { field, appInfo, candidateInfo, ashby, sam, resubmitted } from './fixtures/talentPool.js';

const QUESTION = SAM_TALENT_POOL_QUESTION.title;

describe('Reading the tick off the application form', () => {
  test('Yes is consent', () => {
    const c = consentOf(appInfo(1, { consent: true }));
    assert.equal(c.asked, true);
    assert.equal(c.given, true);
    assert.equal(c.answeredAt, '2026-10-01T00:00:00.000Z');
  });

  test('No, and a form without the question, are both not consent', () => {
    assert.deepEqual(
      [consentOf(appInfo(1, { consent: false })).given, consentOf(appInfo(1)).given],
      [false, false],
    );
    assert.equal(consentOf(appInfo(1)).asked, false, 'a form that never asked must read as "not asked", not "said no"');
  });

  test('only a real boolean true counts', () => {
    // A truthy string is not a Yes. Consent is never inferred.
    assert.equal(consentOf(appInfo(1, { consent: 'true' })).given, false);
    assert.equal(consentOf(appInfo(1, { consent: null })).given, false);
  });

  test('the question is found by its wording, whatever Ashby named its path', () => {
    const info = appInfo(1);
    info.applicationFormSubmissions[0].formDefinition.sections[0].fields.push(
      field('cq_8f2a', `  ${QUESTION.toUpperCase()}  `, 'Boolean'));
    info.applicationFormSubmissions[0].submittedValues.cq_8f2a = true;
    assert.equal(consentOf(info).given, true);
  });

  test('punctuation a person adds in the form editor still matches', () => {
    // Typed by hand in Ashby: a trailing "?" or "." must not silently turn every Yes into "never asked".
    for (const title of [`${QUESTION}?`, `${QUESTION}.`, `${QUESTION} ?`, `“${QUESTION}”`]) {
      const info = appInfo(1);
      info.applicationFormSubmissions[0].formDefinition.sections[0].fields.push(field('cq_p', title, 'Boolean'));
      info.applicationFormSubmissions[0].submittedValues.cq_p = true;
      assert.equal(consentOf(info).given, true, title);
    }
  });

  test('a different question that shares the words is not the tick', () => {
    const info = appInfo(1);
    info.applicationFormSubmissions[0].formDefinition.sections[0].fields.push(
      field('cq_x', `Don't ${QUESTION}`, 'Boolean'));
    info.applicationFormSubmissions[0].submittedValues.cq_x = true;
    assert.equal(consentOf(info).asked, false);
  });

  test('a free-text question with the same wording is not a tick', () => {
    const info = appInfo(1);
    info.applicationFormSubmissions[0].formDefinition.sections[0].fields.push(field('cq_txt', QUESTION, 'String'));
    info.applicationFormSubmissions[0].submittedValues.cq_txt = 'yes please';
    assert.equal(consentOf(info).asked, false);
  });

  test('applying to the same job again: the newest submission is the answer', () => {
    const again = resubmitted(appInfo(1, { consent: true }), false, '2026-10-20T00:00:00.000Z');
    const c = consentOf(again);
    assert.equal(c.given, false);
    assert.equal(c.submissionId, 'app-1-sub-2');
    assert.equal(c.answeredAt, '2026-10-20T00:00:00.000Z', 'a later submission was given by the time the application last changed, not when it was created');
  });

  test('applying again: the profile carries the newest answers once, not every submission', () => {
    const again = resubmitted(appInfo(1, { consent: false }), true, '2026-10-20T00:00:00.000Z');
    const paths = answersOf(again).map((x) => x.path);
    assert.deepEqual(paths, [...new Set(paths)], 'no answer repeated');
  });

  test('an application with no form at all was never asked', () => {
    // Sourced or recruiter-added applications have no submission.
    assert.equal(consentOf({ id: 'a', applicationFormSubmissions: [] }).asked, false);
    assert.equal(consentOf({ id: 'a' }).asked, false);
  });
});

describe('The profile Sam keeps', () => {
  const resume = { filename: 'person_1.pdf', contentType: 'application/pdf', bytes: Buffer.from('%PDF-1.7 résumé') };
  const profile = () => toTalentProfile({
    application: appInfo(1, { consent: true }), candidate: candidateInfo(1), resume, companyId: 'acme',
  });

  test('keyed per company and person, so a second application updates rather than duplicates', () => {
    assert.equal(profile().key, 'ashby:acme:cand-1');
    assert.equal(profile().source_person_id, 'cand-1');
  });

  test('carries who they are, what they answered, and their résumé', () => {
    const p = profile();
    assert.equal(p.person_name, 'Person 1');
    assert.deepEqual(p.emails, ['p1@example.com']);
    assert.deepEqual(p.links, ['https://linkedin.com/in/p1']);
    assert.equal(p.location, 'Austin, TX');
    assert.deepEqual(p.answers.map((a) => a.path), ['needs_visa_sponsorship', 'example_project']);
    assert.equal(p.resume.filename, 'person_1.pdf');
    assert.equal(p.resume.base64, resume.bytes.toString('base64'));
    assert.match(p.resume.sha256, /^[0-9a-f]{64}$/);
    assert.equal(p.consent.answered_yes, true);
    assert.equal(p.consent.question, QUESTION);
    assert.equal(p.applied_for.title, 'Account Executive');
  });

  test('never carries what the employer knows about them, or how they browsed', () => {
    const wire = JSON.stringify(profile());
    for (const leak of ['203.0.113.9', 'Mozilla', 'Recruiter', 'Failed Phone Screen', 'RejectedByOrg',
      'Internal rating', 'Do not hire', 'Archived', 'file-id-1', 'h-1']) {
      assert.ok(!wire.includes(leak), `"${leak}" must not reach Sam`);
    }
  });

  test('no résumé on the record still makes a profile — the answers are worth keeping', () => {
    const p = toTalentProfile({ application: appInfo(1, { consent: true }), candidate: candidateInfo(1), resume: null, companyId: 'acme' });
    assert.equal(p.resume, null);
  });

  test('refuses to build without consent, so no caller can send one by mistake', () => {
    assert.throws(() => toTalentProfile({
      application: appInfo(1, { consent: false }), candidate: candidateInfo(1), resume, companyId: 'acme',
    }), /consent/);
  });

  test('answersOf skips system fields and files — identity comes from the candidate record', () => {
    const paths = answersOf(appInfo(1, { consent: true })).map((a) => a.path);
    assert.ok(!paths.some((p) => p.startsWith('_systemfield_')));
    assert.ok(paths.includes('sam_other_roles'));
  });
});

describe('The pass', () => {
  beforeEach(() => resetTalentPool());

  test('only the people who ticked Yes are sent, and each application is read once', async () => {
    const a = ashby([appInfo(1, { consent: true }), appInfo(2, { consent: false }), appInfo(3), appInfo(4, { consent: true })]);
    const s = sam();
    const first = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.sent, ['ashby:acme:cand-1', 'ashby:acme:cand-4']);
    assert.equal(first.sent, 2);
    assert.equal(first.declined, 1);
    assert.equal(first.notAsked, 1);
    assert.equal(a.calls.candidate, 2, 'nobody who said No has their record read');

    const second = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.equal(second.sent, 0);
    assert.equal(second.alreadyChecked, 4);
    assert.equal(a.calls.form, 4, 'an application Ashby shows unchanged is not read again');
  });

  test('a No given by applying to the same job again takes them out, and a Yes after it puts them back', async () => {
    // Ashby adds the new answer to the same application; the pass sees it because updatedAt moved.
    const s = sam();
    const yes = appInfo(1, { consent: true });
    await talentPoolPass({ ...ashby([yes]), ...s, companyId: 'acme', write: true });
    const no = resubmitted(yes, false, '2026-10-20T00:00:00.000Z');
    const second = await talentPoolPass({ ...ashby([no]), ...s, companyId: 'acme', write: true });
    assert.equal(second.withdrawn, 1);
    assert.deepEqual(s.removed, ['ashby:acme:cand-1']);
    const yesAgain = resubmitted(no, true, '2026-10-25T00:00:00.000Z');
    const third = await talentPoolPass({ ...ashby([yesAgain]), ...s, companyId: 'acme', write: true });
    assert.equal(third.sent, 1);
    assert.deepEqual(s.sent, ['ashby:acme:cand-1', 'ashby:acme:cand-1']);
  });

  test('an application that changed for another reason is read again, and nothing is sent twice', async () => {
    // A stage move also moves updatedAt. Same submission, same answer: nothing to do.
    const s = sam();
    const yes = appInfo(1, { consent: true });
    await talentPoolPass({ ...ashby([yes]), ...s, companyId: 'acme', write: true });
    const moved = ashby([{ ...yes, updatedAt: '2026-10-15T00:00:00.000Z', status: 'Active' }]);
    const second = await talentPoolPass({ ...moved, ...s, companyId: 'acme', write: true });
    assert.equal(moved.calls.form, 1, 'read again, because Ashby says it changed');
    assert.equal(second.sent, 0);
    assert.equal(second.alreadyChecked, 1);
    assert.deepEqual(s.sent, ['ashby:acme:cand-1']);
    await talentPoolPass({ ...moved, ...s, companyId: 'acme', write: true });
    assert.equal(moved.calls.form, 1, 'and not again until it changes again');
  });

  test('a dry run sends nothing and remembers nothing', async () => {
    const a = ashby([appInfo(1, { consent: true })]);
    const s = sam();
    const dry = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: false });
    assert.equal(dry.wouldSend, 1);
    assert.deepEqual(s.sent, []);
    const real = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.equal(real.sent, 1, 'the dry run must not have marked them done');
  });

  test('a failed send is not remembered, so the next pass retries it', async () => {
    const a = ashby([appInfo(1, { consent: true })]);
    const failing = { upsert: async () => { throw new Error('Sam 503'); }, remove: async () => {} };
    const first = await talentPoolPass({ ...a, ...failing, companyId: 'acme', write: true });
    assert.equal(first.failed, 1);
    const s = sam();
    const second = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.sent, ['ashby:acme:cand-1']);
    assert.equal(second.sent, 1);
  });

  test('a later No from the same person takes them back out', async () => {
    // Consent is theirs to withdraw. The newest answer wins, whichever order Ashby lists them in.
    const yes = appInfo(1, { consent: true });
    const no = appInfo(2, { consent: false, over: { candidate: { id: 'cand-1', name: 'Person 1' }, createdAt: '2026-10-09T00:00:00.000Z' } });
    const s = sam();
    await talentPoolPass({ ...ashby([yes]), ...s, companyId: 'acme', write: true });
    const pass = await talentPoolPass({ ...ashby([no, yes]), ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.removed, ['ashby:acme:cand-1']);
    assert.equal(pass.withdrawn, 1);
  });

  test('a No from someone never sent removes nothing', async () => {
    const s = sam();
    await talentPoolPass({ ...ashby([appInfo(2, { consent: false })]), ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.removed, []);
  });

  test('status does not matter — consent does', async () => {
    const hired = appInfo(1, { consent: true, over: { status: 'Hired' } });
    const active = appInfo(2, { consent: true, over: { status: 'Active' } });
    const s = sam();
    const pass = await talentPoolPass({ ...ashby([hired, active]), ...s, companyId: 'acme', write: true });
    assert.equal(pass.sent, 2);
  });

  test('a résumé that will not download fails the row rather than sending a profile without it', async () => {
    const a = ashby([appInfo(1, { consent: true })]);
    a.fetchResume = async () => { throw new Error('signed url expired'); };
    const s = sam();
    const pass = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.equal(pass.failed, 1);
    assert.deepEqual(s.sent, []);
  });

  test('no résumé on the record at all is sent without one', async () => {
    const a = ashby([appInfo(1, { consent: true, over: { resumeFileHandle: null } })]);
    const s = sam();
    const pass = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.equal(pass.sent, 1);
    assert.equal(a.calls.resume, 0);
  });

  test('a send Sam keeps rejecting stops after the cap and asks for a person', async () => {
    const a = ashby([appInfo(1, { consent: true })]);
    let tries = 0;
    const rejecting = { upsert: async () => { tries++; throw new Error('Sam 400: resume too large'); }, remove: async () => {} };
    for (let i = 0; i < MAX_ATTEMPTS; i++) await talentPoolPass({ ...a, ...rejecting, companyId: 'acme', write: true });
    const after = await talentPoolPass({ ...a, ...rejecting, companyId: 'acme', write: true });
    assert.equal(tries, MAX_ATTEMPTS, 'past the cap nothing more is spent on them');
    assert.equal(after.needsAHuman, 1);
  });

  test('an older Yes retried after a newer No is not sent — their latest answer stands', async () => {
    const olderYes = appInfo(1, { consent: true });
    const newerNo = appInfo(2, { consent: false, over: { candidate: { id: 'cand-1', name: 'Person 1' }, createdAt: '2026-10-09T00:00:00.000Z' } });
    // The Yes fails first time round, the No is recorded, then the Yes is retried.
    const flaky = { upsert: async () => { throw new Error('Sam 503'); }, remove: async () => {} };
    await talentPoolPass({ ...ashby([olderYes, newerNo]), ...flaky, companyId: 'acme', write: true });
    const s = sam();
    const retry = await talentPoolPass({ ...ashby([olderYes, newerNo]), ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.sent, []);
    assert.equal(retry.superseded, 1);
  });

  test('a merged candidate is moved to their surviving id', async () => {
    const s = sam();
    await talentPoolPass({ ...ashby([appInfo(1, { consent: true })]), ...s, companyId: 'acme', write: true });
    // Ashby merges cand-1 into cand-9: the same application now names the surviving person.
    const merged = appInfo(1, { consent: true, over: { candidate: { id: 'cand-9', name: 'Person 1' } } });
    const a = ashby([merged]);
    a.readCandidate = async () => ({ ...candidateInfo(1), id: 'cand-9' });
    const pass = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.removed, ['ashby:acme:cand-1'], 'the retired id is taken out');
    assert.deepEqual(s.sent, ['ashby:acme:cand-1', 'ashby:acme:cand-9'], 'and the survivor is stored');
    assert.equal(pass.moved, 1);
  });

  test('a candidate deleted from Ashby is deleted from the pool', async () => {
    const s = sam();
    await talentPoolPass({ ...ashby([appInfo(1, { consent: true }), appInfo(2, { consent: true })]), ...s, companyId: 'acme', write: true });
    const a = ashby([appInfo(2, { consent: true })]);
    a.readForm = async (id) => { if (id === 'app-1') throw Object.assign(new Error('application_not_found'), { status: 200 }); return appInfo(2, { consent: true }); };
    const pass = await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.removed, ['ashby:acme:cand-1']);
    assert.equal(pass.erased, 1);
  });

  test('an application merely missing from one list is confirmed before anything is deleted', async () => {
    const s = sam();
    await talentPoolPass({ ...ashby([appInfo(1, { consent: true })]), ...s, companyId: 'acme', write: true });
    const a = ashby([]);
    a.readForm = async () => appInfo(1, { consent: true });      // still there when asked directly
    await talentPoolPass({ ...a, ...s, companyId: 'acme', write: true });
    assert.deepEqual(s.removed, []);
  });

  test('sending refuses to run without a real company id', async () => {
    await assert.rejects(talentPoolPass({ ...ashby([]), ...sam(), write: true }), /companyId/);
  });

  test('every outcome is one of the named ones', () => {
    assert.deepEqual(Object.keys(TALENT).sort(),
      ['alreadyChecked', 'declined', 'erased', 'failed', 'invited', 'moved', 'needsAHuman', 'noCandidate', 'notAsked',
        'sent', 'superseded', 'withdrawn', 'wouldInvite', 'wouldSend'].sort());
  });
});
