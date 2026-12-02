/**
 * What went to Sam in each batch, and putting what comes back onto the right Ashby records.
 *
 * A batch's results reach us two ways, with the same body (Ash's reference, 2 Dec 2026): Sam's
 * callback, or polling `GET /api/v1/snapshots/batch/{id}`. Both go through `deliverBatch`, and
 * both callers hold `LOCK` while they do — so a callback landing mid-sweep cannot write anyone
 * twice. Within a batch, the ledger is the guarantee: a person already delivered is skipped.
 *
 * The batch record is what lets a result arriving after the sweep has exited — hours later, in
 * another process — find the Ashby application each person came from. A batch stays pending
 * until it is delivered; the people in it are not sent again meanwhile, and the next sweep
 * polls it, so a lost callback costs time, never a candidate.
 */
import { readFileSync, existsSync } from 'node:fs';
import { appendRow } from './files.js';
import { wasDelivered, recordFailure, entriesForJob, lookup } from './ledger.js';
import { deliverSnapshot } from './pipeline.js';
import { cohortFor } from './cohort.js';
import { snapshotFromSamPayload } from '../ingest/samPayload.js';
import { fetchCandidateDocuments, stitchSourcesFrom } from '../ingest/ashbyFile.js';
import { descriptionFor, pullJobDescription } from '../services/jobDescriptions.js';
import { resultFor } from '../sam/client.js';
import { post } from '../endpoints/client.js';
import { setSamScores } from '../endpoints/customField.setValue.js';
import { setJobSummary } from '../endpoints/job.setSummary.js';

export const BATCHES = process.env.SAM_BATCHES ?? '.sam/sam-batches.jsonl';
/** Held by whatever writes Sam's results to Ashby: the sweep, or the callback receiver. */
export const LOCK = `${process.env.SAM_LEDGER ?? '.sam/ledger.jsonl'}.lock`;

function replay() {
  const batches = new Map();
  if (!existsSync(BATCHES)) return batches;
  for (const line of readFileSync(BATCHES, 'utf8').split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.kind === 'sent') batches.set(row.batchId, { ...row, delivered: null });
    if (row.kind === 'delivered' && batches.has(row.batchId)) batches.get(row.batchId).delivered = row;
  }
  return batches;
}

/** @param {{batchId: string, jobId: string, samJobId: string, people: {candidateId: string, applicationId: string}[]}} batch */
export const recordBatch = (batch) => appendRow(BATCHES, { kind: 'sent', ...batch, at: new Date().toISOString() });
export const markBatchDelivered = (batchId, via) => appendRow(BATCHES, { kind: 'delivered', batchId, via, at: new Date().toISOString() });
export const batchRecord = (batchId) => replay().get(batchId) ?? null;
export const isBatchDelivered = (batchId) => Boolean(batchRecord(batchId)?.delivered);
export const pendingBatches = () => [...replay().values()].filter((b) => !b.delivered);

/** `candidateId:jobId` for everyone sent in a batch whose results have not landed yet. */
export function inFlight() {
  const out = new Set();
  for (const b of pendingBatches()) for (const p of b.people) out.add(`${p.candidateId}:${b.jobId}`);
  return out;
}

/**
 * One scored person, written onto their Ashby record. Fetches whatever it is not handed, so a
 * callback hours after the sweep can deliver with nothing but the ids.
 */
export async function deliverScored({ jobId, candidateId, applicationId, sam, candidate = null, docs = null }) {
  const d = descriptionFor(jobId) ?? await pullJobDescription(jobId);
  const who = candidate ?? await post('/candidate.info', { id: candidateId });
  const documents = docs ?? await fetchCandidateDocuments(who);
  const snapshot = snapshotFromSamPayload(sam, { candidate: who, job: { title: d.jobTitle, company: null }, applicationId });
  const out = await deliverSnapshot({
    snapshot,
    response: { name: who.name, answeredCount: null },
    candidateId,
    applicationId,
    deliveryId: `sam-${applicationId.slice(0, 8)}`,
    dossierBase: 'https://app.launchsam.com/snapshot',
    rubric: { jobId, jobTitle: d.jobTitle },
    descriptionVersion: d.version,
    documents: stitchSourcesFrom(documents),
  });
  return { complete: out.complete, snapshot, name: who.name, jobTitle: d.jobTitle };
}

/**
 * A finished batch, onto Ashby. Each person independently: one unreadable résumé fails that
 * person, with Sam's reason, and is counted towards their retry cap; nobody else is affected.
 *
 * @returns {{unknown?: true, jobId?: string, results: object[], findings: object[]}}
 */
export async function deliverBatch(status, { via, record = batchRecord(status?.batch_id), deliver = deliverScored, delivered = wasDelivered } = {}) {
  if (!record) return { unknown: true, results: [], findings: [] };   // not a batch this install sent
  const results = [];
  for (const p of record.people) {
    if (delivered(p.candidateId, record.jobId)) { results.push({ ...p, outcome: 'already' }); continue; }
    const r = resultFor(status, p.candidateId);
    try {
      if (!r?.snapshot) throw Object.assign(new Error(r?.error?.message ?? 'Sam returned no result for them'), { code: r?.error?.code ?? null });
      results.push({ ...p, outcome: 'delivered', ...await deliver({ jobId: record.jobId, candidateId: p.candidateId, applicationId: p.applicationId, sam: r.snapshot }) });
    } catch (err) {
      recordFailure({ candidateId: p.candidateId, jobId: record.jobId, detail: err.message });
      results.push({ ...p, outcome: 'failed', error: err });
    }
  }
  markBatchDelivered(record.batchId, via);
  return { jobId: record.jobId, results, findings: status.cohort_findings ?? [] };
}

/**
 * Ranks the job's graded candidates from the ledger and writes the job's summary fields.
 *
 * Ours, not Sam's: Sam's rank is fixed at score time, this is recomputed whenever anyone new
 * lands, so earlier candidates' ranks stay true. Sam's finding about the pool goes on the job.
 */
export async function refreshCohort(jobId, findings = []) {
  const entries = entriesForJob(jobId);
  const { ranked, size } = cohortFor(entries);
  for (const [candidateId, pool] of ranked) {
    const entry = lookup(candidateId, jobId);
    if (!entry?.snapshot) continue;
    await setSamScores({
      applicationId: entry.applicationId,
      snapshot: { ...entry.snapshot, pool: { roleFitRank: pool.rank, size: pool.size, topPercent: pool.topPercent } },
      deliveryId: `rank-${candidateId.slice(0, 8)}`,
    });
  }
  const summary = await setJobSummary({ jobId, entries, at: new Date().toISOString(), cohortFindings: findings });
  return { ranked: ranked.size, size, summary };
}
