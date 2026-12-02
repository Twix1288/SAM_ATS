/**
 * One pass over every application, sending the people who said yes to Sam's talent pool.
 *
 *   the candidate ticks "Let Sam consider me for other roles" on the application form
 *   → this pass reads each application's form once
 *   → Yes: their profile (identity, answers, résumé) goes to Sam, keyed per company + person
 *   → Sam stores it and grades what they are good and bad at, for roles beyond this one
 *   → a later No from the same person takes them back out
 *
 * Independent of job enrolment and of application status. The client turned this on by
 * adding the question to its form; the candidate decided by answering it. Whether this
 * application was rejected, hired or is still in process is not a reason to override either.
 *
 * EACH APPLICATION IS READ ONCE, UNTIL ASHBY SAYS IT CHANGED. Every outcome — sent, declined,
 * not asked — is remembered with the application's `updatedAt`, and the next pass spends
 * nothing on it. Applying to the same job again adds a submission to the same application and
 * moves `updatedAt` (verified live 2026-11-06), so a changed application is read again; only a
 * new submission is acted on. A failure is remembered only as a count: the next pass retries
 * it, up to MAX_ATTEMPTS.
 *
 * WHEN THE FORM DID NOT ASK, THE CANDIDATE IS EMAILED — once per person, never per application
 * (delivery/invite.js). Their click lands in the replies file; the pass acts on the newest
 * answer for each application, and a newer answer on a form outranks an older click, and the
 * other way round. Only people who applied themselves are emailed, and only from the moment
 * invitations were first switched on: a client's existing pipeline is not mailed out of the blue.
 *
 * THE PASS KEEPS THE POOL HONEST WITHOUT ANY WEBHOOK. Every pass sees the whole list, so it
 * notices on its own when Ashby has merged two candidates (an application we read now names a
 * different person) or deleted one (none of their applications is listed, and Ashby confirms
 * `application_not_found`). Both take the stale profile out of Sam's pool.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ENDPOINTS } from '../../shared/ashby-contract.js';
import { post, postAll } from '../endpoints/client.js';
import { fetchFile } from '../ingest/ashbyFile.js';
import { readForm as defaultReadForm, consentOf, toTalentProfile } from '../ingest/applicationForm.js';
import { upsertTalentProfile, removeTalentProfile } from '../sam/client.js';
import { appendRow } from './files.js';
import { raiseAlert, ALERT, SEVERITY } from './alerts.js';
import { MAX_ATTEMPTS } from './ledger.js';
import {
  composeInvite, consentLink, inviteConfig, isDeliverable, readReplies, sendInvite, INVITE_QUESTION,
} from './invite.js';

export const TALENT = {
  sent: 'sent',
  wouldSend: 'would_send',
  declined: 'declined',
  withdrawn: 'withdrawn',
  superseded: 'superseded',
  notAsked: 'not_asked',
  moved: 'moved',
  erased: 'erased',
  alreadyChecked: 'already_checked',
  noCandidate: 'no_candidate',
  needsAHuman: 'needs_a_human',
  failed: 'failed',
  invited: 'invited',
  wouldInvite: 'would_invite',
};

/** A row in the file, not a result: when invitations were first switched on. */
const INVITES_STARTED = 'invites_started';

const FILE = () => process.env.SAM_TALENT_POOL ?? '.sam/talent-pool.jsonl';

/**
 * Everything the pass knows, rebuilt by replaying the file through `apply` — the same
 * function that updates it live, so what a restart reads back can never disagree with what
 * the running pass decided.
 */
let state = null;
const empty = () => ({
  checked: new Map(),   // applicationId → its final row
  failures: new Map(),  // applicationId → failed attempts so far
  latest: new Map(),    // candidateId → { answeredAt, yes } — their newest answer
  pooled: new Map(),    // candidateId → { key, applicationId, answeredAt } — in Sam's pool now
  invitedApps: new Set(),     // applicationIds an invitation went out for
  invitedPeople: new Set(),   // candidateIds emailed
  invitedEmails: new Set(),   // sha256 of each address emailed — two records, one inbox, one email
  acted: new Map(),           // replyId → applicationId, for every click already acted on
  inviteStart: null,          // when invitations were first switched on
});

