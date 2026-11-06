/**
 * The candidate's "consider me for other roles" tick, and the profile it lets Sam keep.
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
 * THE PROFILE IS AN ALLOWLIST. application.info also returns the submitter's IP address and
 * user agent, the hiring team, the employer's private custom fields and why they were
 * archived. None of that is the candidate's to share and none of it is copied: the profile is
 * built field by field from what is named below, never by deleting from what Ashby sent.
 */
import { createHash } from 'node:crypto';
import { ENDPOINTS, SAM_TALENT_POOL_QUESTION } from '../../shared/ashby-contract.js';
import { post as defaultPost } from '../endpoints/client.js';

/** The application with its form expanded. */
export const readForm = (applicationId, { post = defaultPost } = {}) =>
  post(ENDPOINTS.applicationInfo, { applicationId, expand: ['applicationFormSubmissions'] });

const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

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
  for (const sub of application?.applicationFormSubmissions ?? []) {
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

/**
 * Did this candidate tick "Let Sam consider me for other roles"?
 *
 * `asked` and `given` are kept apart on purpose: a form that never asked is not a candidate
 * who said no, and only someone who said no can take back an earlier yes. Only a real `true`
 * on a Yes/No question counts — consent is never inferred from a string.
 */
export function consentOf(application, question = SAM_TALENT_POOL_QUESTION.title) {
  for (const sub of application?.applicationFormSubmissions ?? []) {
    for (const section of sub?.formDefinition?.sections ?? []) {
      for (const { field } of section?.fields ?? []) {
        if (field?.type !== 'Boolean' || norm(field.title) !== norm(question)) continue;
        return {
          asked: true,
          given: sub.submittedValues?.[field.path] === true,
          path: field.path,
          answeredAt: application.createdAt ?? null,
        };
      }
    }
  }
  return { asked: false, given: false, path: null, answeredAt: null };
}

/**
 * What Sam stores for a candidate who said yes. Snake_case, matching Sam's other endpoints.
 *
 * Throws without consent, so no caller can send a profile by accident. Consent is the Yes on
 * this application's form, or — for the email route — a Yes the candidate clicked, passed in.
 *
 * @param {object} args
 * @param {object} args.application  application.info with the form expanded
 * @param {object} args.candidate    candidate.info
 * @param {{filename: string, contentType: string, bytes: Buffer}|null} args.resume
 * @param {string} args.companyId
 * @param {{question: string, answeredAt: string, applicationId: string}} [args.emailConsent]
 */
export function toTalentProfile({ application, candidate, resume, companyId, emailConsent }) {
  const consent = consentOf(application);
  if (!consent.given && !emailConsent) {
    throw new Error(`Application ${application?.id} has no consent to the talent pool; refusing to build a profile.`);
  }
  if (!companyId) throw new Error('A talent profile needs the company id it is scoped to.');

  const emails = [...new Set([
    candidate.primaryEmailAddress?.value,
    ...(candidate.emailAddresses ?? []).map((e) => e?.value),
  ].filter(Boolean))];

  return {
    key: `ashby:${companyId}:${candidate.id}`,
    source_system: 'ashby',
    source_company_id: companyId,
    source_person_id: candidate.id,
    person_name: candidate.name ?? null,
    emails,
    phones: (candidate.phoneNumbers ?? []).map((p) => p?.value).filter(Boolean),
    links: (candidate.socialLinks ?? []).map((l) => l?.url).filter(Boolean),
    location: candidate.location?.locationSummary ?? null,
    consent: emailConsent ? {
      question: emailConsent.question,
      answered_yes: true,
      answered_at: emailConsent.answeredAt,
      application_id: emailConsent.applicationId,
      via: 'email',
    } : {
      question: SAM_TALENT_POOL_QUESTION.title,
      answered_yes: true,
      answered_at: consent.answeredAt,
      application_id: application.id,
      via: 'application_form',
    },
    // Context, not a verdict: which role they were applying for when they said yes. How that
    // application went is the employer's business and is not sent.
    applied_for: {
      source_job_id: application.job?.id ?? null,
      title: application.job?.title ?? null,
      application_id: application.id,
    },
    answers: answersOf(application).filter((a) => a.path !== consent.path),
    resume: resume ? {
      filename: resume.filename,
      content_type: resume.contentType,
      sha256: createHash('sha256').update(resume.bytes).digest('hex'),
      base64: resume.bytes.toString('base64'),
    } : null,
  };
}
