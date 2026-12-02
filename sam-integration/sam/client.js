/**
 * Sam's API. The other half of the integration.
 *
 * Three calls, verified live against https://app.launchsam.com:
 *
 *   POST /api/v1/jobs              once per job — returns Sam's job id AND the anchors it
 *                                  derived, so we can see what a candidate will be scored
 *                                  against before anyone goes through
 *   POST /api/v1/snapshots/batch   many applicants — returns a batch id immediately, because
 *                                  scoring takes minutes
 *   GET  /api/v1/snapshots/batch/{id}   status, if we would rather poll than wait
 *
 * Results arrive by CALLBACK, not polling. We send a `callback_url` and Sam POSTs there when
 * the batch finishes. Sam retries a failed callback, so **the same batch can land twice** —
 * see `sam/callback.js` for why that is safe here.
 *
 * AUTH IS A BEARER TOKEN, and it is a different credential from the Ashby key. Neither is
 * ever logged: an error from this client carries the status and Sam's own reason, never the
 * request headers.
 */
const BASE = process.env.SAM_API_BASE ?? 'https://app.launchsam.com';
const TOKEN = process.env.SAM_API_TOKEN;
const TIMEOUT_MS = Number(process.env.SAM_TIMEOUT_MS ?? 60_000);
// Sam scores one person inside the request and allows itself 90 s per applicant (verified
// 2026-12-01: 35 s for a one-page résumé). A 60 s abort would cut a slow score off and retry it.
export const ONE_PERSON_TIMEOUT_MS = 150_000;
const MAX_ATTEMPTS = 3;

export class SamApiError extends Error {
  constructor(path, status, reason, code = null) {
    super(`Sam ${path} failed (${status}): ${reason}`);
    this.name = 'SamApiError';
    this.status = status;
    this.path = path;
    this.code = code;   // Sam's own error name — `resume_image_only`, `jd_too_thin`, …
  }
}

/**
 * Sam's typed errors, as the endpoint sends them (each verified live on 2026-12-01), in the
 * words a recruiter would use, and whether another pass could change the answer.
 */
const SAM_ERRORS = {
  resume_image_only: { plain: 'the résumé is a scan or an image with no text in it — ask for a text PDF', retry: false },
  resume_unreadable: { plain: 'the résumé is not a readable PDF', retry: false },
  job_not_registered: { plain: 'the job was not registered with Sam — registered again next pass', retry: true },
  jd_too_thin: { plain: 'the job description is too short to grade against — it needs at least 100 meaningful words', retry: false },
  batch_not_found: { plain: 'Sam has no batch with that id', retry: false },
};

/** @returns {{plain: string, retry: boolean}} */
export function explainSamError(err) {
  return SAM_ERRORS[err?.code] ?? { plain: String(err?.message ?? err), retry: true };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Sam answers a bad request with HTTP 400 and `{error, reason}` — a real, readable reason
 * naming the missing fields. That is worth surfacing verbatim rather than flattening into
 * "request failed": it is the difference between a fixable error and a mystery.
 */
async function call(path, { method = 'POST', body, timeoutMs = TIMEOUT_MS } = {}) {
  if (!TOKEN) throw new Error('SAM_API_TOKEN is not set. Sam cannot be reached without it.');

  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* keep the raw body for the error */ }

      if (res.ok) return json ?? {};

      const reason = json?.reason ?? json?.error ?? text.slice(0, 200);
      const error = new SamApiError(path, res.status, reason, json?.error ?? null);
      // 4xx is a rejected request: the same payload is rejected identically every time.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw error;
      lastError = error;
    } catch (err) {
      if (err instanceof SamApiError && err.status >= 400 && err.status < 500 && err.status !== 429) throw err;
      lastError = err;
    }
    if (attempt < MAX_ATTEMPTS) await sleep(2 ** attempt * 250);
  }
  throw lastError;
}

