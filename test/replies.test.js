/**
 * The Y/N conversation, end to end through `collectReplies`, against notes shaped the way
 * Ashby actually returns them: newest first, content as a flattened string, our own notes
 * authored by the API key's user, and timestamps Ashby stamped — not ours.
 *
 * Every test here is a way the loop failed silently before. The first one is the reason no
 * reply was ever read in the sandbox.
 */
import './isolate-state.js'; // first, so a file run on its own never writes to the real .sam/
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectReplies, replyCandidatesFrom, REPLY } from '../sam-integration/delivery/collectReplies.js';
import {
  recordAsked, recordAnswer, unansweredFrom, conversationFor, resetConversations, repointConversations,
} from '../sam-integration/delivery/conversation.js';
import { confirmedFieldValue } from '../sam-integration/delivery/acknowledge.js';
import { openQuestionsFor } from '../sam-integration/delivery/openQuestions.js';
import { parseAnswer } from '../sam-integration/delivery/followUp.js';
import { listAlerts, resetAlerts } from '../sam-integration/delivery/alerts.js';
import { ENDPOINTS, SAM_CUSTOM_FIELDS } from '../shared/ashby-contract.js';

const SAM = { id: 'e5e4efc1-api', firstName: 'Testing_Key', lastName: '' };
const DANA = { id: 'u-dana', firstName: 'Dana', lastName: 'Reed' };
const JOB = 'job-1';
const REF = 'sam:abc123';
const T0 = Date.parse('2026-10-10T02:18:03.877Z');
const at = (ms) => new Date(T0 + ms).toISOString();

const snapshot = {
  candidate: { name: 'Jamar Herzog' },
  roleAnchors: ['One', 'Two', 'Three', 'Four', 'Five']
    .map((label, i) => ({ id: `a${i}`, label, state: 'NOT_MET', core: true, weight: 1 - i / 10 })),
};
const QUESTIONS = openQuestionsFor(snapshot, JOB);
const row = (candidateId = 'c1') => ({ candidateId, jobId: JOB, applicationId: `app-${candidateId}`, snapshot });

/** A candidate's feed, and an Ashby that writes into it the way the real one does. */
function feed(initial = []) {
  const notes = [...initial];
  const created = [];
  let n = 0;
  const post = async (endpoint, body) => {
    if (endpoint === ENDPOINTS.createNote) {
      const note = {
        id: `ours-${++n}`, createdAt: at(10 * 3_600_000 + n), author: SAM,
        content: body.note.value.replace(/<li>/g, '\n- ').replace(/<[^>]+>/g, ' '),
      };
      notes.unshift(note);
      created.push(note);
      return note;
    }
    if (endpoint === ENDPOINTS.listCustomFields) return [{ id: 'f-confirmed', title: SAM_CUSTOM_FIELDS.confirmed.name }];
    if (endpoint === ENDPOINTS.listNotes) return [...notes];
    return {};
  };
  return { notes, created, post, listNotes: async () => [...notes] };
}

const question = { id: 'q1', createdAt: at(0), author: SAM, content: `Jamar Herzog\n... Reply 1Y 2N ... ${REF}` };
const reply = (id, ms, content, author = DANA) => ({ id, createdAt: at(ms), author, content });
const asked = (opts = {}) => recordAsked({
  candidateId: 'c1', jobId: JOB, ref: REF, questions: QUESTIONS.slice(0, 3), noteId: 'q1', at: at(0), ...opts,
});
const confirmedIds = (candidateId = 'c1') => [...conversationFor(candidateId, JOB).answers.values()]
  .map((a) => [a.label, a.confirmed]);

beforeEach(() => {
  process.env.SAM_CONVERSATIONS = join(tmpdir(), `sam-replies-${process.pid}-${Math.random()}.jsonl`);
  process.env.SAM_ALERT_LOG = join(tmpdir(), `sam-alerts-${process.pid}.jsonl`);
  resetConversations();
  resetAlerts();
});

