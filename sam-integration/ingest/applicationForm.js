/**
 * What a candidate answered on their application form, as Sam receives it: each applicant's
 * `answers`, and the id of the "consider me for other roles" question on a job.
 *
 * Read from the application form, by id, because the `applicationSubmit` webhook carries no
 * form answers. Verified against the sandbox on 2026-11-05:
 *
 *   application.info { applicationId, expand: ["applicationFormSubmissions"] }
 *     → applicationFormSubmissions[]: { id, formDefinition.sections[].fields[].field{path,title,type},
 *                                       submittedValues{ <path>: value } }
 *
 * One submission per application (47 of 47), a Yes/No answer as a real boolean, and no
 * timestamp on the submission — the application's `createdAt` is when they answered.
 *
 * WHAT IS SENT IS AN ALLOWLIST. application.info also returns the submitter's IP address and
 * user agent, the hiring team, the employer's private custom fields and why they were
 * archived. None of that is the candidate's to share and none of it is copied: the applicant
 * is built field by field from what is named below, never by deleting from what Ashby sent.
 */
import { ENDPOINTS, SAM_TALENT_POOL_QUESTION } from '../../shared/ashby-contract.js';
import { post as defaultPost } from '../endpoints/client.js';

/** The application with its form expanded. */
export const readForm = (applicationId, { post = defaultPost } = {}) =>
  post(ENDPOINTS.applicationInfo, { applicationId, expand: ['applicationFormSubmissions'] });

// Words only: the title is typed by hand in Ashby's form editor, and a stray "?" or quote mark
// must not turn every Yes into "never asked".
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Every answered question on the form, except Ashby's own system fields and file uploads.
 *
 * System fields (name, email, résumé) duplicate the candidate record, which is canonical. A
 * File answer is an id that `file.info` refuses, and the résumé travels as bytes instead.
 *
 * @returns {{path: string, title: string, type: string, value: unknown}[]}
 */
export function answersOf(application) {
  const out = [];
  // The newest submission only: applying again adds one, and its answers replace the old ones.
  for (const sub of (application?.applicationFormSubmissions ?? []).slice(0, 1)) {
    for (const section of sub?.formDefinition?.sections ?? []) {
      for (const { field } of section?.fields ?? []) {
        if (!field?.path || field.path.startsWith('_systemfield_') || field.type === 'File') continue;
        const value = sub.submittedValues?.[field.path];
        if (value === undefined || value === null || value === '') continue;
        out.push({ path: field.path, title: field.title ?? field.path, type: field.type, value });
      }
    }
  }
  return out;
}

/** The Yes/No consent question on a form, matched by its wording; null when the form lacks it. */
export function findConsentField(formDefinition, question = SAM_TALENT_POOL_QUESTION.title) {
  for (const section of formDefinition?.sections ?? []) {
    for (const { field } of section?.fields ?? []) {
      if (field?.type === 'Boolean' && norm(field.title) === norm(question)) return field;
    }
  }
  return null;
}

/**
 * One applicant, as Sam's scoring endpoints take them (Ash's handoff, 2 Dec 2026).
 *
 * `person_email` matters most: it is how Sam recognises one person across jobs and clients.
 * `answers` are this application's questions with Ashby's own ids and the titles exactly as
 * asked, from an allowlist of the form's own questions — so the submitter's IP address
 * and browser, which application.info also returns, never travel. Anything Ashby does not
 * have is left out rather than sent as null.
 *
 * @param {object} args
 * @param {object} args.candidate    candidate.info
 * @param {object} args.application  application.info, with the form expanded for `answers`
 * @param {{bytes: Buffer}} args.resume
 */
export function toSamApplicant({ candidate, application, resume }) {
  const phone = (candidate.phoneNumbers ?? []).find((p) => p.isPrimary) ?? candidate.phoneNumbers?.[0];
  const answers = answersOf(application).map((a) => ({ question_id: a.path, question_text: a.title, answer: a.value }));
  const fields = {
    source_person_id: candidate.id,
    person_name: candidate.name,
    person_email: candidate.primaryEmailAddress?.value ?? candidate.emailAddresses?.[0]?.value,
    person_phone: phone?.value,
    source_application_id: application.id,
    applied_at: application.createdAt,
    answers: answers.length ? answers : undefined,
    resume_pdf_base64: resume.bytes.toString('base64'),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null));
}

