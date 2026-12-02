#!/usr/bin/env node
/**
 * The whole loop, for real: Ashby → Sam → Ashby.
 *
 *   ASHBY_API_KEY=… ASHBY_LIVE=1 SAM_API_TOKEN=… node scripts/sam-run.js            # dry run
 *   … node scripts/sam-run.js --deliver                                             # writes
 *
 *   1. read which jobs the client ticked "Sam Grading" on
 *   2. register each with Sam — POST /api/v1/jobs — and show the anchors it derived
 *   3. gate every application locally (enrolled, active, not already delivered)
 *   4. fetch each survivor's résumé from Ashby
 *   5. POST /api/v1/snapshots/batch — ONE call per job, not per candidate
 *   6. poll until scored; a batch Sam never starts is scored one person at a time instead
 *   7. map Sam's payload and write four surfaces onto each Ashby record
 *
 * WHY IT POLLS. Sam returns results by callback, which is the right design and needs a
 * public HTTPS endpoint we do not have from a laptop. `GET /api/v1/snapshots/batch/{id}` is
 * the documented alternative and is what this uses. In production the callback replaces
 * step 6; Sam retries a callback, so the receiver must treat a second arrival as done.
 *
 * COST DISCIPLINE. Scoring is the only thing here that costs money, so everything cheap
 * happens first: the gate refuses before a résumé is downloaded, and the ledger refuses
 * before the gate. A candidate already delivered never reaches Sam.
 */
import { syncEnrolmentFromAshby, pullJobDescription } from '../sam-integration/services/jobDescriptions.js';
import { sweep, OUTCOME } from '../sam-integration/delivery/sweep.js';
import { fetchCandidateDocuments } from '../sam-integration/ingest/ashbyFile.js';
import { readForm, toSamApplicant } from '../sam-integration/ingest/applicationForm.js';
import { registerJob, submitBatch, submitOne, batchStatus, waitForBatch, explainSamError } from '../sam-integration/sam/client.js';
import { raiseAlert, ALERT, SEVERITY } from '../sam-integration/delivery/alerts.js';
import { post } from '../sam-integration/endpoints/client.js';
import { MIN_COHORT } from '../sam-integration/delivery/cohort.js';
import { entriesForJob, wasDelivered, recordFailure, reload } from '../sam-integration/delivery/ledger.js';
import {
  LOCK, recordBatch, markBatchDelivered, pendingBatches, inFlight, deliverBatch, deliverScored, refreshCohort,
} from '../sam-integration/delivery/samResults.js';
import { withLock } from '../sam-integration/delivery/files.js';
import { collectReplies, replyCandidatesFrom, REPLY } from '../sam-integration/delivery/collectReplies.js';
import { readFileSync, existsSync } from 'node:fs';

const B = '\x1b[1m'; const G = '\x1b[32m'; const Y = '\x1b[33m'; const R = '\x1b[31m';
const D = '\x1b[90m'; const C = '\x1b[36m'; const O = '\x1b[0m';

const DELIVER = process.argv.includes('--deliver');
const COMPANY = process.env.SAM_COMPANY_ID ?? 'ashby-sandbox';
// `--only=Casey,Morgan`: just these people, by name — a live check on test candidates.
const ONLY = (process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '')
  .split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);

console.log(`\n${B}Sam · full run${O}  ${DELIVER ? `${R}WRITING TO REAL RECORDS${O}` : `${D}dry run${O}`}\n`);

// ── 1. what the client switched on ───────────────────────────────────────────
const enrolment = await syncEnrolmentFromAshby();
console.log(`${C}Enrolled${O}  ${D}${enrolment.enrolled.length} of ${enrolment.checked} jobs ticked in Ashby${O}`);

