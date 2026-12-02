# Stress test: Ashby integration and the Y/N reply loop

**22 October 2026** · sandbox org, simulator, and fault-injecting fakes

> A record of what was tested then. The simulator and `npm run preflight` it mentions were
> removed for production on 2 December 2026; they are kept at tag `archive/full-2026-12-02`.

## Summary

The Y/N loop did not work at all against real Ashby. Every reply sat at "waiting" forever,
because Sam stamped the question with its own clock *after* Ashby had already created the
note, and then ignored everything older than that stamp — including the question itself.
That is fixed and proven live: ask → `1Y 2N` → recorded → next questions asked → `1N` →
recorded against the right question.

The stress run also found ways to put **wrong data on a hiring record** (a colleague's "Yes"
confirming every open requirement under their name; one reply landing on two jobs), to
**duplicate writes** (five identical scorecards from one Ashby retry burst), and to **take the
server down** with one unauthenticated request. All of those are fixed. Each fix is covered by
a test that fails on the old code and passes on the new, or, for the load and burst results,
by re-running the same stress harness against the fixed code.

| | Found | Fixed and verified | Open |
|---|---|---|---|
| Critical | 8 | 8 | 0 |
| High | 14 | 14 | 0 |
| Medium | 13 | 13 | 0 |
| Low | 8 | 8 | 0 |

An independent review of the fixes then found six bugs in the new code itself, all fixed and
tested (see *Found in review*). Three things remain that can't be settled from code, listed at
the end. The biggest: **whether a reply typed in Ashby's UI comes back through the API**. That
needs one manual check in the sandbox, about five minutes.

## How it was tested

- **Live sandbox, read-only:** 304 calls to measure rate limits, paging and response shapes.
  No writes.
- **Live sandbox, end to end:** a test that posts a real scorecard, replies, collects, and
  checks the record (`test/live-replies.test.js`).
- **Client under faults:** a fake Ashby that throttles, times out, drops connections, cuts
  bodies off, and loses responses after committing writes.
- **Server under load:** 200 concurrent webhooks across 41 candidates, duplicate bursts,
  restarts mid-stream, and 24 kinds of hostile input.
- **Reply parsing:** a corpus of 193 replies recruiters plausibly write, each with the answer
  a careful human would record.

Every finding was reproduced on the original code before it was fixed. The same harness was
then re-run on the fixed code.

## What Ashby actually does (measured live)

- **Rate limit:** 1000 requests per fixed 60-second window, reported on every response as
  `x-ratelimit-limit`, `x-ratelimit-remaining`, and `x-ratelimit-reset` (epoch seconds). No
  429 was reached in 304 calls.
- **Latency:** p50 120–230 ms, p95 up to about 710 ms at 5–10 concurrent.
- **Notes come back as flattened plain text:** newest first, with list items turned into
  `- ` and `1. `. Lists page with a `nextCursor` (100 per page where measured).
- **Notes written by an API key** are authored by a user called "Testing_Key", with the email
  `customer-api-and-automation@ashbyhq.com`. That user is not in `user.list`, so a person's
  reply is always distinguishable from ours.
- **Asking for a candidate that doesn't exist** returns *success* with an empty list, not an
  error.
- **A `null` value clears a custom field.** This is verified live, and `Sam Confirmed` relies
  on it when an answer is taken back.

## Findings

### Critical — wrong data on a record, a feature that never works, or the service going down

