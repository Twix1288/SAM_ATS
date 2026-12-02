/**
 * The Ashby client under the faults a stress run found it mishandling.
 *
 * Every case here was reproduced against the client before it was fixed: duplicate notes
 * when Ashby was slow, a throttle the client retried straight into, a 200 whose body was cut
 * off and never retried, a dedupe result thrown away, and pagination that stopped quietly.
 * Rate-limit headers are the ones Ashby sends on every response — verified live: a fixed
 * 60-second window of 1000, with x-ratelimit-reset in epoch seconds.
 */
import './isolate-state.js'; // first, so a file run on its own never writes to the real .sam/
import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { post, postAll } from '../sam-integration/endpoints/client.js';
import { createSnapshotNote } from '../sam-integration/endpoints/candidate.createNote.js';
import { snapshotFromSamPayload } from '../sam-integration/ingest/samPayload.js';
import SAM_EXAMPLE from '../docs/sam-snapshot-payload-example.json' with { type: 'json' };

const origFetch = globalThis.fetch;
process.env.ASHBY_API_URL = 'http://localhost:3999';
after(() => { globalThis.fetch = origFetch; });

let calls;
/** Routes each request to `handler(endpoint, body, attempt)`, which returns a response or throws. */
const route = (handler) => {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const endpoint = String(url).replace(/^https?:\/\/[^/]+/, '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ endpoint, body, at: Date.now() });
    const r = await handler(endpoint, body, calls.filter((c) => c.endpoint === endpoint).length);
    return {
      status: r.status ?? 200,
      headers: new Headers({ 'x-ratelimit-remaining': '999', ...(r.headers ?? {}) }),
      json: r.json ?? (async () => r.body),
    };
  };
};
const ok = (results, extra = {}) => ({ body: { success: true, results, ...extra } });
const count = (endpoint) => calls.filter((c) => c.endpoint === endpoint).length;
const elapsed = async (fn) => { const t = Date.now(); await fn().catch(() => {}); return Date.now() - t; };

beforeEach(() => route(() => ok({})));

describe('a write that may already have landed', () => {
  test('when `verify` finds it, the caller is told — it used to get undefined', async () => {
    route((ep, _b, n) => (ep === '/candidate.createNote'
      ? (n === 1 ? { status: 503, body: { success: false, errors: ['unavailable'] } } : ok({ id: 'second' }))
      : ok([])));
    const got = await post('/candidate.createNote', {}, { verify: async () => ({ id: 'first', createdAt: 't' }) });
    assert.deepEqual(got, { id: 'first', createdAt: 't', deduplicated: true });
    assert.equal(count('/candidate.createNote'), 1, 'and it is not posted again');
  });

  test('when `verify` cannot tell, the append is NOT repeated', async () => {
    // Observed: a slow Ashby with a failing check left three copies of one note.
    route(() => ({ status: 504, body: { success: false, errors: ['gateway_timeout'] } }));
    await assert.rejects(
      () => post('/candidate.createNote', {}, { verify: async () => { throw new Error('listNotes 503'); } }),
      (err) => err.outcomeUnknown === true && /not repeated/.test(err.message));
    assert.equal(count('/candidate.createNote'), 1);
  });

  test('a 200 whose body is cut off is retried — so `verify` runs — not treated as a rejection', async () => {
    route((ep, _b, n) => (n === 1 ? { json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } } : ok({ id: 'n1' })));
    let verified = 0;
    const got = await post('/candidate.createNote', {}, { verify: async () => { verified += 1; return { id: 'n1' }; } });
    assert.equal(verified, 1, 'the write may have landed; only verify can say');
    assert.equal(got.deduplicated, true);
  });

  test('a 200 that is not an Ashby envelope fails once, and is never repeated', async () => {
    for (const body of [[], null, 'ok', {}]) {
      route(() => ({ body }));
      await assert.rejects(() => post('/candidate.createNote', {}), /unexpected response shape/);
      assert.equal(calls.length, 1, `${JSON.stringify(body)} must not be retried — repeating an append can only duplicate it`);
    }
  });

  test('after a 429 the write is simply retried — a refused request cannot have landed', async () => {
    route((ep, _b, n) => (n === 1
      ? { status: 429, headers: { 'retry-after': '0' }, body: { success: false, errors: ['rate_limited'] } }
      : ok({ id: 'n1' })));
    let verified = 0;
    const got = await post('/candidate.createNote', {}, { verify: async () => { verified += 1; return null; } });
    assert.equal(got.id, 'n1');
    assert.equal(verified, 0, 'checking would spend a call from the budget that is already exhausted');
  });

  test('a rate-limited scorecard is not swapped for a plain note that carries no questions', async () => {
    route((ep) => (ep === '/candidate.createNote'
      ? { status: 429, headers: { 'retry-after': '0' }, body: { success: false, errors: ['rate_limited'] } }
      : ok([])));
    const snapshot = snapshotFromSamPayload(SAM_EXAMPLE, {
      candidate: { id: 'c1', name: 'Jane', fileHandles: [], socialLinks: [] }, job: { title: 'Ops' }, applicationId: 'a1',
    });
    await assert.rejects(() => createSnapshotNote({ candidateId: 'c1', snapshot, deliveryId: 'd1', ref: 'sam:abc123' }), /429/);
    const bodies = calls.filter((c) => c.endpoint === '/candidate.createNote').map((c) => c.body.note.type);
    assert.ok(bodies.every((t) => t === 'text/html'), `only the HTML note was attempted, got ${bodies}`);
  });
});

