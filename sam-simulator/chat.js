/**
 * The team's side of the talent pool, by chat: "who's in the pool?", "Rishit moved to New York",
 * "take Morgan out". Fixed phrasings, no model — every command below is a regex, so what it can
 * do is exactly this file.
 *
 * The chat is on Sam's side: every change is written to the same store the API's PUT and DELETE
 * write to, through the same validation, and shows in the feed.
 *
 * WITH AN ASHBY CONNECTION (`ashby`), edits and notes go to the candidate's Ashby record FIRST,
 * and Sam keeps what Ashby stored. If Ashby refuses, nothing changes anywhere — the pool never
 * says something the record does not. Taking someone out of the pool touches only the pool:
 * Ashby has no talent pool to change. Without one, changes stay in Sam's pool, and an edited
 * field is replaced if the candidate applies again; a note always survives.
 *
 * CONSENT IS NOT THE TEAM'S TO GIVE. The chat cannot add anyone, cannot bring back someone who
 * took themselves out by answering No, and cannot touch `consent`. It can only restore someone
 * it removed itself — a mis-typed "remove" is undoable; a candidate's No is not.
 */

const FIELDS = {
  location: 'location', city: 'location',
  email: 'email', 'e-mail': 'email',
  phone: 'phone', 'phone number': 'phone', number: 'phone',
  name: 'name',
};
const FIELD = '(location|city|e-mail|email|phone number|phone|number|name)';
const MAX = 200;

const VALID = {
  email: (v) => /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/.test(v),
  phone: (v) => /^[+()\d\s.-]{6,25}$/.test(v),
  location: (v) => v.length <= 120,
  name: (v) => v.length <= 120,
};

const HELP = [
  'I can read and update the talent pool. Try:',
  '• who\'s in the pool?',
  '• tell me about Rishit',
  '• Rishit moved to New York',
  '• set Rishit\'s email to rishit@example.com   (also phone, name, location)',
  '• note for Rishit: strong in enterprise sales',
  '• take Morgan out   ·   bring Morgan back',
  'Edits and notes go to the candidate\'s Ashby record and to Sam\'s talent pool.',
  'I can\'t add anyone: only candidates who said yes on their application are in the pool.',
].join('\n');

