#!/usr/bin/env node
/**
 * Applies to the sandbox's Account Executive posting as a SYNTHETIC test candidate, through
 * Ashby's own `applicationForm.submit` — the path the public job page takes — with a generated
 * one-page résumé and the consent question answered as asked.
 *
 *   ASHBY_LIVE=1 node --env-file=.env scripts/sandbox-apply.js "Casey Rehearsal" casey+1@example.com yes
 *
 * Applying again with the same email adds a submission to the same application, which is how
 * a candidate changes their answer. Use example.com addresses: Ashby may email the applicant.
 * Sandbox only — every run leaves a candidate behind, and Ashby's API cannot delete one.
 */
import pdfLib from 'pdf-lib';
import { authHeader, ASHBY_BASE_URL } from '../shared/ashby-contract.js';

const { PDFDocument, StandardFonts } = pdfLib;
const POSTING = 'f01d32f3-997c-49f5-8f5a-b597a077eb71';      // sandbox: Account Executive
const CONSENT = '6a702baa-d281-43ab-aa38-d826a11e2c32';      // "Let Sam consider me for other roles"

const [name, email, answer] = process.argv.slice(2);
if (!name || !email || !['yes', 'no'].includes(answer)) {
  console.error('usage: sandbox-apply.js "<name>" <email> yes|no');
  process.exit(1);
}
if (process.env.ASHBY_LIVE !== '1') {
  console.error('Refusing: this creates a real application. Set ASHBY_LIVE=1, against the sandbox only.');
  process.exit(1);
}

const doc = await PDFDocument.create();
const page = doc.addPage([612, 792]);
const font = await doc.embedFont(StandardFonts.Helvetica);
[name, 'Account Executive — synthetic test candidate', '',
  'Enterprise SaaS sales, 6 years. Closed $4.2M ARR in FY25 across 14 net-new logos.',
  'Ran multi-stakeholder deals with procurement, security and finance in the room.']
  .forEach((line, i) => page.drawText(line, { x: 56, y: 730 - i * 22, size: 12, font }));

const form = new FormData();
form.append('jobPostingId', POSTING);
form.append('applicationForm', JSON.stringify({ fieldSubmissions: [
  { path: '_systemfield_name', value: name },
  { path: '_systemfield_email', value: email },
  { path: '_systemfield_resume', value: 'resume_1' },
  { path: 'linkedin_profile', value: `https://www.linkedin.com/in/${name.toLowerCase().replace(/\W+/g, '-')}-test/` },
  { path: 'years_of_experience', value: 6 },
  { path: CONSENT, value: answer === 'yes' },
] }));
form.append('resume_1', new Blob([await doc.save()], { type: 'application/pdf' }), `${name.replace(/\W+/g, '_')}.pdf`);

const res = await fetch(`${ASHBY_BASE_URL}/applicationForm.submit`, {
  method: 'POST', headers: { authorization: authHeader(process.env.ASHBY_API_KEY ?? process.env.ASHBY_KEY) }, body: form,
});
const body = await res.json().catch(() => null);
console.log(body?.success ? `applied: ${name}, answered ${answer}` : `refused (${res.status}): ${JSON.stringify(body?.errorInfo ?? body).slice(0, 200)}`);
process.exit(body?.success ? 0 : 1);
