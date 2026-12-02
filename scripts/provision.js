#!/usr/bin/env node
/**
 * Connect-time setup in a client's Ashby: creates Sam's custom fields — nine on the
 * application, five on the job, including the "Sam Grading" toggle a recruiter ticks.
 *
 *   ASHBY_LIVE=1 npm run provision
 *
 * Run once per client, with a key that has Hiring Process write. Idempotent: a field that
 * exists is left as it is, and one with the wrong type is reported, not changed. Tags are
 * created the first time a delivery needs them. Ashby refuses writes to a new field for about
 * a minute, so let a minute pass before the first `npm run sam -- --deliver`.
 */
import { provisionCustomFields } from '../sam-integration/services/jobDescriptions.js';

const results = await provisionCustomFields();
for (const r of results) console.log(`  ${r.status.padEnd(10)} ${r.objectType.padEnd(12)} ${r.title}${r.detail ? ` — ${r.detail}` : ''}`);
const bad = results.filter((r) => r.status === 'failed' || r.status === 'WRONG TYPE');
if (bad.length) { console.error(`\n  ${bad.length} field(s) need a look before Sam can write to them.`); process.exit(1); }
