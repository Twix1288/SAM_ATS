# Sam × Ashby integration

Reads applicants from a client's Ashby, sends them to Sam's scoring endpoint, and writes Sam's
Snapshot back onto each candidate in Ashby — a note linking Sam's page and PDF, the PDF itself,
nine fields and two tags — so a recruiter finds the analysis already there. It also reads each
applicant's answer to *"Let Sam consider me for other roles"* for Sam's talent pool.

```
sam-integration/   the integration: Ashby client, Sam client, delivery, ledger
scripts/           entry points — sam-run.js is the production loop
shared/            the Ashby contract: endpoints, field names, the consent question
ashby-simulator/   a stand-in Ashby, for the offline demo and tests        :3001
sam-simulator/     a stand-in for Sam's talent-pool API, for its demo      :3199
docs/              contracts, what Ashby allows, the demo script
```

Handing this over? Read [HANDOFF.md](HANDOFF.md).

## Install

Node 22 or later, then `npm install`. Credentials go in `.env` (values come from Ash, never from
this repo):

```
ASHBY_KEY=          # the client's Ashby API key
SAM_API_TOKEN=      # Sam's bearer token
SAM_API_BASE=https://app.launchsam.com
```

## Run it

```bash
ASHBY_LIVE=1 npm run sam                       # dry run: who would go to Sam; writes nothing to Ashby
ASHBY_LIVE=1 npm run sam -- --deliver          # score with Sam and write onto the Ashby records
ASHBY_LIVE=1 npm run sam -- --deliver --sync   # one person at a time: no batch, no callback
ASHBY_LIVE=1 npm run sam -- --deliver "--only=Casey Rehearsal"   # just these people, by name
ASHBY_LIVE=1 npm run sam:callback              # receives Sam's batch results (needs public HTTPS)
npm run verify:live                            # read-only checks against the real Ashby org
npm test                                       # no network, no real state
```

Nothing touches real Ashby without `ASHBY_LIVE=1` — the client refuses. The dry run still
registers the enrolled jobs with Sam, which is harmless: re-registering an unchanged job changes
nothing.

## Deploy

Not deployed yet. Production needs three things, on an account Sam owns:

1. **A schedule** running `npm run sam -- --deliver` every few hours (cron, or the host's
   scheduler). A run that starts while another is writing stops itself, by a lock.
2. **The callback receiver**, `npm run sam:callback`, always on behind public HTTPS, its URL set
   as `SAM_CALLBACK_URL` for the schedule. Without it, each run waits on its batches and polls.
3. **A persistent volume for `.sam/`.** The ledger there is what stops anyone being written
   twice; losing it would put a second note and PDF on every record, and Ashby cannot delete
   either.

## The offline demo

A stand-in Ashby and a local scorer, for showing the flow with no network. The local scoring is
demo scaffolding — grading is Sam's.

```bash
npm run ashby                        # terminal 1 — the stand-in Ashby
npm run serve                        # terminal 2 — the integration, scoring locally
npm run trigger -- --row 6           # terminal 3 — an application arrives
npm run preflight                    # the whole offline demo, end to end, in about a minute
```

Then open `http://localhost:3001` (the stand-in Ashby record) and
`http://localhost:3000/canvas/aditya_alapati`. [DEMO.md](DEMO.md) is the walkthrough script;
`npm run serve` keeps its state in `.sam/offline-demo/`, apart from the real ledger.

## Which role a candidate is scored against

`applicationSubmit` carries `data.application.job.id`, so Sam never guesses. Rubrics are
registered against an Ashby job id in `sam-integration/services/rubrics.js`, and an
application for an unregistered job is **refused with 422** rather than scored against
whichever rubric happens to be loaded — a score against the wrong job's requirements looks
exactly like a real one.

```bash
npm run trigger -- --row 6                 # Sales Account Executive → scored
npm run trigger -- --row 20 --job other    # Platform Engineer       → 422, declined
```

## The boundary that matters

Ashby is the system of record, not Sam.

```
ashby-simulator/        holds candidates, applications, files, notes, custom field values
  store.js                seeded with what Ashby knows at apply-time — identity + their resume
  ui.js                   Ashby's product UI, reading that store through Ashby's own endpoints
  mock_ashby_api.js       the write endpoints Sam calls, and the read endpoints the UI calls

sam-integration/        scores the candidate and calls Ashby's API. Owns no UI.
```

The UI calls `candidate.list`, `application.list`, `candidate.info`, `candidate.listNotes`,
`job.info`, `interviewStage.list` and `customField.list` — the same POST/Basic contract any
integration uses. It imports nothing from Sam, and there is a test that fails if it ever does.

**So a score can only appear on screen if a real write call actually landed it.** Before you
run the integration the Sam columns are empty and the feed says so; afterwards the values are
there because they are genuinely in Ashby. That is also why the demo is worth watching: the
page updates on its own, from Ashby, three seconds after the delivery completes.

## How a person gets from applying to having our result on their record

1. **`applicationSubmit`** fires. Envelope is `{ webhookActionId, action, data }`, signed
   `Ashby-Signature: sha256=<hex>` over the **raw** body — so the server runs on
   `node:http` rather than a body-parsing framework, because parsing then re-serialising
   changes the bytes and the HMAC can never match.