// ── 2. collect any answers people left since the last pass ───────────────────
//
// BEFORE the gate, and before every early exit below, which is the whole point. A pipeline
// in steady state has nobody new to score — everyone is delivered and this run stops at
// "nobody new to score". That is where a real client sits most days, and it is exactly when
// replies are arriving. Collecting further down would read answers only on the days new
// applicants happen to turn up.
//
// Costs one listNotes per graded candidate and writes nothing without --deliver.
const ledgerFile = process.env.SAM_LEDGER ?? '.sam/ledger.jsonl';
if (existsSync(ledgerFile)) {
  console.log(`\n${C}Answers left in Ashby${O}`);
  const replies = await collectReplies({
    rows: replyCandidatesFrom(readFileSync(ledgerFile, 'utf8')),
    write: DELIVER,
    onResult: (r) => {
      if (r.outcome === REPLY.waiting || r.outcome === REPLY.notAsked
        || r.outcome === REPLY.alreadyRecorded) return;
      if (r.outcome === REPLY.failed) {
        console.log(`  ${R}${r.name.padEnd(22)}${O}${D}could not read the feed — ${String(r.error).slice(0, 60)}${O}`);
        return;
      }
      for (const u of r.unread ?? []) {
        const who = [u.by?.firstName, u.by?.lastName].filter(Boolean).join(' ') || 'a reviewer';
        console.log(`  ${Y}${r.name.padEnd(22)}${O}${D}${who}'s note did not read as an answer — left open${O}`);
      }
      if (!r.answered?.length) return;
      const who = [...new Set(r.answered.map((a) => [a.by?.firstName, a.by?.lastName].filter(Boolean).join(' ') || 'a reviewer'))].join(' and ');
      console.log(`  ${G}${r.name.padEnd(22)}${O}${who} answered ${r.answered.length} of ${r.asked}`
        + `${r.outcome === REPLY.recorded ? '' : `${D} (dry run — not recorded)${O}`}`);
      for (const a of r.answered) console.log(`      ${a.confirmed ? '✅' : '❌'} ${D}${a.label}${O}`);
    },
  });
  if (replies.locked) console.log(`  ${Y}another pass is recording replies right now — skipped here${O}`);
  const nothing = !replies.recorded && !replies.read && !replies.unparseable;
  console.log(`  ${D}${nothing ? 'nothing new' : `${replies.recorded || replies.read} answered`}`
    + `${replies.waiting ? ` · ${replies.waiting} still waiting on a reply` : ''}`
    + `${replies.failed ? ` · ${replies.failed} could not be read, retried next pass` : ''}${O}`);
}

// ── 3. register each job with Sam ────────────────────────────────────────────
console.log(`\n${C}Registering jobs with Sam${O}`);
const samJobs = new Map();
for (const jobId of enrolment.enrolled) {
  const d = await pullJobDescription(jobId);
  try {
    const reg = await registerJob({
      ashbyJobId: jobId, companyId: COMPANY, title: d.jobTitle, description: d.text, consentQuestionId: d.consentQuestionId,
    });
    samJobs.set(jobId, { ...reg, title: d.jobTitle });
    console.log(`  ${G}${d.jobTitle.padEnd(34)}${O}${D}sam ${reg.job_id.slice(0, 8)} · ${reg.anchors.length} anchors${O}`
      + `${reg.anchor_set_changed ? `  ${Y}anchors changed since it was last registered${O}` : ''}`);
    // Sam's own word that the requirements moved — stronger than our description hash, which
    // a typo fix also changes. Whoever was graded before now answers anchors that are gone.
    const graded = reg.anchor_set_changed ? entriesForJob(jobId).length : 0;
    if (graded) {
      raiseAlert({
        code: ALERT.staleScoreVisible,
        severity: SEVERITY.warning,
        message: `Sam re-derived the anchors for ${d.jobTitle}. ${graded} candidates were graded against the old set.`,
        context: { jobId, samJobId: reg.job_id, graded },
      });
    }
    for (const a of reg.anchors) console.log(`      ${a.weight === 'core' ? `${B}core${O}` : `${D}supp${O}`} ${D}${a.anchor}${O}`);
  } catch (err) {
    // One job failing must not end the run. A transient DNS blip took down a whole pass
    // after another job had already registered — and the candidates on the jobs that DID
    // register were never scored, for a reason that had nothing to do with them.
    // An unregistered job simply has nobody gated into it below.
    console.log(`  ${R}${d.jobTitle.padEnd(34)}${O}${D}not registered — ${explainSamError(err).plain.slice(0, 80)}${O}`);
  }
}
if (!samJobs.size) { console.log(`\n  ${R}No job could be registered with Sam. Nothing to do.${O}\n`); process.exit(1); }

