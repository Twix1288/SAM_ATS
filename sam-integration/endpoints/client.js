/**
 * Ashby HTTP client.
 *
 * Basic auth (API key as username, empty password), JSON envelopes, and retry
 * with exponential backoff on 5xx and network faults. 4xx is never retried —
 * a rejected payload will be rejected identically on every attempt.
 */
import { ASHBY_BASE_URL, authHeader } from '../../shared/ashby-contract.js';

/**
 * Read at CALL time, not module load.
 *
 * As frozen consts these were unreachable to anything that set the environment after import
 * — which is every test, and any entry point that loads config before deciding a target. It
 * also made the live-write guard below untestable in process, so the one check standing
 * between a stray command and a customer's ATS had no coverage at all.
 */
const baseUrl = () => process.env.ASHBY_API_URL ?? ASHBY_BASE_URL;
// ASHBY_KEY is what the .env file uses, ASHBY_API_KEY is what everything here reads.
// Accepting both beats keeping a second copy of a live credential in the same file. The .env
// key only ever goes to real Ashby: pointed at the simulator, a script that loaded .env would
// otherwise send the live credential to localhost and be refused with a 403.
const apiKey = () => process.env.ASHBY_API_KEY
  ?? (baseUrl() === ASHBY_BASE_URL ? process.env.ASHBY_KEY : undefined) ?? 'demo_ashby_key';
const MAX_ATTEMPTS = 3;
const positiveInt = (v, fallback) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : fallback);
/**
 * One hung socket must not stall an unattended run. Covers connect and response. A value that
 * is not a positive whole number of milliseconds ("30s", "") used to make every call fail.
 */
const TIMEOUT_MS = positiveInt(process.env.ASHBY_TIMEOUT_MS, 30_000);
/** A large Retry-After must not park the run until the next tick would have run anyway. */
const MAX_BACKOFF_MS = 30_000;
/**
 * Except when Ashby is throttling: its window is a fixed 60 seconds (x-ratelimit-reset,
 * verified live), and retrying inside it only spends the attempts that would have succeeded
 * once it rolled over.
 */
const MAX_THROTTLE_WAIT_MS = 61_000;
/** Requests in flight at once. A webhook burst used to open one socket per call. */
const MAX_IN_FLIGHT = positiveInt(process.env.ASHBY_MAX_CONCURRENCY, 8);

