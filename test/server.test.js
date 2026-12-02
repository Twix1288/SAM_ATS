/**
 * The webhook server under hostile input, found by the stress run: requests that took the
 * whole process down, for everyone, without needing a signature.
 */
import './isolate-state.js'; // first, so a file run on its own never writes to the real .sam/
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { parseEnvelope } from '../sam-integration/webhooks/applicationSubmit.js';

describe('a signed body is from Ashby, not necessarily well-formed', () => {
  test('anything that is not an envelope is refused with a reason, not a TypeError', () => {
    for (const body of ['null', '[]', '"x"', '7']) {
      assert.throws(() => parseEnvelope(Buffer.from(body)), /not a webhook envelope/, body);
    }
  });

  test('a webhookActionId that is not a string is refused — it used to crash the server on .slice', () => {
    for (const id of [7, {}, ['a'], true]) {
      assert.throws(() => parseEnvelope(Buffer.from(JSON.stringify({ webhookActionId: id, action: 'applicationSubmit' }))),
        /Missing webhookActionId/);
    }
  });
});

describe('the server stays up', () => {
  let proc;
  let base;
  const freePort = () => new Promise((resolve) => {
    const s = createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });

  before(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, ['sam-integration/server.js'], {
      env: { ...process.env, SAM_PORT: String(port), ASHBY_API_URL: 'http://127.0.0.1:9' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server did not start')), 30_000);
      proc.stdout.on('data', (d) => { if (String(d).includes('listening on')) { clearTimeout(timer); resolve(); } });
      proc.on('exit', (code) => reject(new Error(`server exited ${code}`)));
    });
  });
  after(() => proc?.kill());

  test('a malformed %-escape is a 400, not a dead process', async () => {
    // Unauthenticated: anyone who can reach the port could stop every delivery with this.
    for (const path of ['/dossier/%E0%A4%A', '/canvas/%']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 400, path);
    }
    assert.equal((await fetch(`${base}/health`)).status, 200, 'and it is still serving');
    assert.equal(proc.exitCode, null);
  });
});