describe('reading the answer', () => {
  test('a reply is read even though the set was recorded AFTER Ashby stamped the note', async () => {
    // The bug that kept every candidate at "waiting" in the sandbox: askedAt came from our
    // clock after createNote returned, 42ms after Ashby's own createdAt, and the reader
    // filtered out everything older than askedAt — including the question itself.
    asked({ noteId: null, at: at(42) });
    const f = feed([reply('r1', 3_600_000, '1Y 2N'), question]);

    const summary = await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });

    assert.equal(summary.recorded, 1, 'the reply must be read, not left waiting forever');
    assert.deepEqual(confirmedIds(), [['One', true], ['Two', false]]);
  });

  test('every reply is read, and a later one corrects an earlier one', async () => {
    asked();
    const f = feed([
      reply('r2', 7_200_000, '1N 2Y'),
      reply('r1', 3_600_000, '1Y'),
      question,
    ]);

    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });

    assert.deepEqual(confirmedIds(), [['One', false], ['Two', true]],
      'Thursday\'s correction wins over Tuesday\'s answer');
    assert.equal(f.created.length, 1, 'one acknowledgement for the pass, not one per reply');
    assert.match(f.created[0].content, /re r1 r2/, 'and it names both replies it answers');
  });

  test('a reply that later arrives on an answered set is still read', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, '1Y'), question]);
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });

    // The acknowledgement re-asked 2 and 3 as items 1 and 2. A reply to IT is read against it.
    f.notes.unshift(reply('r2', 20 * 3_600_000, '1N'));
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });

    assert.deepEqual(confirmedIds(), [['One', true], ['Two', false]],
      'item 1 on the second note is question Two — not question One again');
  });

  test('a reply nobody can read is answered once, on the record, and nothing is recorded', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, '2: no idea, chasing the HM'), question]);
    const outcomes = [];

    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes, onResult: (r) => outcomes.push(r.outcome) });
    assert.deepEqual(confirmedIds(), [], '"no idea" is not a no');
    assert.equal(f.created.length, 1);
    assert.match(f.created[0].content, /did not read as an answer/, 'the person is told, not ignored');
    assert.match(f.created[0].content, new RegExp(REF), 'and the note carries the reference, so it is never read as a reply');

    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes, onResult: (r) => outcomes.push(r.outcome) });
    assert.equal(f.created.length, 1, 'once — not on every scheduled pass');
    assert.deepEqual(outcomes, [REPLY.unparseable, REPLY.alreadyRecorded]);
  });

  test('two people talking about the candidate is left alone', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, 'Spoke to the hiring manager, he had 1 no-show last year'), question]);
    const summary = await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.equal(summary.waiting, 1);
    assert.equal(f.created.length, 0, 'Sam does not butt into a conversation that is not an answer');
  });

  test('a dry run reads and reports, and writes nothing at all', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, 'Sam Y'), question]);
    const results = [];
    const summary = await collectReplies({ rows: [row()], write: false, post: f.post, listNotes: f.listNotes, onResult: (r) => results.push(r) });
    assert.equal(summary.read, 1);
    assert.equal(results[0].answered.length, 3, 'one Y covers the three that were shown');
    assert.equal(f.created.length, 0);
    assert.deepEqual(confirmedIds(), []);
  });
});

describe('keeping the conversation going', () => {
  test('the acknowledgement asks the next questions, numbered, under the reference', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, 'Sam Y'), question]);
    const results = [];
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes, onResult: (r) => results.push(r) });

    assert.deepEqual(results[0].next.map((q) => q.label), ['Four', 'Five'], 'the next ones, not the same three');
    const ack = f.created[0].content;
    assert.match(ack, /Four[\s\S]*Five/);
    assert.match(ack, /new note[\s\S]*1Y 2N/, 'with how to answer it');
    assert.equal(conversationFor('c1', JOB).askedNoteId, f.created[0].id, 'and that note is now the one replies are read against');
    assert.equal(conversationFor('c1', JOB).askedAt, f.created[0].createdAt, 'with Ashby\'s time, not ours');
  });

  test('the Sam Confirmed field keeps the names of questions from earlier sets', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, 'Sam Y'), question]);
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    f.notes.unshift(reply('r2', 20 * 3_600_000, '1Y'));
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });

    const value = confirmedFieldValue('c1', JOB);
    for (const label of ['One', 'Two', 'Three', 'Four']) assert.match(value, new RegExp(label));
    assert.doesNotMatch(value, /q:[0-9a-f]{8}/, 'a question id is not something a recruiter can read');
  });

  test('a pass that died after posting the acknowledgement does not post it again', async () => {
    asked();
    // The acknowledgement for r1 made it onto the record; the process died before it wrote
    // that down.
    const posted = { id: 'ours-ack', createdAt: at(3_700_000), author: SAM, content: `Sam · updated from Dana Reed 10 Oct 2026 · re r1 ... ${REF}` };
    const f = feed([posted, reply('r1', 3_600_000, '1Y'), question]);

    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });

    assert.equal(f.created.length, 0, 'the note already on the record is the acknowledgement');
    assert.equal(conversationFor('c1', JOB).askedNoteId, 'ours-ack');
    assert.deepEqual(confirmedIds(), [['One', true]]);
  });
});

