# Talent pool: the candidate's opt-in, end to end

A candidate who says yes to Sam considering them for other roles is sent to Sam's talent pool,
where Sam keeps their profile and grades what they are good and bad at — for roles beyond the
one they applied to. Nobody else is sent. They can say yes in either of two ways:

- **On the application form — the route we are going with.** The client adds the Yes/No
  question *"Let Sam consider me for other roles"* in Ashby's form editor, once; the candidate
  answers it when they apply.
- **By email — the alternative, off unless `--invite` is given.** After they apply, Sam emails
  them once: *"Can Sam consider you for other roles?"* Their click on a page we serve is the
  answer. Anyone answered on a form is never emailed.

The visual is [`talent-pool-opt-in.html`](talent-pool-opt-in.html) (it shows the form route).

| Piece | Owner | State |
|---|---|---|
| Yes/No question on the application form | the client, in Ashby's form editor | one-time setup, by hand |
| The invitation email and the consent page (alternative) | this repo | built, tested, run end to end against the Ashby sandbox; off by default |
| Reading the answer, building the profile, sending, retries, merges, deletions | this repo | built, tested, preflighted |
| `PUT` / `DELETE /api/v1/talent-pool/profiles` | Sam | **not live** — 404 on 2026-11-05 |
| Grading the profile on strengths and gaps | Sam | Sam's engine |

---

## For Sam's team: the two calls to accept

Both use the same bearer token as `/api/v1/jobs`.

### `PUT /api/v1/talent-pool/profiles`

An **upsert keyed on `key`**. The same person applying twice sends the same key with their
newest answers and résumé; that must update one profile, never create a second.

```json
{
  "key": "ashby:acme:5b1f…",
  "source_system": "ashby",
  "source_company_id": "acme",
  "source_person_id": "5b1f…",
  "person_name": "Jordan Example",
  "emails": ["jordan@example.com"],
  "phones": ["+1 555 0100"],
  "links": ["https://www.linkedin.com/in/jordan-example/"],
  "location": "Austin, TX",
  "consent": {
    "question": "Can Sam consider you for other roles?",
    "answered_yes": true,
    "answered_at": "2026-10-01T14:02:11.000Z",
    "application_id": "0947…",
    "via": "email"
  },
  "applied_for": { "source_job_id": "0a17…", "title": "Sales Account Executive", "application_id": "0947…" },
  "answers": [
    { "path": "years_of_experience", "title": "Years of Experience", "type": "Number", "value": 6 },
    { "path": "needs_visa_sponsorship", "title": "Do you need visa sponsorship?", "type": "Boolean", "value": false }
  ],
  "resume": { "filename": "jordan_example.pdf", "content_type": "application/pdf", "sha256": "cb1f…", "base64": "JVBERi0x…" }
}
```

- `consent.via` is `email` (they clicked Yes on our page; `answered_at` is the click) or
  `application_form` (they ticked the form question; `answered_at` is when they applied).
  `consent.question` is the exact wording they said yes to.
- `resume` is `null` when the candidate has no résumé on file. Their answers are still worth keeping.
- `content_type` is PDF or Word. The bytes are the candidate's own file, untouched.
- Answer 2xx on success. A 4xx is treated as a rejected payload and retried at most 3 times
  before a person is alerted; a 5xx or timeout is retried.

### `DELETE /api/v1/talent-pool/profiles/{key}`

Sent when the person answers **No** on a later application, is **merged** into another
candidate in Ashby, or is **deleted** in Ashby. A **404 is fine** — "not in the pool" is the
goal, and it is already true.

### Never sent

IP address and browser, the hiring team and recruiter, whether they were rejected and why,
the client's private custom fields and tags, and Sam's own earlier Snapshots. The profile is
built field by field from an allowlist ([`applicationForm.js`](../sam-integration/ingest/applicationForm.js)),
never by deleting from what Ashby returned.

---

## The email route

**Who is emailed.** Someone whose application form did not ask the question, who applied
themselves (the application has a form submission — a candidate a recruiter sourced or imported
is never told "thanks for applying"), who has not answered on a form, and who applied **after
invitations were first switched on**. The first `--invite` run records that moment, so a
client's existing pipeline is never mailed. `SAM_INVITE_SINCE=<date>` reaches back, deliberately.

**Once per person.** Per candidate and per address: two Ashby records sharing one inbox get one
email, and a repeat applicant is not asked again. A mailbox the mail server refuses outright is
recorded and not retried; a temporary failure is retried up to 3 times, then raised as an alert.

**The link records nothing.** Mail scanners open every link before the person does, so the link
opens a page, and only pressing *Yes, consider me* or *No thanks* records an answer. The link is
HMAC-signed over the company and the application — no name or email in it — so the page holds no
Ashby key and a guessed or edited link is refused. They can change their answer at any time
with the same link; the newest answer wins, against a form answer too.

**What is kept about the click:** the answer, the application, and the time. Not the IP address
or the browser. Answers are appended to `.sam/talent-pool-replies.jsonl`.

**What it says.** Subject *Can Sam consider you for other roles?* — thanks them for applying for
the job by name; asks; says what Sam keeps if they say yes; says that no reply keeps nothing and
that their application is not affected either way. Signed "Sam, on behalf of `SAM_CLIENT_NAME`",
or "Sam" if unset. The page and the email are in `delivery/invite.js` and `consentServer.js`.

