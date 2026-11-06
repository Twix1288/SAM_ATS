#!/usr/bin/env node
/**
 * Reads the answers people left in Ashby, on demand.
 *
 *   ASHBY_LIVE=1 npm run followup              # show what was said, write nothing
 *   ASHBY_LIVE=1 npm run followup -- --post    # record it on the candidate
 *
 * The same collection runs inside every `npm run sam` pass, so this is for looking — when
 * you want to see what came back without waiting for the next scheduled run, or to check
 * what a reply will be read as before anything is written.
 */
import { existsSync, readFileSync } from 'node:fs';
import { collectReplies, replyCandidatesFrom, REPLY } from '../sam-integration/delivery/collectReplies.js';

const B = '\x1b[1m'; const G = '\x1b[32m'; const D = '\x1b[90m';
const Y = '\x1b[33m'; const C = '\x1b[36m'; const R = '\x1b[31m'; const O = '\x1b[0m';
const whoOf = (by) => [by?.firstName, by?.lastName].filter(Boolean).join(' ') || 'a reviewer';

const POST = process.argv.includes('--post');
const LEDGER = process.env.SAM_LEDGER ?? '.sam/ledger.jsonl';

console.log(`\n${B}Sam · replies${O}  ${POST ? `${G}recording answers${O}` : `${D}reading only, nothing is written${O}`}\n`);

if (!existsSync(LEDGER)) {
  console.log(`  ${D}nothing delivered yet — no ledger at ${LEDGER}${O}\n`);
  process.exit(0);
}

const summary = await collectReplies({
  rows: replyCandidatesFrom(readFileSync(LEDGER, 'utf8')),
  write: POST,
  onResult: (r) => {
    const label = r.name.padEnd(20);
    if (r.outcome === REPLY.notAsked) return console.log(`  ${D}${label}nothing asked yet${O}`);
    if (r.outcome === REPLY.waiting) return console.log(`  ${D}${label}waiting on a reply${O}`);
    if (r.outcome === REPLY.alreadyRecorded) return console.log(`  ${D}${label}already recorded${O}`);
    if (r.outcome === REPLY.failed) return console.log(`  ${R}${label}could not read the feed — ${r.error}${O}`);

    for (const u of r.unread ?? []) {
      console.log(`  ${Y}${label}${whoOf(u.by)}'s note did not read as an answer`
        + `${POST ? ' — told them on the record' : ''}${O}`);
    }
    if (!r.answered?.length) return undefined;

    console.log(`  ${G}${label}${O}${[...new Set(r.answered.map((a) => whoOf(a.by)))].join(' and ')}`
      + ` answered ${r.answered.length} of ${r.asked}`);
    for (const a of r.answered) console.log(`      ${a.confirmed ? '✅' : '❌'} ${a.label}`);

    if (r.outcome === REPLY.recorded) {
      console.log(`      ${C}recorded on the record${O}`
        + `${r.field?.ok ? ` ${D}· Sam Confirmed = ${r.field.value.slice(0, 60)}${O}` : ''}`
        + `${r.next?.length ? ` ${D}· asked the next ${r.next.length}${O}` : ''}`);
    }
    return undefined;
  },
});

if (summary.locked) console.log(`\n  ${Y}another pass is recording replies right now — nothing done${O}`);
console.log(`\n  ${D}${POST ? `${summary.recorded} answer(s) recorded` : 'read-only — re-run with --post to record'}`
  + `${summary.waiting ? `, ${summary.waiting} waiting on a reply` : ''}`
  + `${summary.failed ? `, ${R}${summary.failed} could not be read${D}` : ''}${O}\n`);