function apply(s, row) {
  if (row.outcome === INVITES_STARTED) { s.inviteStart ??= row.at; return; }
  const id = row.applicationId;
  // A failure is not acted on: it is counted below and retried, up to the cap.
  if (row.replyId && row.outcome !== TALENT.failed) s.acted.set(row.replyId, id);
  const answer = (yes) => {
    const prev = s.latest.get(row.candidateId);
    if (!prev || String(row.answeredAt) >= String(prev.answeredAt)) s.latest.set(row.candidateId, { answeredAt: row.answeredAt, yes });
  };
  switch (row.outcome) {
    case TALENT.failed: {
      const key = row.replyId ? `reply:${row.replyId}` : id;
      s.failures.set(key, (s.failures.get(key) ?? 0) + 1);
      return;
    }
    case TALENT.moved:
      // The application is re-read under the surviving id, so it stops counting as checked.
      s.checked.delete(id);
      s.failures.delete(id);
      s.pooled.delete(row.from);
      s.latest.delete(row.from);
      // A click on this application is acted on again, for the person it belongs to now.
      for (const [replyId, appId] of s.acted) if (appId === id) s.acted.delete(replyId);
      return;
    case TALENT.erased:
      s.pooled.delete(row.candidateId);
      s.latest.delete(row.candidateId);
      s.checked.set(id, row);
      return;
    case TALENT.sent:
      answer(true);
      s.pooled.set(row.candidateId, { key: row.key, applicationId: id, answeredAt: row.answeredAt });
      break;
    case TALENT.withdrawn:
      answer(false);
      s.pooled.delete(row.candidateId);
      break;
    case TALENT.declined:
      answer(false);
      break;
    case TALENT.invited:
      s.invitedApps.add(id);
      s.invitedPeople.add(row.candidateId);
      if (row.emailHash) s.invitedEmails.add(row.emailHash);
      break;
    default:
      break;
  }
  s.checked.set(id, row);
}

function current() {
  if (state) return state;
  state = empty();
  let text = '';
  try { text = readFileSync(FILE(), 'utf8'); } catch { return state; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { apply(state, JSON.parse(line)); } catch { /* a torn last line; appendRow starts the next one clean */ }
  }
  return state;
}

function remember(row) {
  const stamped = { ...row, at: new Date().toISOString() };
  appendRow(FILE(), stamped);
  apply(current(), stamped);
}

/**
 * Empties memory and does not re-read the file — the same contract as `ledger.reset`, so a
 * test starts from nothing even though earlier rows are still on disk.
 */
export const resetTalentPool = () => { state = empty(); };

const defaults = {
  listApplications: () => postAll(ENDPOINTS.listApplications, { limit: 100 }),
  readForm: (applicationId) => defaultReadForm(applicationId),
  readCandidate: (id) => post(ENDPOINTS.candidateInfo, { id }),
  fetchResume: (handle) => fetchFile(handle),
  upsert: upsertTalentProfile,
  remove: removeTalentProfile,
  readReplies,
};

/** Verified live: a deleted application answers `application_not_found`, never retryable. */
const isGone = (err) => /application_not_found/.test(String(err?.message));

const BEFORE_START = 'applied before invitations started';

/**
 * A "not asked" settled before invitations could reach it — by a run with invitations off, or
 * before an earlier start date — is looked at again once they can. Only applications on or after
 * the start, which the list itself shows without reading anything.
 */
const reopens = (seen, listed, { invites, cutoff }) => invites !== 'off'
  && seen.outcome === TALENT.notAsked && (!seen.detail || seen.detail === BEFORE_START)
  && String(listed.createdAt ?? '') >= cutoff;

const emailHash = (address) => createHash('sha256').update(address.trim().toLowerCase()).digest('hex');

/**
 * One full pass.
 *
 * Sending profiles and sending invitations are switched separately, so invitations can go out
 * — and answers collect — before Sam's talent-pool endpoint is live.
 *
 * @param {object}   args
 * @param {string}   args.companyId           scopes every profile key; required
 * @param {boolean}  [args.write=false]       send profiles to Sam; false sends and remembers none
 * @param {'off'|'dry'|'send'} [args.invites='off']  email the people whose form did not ask
 * @param {object}   [args.inviteConfig]      from invite.js; read from the environment if omitted
 * @param {Function} [args.onResult]          progress callback, per application
 */
