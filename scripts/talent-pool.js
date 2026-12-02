#!/usr/bin/env node
/**
 * Sam's talent pool: asks candidates whether Sam may consider them for other roles, and sends
 * the ones who say yes.
 *
 *   ASHBY_LIVE=1 node scripts/talent-pool.js                  # dry run: who said Yes, and what Sam would get
 *   ASHBY_LIVE=1 node scripts/talent-pool.js --send           # sends the Yes answers' profiles to Sam
 *   ASHBY_LIVE=1 node scripts/talent-pool.js --invite         # the email route: emails applicants the form did not ask
 *   ASHBY_LIVE=1 node scripts/talent-pool.js --invite --send  # both routes
 *   ASHBY_LIVE=1 node scripts/talent-pool.js --send --watch   # a long-running worker instead of cron:
 *                                                             # a pass every SAM_TALENT_POOL_EVERY seconds (60)
 *   ASHBY_API_URL=http://localhost:3001 node scripts/talent-pool.js   # against the simulator
 *
 * The two switches are separate on purpose: `--invite` works today, and the answers it collects
 * wait safely in .sam/talent-pool-replies.jsonl until `--send` can deliver them. `--send` needs
 * Sam's talent-pool endpoint, which does not exist yet (404 on 2026-11-05).
 *
 * Safe to run as often as you like, with SAM_COMPANY_ID set: each application is read once
 * (and again only when Ashby shows it changed), each person is emailed once, a second run in parallel is refused by the lock, and merges and
 * deletions in Ashby are picked up by the next run.
 *
 * A dry run writes every profile it would send to .sam/talent-pool-preview/ — résumé bytes left
 * out — so what leaves can be read before it does. It emails nobody and previews no emails: the
 * email route is off unless --invite is given (SAM_INVITE_OUTBOX writes them to a folder instead).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { talentPoolPass, TALENT } from '../sam-integration/delivery/talentPool.js';
import { inviteConfig } from '../sam-integration/delivery/invite.js';
import { withLock } from '../sam-integration/delivery/files.js';
import { SAM_TALENT_POOL_QUESTION } from '../shared/ashby-contract.js';

const B = '\x1b[1m'; const G = '\x1b[32m'; const Y = '\x1b[33m'; const R = '\x1b[31m';
const D = '\x1b[90m'; const C = '\x1b[36m'; const O = '\x1b[0m';

// A typo in a cron line must not quietly become a dry run that emails nobody for weeks.
const unknown = process.argv.slice(2).filter((a) => !['--send', '--invite', '--watch'].includes(a));
if (unknown.length) {
  console.error(`\n  Unknown argument ${unknown.map((a) => JSON.stringify(a)).join(', ')}. Use --invite, --send, both, or neither for a dry run; --watch to keep running.\n`);
  process.exit(1);
}
const SEND = process.argv.includes('--send');
const INVITE = process.argv.includes('--invite');
const WATCH = process.argv.includes('--watch');
const DRY = !SEND && !INVITE;
// A dry run remembers nothing, so watching one would print every application on every pass.
if (WATCH && DRY) {
  console.error('\n  --watch needs --send or --invite: a dry run remembers nothing, so every pass would repeat the last.\n');
  process.exit(1);
}
const EVERY_S = Number(process.env.SAM_TALENT_POOL_EVERY ?? 60);
if (WATCH && !(EVERY_S >= 5)) {
  console.error('\n  SAM_TALENT_POOL_EVERY must be a number of seconds, 5 or more.\n');
  process.exit(1);
}
// Every profile key and every signed link is scoped to this. A default would file two clients'
// candidates under one company, so neither switch starts without it.
const COMPANY = process.env.SAM_COMPANY_ID ?? (DRY ? 'dry-run' : null);
if (!COMPANY) {
  console.error('\n  SAM_COMPANY_ID is not set. Every profile and link is keyed to the client it came from; refusing to run without one.\n');
  process.exit(1);
}
let config;
try {
  config = inviteConfig(process.env, { sending: INVITE });
} catch (err) {
  console.error(`\n  ${err.message}\n`);
  process.exit(1);
}
const INVITES = INVITE ? 'send' : 'off';
const PREVIEW = process.env.SAM_TALENT_POOL_PREVIEW ?? '.sam/talent-pool-preview';

const modes = [SEND && `${R}SENDING PROFILES TO SAM${O}`, INVITE && `${R}EMAILING CANDIDATES${O}`].filter(Boolean);
console.log(`\n${B}Sam · talent pool${O}  ${modes.length ? modes.join(' · ') : `${D}dry run — nothing will be sent or emailed${O}`}`);
console.log(`${D}Reading "${SAM_TALENT_POOL_QUESTION.title}" off each application form${INVITE ? '; emailing the applicants it did not ask' : ''}${O}`);
if (INVITE && config.testTo) console.log(`${Y}Every invitation goes to ${config.testTo} instead (SAM_INVITE_TEST_TO)${O}`);
if (INVITE && !config.smtpUrl) console.log(`${Y}No SMTP server: invitations are written to ${config.outbox} instead of sent${O}`);
if (WATCH) console.log(`${D}Watching: a pass every ${EVERY_S}s. Ctrl-C stops it between passes.${O}`);
console.log();

const MARK = {
  [TALENT.sent]: `${G}sent    ${O}`,
  [TALENT.wouldSend]: `${G}send    ${O}`,
  [TALENT.declined]: `${D}no      ${O}`,
  [TALENT.withdrawn]: `${Y}said no ${O}`,
  [TALENT.superseded]: `${D}newer no${O}`,
  [TALENT.moved]: `${Y}merged  ${O}`,
  [TALENT.erased]: `${Y}deleted ${O}`,
  [TALENT.needsAHuman]: `${R}STUCK   ${O}`,
  [TALENT.failed]: `${R}FAILED  ${O}`,
  [TALENT.invited]: `${C}emailed ${O}`,
  [TALENT.wouldInvite]: `${C}email   ${O}`,
};
const QUIET = new Set([TALENT.notAsked, TALENT.alreadyChecked, TALENT.noCandidate]);

const clock = () => (WATCH ? `${D}${new Date().toLocaleTimeString('en-GB')}${O} ` : '');

const passOnce = () => withLock('.sam/talent-pool.lock', () => talentPoolPass({
  companyId: COMPANY,
  write: SEND,
  invites: INVITES,
  inviteConfig: config,
  onResult: (r) => {
    if (QUIET.has(r.outcome)) return;
    const who = (r.candidateName ?? r.candidateId ?? '?').slice(0, 24).padEnd(26);
    const job = (r.jobTitle ?? '').slice(0, 26).padEnd(28);
    const resume = r.profile ? (r.profile.resume ? `résumé ${r.profile.resume.filename}` : 'no résumé on file') : '';
    const n = r.profile?.answers.length;
    const answers = r.profile ? ` · ${n} answer${n === 1 ? '' : 's'}` : '';
    const none = r.outcome === TALENT.declined ? 'nothing sent' : r.outcome === TALENT.withdrawn ? 'taken out of the pool' : '';
    const via = r.via === 'email' ? ' · answered by email' : '';
    const mail = r.outboxFile ? `written to ${r.outboxFile}` : r.to && r.outcome !== TALENT.wouldInvite ? `to ${r.to}` : '';
    console.log(`  ${clock()}${MARK[r.outcome] ?? r.outcome}${who}${D}applied: ${job}${resume}${answers}${none}${via}${mail}${r.detail ? ` · ${r.detail.slice(0, 60)}` : ''}${O}`);
    if (r.profile) writePreview(r.profile);
  },
}));

if (WATCH) await watch();
else {
  const run = await passOnce();
  if (run.locked) {
    console.error(`  ${R}Another talent-pool pass is already running.${O} ${D}Nothing done.${O}\n`);
    process.exit(0);
  }
  summarise(run.value);
}

/**
 * The worker: one pass, a pause, the next. A pass that throws — Ashby down, a network blip —
 * is reported and the next one tries again; the pause runs from the end of a pass, so a slow
 * one never overlaps the next.
 */