/**
 * Registers a job and gets back the anchors Sam will score against.
 *
 * `anchor_set_changed` is the field worth watching. Re-registering after a posting is edited
 * tells us whether the REQUIREMENTS actually moved, which is a stronger signal than our own
 * description hash: an employer fixing a typo changes the hash and not the rubric, and
 * re-scoring a whole pipeline over a typo is expensive and confusing.
 *
 * @returns {Promise<{job_id: string, anchors: object[], anchor_set_changed: boolean}>}
 */
export function registerJob({ ashbyJobId, companyId, title, description, consentQuestionId = null }) {
  return call('/api/v1/jobs', {
    body: {
      source_system: 'ashby',
      source_company_id: companyId,
      source_job_id: ashbyJobId,
      title,
      job_description: description,
      // The Ashby id of the "consider me for other roles" question, when the job's form asks it.
      ...(consentQuestionId ? { consent_question_id: consentQuestionId } : {}),
    },
  });
}

/**
 * Sends a whole sweep's worth of applicants at once.
 *
 * Returns a batch id immediately — scoring takes minutes, so nothing here waits for it. The
 * results arrive at `callbackUrl`.
 */
export function submitBatch({ samJobId, applicants, callbackUrl }) {
  return call('/api/v1/snapshots/batch', {
    body: {
      job_id: samJobId,
      applicants,
      ...(callbackUrl ? { callback_url: callbackUrl } : {}),
    },
  });
}

/**
 * One applicant, scored inside the request: the response carries the finished snapshot.
 *
 * Safe to retry. Sam keys a score on the person and the job, so asking again returns the
 * stored snapshot with `reused_prior_score: true` instead of scoring twice (verified: under a
 * second, against 35 s for the first).
 */
export function submitOne({ samJobId, applicant, callbackUrl }) {
  return call('/api/v1/snapshots', {
    body: { job_id: samJobId, ...applicant, ...(callbackUrl ? { callback_url: callbackUrl } : {}) },
    timeoutMs: ONE_PERSON_TIMEOUT_MS,
  });
}

/**
 * Stores a candidate who said yes to "Let Sam consider me for other roles", for Sam to grade
 * on what they are good and bad at — not against one job.
 *
 * NOT LIVE. Checked 2026-11-05: every talent-pool path on app.launchsam.com answers 404. This
 * is the contract Sam's side needs to accept (docs/talent-pool-contract.md). An upsert keyed on
 * `profile.key` — `ashby:{companyId}:{candidateId}` — so a second application from the same
 * person updates their profile instead of adding a second one.
 */
export function upsertTalentProfile(profile) {
  return call('/api/v1/talent-pool/profiles', { method: 'PUT', body: profile });
}

/**
 * Takes a person back out: a later No, a merge, or a deletion in Ashby. NOT LIVE — see above.
 *
 * A 404 is success here. The goal is "not in the pool", and a profile Sam does not have is
 * already there; treating it as a failure would retry a finished removal forever.
 */
export async function removeTalentProfile(key) {
  try {
    return await call(`/api/v1/talent-pool/profiles/${encodeURIComponent(key)}`, { method: 'DELETE' });
  } catch (err) {
    if (err instanceof SamApiError && err.status === 404) return { already_absent: true };
    throw err;
  }
}

/** The fallback when a callback never arrives. Polling is the exception, not the design. */
export function batchStatus(batchId) {
  return call(`/api/v1/snapshots/batch/${encodeURIComponent(batchId)}`, { method: 'GET' });
}

/**
 * One person's outcome in a finished batch — from a callback or from polling, which carry the
 * same body.
 *
 * Per Ash's reference (2 Dec 2026): `applicant_results[]` holds each person's `status` and
 * either a `snapshot_id` or an `error` with `error_code`; the snapshots themselves arrive in
 * `snapshots[]`. A snapshot is found by the id its result row names (also the last segment of
 * its hosted URL), or by the person's id, so the match never depends on array order.
 *
 * @returns {{snapshot: object} | {error: {code: string|null, message: string}} | null}
 */