## Running it in production

**1. Email.** Any SMTP service (Postmark, SendGrid, SES, Resend, Google Workspace). The sending
domain needs its SPF and DKIM records set up in that service, or the mail lands in spam.

**2. The consent page.** A small server, public over HTTPS:

```
SAM_INVITE_SECRET=<same secret> SAM_TALENT_POOL_REPLIES=<shared volume>/talent-pool-replies.jsonl \
  SAM_CONSENT_PORT=3002 npm run consent
```

It must write to the same replies file the pass reads (same machine, or a shared volume).

**3. Settings** for the pass:

| Variable | |
|---|---|
| `SAM_COMPANY_ID` | the client; scopes every profile key and every link |
| `SAM_PUBLIC_URL` | where the consent page is served, e.g. `https://talent.launchsam.com` |
| `SAM_INVITE_SECRET` | 32+ random characters, the same on the page and the pass (`openssl rand -base64 32`) |
| `SAM_INVITE_FROM` | e.g. `Sam <talent@launchsam.com>` |
| `SAM_SMTP_URL` | e.g. `smtps://user:pass@smtp.postmarkapp.com:465` |
| `SAM_CLIENT_NAME` | optional: "Sam, on behalf of …" |
| `SAM_INVITE_TEST_TO` | sandbox only: every invitation goes to this one address instead |
| `SAM_INVITE_OUTBOX` | instead of `SAM_SMTP_URL`: write the emails to a folder, send nothing |

The pass refuses to start with any of these missing, and names all of them.

**4. Schedule.** Every few minutes:

```
ASHBY_LIVE=1 npm run talent-pool -- --invite            # until Sam's talent-pool endpoint is live
ASHBY_LIVE=1 npm run talent-pool -- --invite --send     # once it is
```

`--invite` emails and collects answers; the Yes answers wait safely in the replies file until a
run with `--send` delivers them. With neither flag it is a dry run of the form route: it writes
every profile it would send to `.sam/talent-pool-preview/` and emails nobody. To read the
invitations before any go out, run `--invite` with `SAM_INVITE_OUTBOX` set instead of an SMTP URL.

**Before the first real run**, run once against the sandbox with `SAM_INVITE_TEST_TO` set to
your own address, click the link, and check the answer arrives.

## The form route

**Client setup, once.** In Ashby's application-form editor, add a **Yes/No** question worded
`Let Sam consider me for other roles`. Ashby's API cannot add form questions, so this is done by
hand. Case, spacing and punctuation don't matter (a trailing `?` is fine); the words do. A
different wording works if `SAM_TALENT_POOL_QUESTION` is set to match.

**Add it to every form in use.** A job posting uses either the organisation's default form or a
form of its own, so the question goes on the default form and on each custom form. A posting
whose form lacks it shows up in the dry run as *not asked* — those candidates are never sent.

**Optional or required both work.** A candidate who skips an optional question is read as not
consenting, never as a Yes.

**Run** every few minutes:

```
ASHBY_LIVE=1 npm run talent-pool            # dry run: who said Yes, and the profile Sam would get
ASHBY_LIVE=1 npm run talent-pool -- --send  # once Sam's talent-pool endpoint is live
```

Or, instead of cron, one long-running worker: `ASHBY_LIVE=1 npm run talent-pool -- --send --watch`
runs a pass every `SAM_TALENT_POOL_EVERY` seconds (default 60), and a pass that fails is
reported and tried again on the next. `npm run talent-pool:demo` runs exactly that against the
sandbox, sending to a stand-in for Sam's endpoint on http://localhost:3199.

Only the Yes answers are sent. The run picks up a later No, a merge or a deletion on its own —
including a No given by applying to the same job again, which Ashby records on the same
application rather than as a new one. Ashby's application list can take a few seconds to show
that change, so it is acted on by the next run after it does.

## Either route

`SAM_COMPANY_ID` is required to send — every key is scoped to the client, and a default would
file two clients' candidates under one company. Running it often is safe:

- each application's form is read **once**, and again only when Ashby shows the application
  changed; a change that is not a new answer (a stage move) sends nothing
- a second run started while one is going is refused by a lock
- a failed send is retried next run, up to 3 times, then raised as an alert for a person
- an older Yes retried after a newer No is not acted on — their latest answer stands
- merges and deletions in Ashby are noticed by the next run, with no webhook needed; a
  deletion is acted on only when Ashby confirms `application_not_found`

State lives in `.sam/talent-pool.jsonl` (override with `SAM_TALENT_POOL`) and the answers in
`.sam/talent-pool-replies.jsonl` (`SAM_TALENT_POOL_REPLIES`). Keep both on a volume; losing the
first would email everyone again.

## Known limits

- **Bounces after acceptance.** A mail server that accepts the message and bounces it later is
  not read back; that person is simply never answered.
- **A crash between sending and recording** sends that one person a second email on the next
  run. The other order would lose their invitation instead.
- **A repeat applicant who already said yes by email** keeps the profile built from the
  application they first answered on; a later application does not refresh it.

- **Anonymised candidates.** Ashby's retention rules can anonymise a candidate rather than
  delete them. What an anonymised application looks like through the API has not been
  checked, so an anonymised candidate stays in the pool until that is confirmed.
- **Scale.** Each pass lists every application, the same as the sweep. Fine into the tens of
  thousands of applications; past that, list since the last run.
