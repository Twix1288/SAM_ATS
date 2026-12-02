/**
 * Receives Sam's batch results: Sam POSTs the finished batch to the `callback_url` we sent.
 *
 * Per Ash's reference (2 Dec 2026): the body is the completed batch status, plus `delivery:
 * {attempt, delivered_at}`; it carries `Authorization: Bearer <Sam token>`, the same token we
 * send Sam, which is how we know it came from Sam; Sam tries up to 5 times over ~3 minutes and
 * any 2xx counts as delivered. So:
 *
 *   - a wrong or missing token is a 401, and nothing is read
 *   - the answer is a 200 straight away, BEFORE the results are written to Ashby — writing a
 *     batch takes longer than Sam waits, and a slow answer would bring the same batch again
 *   - one batch is acted on once: a repeat `batch_id` gets a 200 and `duplicate: true`
 *
 * `onResult` does the writing. `alreadyHandled` lets it say a batch was finished by an earlier
 * process too, so a restart does not forget.
 */
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const MAX_BODY = 50 * 1024 * 1024;   // a batch of full snapshots

export function createCallbackServer({ token, onResult, alreadyHandled = () => false, onError = () => {} }) {
  if (!token) throw new Error("The callback receiver needs Sam's token to check callbacks against.");
  const want = Buffer.from(`Bearer ${token}`);
  const seen = new Set();

  return http.createServer((req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST' || new URL(req.url, 'http://x').pathname !== '/sam/callback') return reply(404, { error: 'not_found' });
    const given = Buffer.from(String(req.headers.authorization ?? ''));
    if (given.length !== want.length || !timingSafeEqual(given, want)) { req.resume(); return reply(401, { error: 'unauthorized' }); }

    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
    req.on('end', () => {
      if (size > MAX_BODY) return reply(413, { error: 'too_large' });
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400, { error: 'not_json' }); }
      const id = body?.batch_id;
      if (!id) return reply(400, { error: 'no_batch_id' });
      if (seen.has(id) || alreadyHandled(id)) return reply(200, { received: true, duplicate: true });
      seen.add(id);
      reply(200, { received: true, duplicate: false });
      Promise.resolve().then(() => onResult(body)).catch((err) => { seen.delete(id); onError(err, id); });
    });
  });
}