describe('throttling', () => {
  test('a 429 waits for Ashby\'s window to reset instead of spending its attempts inside it', async () => {
    const reset = Math.ceil((Date.now() + 1000) / 1000);
    // `remaining` deliberately not zero, so this is the 429 path waiting and not the budget.
    route((_e, _b, n) => (n === 1
      ? { status: 429, headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset': String(reset) }, body: { success: false, errors: ['rate_limited'] } }
      : ok({ fine: true })));
    const owed = reset * 1000 - Date.now();
    const ms = await elapsed(() => post('/candidate.info', {}));
    assert.ok(ms >= owed - 100, `waited ${ms}ms; the window had ${owed}ms left`);
    assert.equal(calls.length, 2);
  });

  test('when the budget reads zero, the NEXT call waits for the window — before it is refused', async () => {
    const reset = Math.ceil((Date.now() + 1000) / 1000);
    route((_e, _b, n) => (n === 1
      ? { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, ...ok({}) }
      : ok({})));
    await post('/candidate.info', {});
    const ms = await elapsed(() => post('/candidate.info', {}));
    assert.ok(ms >= 500, `the second call went out after ${ms}ms, inside an exhausted window`);
  });

  test('the timeout starts when the request is sent, not while it waited for the window', async () => {
    const reset = Math.ceil((Date.now() + 1200) / 1000);
    route((_e, _b, n) => (n === 1 ? { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, ...ok({}) } : ok({})));
    globalThis.fetch = ((inner) => async (url, init) => {
      // What a real fetch does with a signal that has already fired.
      if (init.signal?.aborted) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return inner(url, init);
    })(globalThis.fetch);
    await post('/candidate.info', {});
    let verified = 0;
    await post('/candidate.createNote', {}, { timeoutMs: 500, verify: async () => { verified += 1; return null; } });
    assert.equal(count('/candidate.createNote'), 1, 'it was timed out before it was sent, and sent again');
    assert.equal(verified, 0);
  });

  test('Retry-After as an HTTP-date is honoured — it used to read as NaN and retry in 200ms', async () => {
    route((_e, _b, n) => (n === 1
      ? { status: 503, headers: { 'retry-after': new Date(Date.now() + 1500).toUTCString() }, body: { success: false, errors: ['busy'] } }
      : ok({})));
    const ms = await elapsed(() => post('/candidate.info', {}));
    assert.ok(ms >= 400, `retried after ${ms}ms`);
  });

  test('a burst is held to a bounded number of requests in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    route(async () => {
      inFlight += 1; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      return ok({});
    });
    await Promise.all(Array.from({ length: 40 }, () => post('/candidate.info', {})));
    assert.ok(peak <= 8, `peak ${peak} in flight — a webhook burst used to open one socket per call`);
  });
});

describe('errors a person can act on', () => {
  test('Ashby\'s reason and request id are kept, not just the bare code', async () => {
    route(() => ({ body: { success: false, errors: ['invalid_input'], errorInfo: { code: 'invalid_input', message: 'Invalid limit parameter', requestId: '01M5JAZ' } } }));
    await assert.rejects(() => post('/candidate.info', {}), (err) => /Invalid limit parameter/.test(err.message)
      && err.requestId === '01M5JAZ' && /request 01M5JAZ/.test(err.message));
  });

  test('a network failure names the endpoint and how many attempts were made', async () => {
    route(() => { throw new TypeError('fetch failed'); });
    await assert.rejects(() => post('/candidate.createNote', {}),
      (err) => /candidate\.createNote/.test(err.message) && /3 attempts/.test(err.message));
  });
});

describe('pagination', () => {
  test('"more available" with no cursor is an error, not a quietly truncated list', async () => {
    route(() => ok([{ id: 1 }], { moreDataAvailable: true }));
    await assert.rejects(() => postAll('/application.list'), /no cursor/);
  });

  test('a cursor that comes back again stops after two pages, not five hundred', async () => {
    route(() => ok([{ id: 1 }], { moreDataAvailable: true, nextCursor: 'same' }));
    await assert.rejects(() => postAll('/application.list'), /same cursor twice/);
    assert.equal(calls.length, 2);
  });

  test('results that are not a list are refused with a reason', async () => {
    route(() => ok({}, { moreDataAvailable: false }));
    await assert.rejects(() => postAll('/application.list'), /not a list/);
  });
});

describe('the live key', () => {
  test('a script that loaded .env sends the simulator its demo key, never the live one', async () => {
    const { ASHBY_API_KEY } = process.env;
    delete process.env.ASHBY_API_KEY;
    process.env.ASHBY_KEY = 'live_sandbox_key';
    let sent;
    globalThis.fetch = async (url, init) => {
      sent = Buffer.from(init.headers.authorization.slice(6), 'base64').toString().split(':')[0];
      return { status: 200, headers: new Headers({ 'x-ratelimit-remaining': '999' }), json: async () => ({ success: true, results: {} }) };
    };
    try {
      await post('/application.info', { applicationId: 'a' });
      assert.equal(sent, 'demo_ashby_key');
    } finally {
      delete process.env.ASHBY_KEY;
      if (ASHBY_API_KEY !== undefined) process.env.ASHBY_API_KEY = ASHBY_API_KEY;
    }
  });
});