// ── 4. gate, and 5. fetch résumés ────────────────────────────────────────────
/** Everything one person needs to be scored and written: record, form, résumé, and Sam's applicant. */
async function itemFor(jobId, candidateId, applicationId) {
  const candidate = await post('/candidate.info', { id: candidateId });
  const docs = await fetchCandidateDocuments(candidate);       // refuses anyone with no résumé
  const application = await readForm(applicationId);
  return { jobId, application, candidate, docs, applicant: toSamApplicant({ candidate, application, resume: docs.resume }) };
}

console.log(`\n${C}Gating every application${O}`);
const queue = [];
const waiting = inFlight();   // sent in a batch whose results have not landed: never sent twice
const pass = await sweep({
  scoreAndDeliver: async ({ application, jobId }) => {
    if (!samJobs.has(jobId)) throw new Error('its job is not registered with Sam this run');
    const name = String(application.candidate?.name ?? '').toLowerCase();
    if (ONLY.length && !ONLY.some((n) => name.includes(n))) return { skipped: true };
    if (waiting.has(`${application.candidate.id}:${jobId}`)) return { inFlight: true };
    queue.push(await itemFor(jobId, application.candidate.id, application.id));
    return { queued: true };
  },
  onCandidate: (r) => {
    if (r.outcome === OUTCOME.notActive || r.outcome === OUTCOME.notEnrolled || r.delivery?.skipped) return;
    const mark = r.delivery?.inFlight ? `${D}wait  ${O}`
      : r.outcome === OUTCOME.delivered ? `${G}queue ${O}`
        : r.outcome === OUTCOME.alreadyDelivered ? `${D}done  ${O}`
          : r.outcome === OUTCOME.failed ? `${R}FAIL  ${O}` : `${Y}${r.outcome.slice(0, 6)}${O}`;
    const detail = r.delivery?.inFlight ? 'with Sam, waiting on its result' : r.detail;
    console.log(`  ${mark}  ${(r.candidateName ?? '?').padEnd(22)}${D}${(r.jobTitle ?? '').slice(0, 34)}${detail ? ` · ${detail.slice(0, 40)}` : ''}${O}`);
  },
});
console.log(`  ${D}${pass.seen} seen · ${pass.notActive} not active · ${pass.notEnrolled} not enrolled · ${pass.alreadyDelivered} already done${O}`);

const pending = pendingBatches();
if (!DELIVER) {
  console.log(`\n  ${D}dry run — ${queue.length} would go to Sam${pending.length ? `, and ${pending.length} earlier batches would be checked` : ''}. Re-run with --deliver.${O}\n`);
  process.exit(0);
}
if (!queue.length && !pending.length) { console.log(`\n  ${Y}nobody new to score.${O}\n`); process.exit(0); }

/**
 * `--sync` scores one applicant at a time through POST /api/v1/snapshots, which returns the
 * finished snapshot IN THE RESPONSE — no batch id, no polling, no callback.
 *
 * Slower per candidate and far simpler, and it is the only path that completes without a
 * public callback endpoint. The batch path stays the production design; this is what makes a
 * laptop run, and a demo, possible — and it is where a batch Sam never starts falls back to.
 *
 * WITH `SAM_CALLBACK_URL` set, a batch is sent and this run moves on: Sam posts the results to
 * the receiver (`npm run sam:callback`). Without it, this run waits and polls. Either way the
 * next run checks every batch still pending, so a callback that never comes costs time only.
 */
const SYNC = process.argv.includes('--sync');
const CALLBACK = process.env.SAM_CALLBACK_URL ?? null;
const POLL_MS = Number(process.env.SAM_POLL_MS ?? 10_000);
const START_WITHIN_MS = 120_000;
const FINISH_WITHIN_MS = 330_000;
const FINISHED = new Set(['complete', 'completed', 'failed', 'error', 'cancelled']);
const findingsFor = new Map();   // jobId -> Sam's cohort_findings
const touched = new Set();       // jobs whose ranking needs refreshing