export async function talentPoolPass({
  companyId, write = false, invites = 'off', inviteConfig: cfg = null, onResult = () => {}, ...overrides
}) {
  if (!companyId) throw new Error('talentPoolPass needs a companyId — every profile key is scoped to one.');
  const config = cfg ?? inviteConfig(process.env, { sending: invites === 'send' });
  const io = { sendInvite: (to, message) => sendInvite({ to, message }, config), ...defaults, ...overrides };
  const s = current();

  // Invitations start from the first run that sends one, so a client's existing pipeline is
  // never mailed. SAM_INVITE_SINCE reaches back further, deliberately.
  if (invites === 'send' && !s.inviteStart) remember({ outcome: INVITES_STARTED });
  const cutoff = invites === 'off' ? null
    : config.since ? new Date(config.since).toISOString() : (s.inviteStart ?? new Date().toISOString());

  // Oldest first, so when one person answered on several applications the newest answer is
  // applied last and wins — a Yes in March and a No in May leaves them out.
  const applications = [...(await io.listApplications())]
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  const results = [];
  const report = (r) => { results.push(r); onResult(r); };
  // An invitations-only run still remembers what it settles about an application, so the
  // next one does not read the same forms again — but never a form answer: those wait for
  // the run that can act on them.
  const record = write || invites === 'send';
  // `answered` and `willEmail` are this pass only: a dry run emails nobody, so the state never
  // learns who it would have emailed, and without them it would count a repeat applicant twice.
  const ctx = { companyId, write, record, invites, cutoff, config, io, s, report, answered: new Set(), willEmail: new Set() };
  const deferred = [];

  // Counted, not settled: the next pass retries until the cap. One person failing must not
  // stop the pass for everyone after them.
  const attempt = async ({ listed, base, candidateId, attempts }, fn) => {
    try {
      await fn();
    } catch (err) {
      if (record) remember({ applicationId: listed.id, candidateId, outcome: TALENT.failed, detail: err.message });
      report({ ...base, outcome: TALENT.failed, attempts: attempts + 1, detail: `${err.message} (attempt ${attempts + 1} of ${MAX_ATTEMPTS})` });
    }
  };

  for (const listed of applications) {
    const candidateId = listed.candidate?.id ?? listed.candidateId ?? null;
    const base = {
      applicationId: listed.id,
      candidateId,
      candidateName: listed.candidate?.name ?? null,
      jobTitle: listed.job?.title ?? null,
    };
    if (!candidateId) { report({ ...base, outcome: TALENT.noCandidate }); continue; }

    const seen = s.checked.get(listed.id);
    // Applying to the same job again changes the application rather than adding one, so an
    // application Ashby shows as changed since it was read is read again.
    const changed = seen?.listedAt && listed.updatedAt && String(listed.updatedAt) > String(seen.listedAt);
    if (seen && seen.candidateId === candidateId && !changed && !reopens(seen, listed, ctx)) {
      report({ ...base, outcome: TALENT.alreadyChecked });
      continue;
    }
    if (seen && seen.candidateId !== candidateId) {
      // Taking the old profile out needs a run that can reach Sam. Until then the application
      // is left exactly as it is, so that run still sees the merge.
      if (record && !write && s.pooled.has(seen.candidateId)) {
        report({ ...base, outcome: TALENT.moved, from: seen.candidateId, detail: 'moved on the next run that sends profiles' });
        continue;
      }
      try {
        await moveMerged({ ...ctx, base, from: seen.candidateId });
      } catch (err) {
        report({ ...base, outcome: TALENT.failed, detail: `merge: ${err.message}` });
        continue;
      }
    }

    const attempts = s.failures.get(listed.id) ?? 0;
    if (attempts >= MAX_ATTEMPTS) {
      report({ ...base, outcome: TALENT.needsAHuman, detail: `failed ${attempts} times — no longer retried` });
      continue;
    }

    const one = { ...ctx, listed, base, candidateId, attempts, seen };
    await attempt(one, async () => {
      const r = await checkOne(one);
      if (r.inviteLater) deferred.push({ ...one, application: r.application });
      else report(r);
    });
  }

  // Invitations are decided once every form has been read, so a person who answered the
  // question on any application — older or newer than this one — is never emailed it.
  for (const one of deferred) await attempt(one, async () => report(await inviteOne(one)));

  await actOnReplies({ ...ctx, applications });
  await eraseDeleted({ ...ctx, listedCandidates: new Set(applications.map((a) => a.candidate?.id ?? a.candidateId)) });

  return summarise(results, applications.length, record);
}