2. Signature verified, then `webhookActionId` checked against a seen-set. It persists
   across Ashby's retries, which makes it the idempotency key.
3. The candidate is scored against a rubric compiled from the job description. The whole
   pool is scored at boot, because "Top N% of pool" is only honest if everyone is ranked.
4. The Snapshot is rendered once, then delivered through the two shipping surfaces.

## What Sam writes into Ashby

Three surfaces, because a recruiter does three different things. All three land today —
no partner approval, no customer-side configuration.

**Two display versions**, separated by who does the rendering:

| | Version | Endpoint | Rendered by | Carries |
|---|---|---|---|---|
| **A** | Rich note in the feed | `candidate.createNote` | **Ashby**, in its house style | 67% |
| **B** | Snapshot as a document | `candidate.uploadFile` | **Sam**, exactly as designed | 90% |

A is read without a click; B keeps every pixel behind one. The note names the document, so
they are one path rather than two competing ones.

B ships as a single file: the Snapshot, then every document the candidate supplied, each
behind its own divider page. Ashby's Files list has no ordering and no way to say *read this
one first*, so separate documents would leave the reviewer to relate them for themselves.

The divider distinguishes what Sam **read** from what the candidate merely **submitted**.
The engine scores from the resume and the interview answers, so a cover letter it never
opened sits behind a page that says so — otherwise the document implies evidence the score
was never drawn from. One candidate in this pool attached one, which is how the distinction
earned its place.

35 of the 41 resumes are PDFs and merge page-for-page; the 6 Word documents are typeset from
their text. Formats that cannot be bound in at all are listed in the result rather than
dropped in silence, and the bound-in pages are capped so an unbounded upload cannot produce
an unbounded attachment.

**Plus a data layer**, which is not a display:

| | Write | Endpoint | The job it does |
|---|---|---|---|
| — | Scores in Ashby's fields | `customField.setValues` | Makes a graded candidate **searchable and filterable** |

> **Known assumption.** The mockup shows Sam's scores as sortable pipeline columns.
> Filtering by a custom field is documented; custom-field *columns* are documented for
> Projects only, and the sole documented column on Application Review is Ashby's own AI
> criteria percentage. See [docs/ashby-capabilities.md](docs/ashby-capabilities.md).

```
01  Verify and deduplicate
02  Resolve candidate and job
03  Score against the compiled rubric
04  Render the Snapshot                   → snapshot.pdf
05  Write scores into Ashby's fields      → DELIVERABLE 1 · dashboard scores
06  Append the Snapshot to their files    → DELIVERABLE 2 · attachment
07  Write the note that points at it      → DELIVERABLE 3 · rich note
08  Confirm all three landed              → delivery receipt
```

**The order matters.** Scores go first, so the candidate is sortable the moment anything
lands. The note goes last because it names the attachment — write it first and it links
to a document that does not exist yet.

**Partial delivery is handled, not hidden.** If one surface fails the others still go, the
note drops the attachment reference rather than advertising a file nobody can open, and the
run reports `partial` instead of claiming success:

```bash
ASHBY_FAIL=/candidate.uploadFile npm run ashby   # then trigger as usual
```

### The one surface we refuse

`candidate.uploadResume` writes the **resume slot** — the document the candidate uploaded
themselves. `candidate.uploadFile` gives the same PDF in the same viewer without risking it.

## Ashby contract

Read from [developers.ashbyhq.com](https://developers.ashbyhq.com), not assumed. Six
things in the original plan were wrong:

| Assumed | Verified |
|---|---|
| `candidateNote.create` | `candidate.createNote` |
| `application.created` webhook | `applicationSubmit` |
| `POST /api/candidate.uploadResume` | no `/api` prefix |
| notes are plain text only | notes accept `{ type: 'text/html', value }` |
| one `customField.setValue` per field | `customField.setValues` — concurrent single writes have a documented race |
| the Snapshot goes in the resume slot | `candidate.uploadFile`, so the candidate's own resume is never displaced |

Auth is Basic with the API key as username and an empty password. Files use the two-step
flow: `file.createFileUploadHandle` with `fileUploadContext: 'CandidateFiles'`, POST the bytes
to the presigned S3 URL with the policy fields plus `Content-Type`, then attach the handle.

## Known gaps

- **PDF text extraction reads 23 of 36 resumes.** Built on `node:zlib` because the brief
  forbids new dependencies. Subset-embedded CID fonts without a usable ToUnicode map
  produce glyph codes rather than characters; those are detected and dropped rather than
  returned as convincing-looking garbage. Career history renders when it parses and is
  omitted when it does not.
- **Scoring is deterministic and lexicon-based.** It will miss paraphrase a model would
  catch. Low confidence is surfaced rather than smoothed over, and the evidence-span
  interface takes a model later without touching any renderer.
- **Every pixel measurement in the mockup is an estimate.** Ashby publishes no
  dimensions. Region names, the tab list, the action bar and the location of custom
  fields are confirmed from their knowledge base; the sizes are not. All of it is in the
  questions list.

## Hand-back

- `npm run canvas` → the build record screens
- `scripts/questions.js` → 11 questions for Ashby, ordered by blast radius
- `npm run package` → zipped repo, excluding `node_modules`, caches and generated output
