/**
 * What the team tells Sam in the talent-pool chat, written to the candidate's Ashby record.
 *
 * Verified against the sandbox on 2026-11-19 and 2026-11-20: `location` takes `{city}`; Ashby
 * geocodes it into the record's location components (Seattle gains Washington, United States) and
 * keeps the city as its location summary. A place it cannot find is accepted with a 200 and the
 * location left as it was — none, if there was none. `phoneNumber` becomes the primary phone.
 * The call returns the updated candidate, and what Ashby STORED is what Sam keeps — the same
 * location summary the profile is built from — so the record and the pool never disagree.
 *
 * candidate.update is idempotent, so a retry needs no `verify`. A note appends, so it does.
 */
import { ENDPOINTS } from '../../shared/ashby-contract.js';
import { post } from './client.js';
import { noteAlreadyExists, noteFingerprint } from './candidate.createNote.js';

const BODY = {
  name: (value) => ({ name: value }),
  email: (value) => ({ email: value }),
  phone: (value) => ({ phoneNumber: value }),
  location: (value) => ({ location: { city: value } }),
};

const STORED = {
  name: (c) => c.name,
  email: (c) => c.primaryEmailAddress?.value,
  phone: (c) => (c.phoneNumbers?.find((p) => p.isPrimary) ?? c.phoneNumbers?.[0])?.value,
  location: (c) => c.location?.locationSummary,
};

/**
 * @param {'name'|'email'|'phone'|'location'} field
 * @returns {Promise<string|null>} the value as Ashby stored it — null when it holds none, as after
 *   a location it could not find on a candidate that had no location
 */
export async function updateCandidate(candidateId, field, value) {
  if (!BODY[field]) throw new Error(`Cannot update "${field}" on an Ashby candidate.`);
  const candidate = await post(ENDPOINTS.updateCandidate, { candidateId, ...BODY[field](value) });
  return STORED[field](candidate ?? {}) ?? null;
}

/** A team note, on the candidate's activity feed in Ashby. Never posted twice by a retry. */
export function addCandidateNote(candidateId, text) {
  const value = `Sam talent pool — team note: ${text}`;
  return post(ENDPOINTS.createNote, { candidateId, note: { type: 'text/plain', value }, sendNotifications: false },
    { verify: () => noteAlreadyExists(candidateId, noteFingerprint(value)) });
}