/** The application now names a different person: Ashby merged them. Out under the old key. */
async function moveMerged({ base, from, companyId, record, io, s, report }) {
  const wasPooled = s.pooled.get(from);
  if (record) {
    if (wasPooled) await io.remove(wasPooled.key);
    remember({ applicationId: base.applicationId, candidateId: base.candidateId, from, outcome: TALENT.moved });
  }
  report({ ...base, outcome: TALENT.moved, from, key: wasPooled?.key ?? `ashby:${companyId}:${from}` });
}

/**
 * Anyone in the pool with no application left in Ashby is checked by id, and taken out only
 * when Ashby confirms the application no longer exists. A list that merely omitted them —
 * or a read that failed for any other reason — removes nobody.
 */
async function eraseDeleted({ listedCandidates, write, invites, io, s, report }) {
  if (!write && invites === 'send') return;   // an invitations-only run cannot reach Sam
  for (const [candidateId, entry] of [...s.pooled]) {
    if (listedCandidates.has(candidateId)) continue;
    try {
      await io.readForm(entry.applicationId);
      continue;                                   // still there; the list just did not show it
    } catch (err) {
      if (!isGone(err)) {
        report({ applicationId: entry.applicationId, candidateId, outcome: TALENT.failed, detail: `checking for deletion: ${err.message}` });
        continue;
      }
    }
    try {
      if (write) {
        await io.remove(entry.key);
        remember({ applicationId: entry.applicationId, candidateId, outcome: TALENT.erased, key: entry.key });
      }
      report({ applicationId: entry.applicationId, candidateId, outcome: TALENT.erased, key: entry.key });
    } catch (err) {
      report({ applicationId: entry.applicationId, candidateId, outcome: TALENT.failed, detail: `erasing: ${err.message}` });
    }
  }
}

async function checkOne(ctx) {
  const { listed, base, candidateId, companyId, write, record, invites, io, s, answered, seen } = ctx;
  const application = await io.readForm(listed.id);
  const consent = consentOf(application);
  const row = { applicationId: listed.id, candidateId, answeredAt: consent.answeredAt, submissionId: consent.submissionId, listedAt: listed.updatedAt ?? null };
  const settle = (outcome, extra = {}) => {
    if (write) remember({ ...row, outcome, ...extra });
    return { ...base, outcome, ...extra };
  };

  // Changed in Ashby, but not their answer — a stage move, say. Remember when, and do nothing.
  if (seen?.submissionId && seen.submissionId === consent.submissionId && seen.candidateId === candidateId) {
    if (write) remember({ ...seen, listedAt: row.listedAt });
    return { ...base, outcome: TALENT.alreadyChecked };
  }

  if (!consent.asked) return invites === 'off' ? inviteOne({ ...ctx, application }) : { inviteLater: true, application };
  answered.add(candidateId);
  // An invitations-only run leaves form answers for the run that sends profiles, and spends
  // nothing on them meanwhile.
  if (!write && invites === 'send') return { ...base, outcome: consent.given ? TALENT.wouldSend : TALENT.declined };

  if (!consent.given) {
    // A No only takes out someone whose profile is in the pool on an older answer.
    const pooled = s.pooled.get(candidateId);
    if (pooled && String(consent.answeredAt) >= String(pooled.answeredAt)) {
      if (write) await io.remove(pooled.key);
      return settle(TALENT.withdrawn, { key: pooled.key });
    }
    return settle(TALENT.declined);
  }

  // A Yes older than a No they gave since — a retried failure, typically — is not acted on.
  const latest = s.latest.get(candidateId);
  if (latest && !latest.yes && String(latest.answeredAt) > String(consent.answeredAt)) {
    return settle(TALENT.superseded, { detail: 'they said No on a newer application' });
  }

  const profile = await profileOf({ application, candidateId, companyId, io });
  if (!write) return { ...base, outcome: TALENT.wouldSend, key: profile.key, profile };

  await io.upsert(profile);
  remember({ ...row, outcome: TALENT.sent, key: profile.key, resumeSha256: profile.resume?.sha256 ?? null });
  return { ...base, outcome: TALENT.sent, key: profile.key, profile };
}