| # | What happened | Now |
|---|---|---|
| 1 | **No reply was ever read.** The question was recorded 42–66 ms after Ashby created it, and the reader ignored everything older than the record, including the question. Confirmed on live notes. | Replies anchor on Ashby's own note id and timestamp. Passes live. |
| 2 | **A colleague's "Yes" confirmed every open requirement under their name.** So did call logs and prose with stray numbers: "Called 10/2 – no answer" recorded item 2 as *not evidenced*; "Round 1: yes, moving to onsite" recorded item 1 as *confirmed*. 30 of 63 non-answers in the corpus were recorded as answers. | The whole note must be an answer. Numbered answers (`1Y 2N`) stand alone; unnumbered ones must name Sam (`Sam Y`). The corpus now has 0 wrong readings (was 41). |
| 3 | **One reply was recorded against two jobs** when a candidate had applied to both. | A reply answers the Sam question directly above it. Quoting a reference (`sam:…`) addresses that conversation. |
| 4 | **Only the first reply was ever read.** A correction, or the second half of an answer, was silently lost. | Every reply is read, oldest first; a later answer to the same question wins. |
| 5 | **One candidate's Ashby error crashed the whole scheduled run** before any grading happened (exit code 1, nobody new delivered). | Each candidate is isolated. A failure raises an alert and is retried next pass. |
| 6 | **A rate-limited scorecard was swapped for a plain note with no questions**, while the questions were still recorded as asked against it. | Only a rejected HTML note falls back. Questions are recorded only for a note that shows them. |
| 7 | **One unauthenticated request killed the server:** `GET /dossier/%E0%A4%A`. | Malformed paths return 400, and no request can crash the process. |
| 8 | **Ashby retry bursts duplicated scorecards.** 5 concurrent copies of one event gave 5 identical notes. 200 concurrent webhooks gave 200 notes and 115 PDFs on 41 people. | 41 notes, 41 PDFs, 0 duplicates. Copies that arrive mid-processing get a 409 so Ashby retries. |

### High — duplicate writes, lost answers, misreadings

| # | What happened | Now |
|---|---|---|
| 9 | A webhook replayed after a server restart, or a second event for the same application, posted a **second scorecard and a second PDF**. | Sam looks for an identical scorecard before posting (one read). No duplicates. |
| 10 | **The Snapshot PDF was different every time it was rendered** (pdf-lib stamps the clock), so the attachment dedupe never matched. | Byte-identical across renders. |
| 11 | When Ashby was slow and the "did it land?" check also failed, the note was posted again anyway: **2–3 copies of the same scorecard**. | Sam stops and reports "outcome unknown"; the next pass delivers it if it is missing. *This reverses an earlier design choice; see Decisions below.* |
| 12 | The client threw away the "already on the record" result, so a scorecard whose response was lost had its **questions never recorded**, and replies to it were never read. | Fixed. A found note counts only if it matches this delivery letter for letter. Checked against Ashby's real flattening, live. |
| 13 | A 200 whose body was cut off was treated as a permanent failure: no retry, no check, and a **duplicate on the next pass**. | Treated as a transport fault: retried after checking. |
| 14 | A lost response on the acknowledgement note posted **duplicate acknowledgements**. | Deduplicated by a receipt naming the replies it answers. |
| 15 | **Two collection passes at once** (cron plus a manual run) both acknowledged the same reply. | Cross-process lock. |
| 16 | If the conversation store couldn't be written, every pass **re-acknowledged the same reply forever while reporting success**. | It fails loudly and posts nothing twice. |
| 17 | Hedges and negations were recorded as answers ("2: no idea", "N/A", "1 Y?", "Can't say 1 yes yet"). "yes to 1 no to 2" was recorded **inverted**, and "1Y 1N" silently took the last value. | All left open. A note that looks like an attempt gets one "couldn't read that" reply. |
| 18 | Sam's own "Reply 1Y 2N" hint, quoted or mentioned, was read as an answer. | Refused. |
| 19 | A reply that included the reference code was ignored. | Read, and addressed to that conversation. |
| 20 | **`npm test` and preflight wrote test and simulator data into the real `.sam` state** that live runs read, so a live run polled Ashby for people who don't exist. | Tests and preflight use throwaway state, and the leaked rows have been removed (backup kept). |
| 21 | The `Sam Confirmed` field showed raw ids (`q:2d08787a`) for answers from earlier rounds. | Shows the requirement name. |
| 22 | A signed webhook with a non-string id crashed the server. | Rejected with 400. |