// Order matters: the specific phrasings go before "tell me about". Matched case-insensitively on
// the text as typed, so values keep their case.
const COMMANDS = [
  [/^(?:help|\?|what can you do|commands)$/i, () => ({ intent: 'help' })],
  [/^(?:who(?:'s| is) in (?:the )?pool|who(?:'s| is) there|list(?: everyone| everybody| the pool)?|pool|everyone|show (?:everyone|everybody|the pool|all)|how many.*)$/i, () => ({ intent: 'list' })],
  [/^(?:add\s+(?:a\s+)?)?note\s+(?:for|on|to|about)?\s*(.+?)\s*(?::|\s[–-]\s)\s*(.+)$/i, (m) => ({ intent: 'note', who: m[1], text: m[2] })],
  [new RegExp(`^(?:set|update|change)\\s+(.+?)(?:'s)?\\s+${FIELD}\\s+(?:to|=|as|is)?\\s*(.+)$`, 'i'), (m) => ({ intent: 'set', who: m[1], field: FIELDS[m[2].toLowerCase()], value: m[3] })],
  [new RegExp(`^(.+?)'s\\s+(?:new\\s+)?${FIELD}\\s+is\\s+(.+)$`, 'i'), (m) => ({ intent: 'set', who: m[1], field: FIELDS[m[2].toLowerCase()], value: m[3] })],
  [/^(.+?)\s+(?:has\s+)?(?:moved|relocated|is moving|lives)\s+(?:to|in)\s+(.+)$/i, (m) => ({ intent: 'set', who: m[1], field: 'location', value: m[2] })],
  [/^(?:please\s+)?(?:add|put|bring)\s+(.+?)\s+back(?:\s+in(?:to)?(?:\s+the\s+pool)?)?$/i, (m) => ({ intent: 'restore', who: m[1] })],
  [/^(?:please\s+)?(?:restore|re-?add|undo remov(?:e|ing))\s+(.+)$/i, (m) => ({ intent: 'restore', who: m[1] })],
  [/^(?:please\s+)?(?:take|remove|delete|drop)\s+(.+?)(?:\s+out)?(?:\s+(?:of|from)\s+the\s+pool)?$/i, (m) => ({ intent: 'remove', who: m[1] })],
  // After the commands that name someone, so "take Gap Jones out" is a removal.
  [/\b(?:good at|bad at|strengths?|weakness(?:es)?|gaps?|grade[ds]?|grading|score[ds]?|rating|rank(?:ed|ing)?)\b/i, () => ({ intent: 'grade' })],
  [/^(?:show(?: me)?|tell me about|who is|who's|what about|details (?:for|on)|info (?:for|on)|what did)\s+(.+?)(?:\s+(?:answer|say|put))?$/i, (m) => ({ intent: 'show', who: m[1] })],
];

/** @returns {{intent: string, who?: string, field?: string, value?: string, text?: string}} */
export function parse(message) {
  const text = String(message ?? '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '');
  for (const [re, build] of COMMANDS) {
    const m = text.match(re);
    if (m) return build(m);
  }
  return { intent: 'unknown', who: text };
}

const when = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : `${d.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
};
const bare = (u) => String(u).trim().toLowerCase().replace(/\/+$/, '');
const norm = (s) => String(s ?? '').toLowerCase().replace(/'s\b/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Everyone whose name starts with, or has a word starting with, what was typed. */
export function findPeople(people, query) {
  const q = norm(query);
  if (!q) return [];
  const exact = people.filter((p) => norm(p.person_name) === q);
  if (exact.length) return exact;
  return people.filter((p) => ` ${norm(p.person_name)} `.includes(` ${q}`));
}

/**
 * @param {object} io
 * @param {() => object[]} io.people           profiles in the pool now
 * @param {(profile: object, detail: string) => void} io.upsert   store, as a PUT would
 * @param {(key: string, detail: string) => void} io.remove       remove, as a DELETE would
 * @param {(key: string, text: string) => void} io.addNote         a note of Sam's own
 * @param {{update: (candidateId: string, field: string, value: string) => Promise<string>,
 *          note: (candidateId: string, text: string) => Promise<unknown>}} [io.ashby]
 */
export function createAgent({ people, upsert, remove, addNote, ashby = null }) {
  const where = ashby ? "on their Ashby record and in Sam's talent pool" : "in Sam's talent pool";
  // Ashby first: if it refuses, nothing changes in the pool either.
  const toAshby = async (fn) => {
    if (!ashby) return { ok: true };
    try { return { ok: true, value: await fn() }; } catch (err) { return { ok: false, reason: err.message }; }
  };
  const refused = (reason) => `Ashby refused that, so nothing was changed.\n${reason}`;
  // Ashby can take a while. If they left the pool meanwhile — their own No — Sam must not put
  // them back, so what is written after the wait is written onto the pool as it is NOW.
  const now = (key) => people().find((x) => x.key === key);
  const left = (p, what) => `${p.person_name} left the pool while Ashby was saving that, so ${what} is on their Ashby record only.`;

  const removedByChat = new Map();   // key → the profile as it was

  const pick = (who, from = people()) => {
    const found = findPeople(from, who);
    if (found.length === 1) return { person: found[0] };
    if (!found.length) return { reply: `No one called "${who}" is in the pool.` };
    return { reply: `Which one? ${found.map((p) => p.person_name).join(' · ')}` };
  };

  const handlers = {
    help: () => HELP,
    list: () => {
      const all = people();
      if (!all.length) return 'The pool is empty. Candidates appear the moment they say yes on their application.';
      return [`${all.length} in the pool:`, ...all.map((p) => `• ${p.person_name} — applied for ${p.applied_for?.title ?? 'a role'}`)].join('\n');
    },
    grade: () => 'Grading — what someone is good and bad at — is Sam\'s engine, and it is not part of this demo. Once a profile is here, Sam grades it against every open role.',
    show: ({ who }) => {
      const { person: p, reply } = pick(who);
      if (!p) return reply;
      return [
        `${p.person_name} — applied for ${p.applied_for?.title ?? 'a role'}`,
        `Said yes to "${p.consent.question}" ${p.consent.via === 'email' ? 'by email' : 'on the application form'}, ${when(p.consent.answered_at)}`,
        p.emails?.length && `Email: ${p.emails.join(', ')}`,
        p.phones?.length && `Phone: ${p.phones.join(', ')}`,
        p.location && `Location: ${p.location}`,
        p.links?.length && `Links: ${p.links.join(' · ')}`,
        ...(p.answers ?? []).filter((a) => !(p.links ?? []).some((l) => bare(l) === bare(a.value)))
          .map((a) => `${a.title}: ${typeof a.value === 'boolean' ? (a.value ? 'Yes' : 'No') : a.value}`),
        `Résumé: ${p.resume ? p.resume.filename : 'none on file'}`,
        ...(p.notes ?? []).map((n) => `Note: ${n.text}`),
      ].filter(Boolean).join('\n');
    },
    set: async ({ who, field, value }) => {
      const { person: p, reply } = pick(who);
      if (!p) return reply;
      const typed = value.trim();
      if (!typed || typed.length > MAX || !VALID[field](typed)) return `That doesn't look like a valid ${field}: "${typed}".`;
      const sent = await toAshby(() => ashby.update(p.source_person_id, field, typed));
      if (!sent.ok) return refused(sent.reason);
      // Ashby answers 200 to a place it cannot find, and keeps what it had — perhaps nothing. An
      // unchanged location is only "found" if it is the place typed.
      if (field === 'location' && ashby) {
        const same = sent.value && sent.value === p.location;
        if (!sent.value || (same && !norm(sent.value).includes(norm(typed.split(',')[0])))) {
          return `Ashby couldn't find "${typed}", so ${p.person_name}'s location ${p.location ? `is still ${p.location}` : 'is still not set'}. Try a city name.`;
        }
        if (same) return `${p.person_name} is already in ${p.location}.`;
      }
      const cur = now(p.key);
      if (!cur) return left(p, 'the change');
      const v = sent.value ?? typed;
      const next = field === 'email' ? { ...cur, emails: [v, ...(cur.emails ?? []).filter((e) => e !== v)] }
        : field === 'phone' ? { ...cur, phones: [v, ...(cur.phones ?? []).filter((e) => e !== v)] }
        : field === 'name' ? { ...cur, person_name: v }
        : { ...cur, location: v };
      upsert(next, `${field} → ${v}`);
      return `Updated ${p.person_name}: ${field} → ${v}, ${where}.`;
    },
    note: async ({ who, text }) => {
      const { person: p, reply } = pick(who);
      if (!p) return reply;
      const t = text.trim();
      if (!t || t.length > MAX) return `A note needs 1 to ${MAX} characters.`;
      const sent = await toAshby(() => ashby.note(p.source_person_id, t));
      if (!sent.ok) return refused(sent.reason);
      if (!now(p.key)) return left(p, 'the note');
      addNote(p.key, t);
      return `Noted ${where}: "${t}".`;
    },
    remove: ({ who }) => {
      const { person: p, reply } = pick(who);
      if (!p) return reply;
      removedByChat.set(p.key, p);
      remove(p.key, 'removed in chat');
      return `Took ${p.person_name} out of Sam's talent pool.\n"bring ${p.person_name.split(' ')[0]} back" undoes it.`;
    },
    restore: ({ who }) => {
      const { person: p } = pick(who, [...removedByChat.values()]);
      if (!p) {
        const inPool = findPeople(people(), who).length;
        return inPool ? `${who} is already in the pool.`
          : `I can only bring back someone removed here in chat. Anyone else left by saying No, and only they can opt back in — by applying again and answering Yes.`;
      }
      if (findPeople(people(), p.person_name).some((x) => x.key === p.key)) return `${p.person_name} is already back in the pool.`;
      removedByChat.delete(p.key);
      upsert(p, 'restored in chat');
      return `${p.person_name} is back in Sam's talent pool.`;
    },
    unknown: ({ who }) => {
      // A bare name is a request to see them.
      const found = findPeople(people(), who);
      if (found.length === 1) return handlers.show({ who });
      return `I didn't catch that. Type "help" to see what I can do.`;
    },
  };

  return {
    handle: (message) => { const cmd = parse(message); return handlers[cmd.intent](cmd); },
    // The candidate's own No — even one that finds them already removed — ends any undo.
    forget: (key) => removedByChat.delete(key),
  };
}
