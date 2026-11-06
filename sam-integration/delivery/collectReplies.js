/**
 * Reads the answers people left in Ashby, and records them.
 *
 * Lives here rather than in the script because it has to run from TWO places, and the second
 * one is the one that matters: a scheduled pass that grades new applicants must also collect
 * replies, or the loop only closes when somebody remembers to run a command by hand.
 *
 * WHERE THIS HAS TO RUN IN A PASS. Before the gate, and before any early exit. A pipeline in
 * steady state has nobody new to score — every applicant is already delivered and the run
 * stops at "nobody new". That is exactly the state a real client sits in most days, and it
 * is precisely when replies are arriving. Collecting after the gate means the answers are
 * read on the days they are least likely to exist.
 *
 * SAFE TO RUN REPEATEDLY, which is what makes it schedulable:
 *   · a reply already written back about is skipped, by note id
 *   · answers are keyed by question id, so re-reading one changes nothing
 *   · a reply that does not parse is never guessed at — the person is told, once
 *   · one candidate failing is reported and skipped, never the end of the pass
 *   · two passes at once cannot both acknowledge the same reply: one waits its turn
 */
import { ENDPOINTS } from '../../shared/ashby-contract.js';
import { post as defaultPost, postAll } from '../endpoints/client.js';
import { ASK_LIMIT } from '../endpoints/candidate.createNote.js';
import { readReplies, looksLikeAnAnswer, isUnaddressedAnswer, refFor, contentOf } from './followUp.js';
import { openQuestionsFor } from './openQuestions.js';
import {
  conversationFor, recordAnswer, recordAcknowledged, recordAsked, recordClosed, recordField,
  wasAcknowledged, resolvePositions, unansweredFrom, withConversationLock,
} from './conversation.js';
import { composeAcknowledgement, confirmedFieldValue, writeConfirmedField } from './acknowledge.js';
import { raiseAlert, ALERT, SEVERITY } from './alerts.js';

/** What happened to one candidate on one pass. */
export const REPLY = {
  notAsked: 'not-asked',
  waiting: 'waiting',
  alreadyRecorded: 'already-recorded',
  unparseable: 'unparseable',
  recorded: 'recorded',
  read: 'read',
  failed: 'failed',
  /** The question is no longer on the record, so nothing can be read against it. */
  questionGone: 'question-gone',
  /** Everything answered and quiet for a while: not polled, which keeps a pass's cost bounded. */
  closed: 'closed',
};

/** How long a fully answered conversation is still polled, for corrections. */
const QUIET_AFTER_MS = 14 * 24 * 3_600_000;

/** Every page. The question can sit past the first one on a busy candidate. */
const allNotes = (candidateId) => postAll(ENDPOINTS.listNotes, { candidateId });

/**
 * @param {object[]} rows      ledger entries, each {candidateId, jobId, applicationId, snapshot}
 * @param {boolean}  write     false reads and reports without touching the record
 * @param {function} onResult  called per candidate so a caller can print its own way
 */
export async function collectReplies(opts) {
  // Reading alone is safe to overlap; writing is what must happen once.
  if (!opts.write) return collectAll(opts);
  const run = await withConversationLock(() => collectAll(opts));
  return run.locked ? { ...emptySummary(), locked: true } : run.value;
}

const emptySummary = () => ({ recorded: 0, waiting: 0, unparseable: 0, read: 0, failed: 0 });

async function collectAll({
  rows, write = false, post = defaultPost, listNotes = allNotes, onResult = () => {},
}) {
  const summary = emptySummary();

  for (const row of rows) {
    const { candidateId, jobId } = row;
    const name = row.snapshot?.candidate?.name ?? String(candidateId).slice(0, 8);
    let result;
    try {
      result = await collectOne({ row, name, write, post, listNotes });
    } catch (err) {
      // One candidate's listNotes timing out used to end the pass for everybody after them.
      raiseAlert({
        code: ALERT.replyNotCollected,
        severity: SEVERITY.warning,
        message: `Could not read replies for ${name}; the next pass will try again.`,
        context: { candidateId, jobId, error: err.message },
      });
      result = { outcome: REPLY.failed, error: err.message };
    }
    if (result.outcome in summary) summary[result.outcome] += 1;
    onResult({ name, candidateId, jobId, ...result });
  }

  return summary;
}