describe('running unattended', () => {
  test('one candidate failing does not end the pass for everyone after them', async () => {
    asked();
    asked({ candidateId: 'c2' });
    const f = feed([reply('r1', 3_600_000, 'Sam Y'), question]);
    const listNotes = async (candidateId) => {
      if (candidateId === 'c1') throw new Error('Ashby /candidate.listNotes failed (503): unavailable');
      return f.listNotes();
    };

    const summary = await collectReplies({ rows: [row('c1'), row('c2')], write: true, post: f.post, listNotes });

    assert.equal(summary.failed, 1);
    assert.equal(summary.recorded, 1, 'c2 is still read');
    assert.ok(listAlerts().some((a) => a.code === 'reply_not_collected' && a.context.candidateId === 'c1'),
      'and the failure reaches whoever is watching, not just a return value');
  });

  test('answers recorded by another process are seen without a restart', () => {
    asked();
    assert.equal(unansweredFrom(QUESTIONS, 'c1', JOB).length, 5);

    // The scheduled pass records an answer while the webhook server is running.
    appendFileSync(process.env.SAM_CONVERSATIONS, `${JSON.stringify({
      kind: 'answered', candidateId: 'c1', jobId: JOB, questionId: QUESTIONS[0].id, confirmed: true, by: DANA,
    })}\n`);

    assert.equal(unansweredFrom(QUESTIONS, 'c1', JOB).length, 4,
      'a server that read the file once would ask the answered question again on the next re-score');
  });

  test('a re-scored candidate is read once per pass, from its latest delivery', () => {
    const ledger = [
      { candidateId: 'c1', jobId: JOB, snapshot: { candidate: { name: 'old' } } },
      { candidateId: 'c2', jobId: JOB, snapshot: { candidate: { name: 'other' } } },
      { candidateId: 'c1', jobId: JOB, snapshot: { candidate: { name: 'new' } } },
    ].map((r) => JSON.stringify(r)).join('\n');
    const rows = replyCandidatesFrom(ledger);
    assert.deepEqual(rows.map((r) => r.snapshot.candidate.name), ['new', 'other']);
  });

  test('the pipeline asks under the same key the ledger records, which is what replies are read by', () => {
    const src = readFileSync('sam-integration/delivery/pipeline.js', 'utf8');
    assert.doesNotMatch(src, /conversationJobId = rubric\?\.jobId \?\? applicationId/);
    assert.match(src, /jobId: conversationJobId,/, 'the ledger row is keyed the same way');
    assert.match(src, /noteId: note\.noteId/, 'and the asking is anchored on Ashby\'s own note');
  });

  test('every page of the feed is read', async () => {
    // The question on a busy candidate is not necessarily on the first page.
    const origFetch = globalThis.fetch;
    const origUrl = process.env.ASHBY_API_URL;
    process.env.ASHBY_API_URL = 'http://localhost:3999';
    const pages = [
      { success: true, results: [reply('r1', 3_600_000, 'Sam Y')], moreDataAvailable: true, nextCursor: 'p2' },
      { success: true, results: [question], moreDataAvailable: false },
    ];
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const json = String(url).endsWith(ENDPOINTS.listNotes) ? pages[body.cursor ? 1 : 0] : { success: true, results: [] };
      return { status: 200, headers: new Headers(), json: async () => json };
    };
    try {
      asked();
      const summary = await collectReplies({ rows: [row()], write: false });
      assert.equal(summary.read, 1);
      assert.ok(bodies.some((b) => b.cursor === 'p2'), 'the cursor was followed');
    } finally {
      globalThis.fetch = origFetch;
      process.env.ASHBY_API_URL = origUrl;
    }
  });
});