export class AshbyError extends Error {
  constructor(endpoint, status, messages, { requestId = null } = {}) {
    super(`Ashby ${endpoint} failed (${status}): ${messages.join('; ')}`
      + `${requestId ? ` [request ${requestId}]` : ''}`);
    this.name = 'AshbyError';
    this.endpoint = endpoint;
    this.status = status;
    // What Ashby support asks for first.
    this.requestId = requestId;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POSTs to an Ashby endpoint and unwraps the { success, results } envelope.
 *
 * `idempotencyKey` is sent as a header, but Ashby does not document honouring it, so it
 * is a hope rather than a guarantee — the real protection is `verify`.
 *
 * NOT EVERY WRITE IS SAFE TO REPEAT. `customField.setValues` overwrites the same values
 * and `candidate.uploadFile` replaces the same file, so a blind retry is harmless there.
 * `candidate.createNote` appends: if the first POST timed out AFTER Ashby created the
 * note but before we saw the 200, retrying drops a second copy of a large HTML table
 * into the hiring manager's feed.
 *
 * So a caller that appends passes `verify` — a function that asks Ashby whether the write
 * already landed. It runs before every retry, and a truthy result is returned instead of
 * repeating the write.
 *
 * @param {object}   [opts]
 * @param {Function} [opts.verify]  async () => existing result, or null if it did not land
 */
export async function post(endpoint, body, opts = {}) {
  const { envelope = false } = opts;
  const payload = await request(endpoint, body, opts);
  // When `verify` found the write already landed, `results` is what it found — marked
  // `deduplicated`. This used to come back as undefined, so no caller could ever tell.
  return envelope ? payload : payload.results;
}

/**
 * The full response envelope, not just `results`.
 *
 * Pagination lives BESIDE the results — `{success, results, moreDataAvailable, nextCursor}`
 * — so any caller that needs to page has to see the envelope. `post()` unwrapping to
 * `results` is what made `sweepJob` read `.results` off an array and get zero rows on every
 * call, and it is also why nothing could follow a cursor even if it wanted to.
 */
export const postPage = (endpoint, body, opts = {}) => request(endpoint, body, opts);

/**
 * Reads every page of a list endpoint, following Ashby's own pagination.
 *
 * `cap` is a runaway guard, not a limit anyone should hit: at 100 rows a page it allows
 * 50,000 applications. Hitting it means something is looping, and the caller is told rather
 * than silently handed a truncated pipeline.
 */
export async function postAll(endpoint, body = {}, { cap = 500, ...opts } = {}) {
  const out = [];
  const seen = new Set();
  let cursor = null;
  for (let page = 0; page < cap; page++) {
    const env = await request(endpoint, { ...body, ...(cursor ? { cursor } : {}) }, opts);
    if (!Array.isArray(env.results ?? [])) {
      throw new Error(`${endpoint} returned results that are not a list, on page ${page + 1}.`);
    }
    out.push(...(env.results ?? []));
    if (!env.moreDataAvailable) return out;
    // Both of these used to end the loop quietly, or 500 pages later, with a list that looked
    // complete and was not.
    if (!env.nextCursor) {
      throw new Error(`${endpoint} said more data is available but sent no cursor (${out.length} rows so `
        + 'far). Refusing to return a partial list as though it were complete.');
    }
    if (seen.has(env.nextCursor)) {
      throw new Error(`${endpoint} returned the same cursor twice (${out.length} rows so far). `
        + 'Refusing to loop on it.');
    }
    seen.add(env.nextCursor);
    cursor = env.nextCursor;
  }
  throw new Error(
    `${endpoint} did not stop paginating after ${cap} pages (${out.length} rows). `
    + 'Refusing to continue rather than return a partial list as though it were complete.');
}

/**
 * Ashby's own budget, as it reports it on every response: x-ratelimit-limit (1000),
 * x-ratelimit-remaining, and x-ratelimit-reset in epoch seconds — a fixed 60-second window,
 * verified live. Spending the last of it is what turns into a 429, so when it reads zero the
 * next call waits for the window instead of finding out the hard way.
 */
// ponytail: per process; a second process on the same key is only caught by the 429 path
const budget = { remaining: Infinity, resetAt: 0 };

function noteBudget(headers) {
  const remaining = headers?.get?.('x-ratelimit-remaining');
  const reset = headers?.get?.('x-ratelimit-reset');
  if (remaining != null && Number.isFinite(Number(remaining))) budget.remaining = Number(remaining);
  if (reset != null && Number(reset) > 0) budget.resetAt = Number(reset) * 1000;
}

async function waitForBudget() {
  if (budget.remaining > 0) return;
  const wait = budget.resetAt - Date.now();
  if (wait > 0) await sleep(Math.min(wait + jitter(250), MAX_THROTTLE_WAIT_MS));
  budget.remaining = Infinity;
}

let inFlight = 0;
const waiting = [];
const acquire = () => (inFlight < MAX_IN_FLIGHT
  ? (inFlight += 1, Promise.resolve())
  : new Promise((resolve) => waiting.push(resolve)));
const release = () => { const next = waiting.shift(); if (next) next(); else inFlight -= 1; };

const jitter = (ms) => Math.round(Math.random() * ms);

/** One attempt: the response, and its body if one could be read. */
async function send(url, init, timeoutMs) {
  await acquire();
  try {
    await waitForBudget();
    budget.remaining -= 1;
    // The clock starts HERE, when the request leaves — not while it queued for a slot or slept
    // through an exhausted window. Started earlier, a call that waited 30s for the window was
    // already timed out when it was sent, and its retry spent an extra `verify` read.
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    noteBudget(res.headers);
    // A body cut off or stalled after the headers is a transport fault, not an answer: the
    // write may well have landed. It used to read as "Non-JSON response" at HTTP 200 and be
    // classed as deterministic — no retry, so no `verify`, and the next pass posted it again.
    let payload;
    try { payload = await res.json(); } catch { payload = UNREADABLE; }
    return { res, payload };
  } finally {
    release();
  }
}

const UNREADABLE = Symbol.for('ashby.unreadable-body');

async function request(endpoint, body, { idempotencyKey, headers = {}, raw, verify, timeoutMs = TIMEOUT_MS } = {}) {
  let lastError;

  // Refuse production by accident. BASE defaults to api.ashbyhq.com and only one npm script
  // overrides it, so any stray `node …` with a real key in the shell would write to a
  // customer's ATS. Checked here rather than at module load: the test suite imports every
  // module, and a load-time throw would fail that on a machine with a key exported.
  const BASE = baseUrl();
  if (BASE === ASHBY_BASE_URL && !process.env.ASHBY_LIVE) {
    throw new Error(
      `Refusing to ${endpoint} against ${ASHBY_BASE_URL}. Set ASHBY_API_URL to the simulator, `
      + 'or ASHBY_LIVE=1 to mean it.');
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // Only before a REPEAT. The case this guards is a first POST that timed out after Ashby
    // committed it — and that case reaches attempt 2, where the check runs.
    //
    // Running it on attempt 1 as well would buy one thing: catching a note posted by an
    // EARLIER RUN. That is the ledger's job, and paying an extra listNotes call on every
    // delivery to duplicate it is a poor trade — the ledger's per-surface record knows the
    // note landed without asking Ashby at all.
    // Not after a 429: Ashby refused that request before doing anything with it, so there is
    // nothing to check — and checking spends a call from the same exhausted budget.
    if (attempt > 1 && verify && lastError?.status !== 429) {
      let already;
      try {
        already = await verify();
      } catch (err) {
        // We cannot tell whether the earlier attempt landed. Posting again anyway is how a
        // slow Ashby ended up with three copies of one note; stopping leaves at most the one.
        const unknown = new AshbyError(endpoint, 'unknown',
          [`could not confirm whether the earlier attempt landed (${err.message}), so it was not repeated`]);
        unknown.retryable = false;
        unknown.outcomeUnknown = true;
        unknown.cause = lastError;
        throw unknown;
      }
      if (already) return { success: true, results: { ...already, deduplicated: true } };
    }

    let error;
    try {
      const { res, payload } = await send(`${BASE}${endpoint}`, {
        method: 'POST',
        headers: {
          authorization: authHeader(apiKey()),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
          ...(raw ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body: raw ?? JSON.stringify(body),
        // Without a timeout a hung socket stalls the whole run: no output, no partial result,
        // no timeout of its own. AbortSignal.timeout covers connect AND response.
      }, timeoutMs);
      if (payload !== UNREADABLE && payload?.success === true) return payload;
      error = rejection(endpoint, res, payload);
    } catch (err) {
      // A timeout or a dropped connection is a transient fault, not a rejected payload.
      error = new AshbyError(endpoint, 'network', [`${err.name === 'TimeoutError'
        ? `timed out after ${timeoutMs}ms` : err.cause?.code ?? err.message}`]);
      error.retryable = true;
      error.cause = err;
    }

    if (!error.retryable) throw error;
    lastError = error;
    if (attempt < MAX_ATTEMPTS) await sleep(backoffMs(attempt, error));
  }
  lastError.message += ` — gave up after ${MAX_ATTEMPTS} attempts`;
  throw lastError;
}

/**
 * Why a response that was not `success: true` failed, and whether another attempt could help.
 *
 * Decided HERE, where the payload is in hand. A validation failure arrives as HTTP 200, and
 * without the payload that looks like a success status and gets retried.
 */
function rejection(endpoint, res, payload) {
  let error;
  if (payload === UNREADABLE) {
    error = new AshbyError(endpoint, res.status, [`Non-JSON response (HTTP ${res.status}).`]);
    error.retryable = isRetryable(res.status, null);
  } else if (payload === null || typeof payload !== 'object' || typeof payload.success !== 'boolean') {
    // Not an Ashby envelope at all. At 2xx that is deterministic, and repeating an append on
    // it can only duplicate the write.
    error = new AshbyError(endpoint, res.status, ['unexpected response shape']);
    error.retryable = res.status < 200 || res.status >= 300 ? isRetryable(res.status, null) : false;
  } else {
    error = new AshbyError(endpoint, res.status, messagesOf(payload),
      { requestId: payload.errorInfo?.requestId ?? res.headers?.get?.('x-ashby-request-id') ?? null });
    error.retryable = isRetryable(res.status, payload);
  }
  error.headers = res.headers;
  return error;
}

/**
 * Ashby's errors are an array of BARE STRINGS — `["invalid_input"]` — not objects carrying a
 * `message`. The old code mapped `e.message` over them, so every error this integration has
 * ever reported read "Ashby /endpoint failed (200): undefined". Both shapes are accepted
 * because the simulator echoes the documented object form.
 */
const messagesOf = (payload) => {
  const out = (payload.errors ?? ['Unknown error.'])
    .map((e) => (typeof e === 'string' ? e : e?.message ?? JSON.stringify(e)));
  // `errors` is a bare code; `errorInfo.message` is the reason ("Invalid limit parameter").
  const why = payload.errorInfo?.message;
  return why && !out.includes(why) ? [...out, why] : out;
};

/**
 * Whether another attempt could possibly succeed.
 *
 * Ashby answers VALIDATION errors with HTTP 200 and `success:false`, so a status-code check
 * is blind to them: a malformed request used to be retried three times with backoff before
 * failing, and a 429 — a 4xx — was never retried at all. Exactly backwards.
 */
function isRetryable(status, payload) {
  if (status === 429 || status === 408) return true;         // throttled or timed out: wait
  if (status === 200 && payload && payload.success === false) return false; // deterministic
  if (status >= 400 && status < 500) return false;           // rejected payload or bad auth
  return true;                                               // 5xx and network faults
}

/**
 * How long to wait before the next attempt.
 *
 * Retry-After first, in either form the header allows — an HTTP-date used to read as NaN and
 * be ignored. Then, for a 429, the end of Ashby's window. Otherwise exponential with jitter, so
 * a burst that failed together does not retry together and fail together again.
 */
function backoffMs(attempt, error) {
  const throttled = error?.status === 429;
  const cap = throttled ? MAX_THROTTLE_WAIT_MS : MAX_BACKOFF_MS;
  const retryAfter = error?.headers?.get?.('retry-after');
  if (retryAfter != null && retryAfter !== '') {
    const ms = Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms)) return Math.min(Math.max(ms, 0) + jitter(50), cap);
  }
  if (throttled && budget.resetAt > Date.now()) return Math.min(budget.resetAt - Date.now() + jitter(250), cap);
  // Throttled with nothing to say when it ends: wait seconds, not the 100-400ms that spent all
  // three attempts inside a 60-second window.
  const base = throttled ? 2 ** attempt * 2_500 : 2 ** attempt * 100;
  return Math.min(base / 2 + jitter(base / 2), cap);
}

/** Resolves custom-field titles to the UUIDs customField.setValue requires. */
export async function resolveCustomFieldIds(titles) {
  const fields = await post('/customField.list', {});
  const byTitle = new Map(fields.map((f) => [f.title, f.id]));
  const missing = titles.filter((t) => !byTitle.has(t));
  if (missing.length) {
    throw new Error(`Ashby is missing custom fields: ${missing.join(', ')}. Create them before running the integration.`);
  }
  return byTitle;
}