### Medium — degraded under load or faults

| # | What happened | Now |
|---|---|---|
| 23 | No client-side throttle or jitter, and a 0.6 s retry budget against Ashby's 60 s window. 13–82% of a 200–500 call burst failed. | At most 8 requests in flight, jittered retries, pacing on `x-ratelimit-remaining`, and a 429 waits for the window to reset. |
| 24 | A `Retry-After` given as a date was ignored. | Honoured. |
| 25 | Pagination silently truncated when Ashby said "more" but sent no cursor, and a repeating cursor cost 500 requests. | Both are errors, the second after 2 requests. |
| 26 | Notes were read from the first page only. | Every page. |
| 27 | A re-delivery reshuffled the question numbers, so a reply typed against the old note landed on the wrong question. | Each reply resolves against the note it was typed under. |
| 28 | A re-scored candidate was read twice per pass, using the stale grading. | Latest delivery only. |
| 29 | A failed `Sam Confirmed` write was never retried. | Retried until it lands. |
| 30 | After a candidate merge, the questions stayed on the retired id, and the ledger move wasn't saved. | Both move with the person, and the move is saved. |
| 31 | A crash mid-write tore the state file, and the next row was lost with it. | Torn lines are isolated. |
| 32 | Answered and deleted candidates were polled forever: one call per candidate per pass, growing without bound. | A conversation stops being polled when its question is gone, or 14 days after everything is answered. |
| 33 | The simulator stamped every note 1970, so the loop couldn't be exercised against it. | Real timestamps. |
| 34 | Questions and the ledger used different keys when a job id was missing. | Same key. |
| 35 | The webhook server read the conversation file once, so it re-asked questions answered by the scheduled pass. | It re-reads when the file changes. |

### Low

| # | What happened | Now |
|---|---|---|
| 36 | Error messages dropped Ashby's reason and request id ("invalid_input"). | Includes "Invalid limit parameter [request 01M5…]". |
| 37 | Network failures read just "fetch failed". | Names the endpoint, the cause and the attempts. |
| 38 | `ASHBY_TIMEOUT_MS=30s` broke every call. | Falls back to 30 s. |
| 39 | A 200 that wasn't an Ashby envelope was retried 3×; a `null` body threw a TypeError. | One attempt, clear error. |
| 40 | The reply parser was quadratic on pathological input (100k `<` → 10 s). | Capped at 500 characters. |
| 41 | `npm run followup` crashed when nothing had been delivered yet. | Says so. |
| 42 | A test leaked custom-field writes to the default client. | Fixed. |
| 43 | A signed `null` body returned an internal TypeError message. | "Request body is not a webhook envelope." |

## Found in review of the fixes

A separate reviewer read the whole change and ran probes against it. It found bugs that the
fixes themselves introduced or left reachable. Each has a test that fails on the pre-review
code.

| What | Now |
|---|---|
| If a pass crashed between posting an acknowledgement and recording it, the next reply could be **recorded against the previous question**, and a second acknowledgement posted. | A reply under a Sam note with no recorded questions is held, never guessed. It is read once the record catches up. |
| The request timeout started while the call was **queued or waiting for the rate-limit window**, so a call that waited 30 s timed out before it was sent. | The clock starts when the request leaves. |
| A merge **replaced the surviving candidate's own conversation**, so replies under its notes were skipped. | The survivor's questions stand; only answers move. |
| A lock left by a previous process with the **same pid** (pid 1 in a restarted container) stopped collection forever. | Treated as stale. |
| Any note starting with "Sam" ("Sam Smith was great") got a **"reply not read" note** on the record. | Only "Sam" followed by an answer counts. |
| `Sam Confirmed` was **left saying "confirmed"** after every confirmation was taken back. | Cleared. |
| Smaller: `1/2 Y` read as two confirmations; a reference quoted in capitals was missed; a 429 with no headers backed off only 0.1–0.4 s. | Refused; matched; 5–10 s. |