/**
 * The résumé submitted WITH this application, falling back to the one on the person. No
 * résumé at all still sends the profile; one that exists and will not download fails the row,
 * so it is retried rather than stored without its main evidence.
 */
async function profileOf({ application, candidateId, companyId, io, emailConsent }) {
  const candidate = await io.readCandidate(candidateId);
  const handle = application.resumeFileHandle ?? candidate?.resumeFileHandle ?? null;
  const resume = handle?.handle ? await io.fetchResume(handle) : null;
  return toTalentProfile({ application, candidate, resume, companyId, emailConsent });
}

/**
 * The form did not ask, so the candidate is asked by email — at most once per person.
 *
 * Every reason not to email is settled and remembered, so it is decided once. A failed send is
 * thrown and retried; a permanent refusal (no such mailbox) is settled, because retrying it
 * only collects bounces.
 */
async function inviteOne({ listed, application, base, candidateId, companyId, record, invites, cutoff, config, io, s, answered, willEmail }) {
  const notAsked = (detail) => {
    if (record) remember({ applicationId: listed.id, candidateId, listedAt: listed.updatedAt ?? null, outcome: TALENT.notAsked, ...(detail ? { detail } : {}) });
    return { ...base, outcome: TALENT.notAsked, ...(detail ? { detail } : {}) };
  };
  if (invites === 'off') return notAsked();
  // A recruiter sourcing or importing someone creates an application with no form submission.
  // They did not apply, and "thanks for applying" would be untrue.
  if (!application.applicationFormSubmissions?.length) return notAsked('added by the team, not an applicant');
  if (s.invitedApps.has(listed.id) || s.invitedPeople.has(candidateId)) return notAsked('already emailed');
  if (answered.has(candidateId) || s.latest.has(candidateId)) return notAsked('already answered on a form');
  if (String(application.createdAt ?? listed.createdAt ?? '') < cutoff) return notAsked(BEFORE_START);

  const candidate = await io.readCandidate(candidateId);
  const to = candidate?.primaryEmailAddress?.value ?? null;
  if (!isDeliverable(to)) return notAsked(to ? 'email address not usable' : 'no email address');
  const hash = emailHash(to);
  if (s.invitedEmails.has(hash) || willEmail.has(hash)) return notAsked('already emailed at this address');
  willEmail.add(hash);

  const message = composeInvite({
    name: candidate.name,
    jobTitle: application.job?.title ?? listed.job?.title,
    clientName: config.clientName,
    link: consentLink(config, { companyId, applicationId: listed.id }),
  });
  if (invites !== 'send') return { ...base, outcome: TALENT.wouldInvite, to, message };

  let sent;
  try {
    sent = await io.sendInvite(to, message);
  } catch (err) {
    if (err.permanent) return notAsked(`email refused: ${err.message}`);
    throw err;
  }
  // ponytail: sent-then-remembered, so a crash between the two emails them twice; a pre-send marker trades that for a lost invite
  remember({ applicationId: listed.id, candidateId, outcome: TALENT.invited, emailHash: hash });
  return { ...base, outcome: TALENT.invited, to: sent.to, outboxFile: sent.outboxFile };
}

/**
 * Acts on the newest click for each application, once.
 *
 * The person is whoever the application belongs to NOW, so a click made before a merge lands on
 * the surviving record. A Yes builds the profile from their newest application. A click on an
 * application Ashby no longer lists waits — it is acted on if the application reappears, and
 * costs nothing if it does not.
 */