async function collectOne({ row, name, write, post, listNotes }) {
  const { candidateId, jobId, applicationId } = row;
  const convo = conversationFor(candidateId, jobId);
  if (!convo.history.length || convo.movedTo) return { outcome: REPLY.notAsked };
  if (convo.closed) return { outcome: REPLY.closed };

  const open = unansweredFrom(openQuestionsFor(row.snapshot, jobId), candidateId, jobId);
  const lastHeard = Math.max(Date.parse(convo.askedAt ?? '') || 0,
    ...[...convo.answers.values()].map((a) => Date.parse(a.at ?? '') || 0));
  if (!open.length && Date.now() - lastHeard > QUIET_AFTER_MS) return { outcome: REPLY.closed };

  const ref = convo.ref ?? refFor(candidateId, jobId);
  const notes = await listNotes(candidateId);

  // Nothing of ours carrying the reference is on the record any more — the note was deleted,
  // or the candidate was. Ashby answers listNotes for a candidate that does not exist with an
  // empty success, so without this it read "waiting on a reply" on every pass, forever.
  if (!notes.some((n) => contentOf(n).includes(ref))) {
    if (write) recordClosed({ candidateId, jobId, reason: 'question no longer on the record' });
    return { outcome: REPLY.questionGone };
  }

  const replies = readReplies(notes, { ref, history: convo.history });
  const fresh = replies.filter((r) => !wasAcknowledged(candidateId, jobId, r.noteId));
  const readable = fresh.filter((r) => r.parsed);
  const unread = fresh.filter((r) => !r.parsed && looksLikeAnAnswer(r.text, r.questions.length))
    .map((r) => ({ ...r, unaddressed: isUnaddressedAnswer(r.text, r.questions.length) }));
  const asked = convo.asked.length;

  if (!readable.length && !unread.length) {
    const field = write ? await syncField({ applicationId, candidateId, jobId, post }) : null;
    return { outcome: fresh.length < replies.length ? REPLY.alreadyRecorded : REPLY.waiting, field };
  }

  // Oldest first, so a later reply wins: "1Y" on Tuesday corrected to "1N" on Thursday is a no.
  // Each against the set printed on the note it answered.
  const latest = new Map();
  for (const r of readable) {
    for (const a of resolvePositions(candidateId, jobId, r.parsed.answers, r.parsed.blanket, r.questions)) {
      latest.set(a.questionId, { ...a, by: r.by, at: r.at, noteId: r.noteId });
    }
  }
  const answered = [...latest.values()];
  const outcome = answered.length ? REPLY.recorded : REPLY.unparseable;

  if (!write) return { outcome: answered.length ? REPLY.read : REPLY.unparseable, answered, unread, asked };

  const unsaved = answered
    .map((a) => recordAnswer({
      candidateId, jobId, questionId: a.questionId, label: a.label, confirmed: a.confirmed,
      by: a.by, at: a.at, noteId: a.noteId,
    }))
    .some((r) => r.persisted === false);
  // An answer we could not write down would be read again next pass and acknowledged again —
  // every pass, forever, each one reporting success.
  if (unsaved) throw new Error(`could not write ${process.env.SAM_CONVERSATIONS ?? '.sam/conversations.jsonl'}; nothing was posted`);

  const next = unansweredFrom(openQuestionsFor(row.snapshot, jobId), candidateId, jobId).slice(0, ASK_LIMIT);
  const handled = [...readable, ...unread].map((r) => r.noteId);
  const receipt = `re ${handled.map((id) => String(id).slice(0, 8)).join(' ')}`;
  const html = composeAcknowledgement({ candidateName: name, answered, unread, next, ref, receipt });

  // A pass that died after posting and before recording would otherwise post this twice. The
  // feed is already in hand, so the first check costs nothing; `verify` covers a lost response.
  const ours = (list) => (list ?? []).find((n) => contentOf(n).includes(ref) && contentOf(n).includes(receipt));
  const note = ours(notes) ?? await post(ENDPOINTS.createNote, {
    candidateId, note: { type: 'text/html', value: html }, sendNotifications: false,
  }, { verify: async () => ours(await listNotes(candidateId)) ?? null });

  // Only after the note is on the record. Marking first would lose the reply for good if the
  // post failed — the next pass would skip it.
  const ackUnsaved = handled.map((noteId) => recordAcknowledged({ candidateId, jobId, noteId }))
    .some((r) => r.persisted === false);

  // This note is now the one the next reply answers. Ashby's id and time for it, not ours.
  const askUnsaved = next.length > 0 && recordAsked({
    candidateId, jobId, ref, questions: next, noteId: note?.id ?? null, at: note?.createdAt ?? undefined,
  }).persisted === false;

  // The note is out and will not be posted twice — the receipt finds it next pass — but a store
  // that cannot be written is somebody's problem now, not a quiet degradation.
  if (ackUnsaved || askUnsaved) throw new Error(`could not write ${process.env.SAM_CONVERSATIONS ?? '.sam/conversations.jsonl'} after posting`);

  const field = await syncField({ applicationId, candidateId, jobId, post });
  return { outcome, answered, unread, next, field, asked };
}

/**
 * Brings `Sam Confirmed` up to date, and remembers that it is.
 *
 * Every pass, not only the one that recorded an answer: a write that failed used to be lost,
 * because the next pass saw the reply already acknowledged and never tried the field again.
 * And down to empty as well as up: when every confirmation has been taken back, the field
 * used to keep saying "confirmed" beside a record whose answers all read "no".
 */
async function syncField({ applicationId, candidateId, jobId, post }) {
  const value = confirmedFieldValue(candidateId, jobId);
  const onRecord = conversationFor(candidateId, jobId).fieldValue;
  if (!applicationId || (value ?? null) === (onRecord ?? null)) return null;
  const field = await writeConfirmedField({ applicationId, candidateId, jobId, post, value });
  if (field.ok) recordField({ candidateId, jobId, value: field.value });
  return field;
}

/**
 * The ledger rows worth asking about — the ones carrying a snapshot, latest per candidate and
 * job. The ledger appends a row per delivery, so a re-scored candidate used to be read twice.
 */
export const replyCandidatesFrom = (ledgerText) => [...new Map(ledgerText.trim().split('\n')
  .filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter((r) => r?.snapshot && r?.candidateId && r?.jobId)
  .map((r) => [`${r.candidateId}::${r.jobId}`, r])).values()];
