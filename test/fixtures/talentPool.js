/**
 * Ashby and Sam as the talent-pool pass sees them. Shapes are the live ones: application.info
 * with `expand: ["applicationFormSubmissions"]`, verified against the sandbox on 2026-11-05.
 */
import { SAM_TALENT_POOL_QUESTION } from '../../shared/ashby-contract.js';

const QUESTION = SAM_TALENT_POOL_QUESTION.title;

export const field = (path, title, type) => ({ isRequired: false, field: { id: `id-${path}`, path, title, type } });

/** An application.info response, as Ashby returns it with the form expanded. */
export const appInfo = (id, { consent, extra = {}, over = {} } = {}) => {
  const fields = [
    field('_systemfield_name', 'Name', 'String'),
    field('_systemfield_email', 'Email', 'Email'),
    field('_systemfield_resume', 'Resume', 'File'),
    field('needs_visa_sponsorship', 'Do you need visa sponsorship?', 'Boolean'),
    field('example_project', 'Share an example of a project you\'ve worked on that you\'re proud of', 'LongText'),
  ];
  const submittedValues = {
    _systemfield_name: `Person ${id}`,
    _systemfield_email: `p${id}@example.com`,
    _systemfield_resume: `file-id-${id}`,
    needs_visa_sponsorship: false,
    example_project: 'Rebuilt the billing pipeline.',
    ...extra,
  };
  if (consent !== undefined) {
    fields.push(field('sam_other_roles', QUESTION, 'Boolean'));
    submittedValues.sam_other_roles = consent;
  }
  return {
    id: `app-${id}`,
    createdAt: `2026-10-0${id}T00:00:00.000Z`,
    updatedAt: `2026-10-0${id}T00:00:00.000Z`,
    status: 'Archived',
    candidate: { id: `cand-${id}`, name: `Person ${id}` },
    job: { id: 'job-ae', title: 'Account Executive' },
    resumeFileHandle: { id: `file-id-${id}`, name: `person_${id}.pdf`, handle: `h-${id}` },
    archiveReason: { reasonType: 'RejectedByOrg', text: 'Failed Phone Screen' },
    hiringTeam: [{ userId: 'u1', role: 'Recruiter' }],
    creditedToUser: { id: 'u1' },
    customFields: [{ title: 'Internal rating', value: 2 }],
    submitterClientIp: '203.0.113.9',
    submitterUserAgent: 'Mozilla/5.0',
    applicationFormSubmissions: [{ id: `sub-${id}`, formDefinition: { sections: [{ fields }] }, submittedValues }],
    ...over,
  };
};

export const candidateInfo = (id) => ({
  id: `cand-${id}`,
  name: `Person ${id}`,
  primaryEmailAddress: { value: `p${id}@example.com` },
  emailAddresses: [{ value: `p${id}@example.com` }],
  phoneNumbers: [{ value: '+1 555 0100' }],
  socialLinks: [{ type: 'LinkedIn', url: `https://linkedin.com/in/p${id}` }],
  location: { locationSummary: 'Austin, TX' },
  tags: [{ title: 'Do not hire' }],
  creditedToUser: { id: 'u1' },
});

/**
 * The same application after the candidate applied to the same job again. Verified live on
 * 2026-11-06: Ashby adds a submission to the existing application — newest first — rather
 * than creating a new one, and moves the application's `updatedAt`.
 */
export const resubmitted = (info, consent, updatedAt) => {
  const [latest] = info.applicationFormSubmissions;
  const n = info.applicationFormSubmissions.length + 1;
  return {
    ...info,
    updatedAt,
    applicationFormSubmissions: [
      { ...latest, id: `${info.id}-sub-${n}`, submittedValues: { ...latest.submittedValues, sam_other_roles: consent } },
      ...info.applicationFormSubmissions,
    ],
  };
};

/** A fake Ashby: list, form, candidate and résumé, each counting its calls. */
export const ashby = (apps) => {
  const calls = { form: 0, candidate: 0, resume: 0 };
  return {
    calls,
    listApplications: async () => apps.map((a) => ({ id: a.id, createdAt: a.createdAt, updatedAt: a.updatedAt, candidate: a.candidate, job: a.job, status: a.status })),
    readForm: async (id) => { calls.form++; return apps.find((a) => a.id === id); },
    readCandidate: async (id) => { calls.candidate++; return candidateInfo(id.replace('cand-', '')); },
    fetchResume: async (handle) => { calls.resume++; return { filename: handle.name, contentType: 'application/pdf', bytes: Buffer.from('pdf') }; },
  };
};
export const sam = () => {
  const sent = []; const removed = [];
  return { sent, removed, upsert: async (p) => { sent.push(p.key); }, remove: async (key) => { removed.push(key); } };
};
