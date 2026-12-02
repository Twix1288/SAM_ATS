/**
 * The Y/N loop against real Ashby: ask, reply, record, ask the next, reply again.
 *
 * Every other reply test feeds `collectReplies` notes we shaped. This one posts real notes and
 * reads the real feed back, so it catches what only Ashby decides — the timestamps it stamps,
 * how it flattens our HTML, whether the reference survives, how it pages.
 *
 * One thing it cannot do is type as a person: every note it posts is authored by the API key,
 * which the reader correctly refuses to treat as a reply. So the feed is read for real and
 * only the reply note's author is relabelled, by id. That a person's note carries a different
 * author is not assumed: in the sandbox, notes from the key are authored by "Testing_Key",
 * a user of its own.
 *
 *   ASHBY_LIVE=1 ASHBY_LIVE_CANDIDATE_ID=<uuid> node --env-file=.env --test test/live-replies.test.js
 *
 * Writes five notes to that candidate each run and cannot delete them — Ashby has no note
 * delete. Point it at a sandbox candidate, never a real one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENDPOINTS } from '../shared/ashby-contract.js';
import { post, postAll } from '../sam-integration/endpoints/client.js';
import { createSnapshotNote, ASK_LIMIT } from '../sam-integration/endpoints/candidate.createNote.js';
import { collectReplies, REPLY } from '../sam-integration/delivery/collectReplies.js';
import { recordAsked, conversationFor } from '../sam-integration/delivery/conversation.js';
import { openQuestionsFor } from '../sam-integration/delivery/openQuestions.js';
import { refFor, contentOf } from '../sam-integration/delivery/followUp.js';
import { snapshotFromSamPayload } from '../sam-integration/ingest/samPayload.js';
import SAM_EXAMPLE from '../docs/sam-snapshot-payload-example.json' with { type: 'json' };

const CANDIDATE = process.env.ASHBY_LIVE_CANDIDATE_ID;
const live = Boolean((process.env.ASHBY_API_KEY ?? process.env.ASHBY_KEY) && CANDIDATE && process.env.ASHBY_LIVE);
const skip = live ? false
  : 'NOT VERIFIED against real Ashby — set ASHBY_LIVE=1, a key, and ASHBY_LIVE_CANDIDATE_ID (a sandbox candidate).';

const HUMAN = { id: 'live-test-human', firstName: 'Live', lastName: 'Reviewer' };

test('ask → reply → record → ask the next → reply again, on a real candidate', { skip, timeout: 120_000 }, async () => {
  process.env.SAM_CONVERSATIONS = join(tmpdir(), `sam-live-replies-${process.pid}.jsonl`);
  process.env.SAM_ALERT_LOG = join(tmpdir(), `sam-live-alerts-${process.pid}.jsonl`);

  // A job id of its own per run, so this run's reference is not shared with any earlier run's.
  const jobId = `live-replies-${new Date().toISOString()}`;
  const ref = refFor(CANDIDATE, jobId);
  const snapshot = {
    ...snapshotFromSamPayload(SAM_EXAMPLE, {
      candidate: { id: CANDIDATE, name: 'Live reply check', fileHandles: [], socialLinks: [] },
      // Unique per run: the same scorecard twice is now recognised as already posted, and this
      // run needs a scorecard of its own to ask on.
      job: { title: `Reply loop verification ${jobId.slice(-24)}` },
      applicationId: 'live',
    }),
    roleAnchors: ['One', 'Two', 'Three', 'Four', 'Five']
      .map((w, i) => ({ id: `a${i}`, label: `Live check ${w}`, state: 'NOT_MET', core: true, weight: 1 - i / 10 })),
    gapsToInvestigate: [],
  };
  const row = { candidateId: CANDIDATE, jobId, applicationId: process.env.ASHBY_LIVE_APPLICATION_ID ?? null, snapshot };

  // Replies are relabelled as a person; everything else is the real feed, every page.
  const replyIds = new Set();
  const listNotes = async (candidateId) => (await postAll(ENDPOINTS.listNotes, { candidateId }))
    .map((n) => (replyIds.has(n.id) ? { ...n, author: HUMAN } : n));
  const reply = async (text) => {
    const n = await post(ENDPOINTS.createNote, { candidateId: CANDIDATE, note: text, sendNotifications: false });
    replyIds.add(n.id);
    return n;
  };

  // 1. Ask, exactly as the pipeline does.
  const questions = openQuestionsFor(snapshot, jobId).slice(0, ASK_LIMIT);
  const note = await createSnapshotNote({
    candidateId: CANDIDATE, snapshot, dossierUrl: null, deliveryId: `live-${jobId}`, ref, questions,
  });
  assert.ok(note.noteId && note.createdAt, 'Ashby must hand back the note\'s id and time — replies are anchored on them');
  recordAsked({ candidateId: CANDIDATE, jobId, ref, questions, noteId: note.noteId, at: note.createdAt });

  // The same delivery again — a webhook replayed after a restart — must not post a second
  // scorecard, and must recognise the one on the record as showing exactly these questions.
  // This is the comparison against Ashby's own flattening of our HTML, which no fake can stand in for.
  const again = await createSnapshotNote({
    candidateId: CANDIDATE, snapshot, dossierUrl: null, deliveryId: `live-${jobId}-again`, ref, questions,
  });
  assert.equal(again.deduplicated, true, 'a replayed delivery posted a second scorecard');
  assert.equal(again.noteId, note.noteId);
  assert.equal(again.carriesQuestions, true, 'the note on the record must be recognised as asking these questions');

  // 2. Nothing yet.
  let results = [];
  const run = async () => {
    results = [];
    return collectReplies({ rows: [row], write: true, listNotes, onResult: (r) => results.push(r) });
  };
  assert.equal((await run()).waiting, 1);

  // 3. A person answers 1Y 2N.
  const first = await reply('1Y 2N');
  assert.equal((await run()).recorded, 1, `the reply must be read: ${JSON.stringify(results)}`);
  const answers = conversationFor(CANDIDATE, jobId).answers;
  assert.equal(answers.get(questions[0].id)?.confirmed, true);
  assert.equal(answers.get(questions[1].id)?.confirmed, false);
  assert.deepEqual(results[0].next.map((q) => q.label), ['Live check Three', 'Live check Four', 'Live check Five']);

  // The acknowledgement is on the real record, findable, and is the new anchor.
  const feed = await postAll(ENDPOINTS.listNotes, { candidateId: CANDIDATE });
  const ack = feed.find((n) => n.id === conversationFor(CANDIDATE, jobId).askedNoteId);
  assert.ok(ack, 'the acknowledgement note must exist in Ashby');
  assert.match(contentOf(ack), new RegExp(ref), 'carrying the reference, so it is never read as a reply');
  assert.match(contentOf(ack), new RegExp(`re ${first.id.slice(0, 8)}`));
  assert.match(contentOf(ack), /Live check Four/);

  // 4. Running again changes nothing and posts nothing.
  const before = feed.length;
  assert.equal((await run()).recorded, 0);
  assert.equal(results[0].outcome, REPLY.alreadyRecorded);
  assert.equal((await postAll(ENDPOINTS.listNotes, { candidateId: CANDIDATE })).length, before,
    'a scheduled re-run must not write to the record');

  // 5. They answer the acknowledgement's item 1 — which is question Three, not One.
  await reply('1N');
  assert.equal((await run()).recorded, 1);
  assert.equal(conversationFor(CANDIDATE, jobId).answers.get(openQuestionsFor(snapshot, jobId)[2].id)?.confirmed, false);
  assert.equal(conversationFor(CANDIDATE, jobId).answers.get(questions[0].id)?.confirmed, true, 'One is untouched');
  assert.equal(results[0].outcome, REPLY.recorded);
});