const failed = (name, err) => console.log(`  ${R}failed${O}  ${String(name).padEnd(22)}${D}${explainSamError(err).plain.slice(0, 90)}${O}`);
function done(r, note = '') {
  const s = r.snapshot;
  const fit = s.scoreIsPublishable ? `${Math.round(s.roleFit * 100)}%` : 'withheld';
  console.log(`  ${r.complete ? `${G}done  ${O}` : `${Y}partial${O}`}  ${r.name.padEnd(22)}`
    + `${D}${r.jobTitle.slice(0, 30).padEnd(32)}${fit} · ${s.anchorSummary.met + s.anchorSummary.metEquivalent} of ${s.anchorSummary.total} anchors · ${s.band}${note}${O}`);
}

/** One person, scored inside the request. Safe to repeat: Sam returns a stored score. */
async function scoreOne(item) {
  touched.add(item.jobId);
  try {
    const res = await submitOne({ samJobId: samJobs.get(item.jobId).job_id, applicant: item.applicant });
    done(await deliverScored({
      jobId: item.jobId, candidateId: item.candidate.id, applicationId: item.application.id,
      sam: res.snapshot ?? res, candidate: item.candidate, docs: item.docs,
    }), res.reused_prior_score ? " · Sam's stored score, not re-scored" : '');
  } catch (err) {
    recordFailure({ candidateId: item.candidate.id, jobId: item.jobId, detail: err.message });
    failed(item.candidate.name, err);
  }
}

/** A finished batch onto Ashby: the same path Sam's callback takes. */
async function writeBatch(status, via) {
  const out = await deliverBatch(status, { via });
  for (const r of out.results) {
    if (r.outcome === 'delivered') done(r);
    if (r.outcome === 'failed') failed(r.name ?? r.candidateId, r.error);
  }
  if (out.findings.length) findingsFor.set(out.jobId, out.findings);
}

/** A batch Sam has not finished in time: its people one at a time, then the batch is closed. */
async function oneAtATime(batch, items = null) {
  for (const p of batch.people) {
    if (wasDelivered(p.candidateId, batch.jobId)) continue;
    const item = items?.find((i) => i.candidate.id === p.candidateId);
    try { await scoreOne(item ?? await itemFor(batch.jobId, p.candidateId, p.applicationId)); } catch (err) { failed(p.name ?? p.candidateId, err); }
  }
  markBatchDelivered(batch.batchId, 'one at a time');
}

/** Every batch an earlier run sent and nobody has delivered: finished, late, or never started. */
async function checkPending() {
  if (!pending.length) return;
  console.log(`\n${C}Batches sent earlier${O}  ${D}${pending.length} not delivered yet${O}`);
  for (const b of pending) {
    const short = b.batchId.slice(0, 8);
    if (!samJobs.has(b.jobId)) { console.log(`  ${Y}${short}: its job is no longer enrolled — left as it is${O}`); continue; }
    touched.add(b.jobId);
    let st;
    try { st = await batchStatus(b.batchId); } catch (err) { console.log(`  ${Y}${short}: could not be read — ${explainSamError(err).plain}${O}`); continue; }
    if (st.completed_at || FINISHED.has(String(st.status))) { console.log(`  ${G}${short} finished${O}`); await writeBatch(st, 'poll'); continue; }
    const age = Date.now() - Date.parse(b.at);
    if ((st.started_at || age < START_WITHIN_MS) && age < START_WITHIN_MS + FINISH_WITHIN_MS) {
      console.log(`  ${D}${short}: ${st.status}, sent ${Math.round(age / 60_000)} min ago — left for its callback${O}`);
      continue;
    }
    console.log(`  ${Y}${short}: ${st.started_at ? 'it ran past its time' : 'Sam never started it'} — scoring its ${b.people.length} one at a time${O}`);
    await oneAtATime(b);
  }
}