async function actOnReplies({ applications, companyId, write, invites, io, s, report }) {
  if (!write && invites === 'send') return;   // nothing can be sent this run; the clicks keep
  const byApp = new Map(applications.map((a) => [a.id, a]));
  const newest = new Map();
  for (const r of io.readReplies()) if (r.companyId === companyId) newest.set(r.applicationId, r);

  const pending = [...newest.values()]
    .filter((r) => !s.acted.has(r.id) && byApp.has(r.applicationId))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));

  for (const reply of pending) {
    const listed = byApp.get(reply.applicationId);
    const candidateId = listed.candidate?.id ?? listed.candidateId;
    const base = { applicationId: listed.id, candidateId, candidateName: listed.candidate?.name ?? null, jobTitle: listed.job?.title ?? null, via: 'email' };
    const attempts = s.failures.get(`reply:${reply.id}`) ?? 0;
    if (attempts >= MAX_ATTEMPTS) {
      report({ ...base, outcome: TALENT.needsAHuman, detail: `acting on their email answer failed ${attempts} times` });
      continue;
    }
    try {
      report(await actOnReply({ reply, listed, candidateId, base, applications, companyId, write, io, s }));
    } catch (err) {
      if (write) remember({ replyId: reply.id, applicationId: listed.id, candidateId, outcome: TALENT.failed, detail: err.message });
      report({ ...base, outcome: TALENT.failed, detail: `${err.message} (attempt ${attempts + 1} of ${MAX_ATTEMPTS})` });
    }
  }
}

async function actOnReply({ reply, listed, candidateId, base, applications, companyId, write, io, s }) {
  const row = { replyId: reply.id, applicationId: listed.id, candidateId, answeredAt: reply.at, via: 'email' };
  const settle = (outcome, extra = {}) => {
    if (write) remember({ ...row, outcome, ...extra });
    return { ...base, outcome, ...extra };
  };

  const latest = s.latest.get(candidateId);
  if (latest && String(latest.answeredAt) > String(reply.at)) {
    return settle(TALENT.superseded, { detail: 'they answered again since, on an application form' });
  }
  if (reply.answer !== 'yes') {
    const pooled = s.pooled.get(candidateId);
    if (!pooled) return settle(TALENT.declined);
    if (write) await io.remove(pooled.key);
    return settle(TALENT.withdrawn, { key: pooled.key });
  }

  // Applications are sorted oldest first, so the last one of theirs is the newest.
  const theirs = applications.filter((a) => (a.candidate?.id ?? a.candidateId) === candidateId);
  const application = await io.readForm((theirs.at(-1) ?? listed).id);
  const profile = await profileOf({
    application, candidateId, companyId, io,
    emailConsent: { question: INVITE_QUESTION, answeredAt: reply.at, applicationId: listed.id },
  });
  if (!write) return { ...base, outcome: TALENT.wouldSend, key: profile.key, profile };

  await io.upsert(profile);
  return { ...settle(TALENT.sent, { key: profile.key, resumeSha256: profile.resume?.sha256 ?? null }), profile };
}

function summarise(results, seen, write) {
  const tally = (o) => results.filter((r) => r.outcome === o).length;
  const failed = results.filter((r) => r.outcome === TALENT.failed);
  const stuck = results.filter((r) => r.outcome === TALENT.needsAHuman);

  if (write && failed.length) {
    raiseAlert({
      code: ALERT.deliveryIncomplete,
      severity: SEVERITY.warning,
      message: `${failed.length} talent-pool rows could not be completed this pass. They are retried `
        + `next pass, up to ${MAX_ATTEMPTS} times.`,
      context: { failed: failed.map((f) => ({ applicationId: f.applicationId, detail: f.detail })) },
    });
  }
  if (write && stuck.length) {
    raiseAlert({
      code: ALERT.deliveryIncomplete,
      severity: SEVERITY.warning,
      message: `${stuck.length} talent-pool candidates — an invitation or a profile that would not go out — `
        + `have failed ${MAX_ATTEMPTS} times and are no longer retried. Nothing happens for them until somebody looks.`,
      context: { candidates: stuck.map((r) => ({ applicationId: r.applicationId, candidateId: r.candidateId })) },
    });
  }

  return {
    seen,
    sent: tally(TALENT.sent),
    wouldSend: tally(TALENT.wouldSend),
    declined: tally(TALENT.declined),
    withdrawn: tally(TALENT.withdrawn),
    superseded: tally(TALENT.superseded),
    notAsked: tally(TALENT.notAsked),
    moved: tally(TALENT.moved),
    erased: tally(TALENT.erased),
    alreadyChecked: tally(TALENT.alreadyChecked),
    noCandidate: tally(TALENT.noCandidate),
    needsAHuman: stuck.length,
    failed: failed.length,
    invited: tally(TALENT.invited),
    wouldInvite: tally(TALENT.wouldInvite),
    notYetInvited: results.filter((r) => r.detail === BEFORE_START).length,
    results,
  };
}
