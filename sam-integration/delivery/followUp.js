/**
 * The candidate's activity feed, used as a conversation.
 *
 * Sam always has open questions — the things a résumé cannot show. They were printed once,
 * in a note nobody could answer, and then nothing ever closed them. Meanwhile the recruiter
 * DOES find out, in the screen, and that answer went into their head and never back onto the
 * record.
 *
 * Ashby's feed is already a two-way channel and nobody was using it as one: `candidate.
 * createNote` writes into it and `candidate.listNotes` reads it back WITH THE AUTHOR of every
 * note. So Sam can ask, a person can answer in the product they already have open, and the
 * next pass can read the answer. No new surface, no portal, no app to install.
 *
 * THREE THINGS THIS HAS TO GET RIGHT, because the failure modes are all silent:
 *
 *   1. A REPLY MUST BE TIED TO A QUESTION. "The next note after ours" is wrong the moment two
 *      recruiters are talking to each other about the candidate — and they will be. Every
 *      question carries a short reference, and only a note quoting it is read as an answer.
 *
 *   2. OUR OWN NOTES ARE NOT REPLIES. The integration posts as an API user with a name and an
 *      id like anybody else. Without excluding ourselves, Sam answers its own question on the
 *      next pass and marks everything confirmed.
 *
 *   3. AMBIGUITY IS NOT A YES. A reply that does not clearly answer is left open and said so.
 *      Guessing in the "confirmed" direction publishes a claim nobody made, onto a hiring
 *      record, attributed to a person by name.
 */
import { createHash } from 'node:crypto';

/** Short, stable, and derived — so the same question always carries the same reference. */
export const refFor = (candidateId, jobId) =>
  `sam:${createHash('sha256').update(`${candidateId}:${jobId}`).digest('hex').slice(0, 6)}`;

/**
 * How far after a recorded `askedAt` the question note may sit, for rows written before the
 * note's own id and timestamp were recorded. Those rows stamped the LOCAL clock after Ashby
 * had already created the note, so the note is always a few milliseconds older than the row.
 */
const LEGACY_SKEW_MS = 60_000;

/** Every conversation's reference, as printed on Sam's notes and as a person might quote it. */
const ANY_REF = /sam:[0-9a-f]{6}/gi;

/**
 * The author Ashby gives every note written through an API key — verified live, and the same
 * whichever key wrote it, which is what still recognises our notes after a key is rotated.
 */
const API_AUTHOR_EMAIL = 'customer-api-and-automation@ashbyhq.com';

const timeOf = (n) => Date.parse(n?.createdAt ?? '');

export const contentOf = (n) => (typeof n?.content === 'string' ? n.content : n?.content?.value ?? '');

/**
 * Every note a person left in answer to this conversation, oldest first, each resolved
 * against the set of questions it was actually answering.
 *
 * A NOTE ANSWERS THE SAM QUESTION DIRECTLY ABOVE IT. Not "the latest set", and not every
 * conversation on the candidate: one person applying to two jobs has two scorecards, and a
 * plain `1Y 2N` under the second one used to be recorded against both. A note that quotes a
 * reference is addressed to that conversation, wherever it sits.
 *
 * ANCHORED ON SAM'S OWN NOTES, by id where one was recorded. It used to be a filter on
 * `createdAt >= askedAt`, with askedAt taken from our clock AFTER the post returned; Ashby
 * stamps the note first, so the question was always older than askedAt, the filter dropped
 * it, and every candidate read "waiting on a reply" forever. Seen live: note at
 * 02:18:03.877, askedAt 02:18:03.919.
 *
 * EVERY REPLY, not the first. A recruiter answers item 1 today and item 2 on Thursday, or
 * corrects themselves before Sam has written back — reading only the first parseable note left
 * the rest unread forever. (Once Sam has acknowledged, the numbers above a new note are the
 * NEXT questions, so a correction to an earlier one has to wait for the next grading.)
 *
 * @param {object[]} notes    candidate.listNotes results, any order
 * @param {object[]} history  every set asked in this conversation, oldest first: {questions, noteId, at}
 * @returns {{noteId, by, at, text, questions, parsed}[]}
 */
