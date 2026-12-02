/**
 * Loaded before every test file. Points every store at a throwaway directory.
 *
 * The ledger and the alert log read their paths when first imported, so without this the
 * suite wrote its fixtures into the real `.sam/ledger.jsonl` — which a live `npm run sam`
 * then read, and polled Ashby for candidates that only ever existed in a test.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sam-test-'));
process.env.SAM_LEDGER = join(dir, 'ledger.jsonl');
process.env.SAM_CONVERSATIONS = join(dir, 'conversations.jsonl');
process.env.SAM_ALERT_LOG = join(dir, 'alerts.jsonl');
process.env.SAM_TALENT_POOL = join(dir, 'talent-pool.jsonl');
process.env.SAM_TALENT_POOL_REPLIES = join(dir, 'talent-pool-replies.jsonl');
process.env.SAM_BATCHES = join(dir, 'sam-batches.jsonl');
