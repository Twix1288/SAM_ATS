/**
 * What was asked about a candidate, and what a person answered.
 *
 * Append-only JSONL, replayed on load, same shape as the delivery ledger and for the same
 * reason: this is the only thing standing between a restart and asking somebody the same
 * question twice, or recording their answer twice.
 *
 * TWO ROW KINDS, folded together per (candidate, job):
 *
 *   {kind:'asked'}     a numbered set went onto the record, with stable ids per question
 *   {kind:'answered'}  a person resolved one of them — with WHO and WHEN, always
 *
 * WHY THE ASKED SET IS STORED AND NOT RECOMPUTED. A reply is positional: somebody types
 * `1Y 2N` into Ashby. The questions are derived from a grading, and gradings change — Sam
 * re-scores, a job description is edited, an anchor moves from NOT_MET to MET. Recomputing
 * the list at read time and applying `1Y` to whatever is now first would put a person's
 * answer on a requirement they never saw, under their name, on a hiring record. So the set
 * that was actually shown is written down, and a reply is resolved against that.
 *
 * ANSWERS ARE NEVER OVERWRITTEN, ONLY APPENDED. If somebody answers the same question twice
 * the later answer wins on replay, and both remain in the file — because "they said yes and
 * then corrected it to no" is a thing a hiring record should be able to reconstruct.
 */
import { readFileSync, statSync } from 'node:fs';
import { appendRow, withLock } from './files.js';

// Read at call time, not at import. A module-level constant bakes in whatever the
// environment was when the file was first imported, which makes this untestable without a
// separate process and silently writes test rows into the real store.
const FILE = () => process.env.SAM_CONVERSATIONS ?? '.sam/conversations.jsonl';

const keyOf = (candidateId, jobId) => `${candidateId}::${jobId}`;
const byCandidateJob = new Map();
let loadedSize = -1;

const blank = () => ({
  asked: [], history: [], answers: new Map(), acknowledged: [], labels: new Map(),
  fieldValue: null, closed: null, movedTo: null,
});

const sizeOf = () => { try { return statSync(FILE()).size; } catch { return 0; } };

/**
 * Re-read whenever the file has changed size since we last read it.
 *
 * Two processes write this file — the webhook server asks, a scheduled pass collects — and
 * each used to read it once at start-up. The server then never saw an answer the pass had
 * recorded, and the next re-score asked the same questions again.
 */