export function readReplies(notes, { ref, history = [], selfId = null }) {
  const ordered = (notes ?? [])
    .filter((n) => Number.isFinite(timeOf(n)))
    .sort((a, b) => timeOf(a) - timeOf(b));

  const anchorIds = new Set(history.map((h) => h.noteId).filter(Boolean));
  const self = selfId
    ?? ordered.find((n) => anchorIds.has(n.id))?.author?.id
    ?? ordered.find((n) => contentOf(n).includes(ref))?.author?.id
    ?? null;
  // Never our own note, and never one nobody can be named for: attribution is the point.
  const fromSam = (n) => !n.author?.id || n.author.id === self || n.author.email === API_AUTHOR_EMAIL;
  ref = String(ref).toLowerCase();
  const refsIn = (n) => (contentOf(n).match(ANY_REF) ?? []).map((r) => r.toLowerCase());
  const asking = ordered.filter((n) => fromSam(n) && refsIn(n).length);

  // The set printed on a given note of ours, by its id. Never guessed for a note we have an id
  // for nothing about: that is a note posted by a pass that died before writing down what it
  // asked, and falling back to "the set before it" recorded a recruiter's "1N" against the
  // previous question instead of the one printed right above it. Rows from before ids were
  // recorded are matched by time, which is all they have.
  const setOn = (note) => history.find((h) => h.noteId === note.id)
    ?? history.filter((h) => !h.noteId && !(Date.parse(h.at ?? '') > timeOf(note) + LEGACY_SKEW_MS)).at(-1);

  const out = [];
  for (const n of ordered) {
    if (fromSam(n)) continue;
    const quoted = refsIn(n);
    if (quoted.length && !quoted.includes(ref)) continue;

    const above = asking.filter((a) => timeOf(a) < timeOf(n));
    const anchor = quoted.length ? above.filter((a) => refsIn(a).includes(ref)).at(-1) : above.at(-1);
    if (!anchor || !refsIn(anchor).includes(ref)) continue;

    const questions = setOn(anchor)?.questions;
    if (!questions?.length) continue;
    const text = contentOf(n).replace(ANY_REF, ' ');
    out.push({
      noteId: n.id, by: n.author, at: n.createdAt, text, questions,
      parsed: parseAnswer(text, questions.length),
    });
  }
  return out;
}

const ENTITIES = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

const YES = new Set(['y', 'yes', 'yep', 'yeah', 'yup', '✅', '✔', '✔️', '👍']);
const NO = new Set(['n', 'no', 'nope', 'nah', '❌', '✖', '✖️', '👎']);
const WORD = '(yes|yeah|yep|yup|y|nope|nah|no|n|✅|✔️?|👍|❌|✖️?|👎)';
const BLANKET_YES = /^(?:y|yes|yep|yeah|confirmed|all good|all yes|yes (?:to|for) all|y to all|all confirmed)$/;
const BLANKET_NO = /^(?:n|no|nope|all no|no (?:to|for) all|n to all)$/;

// One answered item, or several sharing an answer: `1Y`, `2: no`, `1 & 2 yes`, `1-3 Y`, `3) ✅`,
// and the ways people number things: `#1 Y`, `(1) Y`, `Q1: yes`, `item 1 - no`, `1/Y`, `1 – Y`.
const ITEM = new RegExp(
  String.raw`(?:#|\(|q|item\s*)?(\d{1,2}(?:\s*(?:,|&|and|-|–|to)\s*\d{1,2})*)\)?\s*[.:)=/\-–—]?\s*${WORD}(?![a-z])`, 'uy');
const BETWEEN = /(?:[\s,;.!&/|]|and(?![a-z]))*/y;

/** A form answer is a line or two. Past this it is a pasted document, and the regexes below are not linear in it. */
const MAX_ANSWER_CHARS = 500;

/** "Sam," "@Sam:" "sam -" — an answer that names who it is for. */
const TO_SAM = /^@?sam\b\s*[:,.\-–—]?\s*/;
/** What may follow "Sam" for a note to be an attempt at an answer, not "Sam Smith was great". */
const ANSWER_START = new RegExp(String.raw`^(?:\d|${WORD}(?![a-z])|all\b|confirmed\b)`, 'u');

