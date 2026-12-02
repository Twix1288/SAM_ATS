/**
 * What goes back onto the record once somebody answers.
 *
 * Two surfaces, for two different readers:
 *
 *   THE NOTE — the conversation, in the feed, where the question was asked. Says who
 *     answered, what they said, and what is still open.
 *   THE `Sam Confirmed` FIELD — the summary, beside the score, for the next person who
 *     opens this record and will not scroll the feed.
 *
 * THE HONEST PART, and the reason this file has a paragraph about it: a confirmed
 * requirement DOES NOT MOVE SAM'S SCORE. Sam grades from the documents it was given; a
 * recruiter's answer is not in those documents. Saying "confirmed" beside a Role Fit that
 * still counts the requirement as unmet is a record that disagrees with itself, which is
 * exactly the failure the Snapshot fingerprinting was added to stop. So the note says it
 * plainly rather than leaving the reader to notice.
 *
 * Re-deriving the score here instead would be worse. Grading belongs to Sam — one source of
 * truth — and a second number computed on this side, from a yes/no, would be a number
 * nobody could reproduce or defend.
 */
import { ENDPOINTS, SAM_CUSTOM_FIELDS, CUSTOM_FIELD_OBJECT } from '../../shared/ashby-contract.js';
import { post as defaultPost } from '../endpoints/client.js';
import { conversationFor } from './conversation.js';
import { askOf } from './openQuestions.js';
import { REPLY_HINT } from '../endpoints/candidate.createNote.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const clamp = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

const nameOf = (by) => [by?.firstName, by?.lastName].filter(Boolean).join(' ').trim() || 'A reviewer';

const shortDate = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB',
    { day: 'numeric', month: 'short', year: 'numeric' });
};

/**
 * The note: what was recorded, what could not be read, and what is being asked next.
 *
 * It ASKS AGAIN. It used to end on "still open" with nothing to answer against, so after one
 * reply the conversation stopped until the candidate happened to be re-scored. The next open
 * questions are now numbered here, under the reference, and this note becomes the one the
 * following reply is read against.
 *
 * @param {object[]} answered  [{label, confirmed, by}] — this pass, one per question
 * @param {object[]} unread    replies that tried to answer and could not be read [{by, at}]
 * @param {object[]} next      the questions asked from here on, in the order they are numbered
 * @param {string}   ref       on every note Sam writes, which is what keeps them out of replies
 * @param {string}   receipt   which replies this answers, so a re-run can tell it already posted
 */
export function composeAcknowledgement({ candidateName, answered = [], unread = [], next = [], ref, receipt }) {
  if (!answered.length && !unread.length) return null;

  const people = [...new Set(answered.map((a) => nameOf(a.by)))];
  const confirmed = answered.filter((a) => a.confirmed).length;

  const lines = answered
    .map((a) => `<li>${a.confirmed ? '✅' : '❌'} <b>${esc(clamp(a.label, 90))}</b>`
      + ` — ${a.confirmed ? 'confirmed' : 'still not evidenced'}`
      + `${people.length > 1 ? ` · ${esc(nameOf(a.by))}` : ''}</li>`)
    .join('');

  const notRead = unread
    .map((u) => `<p>Nothing recorded from ${esc(nameOf(u.by))}&#39;s note`
      + `${u.at ? ` of ${esc(shortDate(u.at))}` : ''}`
      // "Y" on its own could be for anyone in the feed. Say so, and say exactly what to type.
      + (u.unaddressed
        ? ` — Sam could not tell it was meant for Sam. If it was, add a note saying `
          + `<b>Sam ${esc(String(u.text ?? '').trim().slice(0, 40))}</b>.</p>`
        : ' — it did not read as an answer. Add a note with only the numbers and Y or N, like '
          + '<b>1Y 2N</b>, or <b>Sam Y</b> if they all check out.</p>'))
    .join('');

  const asking = next
    .map((q) => `<li>${esc(askOf(q))}${q.reason ? ` — ${esc(clamp(q.reason, 110))}` : ''}</li>`)
    .join('');

  return [
    `<p><b>Sam · ${people.length ? `updated from ${esc(people.join(' and '))}` : 'reply not read'}</b>`
      + `<br><i>${esc(shortDate(new Date().toISOString()))}${receipt ? ` · ${esc(receipt)}` : ''}</i></p>`,

    lines ? `<ul>${lines}</ul><p>${confirmed} of ${answered.length} confirmed, recorded against `
      + `${esc(candidateName)}&#39;s grading.</p>` : '',

    notRead,

    asking ? `<p><b>? STILL OPEN</b></p><ol>${asking}</ol>`
      + `<p><i>${REPLY_HINT}</i></p>`
      : answered.length ? '<p>Nothing else is open.</p>' : '',

    // The disagreement, named before the reader finds it.
    confirmed ? '<p><i>Sam&#39;s score is unchanged — it grades from the documents it was given, '
      + 'and this was not in them. What you confirmed is on the record and goes to Sam with the '
      + 'next grading.</i></p>' : '',

    ref ? `<p><code>${esc(ref)}</code></p>` : '',
  ].filter(Boolean).join('');
}

/**
 * The `Sam Confirmed` field: the confirmations alone, with who and when.
 *
 * Only the ✅ lines. A ❌ means Sam's reading already stands, and repeating it beside the
 * score would pad the one field a reviewer reads at a glance with information that changes
 * nothing.
 *
 * Built from the WHOLE conversation rather than from this one reply, so the field accumulates
 * across answers instead of being overwritten by the most recent three.
 */
export function confirmedFieldValue(candidateId, jobId, { limit = 480 } = {}) {
  const { answers, labels } = conversationFor(candidateId, jobId);

  const parts = [...answers.values()]
    .filter((a) => a.confirmed)
    .map((a) => {
      const label = a.label ?? labels.get(a.questionId) ?? a.questionId;
      const who = nameOf(a.by);
      const when = shortDate(a.at);
      return `${label} (${who}${when ? `, ${when}` : ''})`;
    });

  if (!parts.length) return null;

  // One field, read at a glance. Past the limit it says how many more rather than truncating
  // mid-name, because a half-written person's name reads as a bug.
  let out = '';
  let dropped = 0;
  for (const p of parts) {
    const next = out ? `${out} · ${p}` : p;
    if (next.length > limit) { dropped += 1; continue; }
    out = next;
  }
  return dropped ? `${out} · +${dropped} more` : out;
}

/** Writes the field. Never throws — the note is the record; this is the convenience copy. */
export async function writeConfirmedField({
  applicationId, candidateId, jobId, post = defaultPost, value = confirmedFieldValue(candidateId, jobId),
}) {
  // A null value clears it — the mechanism test/live-ashby.test.js verifies against real Ashby.
  try {
    const fields = (await post(ENDPOINTS.listCustomFields, {})) ?? [];
    const field = fields.find((f) => f.title === SAM_CUSTOM_FIELDS.confirmed.name && !f.isArchived);
    if (!field) return { ok: false, skipped: true, detail: 'the Sam Confirmed field does not exist yet' };

    await post(ENDPOINTS.setCustomField, {
      objectId: applicationId,
      objectType: CUSTOM_FIELD_OBJECT.application,
      fieldId: field.id,
      fieldValue: value,
    });
    return { ok: true, value };
  } catch (err) {
    return { ok: false, skipped: false, detail: err.message };
  }
}
