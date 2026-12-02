#!/usr/bin/env node
/**
 * The talent pool, running as it will in production, against the real Ashby sandbox:
 *
 *   npm run talent-pool:demo      → open http://localhost:3199
 *
 * Starts a stand-in for Sam's talent-pool API (sam-simulator/talent-pool.js) and the production
 * worker — `talent-pool.js --send --watch`, unchanged — pointed at it with a bearer token. Apply on
 * the job page, answer Yes, and the person appears in the pool within a few seconds; apply again
 * answering No, and they are taken back out.
 *
 * The chat on the page writes to the sandbox too: "Rishit moved to New York" updates his Ashby
 * candidate record, then the pool; "note for Rishit: …" lands on his Ashby activity feed.
 *
 * Every start is fresh: the demo's own state lives in .sam/talent-pool-demo/ and is cleared, so
 * the pool page and the worker's memory always agree. Production state is never touched.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync, mkdirSync } from 'node:fs';
import { createTalentPoolServer } from '../sam-simulator/talent-pool.js';
import { updateCandidate, addCandidateNote } from '../sam-integration/endpoints/candidate.update.js';

const PORT = Number(process.env.SAM_POOL_PORT ?? 3199);
const DIR = '.sam/talent-pool-demo';
// The sandbox's Account Executive posting — the one form there that asks the question.
const APPLY = process.env.SAM_DEMO_APPLY_URL ?? 'https://jobs.ashbyhq.com/demo.sam.com/f01d32f3-997c-49f5-8f5a-b597a077eb71';

if (!process.env.ASHBY_API_KEY && !process.env.ASHBY_KEY) {
  console.error('\n  No Ashby key. Put ASHBY_KEY=<sandbox key> in .env — this demo reads the real sandbox.\n');
  process.exit(1);
}

// The chat's Ashby writes run in this process, and the client refuses live writes without it.
process.env.ASHBY_LIVE = '1';

rmSync(DIR, { recursive: true, force: true });
mkdirSync(DIR, { recursive: true });
const token = randomBytes(24).toString('base64url');
const env = {
  ...process.env,
  ASHBY_LIVE: '1',
  SAM_API_BASE: `http://127.0.0.1:${PORT}`,
  SAM_API_TOKEN: token,
  SAM_COMPANY_ID: process.env.SAM_COMPANY_ID ?? 'sandbox-demo',
  SAM_TALENT_POOL: `${DIR}/talent-pool.jsonl`,
  SAM_TALENT_POOL_PREVIEW: `${DIR}/preview`,
  SAM_ALERT_LOG: `${DIR}/alerts.jsonl`,
  SAM_TALENT_POOL_EVERY: process.env.SAM_TALENT_POOL_EVERY ?? '10',
};

const server = createTalentPoolServer({
  token,
  applyUrl: APPLY,
  ashby: { update: updateCandidate, note: addCandidateNote },
});
server.on('error', (err) => {
  console.error(`\n  Could not start the Sam stand-in on port ${PORT}: ${err.message}\n`);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n\x1b[1mSam talent pool · live demo\x1b[0m`);
  console.log(`  Sam's side (stand-in):  \x1b[36mhttp://localhost:${PORT}\x1b[0m`);
  console.log(`  Apply here, answer Yes: \x1b[36m${APPLY}\x1b[0m`);
  const worker = spawn(process.execPath, ['scripts/talent-pool.js', '--send', '--watch'], { env, stdio: 'inherit' });
  worker.on('error', (err) => { console.error(`\n  Could not start the worker: ${err.message}\n`); process.exit(1); });
  worker.on('exit', (code) => { server.close(); process.exit(code ?? 0); });
  // Ctrl-C reaches the worker too; it finishes its pass and exits, and this follows. A SIGTERM is
  // passed on to it the same way. A second Ctrl-C does not wait.
  let stopping = false;
  process.on('SIGINT', () => { if (stopping) { worker.kill('SIGKILL'); process.exit(130); } stopping = true; });
  process.on('SIGTERM', () => { worker.kill('SIGTERM'); });
});
