#!/usr/bin/env node
/**
 * Receives Sam's batch results and writes them onto the candidates in Ashby.
 *
 *   ASHBY_LIVE=1 npm run sam:callback        → POST /sam/callback on SAM_CALLBACK_PORT (3300)
 *
 * Sam must be able to reach it: put it behind public HTTPS and give that URL to the sweep as
 * SAM_CALLBACK_URL (e.g. https://sam-ashby.example.com/sam/callback). Each callback is checked
 * against SAM_API_TOKEN — Sam signs with the same token we send it — answered at once, and
 * written under the same lock as the sweep (sam-integration/sam/callback.js says why).
 *
 * If a sweep holds the lock, this one is left: the batch stays pending, and that sweep or the
 * next collects it by polling. Nothing is lost by skipping, only delayed.
 */
import { createCallbackServer } from '../sam-integration/sam/callback.js';
import { deliverBatch, isBatchDelivered, refreshCohort, LOCK } from '../sam-integration/delivery/samResults.js';
import { withLock } from '../sam-integration/delivery/files.js';
import { reload } from '../sam-integration/delivery/ledger.js';
import { raiseAlert, ALERT, SEVERITY } from '../sam-integration/delivery/alerts.js';

const PORT = Number(process.env.SAM_CALLBACK_PORT ?? 3300);
const at = () => new Date().toISOString().slice(11, 19);

const server = createCallbackServer({
  token: process.env.SAM_API_TOKEN,
  alreadyHandled: isBatchDelivered,
  onResult: async (body) => {
    const id = String(body.batch_id).slice(0, 8);
    const run = await withLock(LOCK, async () => {
      reload();
      const out = await deliverBatch(body, { via: 'callback' });
      if (out.unknown) return console.log(`  ${at()} ${id}: not a batch this install sent — ignored`);
      const by = (o) => out.results.filter((r) => r.outcome === o).length;
      console.log(`  ${at()} ${id}: ${by('delivered')} written · ${by('failed')} failed · ${by('already')} already there`);
      for (const r of out.results.filter((x) => x.outcome === 'failed')) console.log(`      ${r.name ?? r.candidateId}: ${r.error.message}`);
      await refreshCohort(out.jobId, out.findings);
    });
    if (run.locked) console.log(`  ${at()} ${id}: a sweep is writing — left for it to collect`);
  },
  onError: (err, batchId) => raiseAlert({
    code: ALERT.deliveryIncomplete,
    severity: SEVERITY.warning,
    message: `Sam's results for batch ${batchId} arrived but could not be written: ${err.message}. The next sweep collects them by polling.`,
    context: { batchId },
  }),
});

server.listen(PORT, () => console.log(`\nSam callback receiver on :${PORT}/sam/callback\n`));