/**
 * Reads Y/N out of something a human typed.
 *
 * THE WHOLE NOTE MUST BE AN ANSWER. Any other word makes it a sentence, and a sentence is a
 * conversation, not a form: "2: no idea" is not a no, "yes, I'll ask them in the screen" is not
 * a yes, "he had 1 no-show" is not an answer to item 1. An earlier version matched
 * `\d\s*(y|n)` ANYWHERE in the text and read all three of those as answers.
 *
 * NUMBERED ANSWERS STAND ON THEIR OWN — `1Y 2N`, `1 and 2 yes, 3 no`, `1-3 Y`. Nobody says
 * that to a colleague. AN UNNUMBERED ONE MUST BE ADDRESSED TO SAM — `Sam Y`, `@Sam all yes`,
 * `Sam Y N Y` — because a bare "Yes" in a feed is usually somebody answering somebody else,
 * and it used to confirm every open question under their name.
 *
 * Also refused, because each means the person is looking at something other than what we
 * asked: an item number we never showed, the same item answered both ways, and a note opening
 * with someone else's @mention.
 *
 * @returns {{answers: Map<number, boolean>, blanket: boolean|null}|null}
 */
export function parseAnswer(text, itemCount) {
  const raw = String(text ?? '');
  if (raw.length > MAX_ANSWER_CHARS) return null;
  let body = raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;/g, (e) => ENTITIES[e])
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!]+$/, '');
  const toSam = TO_SAM.test(body);
  if (toSam) body = body.replace(TO_SAM, '');
  else if (body.startsWith('@')) return null;
  if (!body) return null;

  if (toSam && BLANKET_YES.test(body)) return { answers: new Map(), blanket: true };
  if (toSam && BLANKET_NO.test(body)) return { answers: new Map(), blanket: false };

  // One answer per item, in order: `Y Y N`, `yes, no, yes`, `YYN`. Only when there are exactly
  // as many answers as items — two answers to three questions could mean any two of them.
  const words = /^[yn]+$/.test(body) ? [...body] : body.split(/[\s,;/]+/);
  if (toSam && itemCount > 1 && words.length === itemCount && words.every((w) => YES.has(w) || NO.has(w))) {
    return { answers: new Map(words.map((w, i) => [i + 1, YES.has(w)])), blanket: null };
  }

  const answers = new Map();
  for (let at = 0; ;) {
    BETWEEN.lastIndex = at;
    BETWEEN.exec(body);
    at = BETWEEN.lastIndex;
    if (at >= body.length) break;

    ITEM.lastIndex = at;
    const m = ITEM.exec(body);
    if (!m) return null;
    at = ITEM.lastIndex;

    const yes = YES.has(m[2]);
    for (const n of itemsIn(m[1])) {
      if (n < 1 || n > itemCount) return null;
      if (answers.has(n) && answers.get(n) !== yes) return null;
      answers.set(n, yes);
    }
  }
  return answers.size ? { answers, blanket: null } : null;
}

/** `1, 2 and 3` → 1,2,3 · `1-3` → 1,2,3. A backwards or oversized range is nothing. */
const itemsIn = (group) => group.split(/\s*(?:,|&|and)\s*/).flatMap((part) => {
  const [from, to = from] = part.split(/\s*(?:-|–|to)\s*/).map(Number);
  return to >= from && to - from < 10 ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : [0];
});

/**
 * Whether a note that did not parse was nonetheless somebody trying to answer Sam.
 *
 * Those get told, on the record, that nothing was recorded — a reply that silently vanishes
 * is the one failure the person who wrote it can never notice. That is a note opening with a
 * numbered answer, one naming Sam, or one that is NOTHING BUT an answer ("Y", "all good")
 * without saying who it is for. A colleague's "yes, I'll ask them" is two people talking,
 * and Sam stays out of it.
 */
export const looksLikeAnAnswer = (text, itemCount = 1) => {
  const t = String(text ?? '').slice(0, MAX_ANSWER_CHARS).replace(/<[^>]+>/g, ' ').trim().toLowerCase();
  return (TO_SAM.test(t) && ANSWER_START.test(t.replace(TO_SAM, ''))) || isUnaddressedAnswer(t, itemCount)
    || new RegExp(String.raw`^\d{1,2}\s*[.:)=-]?\s*${WORD}(?![a-z])`, 'u').test(t);
};

/** A complete answer that just does not say it is for Sam: "Y", "all good", "Y Y N". */
export const isUnaddressedAnswer = (text, itemCount) => !TO_SAM.test(String(text ?? '').trim().toLowerCase())
  && !String(text ?? '').trim().startsWith('@')
  && parseAnswer(text, itemCount) === null
  && parseAnswer(`sam ${String(text ?? '').trim()}`, itemCount) !== null;