describe('what counts as an answer', () => {
  const read = (t, n = 3) => {
    const r = parseAnswer(t, n);
    return r && { answers: Object.fromEntries(r.answers), blanket: r.blanket };
  };

  test('the forms people actually type', () => {
    for (const t of ['1Y 2N 3Y', '1y2n3y', '1-Y, 2-N, 3-Y', '1: yes\n2: no\n3: yes', '1. Yes 2. No 3. Yes.',
      '<p>1Y&nbsp;2N 3Y</p>', '@Sam 1Y 2N 3Y',
      '1 and 3 yes, 2 no', '1,3 Y 2 N', '1✅ 2❌ 3✅', 'Sam yes, no, yes', 'Sam Y N Y', '@Sam: YNY']) {
      assert.deepEqual(read(t), { answers: { 1: true, 2: false, 3: true }, blanket: null }, t);
    }
    for (const t of ['1-3 Y', '1,2,3 Y', '1, 2 and 3: yes', '1 to 3 yes']) {
      assert.deepEqual(read(t).answers, { 1: true, 2: true, 3: true }, t);
    }
    for (const t of ['Sam Y', 'sam: yes!', 'Sam all good', '@Sam yes to all', 'Sam, confirmed']) assert.equal(read(t).blanket, true, t);
    for (const t of ['Sam N', 'sam no', 'Sam - nope']) assert.equal(read(t).blanket, false, t);
  });

  test('an unnumbered answer counts only when it is addressed to Sam', () => {
    // A bare "Yes" in a feed is usually somebody answering a colleague's question — and it
    // used to confirm every open item under their name.
    for (const t of ['Y', 'Yes', 'yes!', 'no', 'Y N Y', 'all good', '@Dana yes', '@Lee 1Y 2N']) assert.equal(read(t), null, t);
  });

  test('a hedge, a sentence, or a contradiction is not an answer', () => {
    for (const t of ['2: no idea', '1 probably yes', 'yes, I\'ll ask them in the screen', 'he had 1 no-show',
      '1Y 2N, spoke to him Tuesday', '1Y 1N', '1Y 4Y', 'Sam Y N', '1 Y?', 'N/A', 'not sure', '2 yrs at Stripe',
      'yes to 1 no to 2 yes to 3', 'Called 10/2 - no answer, left VM', '1 yes-ish', "Can't say 1 yes yet",
      '3-1 Y', '1'.padEnd(600, ' ') + 'Y']) {
      assert.equal(read(t), null, t);
    }
  });
});

