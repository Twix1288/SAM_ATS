# Sam × Ashby integration — handoff

For Ash and whoever picks this up. Answers Part 3 of *Sam x Ashby: Next Steps and Handoff*
(2 Dec 2026) item by item. Everything marked **verified** was checked against the Ashby sandbox
and `app.launchsam.com` on 1–2 Dec 2026. Lines marked **Rishit to fill** need an answer only
Rishit has.

---

## Where things stand

**Working, verified live** — one synthetic sandbox candidate went through the whole loop on
2 Dec (`npm run sam -- --deliver "--only=Casey Rehearsal"`):

- Reads the jobs a client ticked **Sam Grading** on, and every active applicant on them.
- Registers each job with `POST /api/v1/jobs`, with `consent_question_id` when the job's form asks
  *Let Sam consider me for other roles* (only the Account Executive form does, in the sandbox).
- Sends each new applicant with `person_email`, `person_phone`, `source_application_id`,
  `applied_at`, `answers` (Ashby's question ids and titles, exactly as asked) and the résumé.
  The submitter's IP address and browser, which Ashby also returns, are never sent.
- Writes Sam's result onto the candidate: a note linking Sam's Snapshot page **and** PDF, Sam's
  PDF attached beside their résumé, nine fields, a band tag and `⭐ Sam Graded`, a pool rank, and
  the job's summary fields.
- Never writes anyone twice: a ledger keyed on candidate + job, a lock so two runs cannot
  overlap, and batches in flight are not resent. Sam's own `reused_prior_score` is the backstop.
- Sam's typed errors (`resume_image_only`, `resume_unreadable`, `job_not_registered`,
  `jd_too_thin`) are reported in plain words; a person who fails three times stops being retried
  and raises an alert.
- The talent pool's consent answer is read off the application form, live (in 13 s, out 16 s).

**Built, not verifiable yet**

- **Batches and the callback.** Batches are sent with `callback_url` when `SAM_CALLBACK_URL` is
  set, and `npm run sam:callback` receives them: checks Sam's bearer token, answers 200 at once,
  acts on each `batch_id` once. Tested locally. **Not seen live, because Sam's batches never
  start**: every batch since 1 Dec has stayed `queued` with `started_at: null` (ids under *For
  Sam* below). Until that is fixed, a batch not started within 2 minutes is scored one person
  at a time through `/api/v1/snapshots`, which is what delivered Casey.
- **The schedule and the receiver's public URL** — the code is ready; nothing is hosted.

**Not started:** hosting; the Sam AI interview from Ashby (Part 2 says nothing to do yet); a
"not yet analysed" tag; the Sam-side *Connect Ashby* page (the provisioning behind it exists).

---

## Code

| | |
|---|---|
| Repository | `github.com/Twix1288/SAM_ATS`, Rishit's personal account. **Rishit to do:** transfer it to `ashatsam` (Settings → Transfer ownership), or add `ashatsam` as admin |
| Branches | `main` only. Nothing unmerged |
| README | [README.md](README.md): what it does, install, run, deploy |
| Production entry points | `scripts/sam-run.js` (`npm run sam`), `scripts/sam-callback.js` (`npm run sam:callback`), `scripts/sam-followup.js` (`npm run followup`, reads recruiters' answers to Sam's questions), `scripts/talent-pool.js` |
| Not for production | `scripts/sweep-once.js` (`npm run sweep`) uses a **stand-in engine** — with `--deliver` it writes placeholder Snapshots. `npm run serve` scores locally for the offline demo |
| Tools outside the repo | None left. The sandbox applicant generator is now `scripts/sandbox-apply.js` |

---

## Where it runs