async function watch() {
  let stopping = false;
  process.on('SIGINT', () => { stopping = true; console.log(`\n  ${D}stopping after this pass${O}`); });
  process.on('SIGTERM', () => { stopping = true; });
  for (let n = 1; !stopping; n++) {
    try {
      const run = await passOnce();
      if (run.locked) console.log(`  ${clock()}${D}another pass is running; skipped${O}`);
      else {
        const p = run.value;
        const busy = p.sent + p.withdrawn + p.moved + p.erased + p.failed + p.invited;
        if (!busy) console.log(`  ${clock()}${D}pass ${n} · ${p.seen} applications · nothing new${O}`);
      }
    } catch (err) {
      console.log(`  ${clock()}${R}pass ${n} failed: ${err.message}${O} ${D}— trying again next pass${O}`);
    }
    for (let waited = 0; waited < EVERY_S && !stopping; waited++) await new Promise((r) => setTimeout(r, 1000));
  }
}

function summarise(pass) {
  console.log(`\n${C}Result${O}`);
  console.log(`  ${pass.seen} applications · ${B}${SEND ? pass.sent : pass.wouldSend} said Yes${O}${SEND ? ' and were sent' : ' and would be sent'}`);
  console.log(`  ${pass.declined} said No · ${pass.notAsked} were not asked · ${pass.alreadyChecked} already handled`);
  if (INVITE || pass.invited) console.log(`  ${C}${pass.invited} emailed${O} ${D}— asked whether Sam may consider them for other roles${O}`);
  if (pass.notYetInvited) console.log(`  ${D}${pass.notYetInvited} applied before invitations started, and are not emailed. SAM_INVITE_SINCE=<date> reaches back.${O}`);
  if (pass.withdrawn) console.log(`  ${Y}${pass.withdrawn} changed their answer to No and were taken out of the pool${O}`);
  if (pass.moved) console.log(`  ${Y}${pass.moved} were merged in Ashby${O} ${D}— moved to the surviving candidate${O}`);
  if (pass.erased) console.log(`  ${Y}${pass.erased} were deleted in Ashby${O} ${D}— deleted from the pool too${O}`);
  if (pass.failed) console.log(`  ${R}${pass.failed} failed${O} ${D}— retried next run, up to the cap${O}`);
  if (pass.needsAHuman) console.log(`  ${R}${pass.needsAHuman} stuck${O} ${D}— failed too many times, no longer retried. Needs a person.${O}`);
  if (SEND ? pass.sent : pass.wouldSend) console.log(`  ${D}what Sam receives, résumé bytes left out: ${PREVIEW}/${O}`);
  if (DRY) console.log(`\n  ${D}dry run. --send sends these profiles to Sam once Sam's talent-pool endpoint is live.${O}`);
  else if (!SEND) console.log(`\n  ${D}Yes answers wait in the replies file until a run with --send.${O}`);
  console.log();
}

function writePreview(profile) {
  mkdirSync(PREVIEW, { recursive: true });
  const shown = profile.resume
    ? { ...profile, resume: { ...profile.resume, base64: `<${Buffer.from(profile.resume.base64, 'base64').length} bytes>` } }
    : profile;
  const name = String(profile.person_name ?? profile.source_person_id).toLowerCase().replace(/[^a-z0-9]+/g, '_');
  writeFileSync(join(PREVIEW, `${name}.json`), `${JSON.stringify(shown, null, 2)}\n`);
}
