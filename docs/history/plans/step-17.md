# Step 17: final polish (plan, written first)

Reads `CLAUDE.md`, `docs/plans/day4-roadmap.md` (row 17 and "Scope changes", D85's tidy plan), `docs/plans/step-16.md`
(and its "Reviewer answers"), 13c reviewer decisions 6 and 10 (`docs/plans/step-13.md`), D61 (the cooling-off), D81
(screenshot masking). Branch `feat/day4-17-polish`, from `main` at `7aa2cb6` (PR #11 merged). Per the step's request,
this plan is written first and the build follows it directly. Next free numbers: D87, mutant 19.

Proof level (the step's instruction): discovery masking is code outside the fleet core; the rest is scripts, moves and
docs. So `npm run test:fast` before each code commit, the full `npm test` once before the first push, `check:links`,
`npm audit` (reported, never `audit fix`), plus the runs this step re-takes, each with its own judge. The suite never
runs while a fleet is up.

## 1. Discovery masks its credentials (answer 2)

- Discovery's credentials become an option, `DiscoveryOptions.credentials` (`{ username, password }`), defaulting to
  the values the system prompt hard-coded until now (`operator` / `operator`, the mock bank's). The system prompt is
  built from it. The same values go to `WebSurface.launch({ maskValues })`, so every screenshot discovery takes, the
  first included, is masked by D81's code: the same per-element masks, the same fail-closed solid image. Nothing new
  in `WebSurface`.
- The screenshot sent to the model is the masked one: the model already holds the values (its prompt), and the
  image is also what evidence records. The accessibility snapshot and visible text it is sent are unchanged.
- **Testable without the API:** an optional `DiscoveryOptions.client` (anything with `messages.create`) replaces the
  Anthropic client; `ANTHROPIC_API_KEY` is only required when it is absent. Additive: the CLI passes neither.
- **Tests** (`src/agent/discoverMask.test.ts`, browser project): a scripted client drives discovery against the mock
  bank: type the User ID, type the password, log in, escalate. The four screenshots: the empty login page has no mask
  colour; the three after a credential is on screen (the typed User ID, both typed, "Signed in as operator") all
  have it. A run with other credentials values, which the page never shows, has none on the login page. No solid
  fallback image (`screenshotFullMasks`) in either.
- **Mutant 19:** discovery launches its surface without `maskValues`. `discoverMask.test.ts` must catch it.
- D87. REPO_NOTES (discovery is no longer "not covered").

## 2. The crash matrix enforces the screenshot rule (answer 5)

- `scripts/lib/screenshotRule.ts`, pure: given each scenario's verdict and its PNGs, keep every PNG of a failing
  scenario, plus one canonical passing scenario's: `after-submit` (12c's choice: the crash-after-Submit path the fleet
  exists for), or, when the run did not include it, the first passing scenario in run order. Every `run.jsonl`, log
  and JSON file is kept. Tested in `scripts/lib/screenshotRule.test.ts`.
- `scripts/crash-matrix.ts` applies it at the end of every run and writes `screenshots-pruned.txt` (12c's format:
  per scenario, deleted or kept, and the totals). `--keep-all-screenshots` turns it off for a debugging run; the file
  then says so.
- `npm run crash-matrix:prune -- <dir>` applies the same code to an existing run, reading each scenario's verdict
  from its `matrix.md`. It is run once on `evidence/step-16/crash-matrix/` (594 PNGs) before the tidy moves it.
- D88.

## 3. knip as a devDependency (answer 4)

`npm install --save-dev --save-exact knip@6.52.0 --before=2026-12-07` (D61: named, 7-day cooling-off; 6.52.0 is the
version Step 16's audit ran). `npm run deadcode` runs `knip` with the committed `knip.json`. A periodic audit, not a
CI gate. The lockfile diff and `npm audit` go in the evidence. D89.

## 4. The repo tidy (moves only, D85's plan)

**`scripts/tidy.ts`**, committed, with its pure parts in `scripts/lib/tidy.ts` (tested):
- one move table (old path → new path), applied with `git mv` only, so history follows every file; it refuses a
  dirty tree or a source that is missing, and nothing is deleted;
- then it rewrites every relative Markdown link and image in every tracked `.md` file: each link is resolved from
  its file's old place, the target mapped through the table, and written relative to the file's new place (anchors,
  queries, titles and trailing slashes kept). Links in code spans and fenced blocks are not links and are left.
  Script-written evidence Markdown is touched only where a link would otherwise break; the count is printed;
- it writes `docs/history/MOVES.md`, the whole table, so a path in an older record (a commit message, a code comment)
  can still be followed.

**The layout:**
- `evidence/proof/`: only what the README and `docs/FLEET_DESIGN.md` cite, without step or day names:
  `chaos-20-seeds/` (+ `chaos-20-seeds-recount/`), `crash-matrix-30s-10s/`, `crash-matrix-5s-2s/`, `breaker/`
  (the demo with and without the breaker, the drift demo, the two chaos runs with the breaker on), `load-test/`,
  `zombie-window-limit/`, `settle-vs-history-lag/`, `verify-bank-outage-30s/`, `bank-fault-kills-seed-41379566/` and
  `…-after-fix/`, `telemetry-failure/` (the stack stopped mid-chaos, the crash matrix with a dead collector), and,
  made new in this step, `observability/`, `mutation-check/` and `clean-clone-check/`.
- `evidence/history/`: everything else, names unchanged, with the old index as `evidence/history/README.md`.
- `evidence/README.md`: a new, short index: the proof folders, then a pointer to the history.
- `docs/history/`: `plans/` (every plan, this one included) and `REPO_NOTES.md`. `DECISIONS.md` stays in `docs/`.

**`check:links`** then checks `README.md`, `REPORT.md`, every `.md` under `docs/` (history included) and
`evidence/README.md`. It also enforces the README rule on the public docs (`README.md`, `REPORT.md`,
`docs/FLEET_DESIGN.md`, `docs/OPERATING.md`, `docs/CAPABILITIES.md`): no linked path with a step or day name in it.
`DECISIONS.md` and the history are dated records and keep their names.

**What else follows the move:**
- two tests read committed evidence files (`src/chaos/attribution.test.ts`, `scripts/lib/evidenceRedaction.test.ts`):
  their paths are updated;
- scripts whose default `--out` is a step folder (`observability-proof`, `breaker-demo`, `evidence-queue`,
  `evidence-tenant-confidence`) get defaults without step names, and the chaos tally's pointer text names the proof
  folders;
- `CLAUDE.md`'s references (the plans, REPO_NOTES, the layout);
- **not** the ~135 code comments that cite `docs/plans/…` or `docs/REPO_NOTES.md`: 107 files, many in the fleet core,
  where even a comment change carries the full proof. `docs/history/MOVES.md` maps each. Open question 1.

D90.

## 5. The final proof screenshots (13c decisions 6 and 10)

On the final code, committed, so the stamp is clean (no `+dirty`):
- **The trace picker** (`scripts/lib/proofPick.ts`) also judges whether worker A's `commit.intent` span survived, and
  ranks first the jobs whose trace shows BOTH A's `commit.intent` and A's Submit `capability.step`. The proof script
  requires such a job (else: rerun with a new drawn seed), so the picture shows A reach Submit, die, then B verify
  `already_done`. `--accept-partial-trace` relaxes it, and `pick.json` records which. Tests in `proofPick.test.ts`.
- **The dashboard later in the run:** taken while the chaos run is still going, once Prometheus counts at least 4
  worker crashes and 4 recoveries since the start (`--dashboard-min-crashes`, `--dashboard-min-recoveries`), not at
  the first kill. The answers are saved beside it, as before.
- One run, `npm run observability-proof -- --out evidence/proof/observability`, the observability stack up. Its
  `README.md` is written from `proof.txt`, `pick.json` and the chaos `check.txt`. The README's two images are
  replaced, and the docs that cite "the canonical run" (FLEET_DESIGN, OPERATING's memory table) move to its numbers.
- D91.

## 6. The mutation check, 19 mutants

`npm run mutation-check -- --out evidence/proof/mutation-check` on the final code (mutant 19 is new, so the README's
number is re-taken, not carried over). Step 16's 18/18 stays in `evidence/history/step-16/`.

## 7. README, REPORT, numbers

- **README final pass:** the final numbers from `evidence/proof/` (the crash matrix, the mutation check, the load
  test, the breaker before/after, the clean clone), a one-line "Resume summary", no step/day name in any linked path,
  ~150–180 lines.
- **REPORT.md refreshed:** the single-process paragraph (now a fleet; FLEET_DESIGN linked), approvals bound to
  version and digest (not "keyed purely by id"), three tenants, discovery's masking, evidence paths as links, no step
  names; the desktop design stays.
- **`docs/history/final-numbers.md`:** every headline number, each with its evidence link, for the demo slide.

## 8. The clean-clone check

After the first push: a fresh clone of `feat/day4-17-polish` from GitHub into a new folder outside the repo, the
README's Quickstart verbatim (the clone gains `--branch`), split into commands under the session's time limit, chaos
in the background with its log polled, then Grafana and Jaeger checked. Recorded in
`evidence/proof/clean-clone-check/` (each command's log, exit code and wall time, the versions, the chaos run
copied unchanged); the evidence credential gate over it.

## 9. The `fleet/day-1` branch

Not deleted. A grep of the repo (tracked files) and the docs for the branch name and its URL; the list goes in the
handoff, for the reviewer's separate approval.

## Commits (planned order)

1. This plan and the Step 16 answers (`check:links`).
2. Discovery masking and its test (`test:fast`).
3. Mutant 19 (`test:fast`; `mutation-check --only 19`).
4. The screenshot rule in the crash matrix (`test:fast`).
5. Evidence: `evidence/step-16/crash-matrix/` pruned by it.
6. knip as a devDependency (`test:fast`, `npm audit`).
7. The tidy script and the extended `check:links` (`test:fast`).
8. The tidy itself: the moves, the link rewrites, the two tests' paths (`test:fast`, `check:links`).
9. Script defaults and `CLAUDE.md` (`test:fast`).
10. The trace picker and the later dashboard (`test:fast`).
11. Evidence: the observability proof; the mutation check.
12. Docs: README, REPORT, FLEET_DESIGN, OPERATING, DECISIONS D87–D91, REPO_NOTES, the evidence index.
13. `npm test` once, typecheck, `npm audit`, `check:links`; push.
14. Evidence: the clean-clone check; `final-numbers.md`; this plan's "Built" section (`check:links`); push.

Then open the PR into `main` ("docs: final polish: tidy evidence, final proof, README"), report its four required
checks and the handoff. Not merged.

## Built (2026-12-14)

All eight items, in the planned order; nothing deleted; the `fleet/day-1` branch kept. Where the build left the plan:

- **Section 5, the dashboard trigger.** "4 worker crashes and 4 recoveries" did not survive contact. Prometheus
  `increase()` cannot see a counter series that first appears at 1 (attempt 1); `rote_recoveries_total` counts verify
  decisions only, a few per run (attempt 2). Built: 4 kills counted from the chaos run's own event lines, 3 recovered
  crashes (`rote_worker_crashes_total`) and 1 verify decision, each counter read as the larger of two lower bounds.
- **Section 5, the trace.** The full story (A's intent and Submit) was made a requirement; it is close to impossible,
  because the Submit's span ends only when the confirmation page shows and the job completes inside the 500 ms export
  delay. 0 of the first 4 qualifying traces had it. Built as asked: the pick *prefers* it and *requires* the intent.
  `--jobs` and `--duration` are passed to the chaos run; the proof ran 300 transfers over 450 s, after attempts 5–9 at
  100 jobs had no qualifying job. Attempt 12 passed, and its pick shows both the intent and the Submit.
- **A finding, not fixed (attempt 10).** The chaos run failed on 13 unexplained orphan spans while the ledger read
  300/300 ok: the worker that recovered a job was killed 751 ms after its recovery write, inside its own export window,
  so the holder span it synthesized was lost. D71's rule never explains a `crashed` row. Open question 1.
- **Not planned, fixed at the cause.**
  - `gitCommitStamp` read the tidy's 11,230 staged renames as "unknown" (a 1 MiB `execFile` buffer); now 256 MiB.
  - The evidence credential gate read every rename as new evidence and flagged the 37 pre-D67 `worker-inspect.json`
    files the tidy moved; pure renames are now skipped (D90 amendment).
  - `check:links` fails a public doc that links a step or day path (D90).
- **The clean-clone check** passed. `cp` under `cmd.exe` fails (no `cp` there); it ran in PowerShell, as before.
  The first Jaeger probe used a search URL without a time range, which Jaeger 2.23 refuses (and the probe printed PASS
  anyway); a second probe takes the README's path (choose the service, Find Traces) and lists 20 traces.

**Proof.** `test:fast` before every code commit (logs 01–15; run 06 failed on the stamp bug, rerun 07 passed); the full
`npm test` once before pushing: 96 files, 1052 passed (log 16); typecheck clean; `npm audit` 0 vulnerabilities;
`check:links` OK; the mutation check 19/19 on `849acd4` (no product code changed after it); 12 observability-proof
attempts, the last one PASS; the clean-clone check PASS. Evidence: `evidence/history/step-17/README.md`,
`evidence/proof/{observability,mutation-check,clean-clone-check}/`. The numbers file: `docs/history/final-numbers.md`.

**Open questions for the reviewer.**
1. Should D71's orphan rule explain an orphan under a `crashed` row when the worker that recovered it was killed
   within the export window after its recovery write? Today such a run fails (attempt 10).
2. `evidence/history/step-14/crash-matrix/` and `evidence/proof/telemetry-failure/crash-matrix-telemetry-dead/` still
   hold 594 screenshots each, from before the rule: prune them too (`npm run crash-matrix:prune`)?
3. About 135 code comments still cite pre-tidy paths (`docs/plans/…`, `docs/REPO_NOTES.md`, `evidence/step-NN/…`),
   many in fleet-core files; `docs/history/MOVES.md` maps them. Rewrite them in a fleet-core step, or leave them?
4. The `fleet/day-1` branch: fully merged (0 commits ahead of `main`), unprotected, no link or CI trigger names it;
   27 plain-text mentions in 16 dated files (plans 03–11 and 17, the roadmap, DECISIONS, REPO_NOTES, three evidence
   READMEs). Approve its deletion?