describe('one person, several conversations', () => {
  const JOB2 = 'job-2';
  const REF2 = 'sam:def456';
  const Q2 = openQuestionsFor(snapshot, JOB2);
  const row2 = { candidateId: 'c1', jobId: JOB2, applicationId: 'app-c1-2', snapshot };
  const second = { id: 'qB', createdAt: at(1_800_000), author: SAM, content: `Ops scorecard ... ${REF2}` };

  test('a reply answers the scorecard directly above it — not every job the person applied to', async () => {
    asked();
    recordAsked({ candidateId: 'c1', jobId: JOB2, ref: REF2, questions: Q2.slice(0, 3), noteId: 'qB', at: second.createdAt });
    const f = feed([reply('r1', 3_600_000, '1Y'), second, question]);

    await collectReplies({ rows: [row(), row2], write: true, post: f.post, listNotes: f.listNotes });

    assert.equal(conversationFor('c1', JOB).answers.size, 0, 'the first job\'s questions were not what they answered');
    assert.equal(conversationFor('c1', JOB2).answers.get(Q2[0].id)?.confirmed, true);
  });

  test('a reply that quotes a reference goes to that conversation, wherever it sits', async () => {
    asked();
    recordAsked({ candidateId: 'c1', jobId: JOB2, ref: REF2, questions: Q2.slice(0, 3), noteId: 'qB', at: second.createdAt });
    // It used to be excluded outright: carrying the reference was how Sam recognised its OWN notes.
    const f = feed([reply('r1', 3_600_000, `${REF} 1N`), second, question]);

    await collectReplies({ rows: [row(), row2], write: true, post: f.post, listNotes: f.listNotes });

    assert.equal(conversationFor('c1', JOB).answers.get(QUESTIONS[0].id)?.confirmed, false);
    assert.equal(conversationFor('c1', JOB2).answers.size, 0);
  });

  test('a reply typed before a re-delivery is resolved against the questions it was answering', async () => {
    asked();
    // Re-scored: a new scorecard asks a different three. The reply above it answered the old note.
    const redelivered = { id: 'q2', createdAt: at(7_200_000), author: SAM, content: `rescored ... ${REF}` };
    recordAsked({ candidateId: 'c1', jobId: JOB, ref: REF, questions: QUESTIONS.slice(1, 4), noteId: 'q2', at: redelivered.createdAt });
    const f = feed([redelivered, reply('r1', 3_600_000, '2N'), question]);

    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });

    assert.deepEqual(confirmedIds(), [['Two', false]],
      'item 2 on the note they read was Two — on the new note it is Three, which nobody answered');
  });

  test('a Sam note from a rotated API key is still Sam\'s, not a reply', async () => {
    asked();
    const oldKey = { id: 'old-key', firstName: 'Old_Key', lastName: '', email: 'customer-api-and-automation@ashbyhq.com' };
    const f = feed([reply('n-old', 3_600_000, `1Y 2N ${REF2}`, oldKey), reply('r0', 3_000_000, 'Sam N', oldKey), question]);
    const summary = await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.equal(summary.recorded, 0);
    assert.deepEqual(confirmedIds(), []);
  });

  test('a colleague\'s "Yes" to somebody else confirms nothing', async () => {
    asked();
    const lee = { id: 'u-lee', firstName: 'Lee', lastName: 'Park' };
    const f = feed([
      reply('r2', 3_700_000, 'Yes'),
      reply('r1', 3_600_000, '@Dana is she still open to hybrid?', lee),
      question,
    ]);
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.deepEqual(confirmedIds(), [], 'it used to confirm all three requirements under Dana\'s name');

    // A lone "Yes" could equally be a recruiter answering Sam without saying so, and silence
    // would lose that answer without anyone knowing. So Sam asks — once — and says what to type.
    assert.equal(f.created.length, 1);
    assert.match(f.created[0].content, /could not tell it was meant for Sam[\s\S]*Sam Yes/);
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.equal(f.created.length, 1, 'and never asks twice');
  });
});