export function resultFor(status, sourcePersonId) {
  const row = (status?.applicant_results ?? []).find((r) => r.source_person_id === sourcePersonId);
  const snaps = status?.snapshots ?? [];
  const idOf = (s) => s.snapshot_id ?? s.id ?? String(s.assets?.snapshot_url ?? '').split('/').pop();
  const snapshot = row?.snapshot
    ?? (row?.snapshot_id && snaps.find((s) => idOf(s) === row.snapshot_id))
    ?? snaps.find((s) => s.source_person_id === sourcePersonId);
  if (snapshot) return { snapshot };
  if (!row) return null;
  return { error: { code: row.error_code ?? null, message: row.error ?? `Sam reported ${row.status ?? 'no result'}` } };
}

const DONE = new Set(['complete', 'completed', 'failed', 'error', 'cancelled']);

/**
 * Polls a batch until it finishes, or until it is clear it will not.
 *
 * Sam times a batch out at 270 s — but counts from when it STARTS. On 2026-12-01 a batch sat
 * in `queued` with `started_at: null` for as long as anyone watched, so a deadline that only
 * covered running would wait forever. A batch that has not started within `startWithinMs` is
 * reported as `never-started`, and the caller scores those people one at a time instead.
 *
 * Elapsed time is measured on this side, from when waiting began, so clock skew between the
 * two systems cannot matter.
 *
 * @returns {Promise<{outcome: 'done'|'never-started'|'timed-out', status: object}>}
 */
export async function waitForBatch(batchId, {
  status = batchStatus, startWithinMs = 120_000, finishWithinMs = 330_000, pollMs = 10_000,
  onUpdate = () => {}, now = Date.now, sleep: wait = sleep,
} = {}) {
  const began = now();
  for (;;) {
    const st = await status(batchId);
    onUpdate(st);
    if (st.completed_at || DONE.has(String(st.status))) return { outcome: 'done', status: st };
    const waited = now() - began;
    if (!st.started_at && waited >= startWithinMs) return { outcome: 'never-started', status: st };
    if (waited >= startWithinMs + finishWithinMs) return { outcome: 'timed-out', status: st };
    await wait(pollMs);
  }
}

/**
 * Sam's own rendering of the Snapshot.
 *
 * Sam returns `assets.snapshot_pdf_url` alongside every scored payload, and it is a better
 * document than the one we draw from the same data: it carries the cohort rank in the
 * header, marks each requirement CORE or SUPPORTING, and gives met-by-equivalence its own
 * callout naming the assumption. Sam owns the design and is iterating on it; re-drawing it
 * from the JSON means our version drifts from theirs every time they improve it.
 *
 * So the division is: SAM RENDERS, WE PLACE. We fetch their PDF and bind the candidate's own
 * résumé in behind it, which is the one thing their renderer cannot do — it has never seen
 * the Ashby record.
 *
 * Falls back to our renderer rather than failing a delivery: a Snapshot drawn by us is worth
 * far more than no Snapshot at all, and the caller is told which one it got.
 */
export async function fetchSnapshotPdf(url, { fetchImpl = fetch, timeoutMs = 60_000 } = {}) {
  if (!url) return null;
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new SamApiError(url, res.status, 'could not fetch the Snapshot PDF');

  const bytes = Buffer.from(await res.arrayBuffer());

  // Asserted, not assumed. An auth redirect or an error page served with a 200 would
  // otherwise be attached to a candidate's record as though it were their Snapshot.
  if (bytes.subarray(0, 4).toString() !== '%PDF') {
    throw new SamApiError(url, res.status,
      `expected a PDF, got ${res.headers.get('content-type') ?? 'something else'} (${bytes.length} bytes)`);
  }
  return bytes;
}