async function scoreQueue() {
  if (!queue.length) return;
  if (SYNC) {
    console.log(`\n${C}Scoring${O}  ${D}one at a time, synchronously${O}`);
    for (const item of queue) await scoreOne(item);
    return;
  }

  // ── 6. one batch per job ───────────────────────────────────────────────────
  console.log(`\n${C}Sending to Sam${O}  ${D}one batch per job, not one call per candidate${O}`);
  const byJob = new Map();
  for (const item of queue) byJob.set(item.jobId, [...(byJob.get(item.jobId) ?? []), item]);
  const sent = [];
  for (const [jobId, items] of byJob) {
    touched.add(jobId);
    const title = samJobs.get(jobId).title;
    try {
      const res = await submitBatch({ samJobId: samJobs.get(jobId).job_id, applicants: items.map((i) => i.applicant), callbackUrl: CALLBACK });
      const batch = {
        batchId: res.batch_id ?? res.id, jobId, samJobId: samJobs.get(jobId).job_id,
        people: items.map((i) => ({ candidateId: i.candidate.id, applicationId: i.application.id, name: i.candidate.name })),
      };
      recordBatch(batch);
      sent.push({ ...batch, items });
      console.log(`  ${G}sent${O}  ${String(title).padEnd(34)}${D}${items.length} applicants · batch ${String(batch.batchId).slice(0, 8)}${O}`);
    } catch (err) {
      console.log(`  ${Y}batch refused${O}  ${D}${explainSamError(err).plain.slice(0, 60)} — one at a time instead${O}`);
      for (const item of items) await scoreOne(item);
    }
  }
  if (CALLBACK) {
    console.log(`\n  ${D}Results will be posted to ${CALLBACK}. Anything not delivered by the next run is collected then.${O}`);
    return;
  }

  // ── 7. wait, all batches at once — independent, so not one after another ────
  console.log(`\n${C}Waiting for Sam${O}  ${D}scoring takes a few minutes${O}`);
  const outcomes = await Promise.all(sent.map(async (b) => {
    const short = String(b.batchId).slice(0, 8);
    let last = '';
    return { b, ...await waitForBatch(b.batchId, {
      pollMs: POLL_MS, startWithinMs: START_WITHIN_MS, finishWithinMs: FINISH_WITHIN_MS,
      onUpdate: (u) => {
        const line = `${u.status} · ${u.applicants_completed ?? 0}/${u.applicants_total ?? '?'} scored`
          + `${u.applicants_failed ? ` · ${u.applicants_failed} failed` : ''}${u.applicants_skipped ? ` · ${u.applicants_skipped} skipped` : ''}`;
        if (line !== last) { last = line; console.log(`  ${D}${short} · ${line}${O}`); }
      },
    }) };
  }));

  // ── 8. write onto the Ashby records ────────────────────────────────────────
  console.log(`\n${C}Writing to Ashby${O}`);
  for (const { b, outcome, status } of outcomes) {
    if (outcome === 'done') { await writeBatch(status, 'poll'); continue; }
    console.log(`  ${Y}${String(b.batchId).slice(0, 8)}: ${outcome === 'never-started' ? 'Sam never started it' : 'it ran past its time'} — one at a time instead${O}`);
    await oneAtATime(b, b.items);
  }
}

// Writing is one process at a time — this run, or the callback receiver — so nobody is written
// twice. The ledger is re-read under the lock: the receiver may have delivered since this began.
const run = await withLock(LOCK, async () => {
  reload();
  await checkPending();
  await scoreQueue();

  // ── cohort, ranked from the ledger so earlier candidates stay current ──────
  if (!touched.size) return;
  console.log(`\n${C}Cohort${O}  ${D}ranked from our ledger, so earlier candidates stay current${O}`);
  for (const jobId of touched) {
    const title = samJobs.get(jobId)?.title ?? jobId.slice(0, 8);
    const findings = findingsFor.get(jobId) ?? [];
    const { ranked, size, summary } = await refreshCohort(jobId, findings);
    console.log(ranked
      ? `  ${G}${title}${O} ${D}${ranked} ranked${O}`
      : `  ${D}${title}: ${size} comparable — below the ${MIN_COHORT} needed for a rank to mean anything${O}`);
    console.log(summary.ok
      ? `  ${D}  → job page: ${summary.graded} graded · median ${summary.medianRoleFit ?? '—'}`
        + `${findings.length ? ` · finding: "${String(findings[0].finding).slice(0, 60)}…"` : ''}${O}`
      : `  ${Y}  → job summary not written: ${summary.detail}${O}`);
  }
});
if (run.locked) console.log(`\n  ${Y}Another run, or the callback receiver, is writing to Ashby. Stopped so nobody is written twice.${O}`);
console.log();