describe('running unattended, continued', () => {
  test('two passes at once acknowledge a reply once', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, '1Y'), question]);
    const [a, b] = await Promise.all([
      collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes }),
      collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes }),
    ]);
    assert.equal(f.created.length, 1, 'cron and a manual run both used to acknowledge it');
    assert.ok(a.locked || b.locked, 'one of them waits its turn');
  });

  test('when the store cannot be written, nothing is posted, and the pass says so', async () => {
    const blocker = join(tmpdir(), `sam-blocker-${process.pid}`);
    writeFileSync(blocker, 'a file, so nothing can be created beneath it');
    process.env.SAM_CONVERSATIONS = join(blocker, 'conversations.jsonl');
    resetConversations();
    asked();
    const f = feed([reply('r1', 3_600_000, '1Y'), question]);

    for (let pass = 0; pass < 3; pass++) {
      const summary = await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
      assert.equal(summary.failed, 1, 'it used to print "1 answer recorded" every pass');
    }
    assert.equal(f.created.length, 0, 'and post another acknowledgement every pass, forever');
  });

  test('a Sam Confirmed write that failed is tried again on the next pass', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, '1Y'), question]);
    let down = true;
    const writes = [];
    const post = async (endpoint, body, opts) => {
      if (endpoint === ENDPOINTS.setCustomField) {
        writes.push(body.fieldValue);
        if (down) throw new Error('Ashby /customField.setValue failed (503): unavailable');
      }
      return f.post(endpoint, body, opts);
    };

    await collectReplies({ rows: [row()], write: true, post, listNotes: f.listNotes });
    down = false;
    await collectReplies({ rows: [row()], write: true, post, listNotes: f.listNotes });
    await collectReplies({ rows: [row()], write: true, post, listNotes: f.listNotes });

    assert.equal(writes.length, 2, 'once failing, once succeeding — and then left alone');
    assert.match(writes[1], /One \(Dana Reed/);
  });

  test('a candidate Ashby no longer has stops being polled', async () => {
    // listNotes answers a candidate that does not exist with success and an empty list.
    asked();
    let reads = 0;
    const listNotes = async () => { reads += 1; return []; };
    const outcomes = [];
    for (let pass = 0; pass < 3; pass++) {
      await collectReplies({ rows: [row()], write: true, post: feed().post, listNotes, onResult: (r) => outcomes.push(r.outcome) });
    }
    assert.deepEqual(outcomes, [REPLY.questionGone, REPLY.closed, REPLY.closed]);
    assert.equal(reads, 1, 'it used to read "waiting on a reply", and cost a call, every pass forever');
  });

  test('a merge carries the questions and answers to the surviving record', async () => {
    recordAsked({ candidateId: 'c-old', jobId: JOB, ref: REF, questions: QUESTIONS.slice(0, 3), noteId: 'q1', at: at(0) });
    repointConversations('c-old', 'c-new');

    assert.equal(conversationFor('c-new', JOB).history.length, 1);
    assert.equal(conversationFor('c-new', JOB).ref, REF, 'the reference printed on the record travels with it');
    const outcomes = [];
    await collectReplies({ rows: [row('c-old')], write: false, listNotes: async () => { throw new Error('not called'); },
      onResult: (r) => outcomes.push(r.outcome) });
    assert.deepEqual(outcomes, [REPLY.notAsked], 'the id that no longer exists is not read');
  });

  test('a torn last line does not take the next row with it', () => {
    writeFileSync(process.env.SAM_CONVERSATIONS, '{"kind":"answered","candidateId":"c1","jobId":"job-1","questionId":"q:1","confi');
    asked();
    resetConversations();
    assert.equal(conversationFor('c1', JOB).history.length, 1, 'after a restart, the row written after the tear is still there');
  });
});

describe('193 replies people actually write', () => {
  // Built by the stress run: canonical answers, hedges, prose with stray numbers, quoted hints,
  // signatures, contradictions. `expected` is what a careful human would record; null means
  // "this is not an answer". 41 of these were read as a Y or N nobody gave, before.
  const corpus = JSON.parse(readFileSync(new URL('./fixtures/reply-corpus.json', import.meta.url), 'utf8'));
  const itemOf = (r, n) => (r ? (r.answers.has(n) ? r.answers.get(n) : r.blanket) : null);
  const wanted = (e, n) => (e ? (String(n) in e.answers ? e.answers[String(n)] : e.blanket) : null);

  test('never records a Y or N that was not given', () => {
    const wrong = corpus.filter((c) => {
      const got = parseAnswer(c.text, c.itemCount);
      return Array.from({ length: c.itemCount }, (_, i) => i + 1)
        .some((n) => itemOf(got, n) !== null && itemOf(got, n) !== wanted(c.expected, n));
    });
    assert.deepEqual(wrong.map((c) => c.text), [], 'a wrong reading puts a claim under a named person');
  });

  test('every reply that is not an answer stays open', () => {
    const read = corpus.filter((c) => !c.expected && parseAnswer(c.text, c.itemCount));
    assert.deepEqual(read.map((c) => c.text), []);
  });
});