## How to answer, as recruiters now see it

> Found out since? Reply in a new note on this candidate — **1Y 2N**, one Y or N per number,
> or **Sam Y** if they all check out — and Sam puts it on the record.

Read: `1Y 2N 3Y` · `1y2n3y` · `1: yes / 2: no` · `1 and 2 yes, 3 no` · `1-3 Y` · `#1 Y` ·
`Q1: yes` · `1✅ 2❌` · `Sam Y` · `@Sam all good` · `Sam Y N Y`.

Not read, and the person is told once: `2: no idea` · `1 Y?` · `1Y 2N, spoke to him Tuesday` ·
`1Y 1N` · `1Y 4Y` (no item 4) · a lone `Y` with no "Sam" (they're told exactly what to type).

## Decisions worth knowing about

- **No more blind re-posting when Ashby can't confirm a write landed.** Previously the note
  was posted again anyway, on the reasoning that a lost note was worse than a duplicate. Under
  stress that produced 2–3 copies of a scorecard, and Ashby has no note delete. The note is now
  delivered by the next pass instead: delayed, never lost, never doubled.
- **An unnumbered answer has to say "Sam".** A bare "Yes" in an activity feed is usually one
  colleague answering another. The cost: a recruiter who types just "Y" gets a one-time note
  telling them to write "Sam Y", rather than having it recorded.
- **Replies continue the conversation.** After an answer, Sam's acknowledgement asks the next
  open questions under the same reference, instead of waiting for a re-score.
- **A correction made after Sam has replied lands on the next questions.** A note answers the
  numbered list directly above it. Once Sam's acknowledgement asks the next three, `1N`
  means the new item 1. Correcting an earlier answer at that point needs the next grading, or a
  word with whoever runs the integration.
- **A reply from an Ashby user with no id** (e.g. a deleted account) is not recorded. Every
  answer has to be attributable to a named person.
- **One extra read per delivery.** Sam checks for an identical scorecard before posting. That
  costs about 0.1% of the rate-limit budget per candidate, and closes duplicate scorecards on
  every path found.

## Open

1. **Does a reply typed in Ashby's UI come back from the API?** Every live check posted
   replies through the API. If "reply" on a note in the UI creates a threaded comment that
   `candidate.listNotes` doesn't return, those replies are invisible to Sam. The hint now says
   *"Reply in a new note on this candidate"* to steer people to the path we know works.
   **To check:** in the sandbox, on Creed Fraudster, use the threaded reply on Sam's note to
   type `1Y 2N`; on Jamar Herzog, add a new note saying `1Y 2N`. Then run
   `ASHBY_LIVE=1 npm run followup` (read-only) and see which one Sam reads. The other
   candidates with open questions are Efren Schowalter, Aylin King, Vivianne Bogan and
   Edwardo Lockman. Skip Jim Halpert: the automated live test posts there, so a reply on Jim
   attaches to a test conversation.
2. **A real 429 was never observed.** The limit wasn't reached, so the client's 429 handling
   is built on the headers Ashby sends with every 200 and tested against a fake.
3. **Does Ashby retry a webhook after a 409?** The design assumes any non-2xx response is
   retried, which is the documented convention. Not observed.

The test and simulator rows that had leaked into the real `.sam` state have been removed. A
backup is in `.sam/backup-2026-10-23/`. What remains is the 7 real sandbox candidates.

## Reproduce

```
npm test                       # 268 pass, 1 skipped (the live one), ~7 s, no network
npm run preflight              # 37 end-to-end checks against the simulator
ASHBY_LIVE=1 ASHBY_LIVE_CANDIDATE_ID=<sandbox candidate> ASHBY_LIVE_APPLICATION_ID=<their application> npm run test:live
```

The live test writes about five notes to the candidate you name each run, and Ashby can't
delete them. Point it at a sandbox candidate only.
