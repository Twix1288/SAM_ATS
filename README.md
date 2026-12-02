# Sam × Ashby integration

Reads applicants from a client's Ashby, sends them to Sam's scoring endpoint, and writes Sam's
Snapshot back onto each candidate in Ashby — a note linking Sam's page and PDF, the PDF itself,
nine fields and two tags — so a recruiter finds the analysis already there. Each applicant's
form answers go to Sam with them, including *"Let Sam consider me for other roles"*.

```
sam-integration/
  endpoints/   Ashby API calls: the client (auth, retries, rate limit) and each write
  ingest/      reading from Ashby: résumés and files, form answers, Sam's payload → a Snapshot
  delivery/    the sweep, the ledger, writing a Snapshot, batches, replies, alerts
  render/      the fallback Snapshot PDF, and binding the candidate's résumé behind it
  sam/         Sam's API client, and the callback receiver
  services/    job descriptions and enrolment (the "Sam Grading" toggle)
scripts/       entry points — see Run it
shared/        the Ashby contract: endpoint names, field names, the consent question
test/          no network, no real state
docs/          what Ashby allows, Sam's endpoint as tested, Sam's payload, the Loom mock-ups
```

Handing this over or picking it up? Read [HANDOFF.md](HANDOFF.md).

## Install

Node 22 or later, then `npm install`. Copy `.env.example` to `.env` and fill it in — values come
from Ash, never from this repo:

```
ASHBY_KEY=          # the client's Ashby API key
SAM_API_TOKEN=      # Sam's bearer token
SAM_API_BASE=https://app.launchsam.com
```

## Run it

```bash
ASHBY_LIVE=1 npm run provision                 # once per client: create Sam's fields in their Ashby
ASHBY_LIVE=1 npm run sam                       # dry run: who would go to Sam; writes nothing to Ashby
ASHBY_LIVE=1 npm run sam -- --deliver          # score with Sam and write onto the Ashby records
ASHBY_LIVE=1 npm run sam -- --deliver --sync   # one person at a time: no batch, no callback
ASHBY_LIVE=1 npm run sam -- --deliver "--only=Jordan Example"   # just these people, by name
ASHBY_LIVE=1 npm run sam:callback              # receives Sam's batch results (needs public HTTPS)
ASHBY_LIVE=1 npm run followup -- --post        # record recruiters' answers to Sam's questions
npm run jobs                                   # which jobs are switched on, and how many are graded
npm run verify:live                            # read-only checks against the real Ashby org
npm test                                       # 180+ tests, no network
```

Nothing touches real Ashby without `ASHBY_LIVE=1` — the client refuses. The dry run still
registers the enrolled jobs with Sam, which is harmless: re-registering an unchanged job changes
nothing.

## How it works

1. **The client connects** with an Ashby API key (Candidates read + write, Jobs read, Hiring
   Process read + write). `npm run provision` creates Sam's fields in their Ashby, including a
   Yes/No **Sam Grading** field on every job.
2. **A recruiter ticks Sam Grading** on the jobs Sam should grade — new or already live.
3. **Each run of `npm run sam -- --deliver`:**
   - registers each ticked job with `POST /api/v1/jobs` and its description, and the id of the
     consent question if the job's form asks it
   - gates every active application: enrolled, not already delivered, not already with Sam,
     fewer than three failures
   - sends the rest in one batch per job, with `person_email`, `source_application_id`,
     `applied_at`, `answers` and the résumé — never the applicant's IP address or browser
   - takes the results by callback (`SAM_CALLBACK_URL`) or by polling; a batch Sam has not
     started within 2 minutes is scored one person at a time instead
   - writes each result onto the candidate, then re-ranks the job and updates its summary
4. **A recruiter answers Sam's questions** in the candidate's feed (`1Y 2N`); the next run reads
   them and records who confirmed what.

**Nobody is written twice.** The ledger (`.sam/ledger.jsonl`) is keyed on candidate and job; a
lock stops two runs writing at once; people in a pending batch are not resent. Sam also refuses
to score the same candidate twice on one job.

## What Sam writes into Ashby

| Where | Endpoint | What |
|---|---|---|
| The candidate's feed | `candidate.createNote` | the scorecard: role fit, requirements met, the next step, the questions to ask, and links to Sam's Snapshot page and PDF |
| The candidate's files | `candidate.uploadFile` | Sam's Snapshot PDF with the candidate's own résumé bound in behind it |
| The application's fields | `customField.setValues` | Role Fit, Anchors Met, Evidence Coverage, Capability, Pool Rank, Band, Next Step, Read From, Confirmed |
| The candidate's header | `candidate.addTag` | `⭐ Sam Graded` and a band: Strong, Solid, Partial or Not a match — filterable in the job's pipeline |
| The job's fields | `customField.setValues` | candidates graded, median role fit, last run, and Sam's finding about the pool |

It never replaces the candidate's résumé (`candidate.uploadResume` would), and it withholds the
role-fit number when Sam could assess less than half the job, because a number in a filterable
field cannot carry that caveat.

## Deploy

Not deployed yet. Production needs three things, on an account Sam owns:

1. **A schedule** running `npm run sam -- --deliver` every few hours (cron, or the host's
   scheduler). A run that starts while another is writing stops itself, by a lock.
2. **The callback receiver**, `npm run sam:callback`, always on behind public HTTPS, its URL set
   as `SAM_CALLBACK_URL` for the schedule. Without it, each run waits on its batches and polls.
3. **A persistent volume for `.sam/`.** The ledger there is what stops anyone being written
   twice; losing it would put a second note and PDF on every record, and Ashby cannot delete
   either.

Alerts go to stderr as `SAM-ALERT` lines and to `.alerts.jsonl`; `onAlert()` in
`sam-integration/delivery/alerts.js` is where to wire paging.

## Known gaps

See [HANDOFF.md](HANDOFF.md) — what is built but unverified, what Ashby will not allow, and what
to do next.