// ponytail: full re-fold on every change; fine while the file is kilobytes, tail-read past that
function ensureLoaded() {
  const size = sizeOf();
  if (size === loadedSize) return;
  loadedSize = size;
  byCandidateJob.clear();
  if (!size) return;
  try {
    for (const line of readFileSync(FILE(), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { fold(JSON.parse(line)); } catch { /* one bad line must not cost the file */ }
    }
  } catch { /* unreadable degrades to in-memory, which the caller notices as re-asking */ }
}

function fold(row) {
  if (!row?.candidateId || !row?.jobId) return;
  const key = keyOf(row.candidateId, row.jobId);
  const state = byCandidateJob.get(key) ?? blank();

  if (row.kind === 'asked') {
    // The latest asking is what the person is looking at now — but every earlier one is
    // kept, because a reply is resolved against the set printed on the note it follows, and
    // that is not always the latest: a re-delivery can post a new set while someone is still
    // answering the old one.
    state.asked = row.questions ?? [];
    state.history.push({ questions: state.asked, noteId: row.noteId ?? null, at: row.at ?? null });
    state.closed = null;
    state.ref = row.ref ?? state.ref;
    state.askedAt = row.at ?? state.askedAt;
    // The note the set was printed on. Replies are read from after THIS note, by id.
    state.askedNoteId = row.noteId ?? null;
    // Every label ever asked, so an answer to an earlier set still has a name once the
    // conversation has moved on to the next three.
    for (const q of state.asked) state.labels.set(q.id, q.label);
  } else if (row.kind === 'answered' && row.questionId) {
    state.answers.set(row.questionId, {
      questionId: row.questionId,
      confirmed: row.confirmed === true,
      label: row.label ?? state.labels.get(row.questionId) ?? null,
      by: row.by ?? null,
      at: row.at ?? null,
      noteId: row.noteId ?? null,
    });
  } else if (row.kind === 'acknowledged' && row.noteId) {
    // Which reply we have already written back about, so we never post the same
    // acknowledgement twice when the loop runs on a schedule.
    if (!state.acknowledged.includes(row.noteId)) state.acknowledged.push(row.noteId);
  } else if (row.kind === 'field') {
    // What `Sam Confirmed` was last successfully set to, so a failed write is retried.
    state.fieldValue = row.value ?? null;
  } else if (row.kind === 'closed') {
    state.closed = row.reason ?? 'closed';
  } else if (row.kind === 'moved') {
    state.movedTo = row.to ?? null;
  }

  byCandidateJob.set(key, state);
}

function append(row) {
  ensureLoaded();
  try {
    appendRow(FILE(), row);
  } catch {
    fold(row);
    // Callers that act on the record afterwards check this: an answer we could not write
    // down would otherwise be re-read, and re-acknowledged, on every pass.
    return { ...row, persisted: false };
  }
  // Read back rather than folded here, so a row another process appended in between is
  // folded too, and in file order.
  ensureLoaded();
  return row;
}

/**
 * @returns {{asked: object[], history: {questions, noteId, at}[], answers: Map<string, object>,
 *   acknowledged: string[], labels: Map<string, string>, fieldValue: string|null,
 *   closed: string|null, movedTo: string|null, ref?: string, askedAt?: string, askedNoteId?: string}}
 */
export function conversationFor(candidateId, jobId) {
  ensureLoaded();
  return byCandidateJob.get(keyOf(candidateId, jobId)) ?? blank();
}

/**
 * Records the numbered set that went onto the record.
 *
 * @param {object[]} questions in the order shown, each {id, label, source}
 */
export const recordAsked = ({ candidateId, jobId, ref, questions, noteId = null, at = new Date().toISOString() }) =>
  append({
    kind: 'asked',
    candidateId,
    jobId,
    ref,
    // Ashby's own id and timestamp for the note, never our clock: see readReplies.
    noteId,
    at,
    questions: questions.map((q, i) => ({ n: i + 1, id: q.id, label: q.label, source: q.source })),
  });

/** Records one resolved question. `by` is kept whole — attribution is the point. */
export const recordAnswer = ({ candidateId, jobId, questionId, label = null, confirmed, by, at, noteId }) =>
  append({ kind: 'answered', candidateId, jobId, questionId, label, confirmed, by, at, noteId });

/** Marks a reply as written back about, so a scheduled run does not acknowledge it again. */
export const recordAcknowledged = ({ candidateId, jobId, noteId }) =>
  append({ kind: 'acknowledged', candidateId, jobId, noteId });

/** The `Sam Confirmed` value that is now on the application. */
export const recordField = ({ candidateId, jobId, value }) =>
  append({ kind: 'field', candidateId, jobId, value });

/** Stops polling a conversation that can no longer be answered. A new asking reopens it. */
export const recordClosed = ({ candidateId, jobId, reason }) =>
  append({ kind: 'closed', candidateId, jobId, reason });

/**
 * Carries a candidate's conversations across an Ashby merge.
 *
 * Keyed by candidate, so after a merge the questions, answers and acknowledgements stayed on
 * the id that no longer exists, and replies on the surviving record were never read. The
 * reference and note ids are carried as they were: they are what is printed on the record.
 */
export function repointConversations(sourceCandidateId, destinationCandidateId) {
  ensureLoaded();
  const moved = [...byCandidateJob.entries()]
    .filter(([key, state]) => key.startsWith(`${sourceCandidateId}::`) && !state.movedTo)
    .map(([key, state]) => ({ jobId: key.slice(sourceCandidateId.length + 2), state }));

  for (const { jobId, state } of moved) {
    const to = { candidateId: destinationCandidateId, jobId };
    const theirs = conversationFor(destinationCandidateId, jobId);
    // The surviving record may have been asked about this job itself, under its own
    // reference. Its questions stand — replacing them re-pointed its reference at the merged-
    // away one, and every reply under its own note was then skipped. The answers still move:
    // they are keyed by the job's requirements, which are the same on both.
    if (!theirs.history.length) {
      for (const h of state.history) {
        append({ kind: 'asked', ...to, ref: state.ref, noteId: h.noteId, at: h.at, questions: h.questions });
      }
    }
    for (const a of state.answers.values()) {
      if (!theirs.answers.has(a.questionId)) append({ kind: 'answered', ...to, ...a });
    }
    for (const noteId of state.acknowledged) append({ kind: 'acknowledged', ...to, noteId });
    if (state.fieldValue) append({ kind: 'field', ...to, value: state.fieldValue });
    append({ kind: 'moved', candidateId: sourceCandidateId, jobId, to: destinationCandidateId });
  }
  return moved.map((m) => m.jobId);
}

/** One collection pass at a time, across processes. */
export const withConversationLock = (fn) => withLock(`${FILE()}.lock`, fn);

/** Has this particular reply already been answered on the record? */
export const wasAcknowledged = (candidateId, jobId, noteId) =>
  conversationFor(candidateId, jobId).acknowledged.includes(noteId);

/** Every question this candidate has a recorded answer to. */
export const answeredIds = (candidateId, jobId) =>
  new Set(conversationFor(candidateId, jobId).answers.keys());

/**
 * The questions still worth asking, in Sam's order of value.
 *
 * Answered ones drop out, which is what makes the conversation move: a second pass asks the
 * NEXT three rather than the same three, so a long tail of open items gets worked through
 * instead of the first three being asked forever.
 */
export function unansweredFrom(questions, candidateId, jobId) {
  const done = answeredIds(candidateId, jobId);
  return questions.filter((q) => !done.has(q.id));
}

/**
 * Resolves a positional reply against the set that was actually shown — the one printed on
 * the note it follows, which callers pass as `asked`; the latest set otherwise.
 */
export function resolvePositions(candidateId, jobId, answersByNumber, blanket, asked = conversationFor(candidateId, jobId).asked) {
  const out = [];
  for (const q of asked) {
    const given = answersByNumber?.has(q.n) ? answersByNumber.get(q.n) : blanket;
    if (given === null || given === undefined) continue;
    out.push({ questionId: q.id, label: q.label, confirmed: given, n: q.n });
  }
  return out;
}

/** Only for tests. */
export const resetConversations = () => { byCandidateJob.clear(); loadedSize = -1; };
export const conversationFile = () => FILE();
