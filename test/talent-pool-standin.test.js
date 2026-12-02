/**
 * The stand-in for Sam's talent-pool API holds the integration to the contract, so it must
 * refuse what Sam would refuse — or the demo proves less than it shows.
 */
import './isolate-state.js'; // first, so a file run on its own never writes to the real .sam/
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createTalentPoolServer } from '../sam-simulator/talent-pool.js';
import { parse } from '../sam-simulator/chat.js';

const TOKEN = 'test-token-0123456789';
let base; let server;
before(async () => {
  server = createTalentPoolServer({ token: TOKEN, applyUrl: 'https://jobs.example/apply' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const profile = (over = {}) => ({
  key: 'ashby:acme:cand-1',
  person_name: '<img src=x onerror=alert(1)>',
  consent: { question: 'Let Sam consider me for other roles', answered_yes: true, answered_at: '2026-11-06T17:00:00.000Z', via: 'application_form' },
  applied_for: { title: 'Account Executive' },
  answers: [],
  resume: { filename: 'cv.pdf', content_type: 'application/pdf', sha256: 'abc', base64: Buffer.from('%PDF-1.4 x').toString('base64') },
  ...over,
});
const call = (method, path, body, token = TOKEN) => fetch(`${base}${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const PROFILES = '/api/v1/talent-pool/profiles';

describe("Sam's talent-pool stand-in", () => {
  test('refuses a missing or wrong bearer token', async () => {
    assert.equal((await call('PUT', PROFILES, profile(), null)).status, 401);
    assert.equal((await call('PUT', PROFILES, profile(), 'wrong')).status, 401);
  });

  test('refuses a profile without a real Yes, as Sam must', async () => {
    const res = await call('PUT', PROFILES, profile({ consent: { answered_yes: false } }));
    assert.equal(res.status, 400);
    assert.match((await res.json()).reason, /answered_yes/);
  });

  test('stores, updates on the same key, and removes; a second removal is a 404', async () => {
    const first = await (await call('PUT', PROFILES, profile())).json();
    const second = await (await call('PUT', PROFILES, profile())).json();
    assert.deepEqual([first.created, second.created], [true, false], 'one person, one profile');
    let state = await (await fetch(`${base}/state`)).json();
    assert.equal(state.pool.length, 1);
    assert.equal(state.pool[0].resume.base64, undefined, 'the page never gets the résumé bytes');
    const key = encodeURIComponent('ashby:acme:cand-1');
    assert.equal((await call('DELETE', `${PROFILES}/${key}`)).status, 200);
    assert.equal((await call('DELETE', `${PROFILES}/${key}`)).status, 404, 'the integration treats this as done');
    state = await (await fetch(`${base}/state`)).json();
    assert.deepEqual(state.events.map((e) => e.kind), ['stored', 'updated', 'removed']);
  });

  test('the page runs no inline script and builds names as text', async () => {
    const res = await fetch(`${base}/`);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    const app = await (await fetch(`${base}/app.js`)).text();
    assert.doesNotMatch(app, /innerHTML|insertAdjacentHTML|outerHTML/, 'candidate names reach the DOM only as text');
    // The script lives in a template string, where a lost backslash still loads but cannot parse.
    assert.doesNotThrow(() => new Function(app), 'the page script parses');
  });

  test('serves a PDF résumé inline and anything else as a download', async () => {
    await call('PUT', PROFILES, profile());
    await call('PUT', PROFILES, profile({ key: 'ashby:acme:cand-2', resume: { filename: 'cv.docx', content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sha256: 'd', base64: 'eA==' } }));
    const pdf = await fetch(`${base}/resume?key=${encodeURIComponent('ashby:acme:cand-1')}`);
    assert.match(pdf.headers.get('content-disposition'), /^inline/);
    const doc = await fetch(`${base}/resume?key=${encodeURIComponent('ashby:acme:cand-2')}`);
    assert.match(doc.headers.get('content-disposition'), /^attachment/);
    assert.equal(doc.headers.get('content-type'), 'application/octet-stream');
  });
});

describe('Talking to Sam on the pool page', () => {
  const KEY = encodeURIComponent('ashby:acme:cand-9');
  const person = () => profile({ key: 'ashby:acme:cand-9', person_name: 'Rishit Agnihotri', location: 'Boston' });
  const chat = (message, headers = {}) => fetch(`${base}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ message }),
  });
  const say = async (message) => (await (await chat(message)).json()).reply;
  const stored = async () => (await call('GET', `${PROFILES}/${KEY}`)).json();

  test('understands the phrasings it advertises', () => {
    assert.deepEqual(parse("Rishit's email is R@Example.com"), { intent: 'set', who: 'Rishit', field: 'email', value: 'R@Example.com' });
    assert.deepEqual(parse('Rishit moved to New York'), { intent: 'set', who: 'Rishit', field: 'location', value: 'New York' });
    assert.equal(parse('take Morgan out of the pool').intent, 'remove');
    assert.equal(parse('note for Rishit: best score on the call').intent, 'note', 'a note that mentions a score is still a note');
    assert.deepEqual(parse('note for Mary-Jane Smith: strong closer'), { intent: 'note', who: 'Mary-Jane Smith', text: 'strong closer' });
    assert.deepEqual(parse('note for Anne-Marie - great'), { intent: 'note', who: 'Anne-Marie', text: 'great' });
    assert.deepEqual(parse('take Gap Jones out'), { intent: 'remove', who: 'Gap Jones' });
  });

  test('an edit in chat changes what the endpoint holds', async () => {
    await call('PUT', PROFILES, person());
    assert.match(await say('Rishit moved to New York'), /location → New York/);
    assert.equal((await stored()).location, 'New York');
    const state = await (await fetch(`${base}/state`)).json();
    assert.equal(state.events.at(-1).via, 'chat');
  });

  test('a bad value is refused and nothing changes', async () => {
    await call('PUT', PROFILES, person());
    assert.match(await say("set Rishit's email to not-an-email"), /valid email/);
    assert.deepEqual((await stored()).emails ?? [], person().emails ?? []);
  });

  test('a team note survives the integration re-sending the profile; an edited field does not', async () => {
    await call('PUT', PROFILES, person());
    await say('Rishit moved to New York');
    await say('note for Rishit: strong on enterprise deals');
    await call('PUT', PROFILES, person());   // the candidate applied again
    const p = await stored();
    assert.deepEqual(p.notes.map((n) => n.text), ['strong on enterprise deals']);
    assert.equal(p.location, 'Boston', 'what the candidate submitted wins');
  });

  test('a removal in chat can be undone', async () => {
    await call('PUT', PROFILES, person());
    await say('take Rishit out');
    assert.equal((await call('GET', `${PROFILES}/${KEY}`)).status, 404);
    assert.match(await say('bring Rishit back'), /back in/);
    assert.equal((await call('GET', `${PROFILES}/${KEY}`)).status, 200);
  });

  test("the team cannot put back someone who said No — that is the candidate's to undo", async () => {
    await call('PUT', PROFILES, person());
    await call('DELETE', `${PROFILES}/${KEY}`);   // the integration: they answered No
    assert.match(await say('bring Rishit back'), /only they can opt back in/);
    assert.equal((await call('GET', `${PROFILES}/${KEY}`)).status, 404);
  });

  test('a No that arrives after a chat removal cannot be undone from the chat either', async () => {
    await call('PUT', PROFILES, person());
    await say('take Rishit out');
    await call('DELETE', `${PROFILES}/${KEY}`);   // then they answered No: a 404, they were already out
    assert.match(await say('bring Rishit back'), /only they can opt back in/);
    assert.equal((await call('GET', `${PROFILES}/${KEY}`)).status, 404);
  });

  test('only the page itself can talk to it', async () => {
    assert.equal((await fetch(`${base}/chat`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"message":"take Rishit out"}' })).status, 415,
      'a cross-site form cannot send JSON');
    assert.equal((await chat('take Rishit out', { origin: 'https://evil.example' })).status, 403);
    // fetch drops a Host header it is given; node:http sends it as a rebound name would arrive.
    const rebound = await new Promise((resolve, reject) => {
      const req = request(`${base}/chat`, { method: 'POST', headers: { host: 'evil.example', 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end(JSON.stringify({ message: 'take Rishit out' }));
    });
    assert.equal(rebound, 403, 'DNS rebinding');
  });

  test('a malformed request is answered, not fatal', async () => {
    const status = await new Promise((resolve, reject) => {
      const req = request(`${base}/`, { path: '//' }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, 400);
    assert.equal((await fetch(`${base}/state`)).status, 200, 'still serving');
  });
});

describe('Talking to Sam, connected to Ashby', () => {
  let ashbyBase; let ashbyServer; let calls; let refuse; let held; let hold = null; let entered = () => {};
  // As Ashby does, verified live: a city it can place is kept as typed; a place it cannot find
  // is accepted with a 200 and whatever it held before kept — which may be nothing.
  const PLACES = ['Austin', 'Boston'];
  const fakeAshby = {
    update: async (candidateId, field, value) => {
      calls.push(['update', candidateId, field, value]);
      if (hold) { entered(); await hold; }
      if (refuse) throw new Error('Ashby /candidate.update failed (400): invalid location');
      if (field !== 'location') return value;
      if (PLACES.includes(value)) held = value;
      return held ?? null;
    },
    note: async (candidateId, text) => { calls.push(['note', candidateId, text]); if (hold) { entered(); await hold; } if (refuse) throw new Error('Ashby down'); },
  };
  before(async () => {
    ashbyServer = createTalentPoolServer({ token: TOKEN, ashby: fakeAshby });
    await new Promise((r) => ashbyServer.listen(0, '127.0.0.1', r));
    ashbyBase = `http://127.0.0.1:${ashbyServer.address().port}`;
  });
  after(() => ashbyServer.close());

  const put = (p) => fetch(`${ashbyBase}${PROFILES}`, { method: 'PUT', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(p) });
  const get = async () => (await fetch(`${ashbyBase}${PROFILES}/${encodeURIComponent('ashby:acme:cand-7')}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
  const say = async (message) => (await (await fetch(`${ashbyBase}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }) })).json()).reply;
  const person = (location = 'Boston') => { held = location; return profile({ key: 'ashby:acme:cand-7', source_person_id: 'cand-7', person_name: 'Dana Example', location }); };

  test('an edit goes to the Ashby record first, and the pool keeps what Ashby stored', async () => {
    calls = []; refuse = false;
    await put(person());
    assert.match(await say('Dana moved to Austin'), /on their Ashby record and in Sam's talent pool/);
    assert.deepEqual(calls, [['update', 'cand-7', 'location', 'Austin']]);
    assert.equal((await get()).location, 'Austin');
  });

  test('when Ashby refuses, nothing changes in the pool either', async () => {
    calls = []; refuse = true;
    await put(person());
    assert.match(await say('Dana moved to Nowhere'), /Ashby refused that, so nothing was changed/);
    assert.equal((await get()).location, 'Boston');
    assert.match(await say('note for Dana: call back'), /Ashby refused/);
    assert.deepEqual((await get()).notes, []);
  });

  test('a place Ashby cannot find is reported, not confirmed', async () => {
    calls = []; refuse = false;
    await put(person());
    assert.match(await say('Dana moved to Xqzzyplorp'), /Ashby couldn't find "Xqzzyplorp".*still Boston/s);
    assert.equal((await get()).location, 'Boston');
  });

  test('…including for someone with no location on file', async () => {
    calls = []; refuse = false;
    await put(person(null));
    assert.match(await say('Dana moved to Xqzzyplorp'), /Ashby couldn't find "Xqzzyplorp"/);
    assert.equal((await get()).location, null);
  });

  test('the city they are already in is not reported as not found', async () => {
    calls = []; refuse = false;
    await put(person());
    assert.match(await say('Dana moved to Boston'), /already in Boston\./);
  });

  test('a note lands on the Ashby record and the card', async () => {
    calls = []; refuse = false;
    await put(person());
    await say('note for Dana: strong on enterprise deals');
    assert.deepEqual(calls, [['note', 'cand-7', 'strong on enterprise deals']]);
    assert.deepEqual((await get()).notes.map((n) => n.text), ['strong on enterprise deals']);
  });

  test('a No that lands while Ashby is saving an edit or a note is not undone by it', async () => {
    const del = () => fetch(`${ashbyBase}${PROFILES}/${encodeURIComponent('ashby:acme:cand-7')}`, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } });
    for (const message of ['Dana moved to Austin', 'note for Dana: call back']) {
      calls = []; refuse = false;
      await put(person());
      let release; hold = new Promise((r) => { release = r; });
      const inAshby = new Promise((r) => { entered = r; });
      const reply = say(message);
      await inAshby;
      await del();                       // they answered No
      release(); hold = null;
      assert.match(await reply, /left the pool/, message);
      assert.equal((await fetch(`${ashbyBase}${PROFILES}/${encodeURIComponent('ashby:acme:cand-7')}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404, message);
    }
  });

  test('taking someone out of the pool does not touch Ashby', async () => {
    calls = []; refuse = false;
    await put(person());
    await say('take Dana out');
    assert.deepEqual(calls, []);
  });
});