| | |
|---|---|
| Hosting | **Nowhere.** Runs from Rishit's laptop, by hand. Needs a Sam-owned host — see README → Deploy |
| Schedule | **None set.** Intended: `ASHBY_LIVE=1 npm run sam -- --deliver` every few hours (cron or the host's scheduler). Safe to run often: a second run while one writes stops itself |
| Callback receiver | `npm run sam:callback`, `POST /sam/callback` on `SAM_CALLBACK_PORT` (3300). No URL yet — it needs public HTTPS in front. It checks Sam's token, answers 200, and writes the batch onto Ashby under the same lock as the sweep; if a sweep holds the lock, that sweep or the next collects the batch by polling |
| Logs | Each run prints to stdout. Alerts go to stderr as `SAM-ALERT …` lines **and** to `.alerts.jsonl` (`SAM_ALERT_LOG`); `onAlert()` in `sam-integration/delivery/alerts.js` is where to wire paging. No monitoring is set up |

---

## Accounts, keys and settings

Values go to Ash through a password manager — never in a doc, email or chat.

| Account | What for | Notes |
|---|---|---|
| Ashby sandbox org (job board `demo.sam.com`) | where every test ran | Rishit has UI access |
| Sam API (`app.launchsam.com`) | scoring | bearer token issued by Ash |
| GitHub `Twix1288/SAM_ATS` | the code | to transfer, above |
| Hosting, database, email | — | none used. The email consent route is built but off; no SMTP account exists |

**The Ashby API key.** Created by **Rishit to fill: which Ashby user**, in the sandbox org, in use
since 10 Sep 2026. Verified it can read candidates, applications, jobs, postings and custom fields,
**and also users and offers**, which this does not need; can write notes, files, field values,
tags and `candidate.update`; and can create custom fields and tags (`hiringProcessMetadataWrite`).
For a client, issue it with only **Candidates** read + write, **Jobs** read, and **Hiring Process**
read + write. Notes written by any key show as authored by Ashby's automation user.

**Environment variables** — names only:

| Variable | What it is | Where it lives |
|---|---|---|
| `ASHBY_KEY` (or `ASHBY_API_KEY`) | the client's Ashby API key | `.env` |
| `SAM_API_TOKEN` | Sam's bearer token; also checks Sam's callbacks | `.env` |
| `SAM_API_BASE` | Sam's base URL, `https://app.launchsam.com` | `.env` |
| `ASHBY_LIVE` | must be `1` for anything to touch real Ashby | the command line |
| `SAM_COMPANY_ID` | the client, sent as `source_company_id` (default `ashby-sandbox`) | env |
| `SAM_CALLBACK_URL` | public URL of the receiver; when set, batches carry it | env (unset) |
| `SAM_CALLBACK_PORT` | the receiver's port, default 3300 | env |
| `SAM_LEDGER`, `SAM_BATCHES`, `SAM_CONVERSATIONS`, `SAM_ALERT_LOG`, `SAM_TALENT_POOL`, `SAM_TALENT_POOL_REPLIES` | state file paths, see *Data* | defaults under `.sam/` |
| `SAM_POLL_MS`, `SAM_TIMEOUT_MS`, `SAM_MAX_ATTEMPTS`, `SAM_MIN_COHORT`, `ASHBY_TIMEOUT_MS`, `ASHBY_MAX_CONCURRENCY` | tuning; defaults are fine | env |
| `SAM_TALENT_POOL_QUESTION`, `SAM_TALENT_POOL_EVERY` | the consent wording to match; seconds between talent-pool passes | env |
| `SAM_INVITE_SECRET`, `SAM_SMTP_URL`, `SAM_PUBLIC_URL`, `SAM_INVITE_FROM`, `SAM_CLIENT_NAME`, `SAM_INVITE_TEST_TO`, `SAM_INVITE_OUTBOX`, `SAM_INVITE_SINCE`, `SAM_CONSENT_PORT` | the email consent route, off | unset |
| `ASHBY_WEBHOOK_SECRET`, `ASHBY_API_URL`, `SAM_PORT`, `ASHBY_PORT`, `SAM_POOL_PORT`, `SAM_DEMO_APPLY_URL`, `SAM_DOSSIER_BASE` | offline demo and simulators only | — |

---

## Data

Everything is JSON Lines under `.sam/`, one record per line. Exporting is copying the files. Keep
`.sam/` on a persistent volume and back it up — it is excluded from git and from
`npm run package`.

| File | Holds | If it is lost |
|---|---|---|
| `ledger.jsonl` | who was delivered, per candidate + job, and which writes landed; failure counts | **everyone is written again** — a second note and PDF on every record, which Ashby cannot delete |
| `sam-batches.jsonl` | each batch sent to Sam: its people and Ashby application ids, and when it was delivered | a late callback can no longer find its people; the next sweep re-sends them, and Sam returns the stored scores |
| `conversations.jsonl` | questions Sam asked on a note, and recruiters' answers | questions asked again, replies acknowledged again |
| `talent-pool.jsonl`, `talent-pool-replies.jsonl` | consent answers read, profiles sent | people re-sent; email consent clicks gone for good |
| `.alerts.jsonl` (repo root) | every alert raised | nothing beyond history |

Older files in `.sam/` (`demo*.jsonl`, `final.jsonl`, `samrun*.jsonl`, `pdftest.jsonl`,
`backup-2026-10-23/`) are from earlier demo runs and can be archived.

**Sandbox test data.**

- **Jobs:** 10 in the org. Five are enrolled (*Sam Grading: Yes*): Frontend Engineer, Backend
  Engineer, Director of Platform Engineering, Recruiter and Account Executive. Head of Testing is a
  draft with no posting. Only the Account Executive form has the consent question.
- **Candidates:** 52 applications, of which 12 are active on enrolled jobs.
- **Sent to Sam and written back (8):** Edwardo Lockman, Efren Schowalter, Aylin King, Vivianne
  Bogan, Jamar Herzog, Jim Halpert, Creed Fraudster and Casey Rehearsal.
- **Not sent yet (4):** Talent Pool Demo Yes, Talent Pool Demo No and Morgan Example are synthetic
  test candidates. **Rishit Agnihotri** is Rishit's own application, deliberately left out.
- **Made by us, with synthetic résumés:** Talent Pool Demo Yes, Talent Pool Demo No, Morgan
  Example and Casey Rehearsal, all through `scripts/sandbox-apply.js` or its earlier copy.
- **On Sam's side, from API probes:** a probe job, `source_job_id: probe-ae-1201`, and synthetic
  applicants whose ids start with `probe-`. All safe to delete.

---

## Design and documents

- **Answers to the endpoint and client-flow questions:**
  - [docs/sam-endpoint-brief.md](docs/sam-endpoint-brief.md), section *Checked against the live endpoint*: every capability, tested.
  - [docs/ashby-capabilities.md](docs/ashby-capabilities.md), section *Answered 1 Dec 2026*: the consent question, webhooks, permissions, the candidate list, connecting, plan limits.
- **Contracts:**
  - [docs/sam-payload-spec.md](docs/sam-payload-spec.md)
  - [docs/sam-engine-contract.md](docs/sam-engine-contract.md). Two lines there are stale: form answers *are* readable, and clearing a field with `null` is accepted.
  - [docs/talent-pool-contract.md](docs/talent-pool-contract.md)
- **Demo:**
  - [docs/demo-script.md](docs/demo-script.md)
  - [DEMO.md](DEMO.md), the offline demo
  - [docs/talent-pool-opt-in.html](docs/talent-pool-opt-in.html)
  - [docs/talent-pool-plan.html](docs/talent-pool-plan.html)
  - [docs/build-record.html](docs/build-record.html)
- **Mockups:**
  - The talent-pool page: `npm run talent-pool:demo` → `localhost:3199`.
  - Mockups of the *Connect Ashby* page, Sam's jobs page and the scannable candidate list are in [docs/loom-mockups.html](docs/loom-mockups.html).
- **Recordings:** the client-path walkthrough, https://www.loom.com/share/6c2f6fa599f1447782d13266b6b534b0

**Ideas for the client flow**

1. **A Sam-side *Connect Ashby* page.** Paste the key, check its permissions, and create Sam's
   fields and tags. The provisioning is `provisionCustomFields()`. The client's only manual steps
   would then be making the key and adding the consent question.
2. **A `⭐ Sam · Queued` tag.** Added when someone enters the queue and removed when they are
   graded (`candidate.removeTag` works with this key). Recruiters could then see at a glance who
   Sam has not analysed yet.
3. **A sortable list.** Check whether *Add Column* on a job's Application Review offers Sam's
   fields. If it doesn't, write candidate-level copies and keep one Project per job, where
   custom-field columns do show. That needs a rule for a candidate who is in two jobs.
4. **Preset the toggle in Ashby job templates,** so every new job starts with Sam Grading on.
5. **Use the `applicationSubmit` webhook as a trigger** to read a new application at once,
   instead of waiting for the next sweep. The webhook carries no answers, so the read is still
   needed.

---

## Known bugs, workarounds and fragile spots

- **Sam's batches never start.** Workaround: score one at a time after 2 minutes. Safe because Sam
  never scores a person twice on a job.
- **Ashby lags.**
  - The application list lags a submission by seconds.
  - A ticked job field shows through the API about a minute later.
  - A newly created custom field refuses writes for about a minute.
- **Nothing Ashby holds can be deleted by API: notes, files, candidates.** A wrong write needs a
  person to remove it by hand. The ledger is what keeps that from happening.
- **A person who fails three times stops being retried until somebody looks.** For example, a
  scanned résumé. An alert fires when that happens.
- **`npm run talent-pool -- --send` targets `/api/v1/talent-pool/profiles`, which Sam never
  built (404).** Sam now takes consent as `consent_question_id` on the job plus `answers` on each
  applicant. The separate talent-pool push is probably superseded and can be retired once Sam
  confirms.

---

## Anything missing for the note or PDF, or that Ashby won't let us write

**For Sam:**

1. **Batches never start.** Every batch sent since 1 Dec is still `queued`, with
   `started_at: null`:
   - `242e3d69-968d-4d8a-80a5-6b38660eec55`
   - `8ee91639-5ec9-4973-85ec-902b1d5212bd`
   - `5e9d9f42-84b0-45f3-bd90-7625887c3c63`
2. **`schema_version` is only on the snapshot.** It is missing from the job, batch-status and
   error responses.
3. **A snapshot carries no `snapshot_id` of its own.** We match it to its result row by the last
   segment of `assets.snapshot_url`. Adding `snapshot_id` would make that explicit.
4. **Nothing is missing for the note or the PDF.** Both hosted links open without a token, which
   is what a recruiter clicking from Ashby needs.

**Ashby won't let us:**

- add a question to an application form
- delete a note, a file or a candidate
- create a Project (`project.create` returns 403)
- make a custom field required or limited to some jobs
- archive a custom field
- sort the job's candidate list by a custom field (as far as Ashby documents)

## Learned about Ashby's API that is not in its docs

- **Errors come back as HTTP 200.** Validation errors return 200 with `success: false`.
- **List endpoints silently ignore filters they don't support,** such as `customFieldFilters`, and
  still report success.
- **`createdAfter` needs epoch milliseconds.** An ISO string is refused, at HTTP 200.
- **Job descriptions and job custom fields:**
  - `job.info` has no description. The text is `jobPosting.info.descriptionPlain`.
  - `jobPosting.info` takes `jobPostingId`; sending `id` fails.
  - `job.list` returns `customFields: []` and refuses `expand`. Only `job.info` carries a job's
    field values.
- **Form answers are readable,** through `application.info` with
  `expand: ["applicationFormSubmissions"]`.
  - A submission carries no timestamp.
  - The response also exposes the submitter's IP address and user agent.
  - Applying again with the same email adds a submission to the *same* application, newest first,
    and moves `updatedAt`.
- **Notes:**
  - Tables, `<hr>` and headings don't render; bold, italics, code, links and lists do.
  - `listNotes` returns flattened plain text, newest first.
- **Files:**
  - Uploading is a presigned S3 **POST** whose policy needs a `Content-Type` that Ashby leaves out
    of `fields`. Without it S3 returns a bare 403.
  - `file.info` needs the opaque `fileHandle`.
- **Custom fields:** `null`, `""` and `0` are all accepted when clearing one, and the field stays
  present.
- **`candidate.update`:**
  - It geocodes a city.
  - An unknown place returns 200 and leaves the location unchanged.
  - A phone number becomes the primary phone.
- **Rate limit:** 1,000 requests per fixed minute, shown in `x-ratelimit-*` headers. A 429 has
  never been seen.
- **Line by line,** with sources: [docs/ashby-capabilities.md](docs/ashby-capabilities.md),
  [docs/stress-test-report.md](docs/stress-test-report.md), and the comments in
  `sam-integration/endpoints/`.

## What I'd do with another week

1. **Host it on a Sam account:** a schedule, the receiver behind HTTPS, and `.sam/` on a volume.
   Then watch one real callback arrive once Sam's batches run.
2. **Once batches run, verify** per-applicant isolation, cohort ranking and callback retries live.
3. **Build the `⭐ Sam · Queued` tag,** and settle the sortable-list question in the UI.
4. **Retire** `sweep-once.js`, the local scorer, and the talent-pool push, if Sam confirms
   consent now travels with the job and the answers.
5. **Re-issue the Ashby key** with the three permissions above and nothing else.