describe('found in review', () => {
  test('a pass that died after posting, before recording, never guesses which questions a reply answered', async () => {
    asked();
    // Pass 1 recorded One=Y from r1, posted acknowledgement A1 asking Two, Three, Four — and
    // died before writing down either the acknowledgement or what A1 asked.
    recordAnswer({ candidateId: 'c1', jobId: JOB, questionId: QUESTIONS[0].id, label: 'One', confirmed: true, by: DANA, at: at(3_600_000), noteId: 'r1' });
    const a1 = { id: 'A1', createdAt: at(3_700_000), author: SAM, content: `Sam · updated from Dana Reed · re r1 ... 1. Two 2. Three 3. Four ... ${REF}` };
    // Dana answers A1's item 1, which is Two.
    const f = feed([reply('r2', 7_200_000, '1N'), a1, reply('r1', 3_600_000, '1Y'), question]);

    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.deepEqual(confirmedIds(), [['One', true]],
      'her "1N" was recorded against One — the question BEFORE the note she was looking at');
    assert.equal(f.created.length, 0, 'and a second acknowledgement of r1 was posted');

    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.deepEqual(confirmedIds(), [['One', true], ['Two', false]], 'once A1 is on file, it is read against A1');
  });

  test('when every confirmation is taken back, Sam Confirmed is cleared rather than left saying "confirmed"', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, '1Y'), question]);
    const writes = [];
    const post = async (endpoint, body, opts) => {
      if (endpoint === ENDPOINTS.setCustomField) writes.push(body.fieldValue);
      return f.post(endpoint, body, opts);
    };
    await collectReplies({ rows: [row()], write: true, post, listNotes: f.listNotes });
    // A correction typed under the original note, which reached the feed after Sam's read.
    f.notes.push(reply('r2', 3_650_000, '1N'));
    await collectReplies({ rows: [row()], write: true, post, listNotes: f.listNotes });

    assert.equal(writes.length, 2);
    assert.match(writes[0], /One/);
    assert.equal(writes[1], null, 'cleared, so the field agrees with the answers');
  });

  test('a note that merely starts with "Sam" is not treated as an attempt to answer', async () => {
    asked();
    const f = feed([reply('r1', 3_600_000, "Sam Smith was great on the phone screen"), reply('r0', 3_500_000, "Sam's notes look right to me"), question]);
    await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.equal(f.created.length, 0, 'it used to post "reply not read" onto the hiring record');
  });

  test('a lock left by a previous life of this same pid does not stop collection forever', async () => {
    // Containers restart node as pid 1 every time, with the state on a volume.
    asked();
    writeFileSync(`${process.env.SAM_CONVERSATIONS}.lock`, String(process.pid));
    const f = feed([reply('r1', 3_600_000, '1Y'), question]);
    const summary = await collectReplies({ rows: [row()], write: true, post: f.post, listNotes: f.listNotes });
    assert.equal(summary.locked, undefined);
    assert.equal(summary.recorded, 1);
  });

  test('a merge keeps the surviving record\'s own questions and reference', () => {
    const REF_DEST = 'sam:0b0b0b';
    recordAsked({ candidateId: 'c-new', jobId: JOB, ref: REF_DEST, questions: QUESTIONS.slice(0, 3), noteId: 'qd', at: at(0) });
    recordAsked({ candidateId: 'c-old', jobId: JOB, ref: REF, questions: QUESTIONS.slice(0, 3), noteId: 'q1', at: at(0) });
    recordAnswer({ candidateId: 'c-old', jobId: JOB, questionId: QUESTIONS[1].id, label: 'Two', confirmed: true, by: DANA, at: at(1), noteId: 'r' });

    repointConversations('c-old', 'c-new');

    const dest = conversationFor('c-new', JOB);
    assert.equal(dest.ref, REF_DEST, 'replaced, every reply under its own note was skipped');
    assert.deepEqual(dest.history.map((h) => h.noteId), ['qd']);
    assert.equal(dest.answers.get(QUESTIONS[1].id)?.confirmed, true, 'the answers still move');
  });

  test('"1/2 Y" is not two confirmations, and a quoted reference is matched whatever its case', () => {
    assert.equal(parseAnswer('1/2 Y', 3), null);
    const notes = [reply('r1', 3_600_000, `SAM:ABC123 1Y`), question];
    asked();
    return collectReplies({ rows: [row()], write: false, listNotes: async () => notes })
      .then((summary) => assert.equal(summary.read, 1));
  });
});
