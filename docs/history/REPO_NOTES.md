# Repo notes — read before Day 1 of the fleet build

Written after reading the whole codebase and running it, before any fleet code. Answers the seven
"Starting point" questions in the 4-day build brief, then lists where the repo disagrees with the
brief and how the plan adjusts. Where the two disagree, the repo wins.

Baseline at the time of writing: `npx vitest run` → **13 files, 83 tests, 83 passing** (commit
`HEAD` of `main`, 2026-10-29).

Re-verified 2026-11-09 on the builder's Windows machine, `npm test` run twice back to back:

| Run | Result |
| --- | --- |
| 1 | 13 files, **82 passed, 1 failed** (83) — `replay.test.ts` test (e), see "Known flake" |
| 2 | 13 files, **83 passed** (83) |

## Known flake: `page.screenshot` under parallel browsers

`src/replay/replay.test.ts` test (e) ("risky action without approveRisky returns needs_human…")
intermittently fails with `page.screenshot: Protocol error (Page.captureScreenshot): Unable to
capture screenshot`. Seen twice on Windows: once in an earlier full run, and again in run 1 on
2026-11-09 (stack: `WebSurface.perceive` at `src/surface/webSurface.ts:107` ← `runReplay` at
`src/replay/replay.ts:248` ← test line 149). It passes alone and in the next full run. Cause is
not proven; the working theory is that vitest runs test files in parallel, each launching its own
headless Chromium, and a busy machine drops a `Page.captureScreenshot` call.

**Why it matters for the fleet:** `perceive()` takes a full screenshot *after every step*
(`replay.ts:248`, inside the act loop), and a screenshot failure is not handled anywhere — it
throws out of `runReplay`. A fleet runs many browsers at once, so this will not be rare. For a job
that throws mid-run it is harmless before the commit intent, but a throw *after* the irreversible
click would look like a crash at the worst moment.

**Measured and fixed (Step 3, 2026-11-09).** By then the suite was 125 tests and the flake had
spread beyond test (e):

| | Full runs | Result |
| --- | --- | --- |
| Before, unpatched (reviewer's runs) | 4 | **4 of 4 failed**, 2–5 tests each, every one `page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot` |
| Reviewer's trial patch with a retry | 6 | 6 of 6 passed 125/125; 1–3 retries per run, every one succeeded on its first retry |
| After, this fix (`npm test` ×10 back to back) | 10 | **10 of 10 passed**, 16 files, 128/128 each (125 + 3 new unit tests); `evidence/screenshot-flake-fix/npm-test-x10.txt` |

The retry counter is not yet logged anywhere, so these 10 runs show the suite is green but not how
many retries fired in them; the fleet's metrics will expose `screenshotRetries`.

**Cause:** a transient Chromium hiccup under CPU load. vitest runs test files in parallel, each
with its own headless Chromium, and a loaded machine occasionally drops a `Page.captureScreenshot`
call. Pre-existing; not caused by Step 2. **Fix:** `WebSurface.perceive()` retries
`page.screenshot()` up to 3 attempts in total, only when the message matches
`/Unable to capture screenshot/`, with 100 ms × attempt backoff; any other error, or a third
failure, throws as before. Retries are counted on the surface (`screenshotRetries`) so the fleet can
report them as a metric. Unit tests: `src/surface/webSurface.test.ts`. Rationale: D8.

## Known limitations

Recorded as found; each names its planned fix or the step that owns it.

1. ~~**Screenshots show "Signed in as <username>".**~~ **Fixed in Step 16 (D81).** The member-lookup page
   (`renderHome`) prints the operator's username, and replay screenshots every step into evidence. Replay now masks
   every value of the capability's `redact: true` inputs out of every screenshot (Playwright's `mask`, magenta
   `#FF00FF`), fail closed: if the mask cannot be shown to cover the value, the screenshot is a solid magenta image of
   the viewport. Not covered, each a solid image or a known gap: text in a `<canvas>`, CSS `::before`/`::after`
   content, closed shadow roots (gaps); an ancestor that clips the value's overflow (solid image). ~~Discovery's
   screenshots are not masked (no capability yet, so no redacted inputs): an open question in Step 16.~~ **Discovery
   too since Step 17 (D87):** it masks the login it is given (`DiscoveryOptions.credentials`) from its first
   screenshot, and the model is sent the masked image.
2. **The artifact input schema has no non-empty / min-length constraint.** `TypedParamSchema` is
   `{name, type, required, description, redact}`, and `inputsToZodSchema` maps `string` to a plain
   `z.string()`. So `""` passes validation and reaches the browser. Measured (Step 4): an empty
   `toMemberId` or `amount` is now the `REQUIRED_FIELD_MISSING` business outcome (the bank's
   "… is required."). An empty `memberId` searches for nothing; the bank redirects to `/member/`,
   which has no route (Express's default 404, "Cannot GET /member/"), and replay fails at step-06
   (no Transfer button), before Submit. Fixing this needs a schema change (e.g. `minLength` on
   `TypedParam`), not made here; it belongs in a reviewed schema step.
3. **Business-outcome recognizers are scoped by CSS, not semantics** (D14). The transfer and lookup
   outcomes are `elementPresent` on `.msg1.err:has-text("…")`. The existing schema could do this
   with no change, and it fixes the memo false positive (a memo containing "Insufficient funds" was
   reported as that outcome; tested). But the descriptor has only a `css` strategy (a message box
   has no role or label to match), and `:has-text` is Playwright-specific, so a future
   `DesktopSurface` would need an equivalent. The other three artifacts (`member-lookup`,
   `open-sub-account*`) still use whole-page `textPresent`; they have no free-text field that
   echoes back.
4. **A Submit that is never found still gets `commitUncertain`.** `irreversibleAttempted` is set
   before `act()` (approved, so a crash inside the click already counts). If the locator doesn't
   resolve at all, the click was never dispatched, but the result still carries the marker. Also,
   the bounded settle wait runs its full 10 s, because no navigation comes. Safe, but it costs the
   fleet one history lookup (0 matches → retry). Possible fix: `WebSurface` throws a typed
   "locator not resolved" error that `runReplay` treats as "not dispatched". Open question for the
   reviewer.
5. **`signal` is not observed while paused for a human.** With an `EscalationController`,
   `waitForAutomation()` does not race the abort. Fleet workers never pass a controller.
6. ~~**An approval is bound to the version string, not the content**~~ **Fixed in Step 6 (D24).**
   Approvals now also record `approvedDigest`, SHA-256 of the artifact's canonical JSON (keys sorted,
   no whitespace, after schema validation), so formatting-only edits keep the approval and any content
   edit, with or without a version bump, is refused ("artifact content changed since approval;
   re-approve"). All five status files were backfilled; the guard test checks digests. A status
   without a digest falls back to the version check (grandfathered). ~~**Still open:** tenant override
   files are not covered by any approval.~~ **Closed in Step 7 (D30):** approvals record
   `approvedOverrideDigests` (tenant → digest of each `overrides/<id>.<tenant>.json`); a tenant run
   whose override changed, or was never approved, is refused for that tenant only. Backfilled for all
   five status files (`evidence/step-07/approval-override-backfill.txt`); the guard test checks them.
7. **With one hot tenant, a dequeuer can return `null` while a slot is free** (D18, Step 5). It skips
   a tenant whose row another dequeuer holds (`SKIP LOCKED`), so in a burst some dequeuers come back
   empty and poll again. Correctness is unaffected (the cap is never exceeded); the cost is one poll
   interval. ~~The Day-3 load test measures whether it matters.~~ **Measured in Step 15 (D80):** it does not, at
   up to 8 workers. A worker's gap between jobs is 9–28 ms at p50, about 0.5 % of a job. (This was with the cap at
   8, not the default 2; the gap is the poll plus the dequeue either way.)

## Fleet Step 17b: four follow-ups (2026-12-14)

Branch `chore/followups`. The plan: `docs/history/plans/step-17b.md`. D92 and D93; amendments to D71, D83, D88, D90
and D91. No mutant (the mutation check's 19 stand). Next free: D94, mutant 20.
- **The orphan rule** (D92): an orphan passes only when the worker that should have emitted its missing parent was
  killed within 3 s after the write that should have produced it.
  - For a row its holder closed, that is the holder; for a row a recovery closed `crashed`, the recovering worker,
    read from the row's `error` (`recovererOf`: `recovered by <id> (`, `re-claimed by <id>`, `(R3, <id>)`).
  - **Changing those texts in `recover.ts` / `reconcile.ts`** breaks the rule: `recover.db.test.ts` and
    `reconcile.db.test.ts` assert `recovererOf` on the rows, so the tests will say so.
- **A synthesized span's `replica`** is the dead worker's (`replicaOfWorkerId`, from `<hostname>-<pid>-<4 hex>`); the
  recoverer's own is `emitted_by_replica` (D83 amendment). **Changing the worker id's shape** (`src/worker/main.ts`)
  breaks the parse; `telemetryEvents.test.ts` holds the shape.
- **Every committed crash matrix follows the screenshot rule** (D88 amendments). Step 14's and 13a's went from 594 to
  20 each. The seven from before the rule (`evidence/history/crash-matrix/{before-day2,step-08,step-09,step-10a,
  step-10b-final-5-2}/`, `evidence/history/step-12/crash-matrix/`, `evidence/proof/crash-matrix-30s-10s/`) went from
  3,284 to 221 (review round).
- **Default outputs go under `evidence/runs/<script>/`, git-ignored** (D93, `src/evidence/runs.ts`). That covers
  every script's `--out` default, the fixed outputs, and the CLI recorder (`evidence/runs/cli/<runId>/`).
  - **A new script** builds its default with `defaultRunDir`. `runs.test.ts` fails on a `path.join("evidence", …)`
    anywhere else in `scripts/` or `src/`.
  - **To commit a run,** move it into `evidence/proof/` or `evidence/history/`; nothing under `runs/` is ever
    tracked.
  - **The flake seen once** (review round, `test-logs/07`): `apiMetrics.db.test.ts`'s blocked-scrape test, a request
    at 1,028 ms against a 288 ms bound. The run had the 4-worker fleet up beside it, unnoticed. It passed 3 of 3
    alone and in every later run; logs 09–10, with only Postgres up, are the proof. **Check `docker compose ps`
    before a suite run.**
- **Code comments cite the new paths** (D90 amendment, `scripts/comment-paths.ts`). Only `db/migrations/` (never
  edited), the tidy's own files and string literals still show pre-tidy paths. The 12 "live" lines are gone with D93,
  and the `LIVE` list is empty. A new path move: rerun the script (dry run first; `--write` proves the comment-free
  emit is unchanged), and add any line that states a live default to its `LIVE` list.
- **TypeScript 7 has no JS API** (`typescript` 7.0.2 ships only `tsc`): a script that needs to parse TypeScript cannot
  `import "typescript"`. `oxc-parser` and `esbuild` are installed only as transitive dependencies (of knip, tsx and
  vite).

## Fleet Step 17: final polish, the repo tidy (2026-12-14)

Branch `feat/day4-17-polish`. The plan: `docs/history/plans/step-17.md`. D87–D91; mutant 19. Next free: D92, mutant 20.
- **The layout moved (D90).** `evidence/proof/` holds only what README.md and docs/FLEET_DESIGN.md cite;
  `evidence/history/` everything else under its old name; `docs/history/` the plans and this file. A path written
  before the tidy (in a code comment, a commit message, a log) is in `docs/history/MOVES.md`. `npm run tidy` was a
  one-off: it refuses to run again (every source is gone). New runs: a step's evidence goes in
  `evidence/history/step-NN/`; a run the README cites goes in `evidence/proof/<name>/`, named without step or day.
- **`check:links` reads more** (README, REPORT, all of `docs/` including the history, the evidence indexes) and fails a
  public doc (README, REPORT, FLEET_DESIGN, OPERATING, CAPABILITIES) that links a path with a step or day name in it.
- **The crash matrix prunes its own screenshots** (D88): failing scenarios plus `after-submit`. Use
  `--keep-all-screenshots` for a debugging run, never for committed evidence. `npm run crash-matrix:prune -- <dir>`
  for an older run. (Step 14's and 13a's matrices were pruned in Step 17b; seven from before the rule were not.)
- **Discovery masks its credentials** (D87); a test drives it with a scripted model (`DiscoveryOptions.client`), so
  discovery is now tested without an API key.
- **`npm run deadcode`** (knip 6.52.0, D89) exits 1 on purpose: it lists the 15 exports and 32 types D84 keeps.
  Compare, don't "fix".
- **The commit stamp** (`scripts/lib/git.ts`) read a huge staged change as "unknown"; it reads it as `+dirty` now.
- **The proof pictures** (D91): `observability-proof` requires a job whose trace shows A's `commit.intent` and
  prefers one that also shows its Submit (rare: see D91); it takes the dashboard after 4 kills, 3 recovered crashes
  (`rote_worker_crashes_total`) and 1 verify decision (`rote_recoveries_total`, which counts verify decisions only).
  Run it with `--jobs 300 --duration 450s`: at 100 jobs a run seldom has a qualifying job. It took 12 attempts, all
  in `evidence/history/step-17/`.
- **The credential gate skips pure renames** (`check:evidence-creds`, git mode): the tidy moved 37 pre-D67
  `worker-inspect.json` files holding the public fakes, and the gate had read every rename as new evidence. A
  rename with a content change is still read.
- **A finding, answered in Step 17b (D92)** (D91, FLEET_DESIGN "Limits"): a recovering worker killed inside its own
  export window loses the holder span it just synthesized; D71's rule failed the run (attempt 10: 13 orphans, ledger
  300/300 ok). The generalized rule explains it by that worker's kill.

## Fleet Step 16: hardening (2026-12-13/14)

Branch `feat/day4-16-hardening`. The plan: `docs/plans/step-16.md`. D81–D86; D85 records the reviewer's scope changes
(the evidence diet dropped, lookup 1.3.0 deferred, a repo tidy in Step 17).
- **Screenshots are masked** (D81, limitation 1 above). `runReplay` passes the values of the capability's
  `redact: true` inputs to `WebSurface.launch({ maskValues })`; nothing else needs to opt in. A screenshot that could
  not be shown masked is a solid magenta PNG, and the run's `result` entry then carries `screenshotFullMasks`. A
  new capability that shows a credential must mark that input `redact: true`, or its value is not masked.
- **Pixel tests decode PNGs in Chromium** (`src/testing/pngPixels.ts`, `countColour`); no image library was added.
  `src/surface/mask.test.ts` is a browser-project file (`vitest.browser-files.ts`).
- **Mutant 18** drops the mask list; CI's `mutation-check` job now installs Chromium to catch it.
- **Images are pinned by digest** (D82): the Dockerfile's `PLAYWRIGHT_DIGEST`, and `postgres:17@sha256:…` in Compose
  and every CI service container, all the same. `npm run check:playwright-pin` checks the pins offline (CI);
  `npm run check:playwright-pin -- --online` also asks the registry whether each tag still points at its pin. The
  `postgres:17` tag has moved since the pin; adopting the newer image is a reviewed upgrade step, not a pin refresh.
- **The replica** (D83): every worker span carries `replica` = the container's hostname, set by the process; no
  caller can set it (`PROCESS_SPAN_ATTRIBUTES` in `src/telemetry/names.ts`).
- **knip** (D84) is run, not installed:
  `npm exec --yes --before=<today − 7 days> --package=knip@<version> -- knip --no-progress`, with `knip.json`. It
  finds 0 unused files and 0 unused dependencies. The 15 exports and 32 types it still reports are kept on purpose
  (Zod schemas and the types in exported signatures; the list with reasons is
  `evidence/step-16/knip/kept-types.txt` and D84).
- **The flake** (D86, `evidence/step-16/flakes.md`): `src/cli/breaker.db.test.ts`'s status test pinned the cooldown
  column to `4\d s`, a wall-clock countdown that slow CLI start-up under load pushed to `39 s`. Fixed by bounding it by
  the measured elapsed time. Every test run of the step keeps its full log in `evidence/step-16/test-logs/`
  (`scripts/npm-test-log.ps1 -Log <file> [-Script test:fast]`).
- **`npm run clone-size -- --out <dir>`** measures a fresh clone (`.git`, the checkout, `evidence/`, distinct blobs).
  It was the reason the evidence diet was dropped (D85).

## Fleet Step 15: the load test (2026-12-13/14)

Branch `feat/day4-15-load`. The plan: `docs/plans/step-15.md`. D79 (the method), D80 (the finding), and an
amendment to D9 (8 workers ran too).
- **The per-bank cap is a column, not an env variable:** `tenants.max_concurrent` (D18, default 2). `load-run.ts` sets
  it to 8 for a run and restores the values it found, and `run.json` records both. Anything else that changes it must
  restore it too.
- **Commands.**
  - `npm run load-test -- --out <dir>` runs the whole matrix: about 65 minutes, resumable. `--rerun <id>` reruns
    one run.
  - `npm run load-run` runs one run.
  - `npm run load-report -- --out <dir>` rewrites `summary.md`, `summary.json` and `throughput.svg` from the run
    folders alone.
- **The matrix refuses a dirty tree, and stops if a run's stamp changes.** Touch no tracked file while it runs (edit
  docs in a scratch folder). The first matrix was discarded for that
  (`evidence/load-test/discarded-first-matrix/README.md`).
- **The result** (D80, `evidence/load-test/summary.md`):
  - medians of 33.4, 56.3, 74.7, 77.4 and 79.2 jobs/min at 1, 2, 4, 6 and 8 workers;
  - **CPU-bound past 4 workers.** The host has 4 cores and 8 threads (`cpu-topology.txt`), and a worker uses about
    1.2 CPUs;
  - the bank, Postgres, the API and the dequeue are all far from their limits;
  - 230 MiB per worker and no OOM at 8, so D9's memory worry does not bind without the telemetry stack.
- **The laptop drifts under sustained load.** The first ~20 minutes ran about 25 % faster at 4–8 workers, at less CPU
  time per job. That is likely thermal throttling, not measured: the processor clock was not recorded (the reviewer
  chose not to add clock recording, D80's amendment). Before anyone compares a new throughput
  number with these, run the full interleaved matrix, not a single run; a single run can land anywhere in 61–97 at
  4 workers.
- **`summary.md` has a run-by-run table** with the VM's CPU-seconds per job. It is the quickest way to see drift.
- **The suite never runs while a fleet is up.** `load-test` stops everything but Postgres at the end and on Ctrl-C.

## Fleet Step 14: the circuit breaker per (capability, tenant) (2026-12-12/13)

Branch `feat/day4-14-breaker`. The plan and the reviewer's nine decisions: `docs/plans/step-14.md`. D74–D77, plus
amendments to D65, D69 and D71, and a note on D18.
- **Tenant overrides changed and re-approved** (D77): tenant-c for `transfer`, `member-lookup` and
  `transfer-history-lookup`, and tenant-b for `member-lookup` (it scored 0.667). Each moves the strategy that resolves
  there to the front. Every tenant's run now scores 1 (`evidence/step-14/tenant-confidence/`). **A new override that
  reorders strategies needs a re-approval** (D30's digest), and the browser test `src/tenant/tenantConfidence.test.ts`
  pins each tenant's confidence.
- **Migration `0010_breaker.sql`** keys `breakers` by `(capability_id, tenant_id)` and adds `breaker_events` (with a
  `note`, required exactly for `operator`). It was amended once before it was ever applied (the note); from now on it
  is forward-only like the rest. `TRUNCATE jobs … CASCADE` also empties `breakers` and `breaker_events` (both
  reference `jobs`); the harnesses and `src/queue/testDb.ts` name them explicitly anyway.
- **The pure machine is `src/fleet/breaker.ts`;** the SQL is `src/queue/breaker.ts`. **A change to either needs the
  other and the model-vs-real test** (`src/fleet/breakerModelVsReal.db.test.ts`), which compares rows, events and
  `DISPATCHABLE_SQL` vs `dispatchable` per job. It resets with `DELETE`, not `TRUNCATE` (TRUNCATE made it swing from
  15 s to 145 s on the laptop; cause not proven).
- **`breakerSignalFor` is the one place a job outcome becomes a signal.** A new outcome or state must be placed there
  (success, failure or none); its unit test covers every `JobOutcome` shape.
- **T4 and T5 take `breaker?`** (additive). Without it nothing is recorded, which is how every pre-Step-14 test still
  runs unchanged. The worker passes it unless `ROTE_BREAKER=off`.
- **The recovery sweep also runs `sweepLostProbes`** when the worker has a breaker config.
- **A probe cannot loop forever** (the reviewer's addition; D76): its own deaths hit the crash cap and the sweep
  reopens the breaker; reconcile only claims terminal jobs, which are never a live probe, so D59's cap covers a
  probe's reconcile unchanged. **The breaker never gates verify or reconcile; keep it that way.**
- **Span marks:** `breaker_probe` / `breaker.probe` on `job.dequeue`; `breaker_transition` / `breaker.opened` /
  `breaker.closed` on `job.attempt` (not `job.complete`: D69 amendment).
- **API gauges** (`src/telemetry/apiGauges.ts`): four new `rote_breaker_*` series with `{capability, tenant}`; the API
  warns, never stops, on a bad `ROTE_BREAKER_MIN_SAMPLES`.
- **The dashboard has 16 panels now** (the breaker row at the bottom). `observability-proof` waits for at least 13
  headers and `breaker-demo` for 16.
- **The mock bank's `/control/ui-break/:mode?tenant=`** (off, hard, drift) is reset by `chaos`, the worker test env and
  the HTTP tests. **A new harness that drives the bank must reset it too.**
- **`rote breaker status|close`** (`npm run breaker -- …`). `status` exits 1 when any breaker is not closed.
- **Chaos:** the standard family fails on any open; the bank-fault families require open → half_open → closed and a
  closed end (`src/chaos/families.ts`, `judgeBreakers`). `summary.json` has `breaker { opens, events, final }`.
- **`npm run breaker-demo -- --mode hard|drift [--no-breaker] [--screenshot] --out <dir>`**: about 6–8 minutes, the
  stack stopped at the end. Its judge is `src/chaos/breakerJudge.ts`.
- **Mutant 17** (`17-half-open-admits-any-job.patch`): the mutation check's target is 17/17.
- **A test that starts the mock bank on :4100 (`listenBank()`) belongs in `BANK_PORT_TEST_FILES`** (the `bank-port`
  project, one file at a time, last; D78). The guard test fails otherwise. Two such files in the shared slow pool
  raced on CI.
- **Running the demo:**
  - In `hard` and `drift` the break has no fixed length: it goes off once one probe has failed, at about the open plus
    the 60 s cooldown plus the probe's run (74.0 s and 72.6 s here).
  - The counterfactual must be given the measured length (`--break-for 74s`, against a 90 s default), or the two runs
    compare different breaks.
  - A `bank-fault` chaos run opens all three `transfer` breakers (the outage is bank-wide), so a bank-fault run with
    fewer than 3 opens is worth a look, not a failure.
  - The proof (all on `667d497`): `npm test` 974/974 four times; chaos standard and bank-fault-kills at seed 14; the
    three demo runs; the matrix 23/23; mutation 17/17. Everything is in `evidence/step-14/`.

## The README rewrite: three topic docs, the link check (2026-12-09)

Branch `docs/readme`, before Day 4. D73. Docs only, plus `scripts/check-links.ts`.
- **`README.md`** is now the short, result-first page (no Day / Step / D-numbers). What it held moved, rewritten, to
  `docs/FLEET_DESIGN.md` (design, guarantees, why; telemetry and observability design; the metric and panel tables),
  `docs/OPERATING.md` (setup, tests, CI, harnesses, operating commands, observability URLs, memory, Windows notes)
  and `docs/CAPABILITIES.md` (discovery, artifact, replay, catalog, approval, tenants). Older plans and evidence
  READMEs still name the old README sections ("Fleet (Day 1)" and so on); they are history and stay as written.
- **`npm run check:links`** fails on a relative link or image in `README.md` or `docs/*.md` (not `docs/plans/`) whose
  target is missing. CI's `test` job runs it after the Playwright pin check.
- ~~**Two stale pointers left in code, on purpose (docs-only step):** the Grafana dashboard's description
  (`observability/grafana/dashboards/fleet.json`) says "README, Fleet Day 3", and `src/telemetry/names.ts` mentions
  "the README's metric table". Both now live in `docs/FLEET_DESIGN.md`.~~ **Fixed in Step 14's first commit:** both
  now point at `docs/FLEET_DESIGN.md` ("Observability" and "Telemetry").
- **The trace image's alt text** in the README no longer says "T6.4" (reviewer fix), so it differs from the
  committed `evidence/step-13c/observability-proof-seed-2079684057/screenshots.json`, which stays as the proof wrote
  it. D72's "the README uses the same text" holds for the dashboard image only.
- **Multi-machine** is now sketched in `docs/FLEET_DESIGN.md`, "Beyond one machine" (design only). REPORT.md never had
  it, and CLAUDE.md now says so.

## Fleet Step 13c: Jaeger, Prometheus, Grafana; the proof screenshots; the reviewer decisions on 13b (2026-12-09)

Branch `feat/day3-13c`. The decisions: `docs/plans/step-13.md`, "Reviewer decisions on 13b" (decision 2 corrected the
same day). The plan: `docs/plans/step-13c.md`. D70–D72, plus amendments to D35, D64 and D68.
- **`docker compose up -d` brings the stack too, with no profile** (D70). The memory measurement said it fits: a
  whole-stack peak under 1.6 GiB of the VM's 3.83 GiB. It publishes:
  - Grafana on <http://127.0.0.1:3000> (anonymous, read-only, no login: LOCAL DEMO ONLY);
  - Jaeger on <http://127.0.0.1:16686>;
  - Prometheus on <http://127.0.0.1:9090>.

  None of the fleet's services depends on them. Stop them with the fleet:
  `docker compose stop worker api bank jaeger prometheus grafana`.
- **Images are pinned by version AND digest.** Bumping one is a dependency upgrade under D61: the tag must be at least
  7 days old, and the digest is the multi-arch index's (`docker buildx imagetools inspect <name>:<tag>`).
  `scripts/lib/observabilityConfig.test.ts` fails on a tag-only image.
- **The dashboard is `observability/grafana/dashboards/fleet.json`**, provisioned read-only (`allowUiUpdates: false`).
  To change it, edit the JSON. The config test checks every query's metric names against `src/telemetry/names.ts`, so
  **renaming a metric means updating the dashboard in the same commit.** A counter panel must use `rate`/`increase`.
- **Prometheus keeps its data in an anonymous volume** (the image's `VOLUME /prometheus`). It survives
  `docker compose stop` and even `up --force-recreate`, and the last samples show for the 5-minute lookback. For a
  clean dashboard, run `docker compose rm --stop --force --volumes prometheus` first (observability-proof does).
  Jaeger is in-memory: a stop loses every trace.
- **Jaeger 2.23's query API:** `/api/traces/<id>` (legacy JSON, what `scripts/lib/jaeger.ts` reads) and `/api/v3/*`.
  `/api/services` is gone.
- **`rote_recoveries_total{result, kind}`** (D64 amendment): `kind` is `own_verify` (T5) or `recovered` (T6.4, T6.5,
  T6.7, T6.6). **A new transition that records a recovery** must pass its phase label to `recordVerifyDecision`.
- **Orphan spans** (D68 amendment, D71, D92): `src/telemetry/orphans.ts` is the rule. `chaos --observability` measures
  every run and fails on an unexplained orphan. **Adding a write that closes an attempt or phase row** (see 13b's note
  below) also needs `closedByHolder`'s lists checked, or a legitimate close will read as unexplained. **A new write
  that closes a row `crashed`** must name its worker in `error` in a form `recovererOf` reads (see Step 17b).
- **`chaos` flags** (additive): `--observability` and `--stop-telemetry-at <d>`. Every run now also reports the
  whole-stack memory and checks `OOMKilled` on every container.
- **`npm run observability-proof -- --seed <n>`** makes the two README screenshots from a chaos run. It needs no
  suite running and about 1.6 GiB free in Docker, and takes about 6 minutes. A seed may produce no qualifying job
  (attempt 1 of 13c); then rerun.
- **Two compilers, two configs:** `npm run typecheck` (`tsconfig.typecheck.json`) has the DOM types, but the image's
  `npm run build` (`tsconfig.json`) does not. A `scripts/*.ts` using `document` passes the typecheck and breaks
  `docker compose up --build`. Use Playwright locators (`locator("body").innerText()`), and run
  `npx tsc -p tsconfig.json --noEmit` before a Docker run.
- **CI's crash-matrix, mutation-check and telemetry-dead jobs run on Node 26** (D35 amendment).

## Fleet Step 13b: traces; the reviewer decisions on 13a and 12c (2026-12-09)

Branch `feat/day3-13b`. The decisions: `docs/plans/step-13.md`, "Reviewer decisions on 13a and 12c". The plan:
`docs/plans/step-13b.md`.
- **Recheck if the bank gains one** (reviewer decision 8: the Playwright 1.65 stop-rule reading, D61's 12c amendment).
  These three facts about the mock bank (`mock-app/`) are why 1.65's ⚠️ changes did not apply here. If any stops being
  true, recheck that release's notes:
  1. no element is `inert` (1.65: actions wait for an element to be not `inert`);
  2. no iframe (1.64: elements in hidden iframes are hidden for actions and `isVisible()`);
  3. no text the browser doesn't render: no `<details>`, `<slot>`, `hidden` or `display:none` (1.65: such text leaves
     accessible names and aria snapshots, which the `roleName` strategy and `perceive` use).
- **CI's Node** (decision 9, D35 amendment): `test` runs on Node 26 (the image's), `unit-node22` on the engines
  minimum. The four required checks keep their names.
- **`worker-inspect.json` is redacted now** (decision 11, D67).
  - `Config.Env` is written through an allowlist (`scripts/lib/evidenceRedaction.ts`). Credential values and the
    database URL read `KEY=[redacted]`.
  - **The 37 committed before the fix are not edited.** They hold the public fakes of `.env.example`, and the
    dev database password inside `ROTE_DATABASE_URL`. 12c counted 36; its own chaos folder is the 37th.
  - **The evidence credential gate:**
    - chaos and the Day-1 exit fail if a `.env.example` `ROTE_CRED_*` value is in a file they wrote;
    - CI's `test` job fails if one is in an `evidence/` file the branch adds or changes;
    - CI's `crash-matrix` job fails if one is in its own report.
  - **Run it by hand** before committing evidence: `npm run check:evidence-creds -- --dir <folder>` or
    `-- --base origin/main`. It matches whole tokens, so the tests' `fleet-op-a-x91` is not `fleet-op-a`.
- **Nine migrations now:** `0009_trace_root.sql` adds `jobs.root_span_id` (D68). Tests that list migrations name all
  nine. `enqueue` sets it; a row from before 0009 has NULL and keeps 13a's synthetic root.
- **One trace per job** (D68, D69).
  - The API's `job.enqueue` is the root. Every worker's span hangs under `(trace_id, root_span_id)`.
  - `job.attempt` / `commit.verify` / `job.reconcile` have deterministic ids (`src/telemetry/jobTrace.ts`). Their
    children hang under them from the start.
  - **The span with the deterministic id is emitted by whoever closed the row:** the holder's own fenced write, or the
    recovery that closed it `crashed`. The recovery's version is `job.attempt.recovered` (or a synthesized
    `commit.verify` / `job.reconcile`), `synthesized=true`. Anyone else (a zombie, a bug, a stop) emits its view
    under a fresh id. **Adding a write that closes an attempt or phase row?** Emit the holder span there too, or
    recovery and the holder may both, or neither, emit it.
  - **A new span:** its allowlist in `names.ts` first (the redaction test fails on a span name without one), and its
    emitter in `src/worker/telemetryEvents.ts`, called after the write it describes has committed and never awaited.
- **The worker's span code** is `AttemptSpans` (loop), `PhaseSpans` (verify, reconcile), `recordRecoverySpans` and
  `recordReconcileClaimSpans` (`telemetryEvents.ts`). It does nothing when traces are off.
- **The API now builds its telemetry whenever `--queue` is on:** traces from `OTEL_EXPORTER_OTLP_ENDPOINT` (Compose
  sets it), metrics with `--metrics`. `createCatalogApp({ telemetry })` is optional.
- **Mutant 15** (await a flush after the intent) is guarded by `src/worker/spans.db.test.ts` (no browser). The
  mutation check has 16 mutants, 01–16.
- **The trace test** is `src/worker/trace.db.test.ts` (slow project). Its in-process "death" freezes a worker's pool
  (a Proxy) and drops the spans it had not ended. Reuse that pattern for in-process crash tests that need the dead
  worker's telemetry.
- **CI:** `crash-matrix-telemetry-dead` is its own workflow (`.github/workflows/crash-matrix-telemetry-dead.yml`):
  nightly, on demand, and on PRs touching `src/telemetry/**`. It is not required.
- **Running the suite while building:** a full `npm test` in a second worktree (`git worktree add ../rote-test`, with
  `node_modules` as a junction) lets the next commit be written while the last one is tested. **Don't run tsc or
  other tests in the main checkout meanwhile:** that load timed out `fleet.test.ts`'s two `onStep` tests at vitest's
  default 5 s (`evidence/step-13b/flakes.md`). Never run DB tests in both checkouts at once: the test schemas have
  fixed names.

## Fleet Step 12c: Playwright 1.65.1, fast-check 4.11.0 (2026-12-08)

Branch `chore/playwright-12c`. The plan: `docs/plans/step-12c.md`. The decisions: D61 and D28 amendments. The evidence:
`evidence/step-12c/README.md`.
- **Playwright is 1.65.1** (floor `^1.65.1`), with Chromium and the headless shell at 159.0.8154.6 (revision 1255).
  The image base is `mcr.microsoft.com/playwright:v1.65.1-noble`.
  - **The image runs Node 26** (v26.13.1, npm 11.20.0). It was Node 24.18.1 on 1.62.1. CI still tests on 22 and 25,
    and this laptop runs 25.
  - The image is 150.7 MB bigger (3.75 GB).
  - 1.65.2 exists (2026-12-01) and is not taken. It changes only Playwright's own monorepo lockfile.
- **The pin is checked** (D28 amendment). `npm run check:playwright-pin` fails if the lockfile's
  `playwright`/`playwright-core` differ from the `Dockerfile`'s `ARG PLAYWRIGHT_VERSION`. CI runs it first in the `test`
  job, and `scripts/lib/playwrightPin.test.ts` checks the repo's own files. **A Playwright bump is now:**
  1. `npm install playwright@<v> --before=…`;
  2. the `Dockerfile` ARG;
  3. `src/worker/worker.test.ts`'s example version;
  4. `npx playwright install chromium`.

  The Day-1 script reads the tag itself.
- **Going back to an older branch on this laptop** needs `npx playwright install chromium` there: since 1.63, `install`
  removes other Playwright installs' browsers (1.62.1's revision 1234 is gone from `%LOCALAPPDATA%\ms-playwright`).
- **fast-check is 4.11.0** (floor `^4.11.0`). The seeded property tests draw the same sequences: every D60 coverage count
  and every mutant's failing-test count is identical to 4.10.2.
- **Screenshot retries (D8), counted by the workers** (`rote_screenshot_retries_total`, 40 jobs per run, no kills):
  5 and 2 on 1.62.1, then 2 and 2 on 1.65.1. A one-off script measures it: `evidence/step-12c/retry-scrape.ts --label <x>
  --expect-playwright <v>`. It brings the stack up without building and stops it after.
- **Committed screenshots (13a's review rule):** only for failing scenarios plus one canonical run. After a crash
  matrix, delete the PNGs of passing scenarios and keep `after-submit`'s. `evidence/step-12c/crash-matrix-pruned.txt`
  shows the format: 594 PNGs became 20.
- **`worker-inspect.json` in every chaos and Day-1 folder holds the workers' environment, with the fake
  `ROTE_CRED_*` values.** That is true of all 36 committed before this step, and of this step's. The values are the public fakes
  from `.env.example`, so nothing secret is committed. But the harnesses don't redact `Config.Env`. That is an open
  question for the reviewer (the Step 12c handoff). *(Answered in 13b: redacted since, D67. The count is 37 with
  12c's own folder.)*
- **The suite:** 73 files, 787 tests (7 new: the pin). 258–298 s.

## Fleet Step 13a: the telemetry core (2026-11-19)

Branch `feat/day3-13a`. The plan: `docs/plans/step-13a.md`. The decisions: D63–D66, plus amendments to D61 and D62.
The evidence: `evidence/step-13a/README.md`.
- **All telemetry is in `src/telemetry/`.** It is the only code that imports `@opentelemetry/*` (`otel.ts`). Every
  other file uses `Telemetry` / `NO_TELEMETRY` from `src/telemetry/index.ts`. **Adding a metric or span:** add it to
  `names.ts` first. A span attribute not on that span's allowlist is silently dropped, so add the key there too.
- **Off unless configured.**
  - Workers: `OTEL_EXPORTER_OTLP_ENDPOINT` (traces) and `ROTE_METRICS_PORT` / `ROTE_METRICS_HOST` (metrics).
  - The API: `catalog serve --queue --metrics`.
  - `npm test`, the matrix (unless `--telemetry dead`) and child workers run with it off. **Compose turns it on**,
    and its endpoint `http://jaeger:4318` does not resolve until 13c. That is expected: one rate-limited
    `telemetry: degraded` warning, nothing else.
- **Optional `telemetry` on:** `Worker`, `runJob`'s context, `VerifyContext` and `createRecoverySweep`. In tests,
  `env.newWorker({ telemetry })` wires it everywhere the way `main.ts` does, including `forwardingMetrics`.
- **Replay's `observe`** (D65) is additive and never awaited. Use it for telemetry. Use `onStep` (D34) only for
  something that must be able to stop a run.
- **The DB reads that changed:**
  - `CLAIM_EXPIRED_SQL` also selects `created_at`;
  - reconcile claims carry `deadReconciler`;
  - `createPool({ statementTimeoutMillis })` exists (the API's metrics pool uses it).
- **The mutation check has 15 mutants:** 01–14 and 16. 14 is "the flush rethrows an exporter error"; 16 is "the span
  allowlist is skipped". 15 is 13b's.
- **The equivalence test is two files.**
  - `src/worker/telemetry.db.test.ts`: in process, in the slow project.
  - `src/worker/crashSubmit.db.test.ts`: worker processes on :4100, the four modes one after another.
  - **Do not run the crash modes at once:** four Chromium-launching workers overloaded this laptop
    (`evidence/step-13a/flakes.md`).
- **The suite:** 72 files, 780 tests, 311–348 s in the final three runs (Step 12b: 219–236 s). The two equivalence
  files account for most of the growth.
- **The proof** (`evidence/step-13a/README.md`): the matrix 23/23 with `--telemetry dead`, the mutation check 15/15,
  and chaos seed 412432443 PASS with Compose's telemetry on. The image grew by 22.4 MB.
- **New dependencies** (D61, `--before=2026-11-12`): 7 named OpenTelemetry packages, 11 lockfile paths.
  `npm view <pkg> version --before=…` **ignores `--before`**, so check the `time` field.

## Fleet Step 12b: a redacting error handler, Express 5.3 (2026-11-19)

Branch `chore/deps-held-2026-11`. The plan: `docs/plans/step-12b.md`. The evidence: `evidence/step-12b/README.md`.
- **Playwright 1.65.1 is Step 12c**, on or after 2026-11-21 (D61's cooling-off) and before Step 13c.
- **The mutation check has 13 mutants.** 13 is "the error handler logs `err.message`" (13/13 on Windows).
  Step 13's planned mutants are 14–16.

- **Every Express app ends with `redactingErrorHandler`** (`src/http/errorHandler.ts`, D62). That covers the api,
  the mock bank and the operator console.
  - **What it logs:** one allowlisted summary (`name`, `code`, `status`, `method`, the route *pattern*, and
    `requestId`).
  - **What it answers:** the status with its generic text, as JSON or HTML. Responses carry a fresh `X-Request-Id`.
  - **Express's default handler is never reached.** On 5.2.1 it already logged a short non-JSON body verbatim. On
    5.3.0 it logs every malformed body (`err.body`).
- **Where the summaries go:**
  - `createCatalogApp({ logError })` and `createOperatorConsole(controller, { logError })` take a sink. The CLI
    passes pino.
  - The bank writes one JSON line to stderr: `"msg":"http: request failed"` in `docker compose logs bank`.
  - The route is the full *pattern*, mount included (`/tenant-b/login`, `/t/:tenant/member/:id`), never concrete
    values. An error before routing logs `(no route)`.
  - **Mount a router with `mountRouter(app, pattern, router)`**, not `app.use(pattern, router)`, or its errors log
    `/(unregistered mount)/…`. `req.baseUrl` is concrete, and Express has reset it by the time the handler runs
    (D62 amendment).
- **Testing an Express app for leaks:** set `app.set("env", "development")`. Under vitest's `NODE_ENV=test`,
  Express's default handler logs nothing, which hides a leak. `src/http/errorHandler.test.ts` has the pattern and a
  control case.
- **Express 5.3.0** (with content-type 2.1.0, content-disposition 2.0.1). The suite is unchanged apart from the
  handler's 14 tests: **67 files, 737 tests**, 219 s and 236 s.
- **This machine's `.env` now has the fake `ROTE_CRED_*` lines** from `.env.example`. They were appended; no other
  line was changed. So `docker compose up` starts workers that run, with no shell variables needed. The Step 12
  note below is out of date on this point.
- **Held:**
  - Playwright 1.65.1 (published 2026-11-13; resolvable under `--before` from 2026-11-21);
  - fast-check 4.10.3 (until 2026-11-25);
  - `@anthropic-ai/sdk` 1.x and dotenv 18. For the majors, `docs/plans/step-12b.md` section 6 says what each
    changes for discovery.

## Fleet Step 12: dependency upgrades, npm audit 8 → 0 (2026-11-19)

Branch `chore/deps-2026-11`. The plan and every result: `docs/plans/step-12.md`, `evidence/step-12/README.md`.

- **How dependencies change in this repo now (D61):**
  - Name every package: `npm install <pkg>@<v>` for a direct one, `npm update <pkg…>` for a transitive.
    **Never a bare `npm update`**: `^1.62.1` lets it move Playwright (its "Wanted" was 1.65.1).
  - Never `npm audit fix`.
  - Add `--before=<today − 7 days>` to every command, so nothing published in the last week is resolved.
  - One commit per group, each after a full `npm test`, with its lockfile diff
    (`evidence/step-12/group-N-lockdiff.txt`).
- **What moved:**
  - **Runtime:** zod 4.4.3 → 4.6.7 (floor `^4.6.7`); body-parser 2.4.0, proxy-addr 2.0.8 and qs 6.17.1 under
    an unchanged express 5.2.1; commander 15.1.0; pino 10.4.0.
  - **Dev:** vitest 4.1.12 with vite 8.3.8 and source-map-js 1.2.2; tsx 4.23.15; @types/node 26.6.6.
- **Held, each for its own reviewed step (plan section 4):**
  - **Playwright 1.65.1.** It is in range, but it moves the browser build, the `Dockerfile`'s
    `PLAYWRIGHT_VERSION` and the worker's startup check together.
  - **Express 5.3.0.** Its default error handler logs the full error object. The repo has no error handler
    of its own, and a body-parser error carries the raw request body. Add a redacting handler first.
  - **@anthropic-ai/sdk 1.x and dotenv 18** (majors).
  - **fast-check 4.10.3**, published inside the cooling-off.
- **`scripts/mutations/*.patch` are LF in every checkout now** (`.gitattributes`, D54 amendment). With
  `core.autocrlf=true`, patch 03's bare empty context line read as a corrupt patch, and the first mutation
  check was 11/12 (`STALE PATCH`). A patch that `git status` shows as unchanged can still be CRLF on disk:
  check with `git ls-files --eol scripts/mutations/`.
- **This machine's `.env` has no `ROTE_CRED_*`** (it predates Step 6). `docker compose up` then starts workers
  that refuse to run, which is correct. For chaos, set the fake values from `.env.example` in the shell, or
  add them to `.env`. Step 12 did the former and left `.env` alone.
- **`npm ci` from an empty `node_modules` works**, and the lockfile is not rewritten. The image installs from
  the lockfile (`npm ci --omit=dev`); `evidence/step-12/image-versions.txt` is `npm ls` inside the containers.
- **The suite:** unchanged at 66 files and 723 tests. Per-group runs took 190–198 s, and the final three took
  221, 210 and 212 s.

## Fleet Step 11: the Day-2 exit, closed; the PR to `main` (2026-11-19)

No code changes. Every commit of the step is evidence or docs.
- **The 20-seed batch** (`evidence/chaos/day2-exit-final/`) is committed exactly as the runner wrote it, plus a
  README.
  - The run: on `9d38bb2`, 02:48–07:24 UTC, 4 h 36 min, about 14 min per seed, not interrupted.
  - **RESULT: PASS WITH 1 ESCALATION BY CRASH CAP (ATTRIBUTED)**: 10,000 jobs, 1,582 kills, 0 DUPLICATE,
    0 LOST, 9,999 succeeded.
  - The escalation: 1 `needs_human` / `crash_limit` in seed 20 (job `9e1d23f4-…`, 0 ledger rows). Its worker
    died 0.6 s after the intent, then four verifiers in a row were killed before a lookup. Every death is a
    scheduled kill, during a burst of 16 kills in 135 s while worker 4 was paused.
  - The batch's exit code is 3 for that seed, not 0. `tally.json`'s `result` is
    `PASS_WITH_ATTRIBUTED_ESCALATIONS`. Treat it as a pass that a person must look at, never as a plain pass.
  - **Before committing a batch, check it.** `evidence/step-11/check-day2-exit-final.mjs <dir> <commit>` is
    read-only. It compares every tally cell with its `summary.json` and recounts the verdicts from the raw
    `jobs.json` and `ledger.json`. It is not a test and not wired to npm: a one-off check, kept with its output.
- **`core.autocrlf=true` on this machine.** Committing a runner's output byte for byte needs files with no CR.
  The chaos runner writes LF, so nothing is converted. Check with `grep -l $'\r'` before `git add` (and ignore
  the "LF will be replaced by CRLF" warnings, which are about future checkouts).
- **`evidence/mutation-check/ci-linux/`** is CI run 44425004620's whole `mutation-check-report` artifact (12/12),
  not just `report.md` and `check.txt`. Replace it the same way (`gh run download <run> -n mutation-check-report`)
  when the mutants change. GitHub deletes the artifact after 90 days.
- **The clean-clone check** (`evidence/clean-clone-check/`) passed with the README as written. Two things worth
  knowing:
  - `docker-compose.yml`'s `name: rote` makes a clone in any folder the same Compose project, with the same
    containers and volumes. So stop this repo's stack before running one from a clone.
  - `npx playwright install chromium` is not needed for chaos (the browsers are in the worker image), only
    for the tests.
- **`main` is protected** (step-10 "Built: Step 10b"): `test`, `docker`, `crash-matrix` and
  `mutation-check` are required, `strict`, `enforce_admins`, PR only. `fleet/day-1` already contains `main`'s
  head (`1e323f3`), so the PR needs no update to merge.

## Fleet Step 10b: reconcile every terminal job, chaos at scale, one crash budget (2026-11-17/18)

- **Eight migrations now** (tests that list them name all eight): `0005_reconcile_terminal.sql` (D55: the
  reconcile pass covers `succeeded`, `failed` and `business_outcome`; the decision `unrecorded_commit_suspected`),
  `0006_crash_budget.sql` (D57: `jobs.crashes`, `jobs.max_crashes` default 5, `jobs_queued_under_crash_cap`),
  `0007_one_crash_budget.sql` (D58: `jobs.lease_crashes`; `jobs_queued_has_attempts_left` is `attempt −
  lease_crashes < max_attempts`) and `0008_reconcile_abandoned.sql` (D59: `jobs.reconcile_crashes`,
  `jobs.reconcile_abandoned_at`, and the due index skips abandoned jobs).
- **One crash budget, two counters** (D57, D58). `jobs.attempt` still counts every lease. `jobs.crashes` counts
  every worker death on the job (T6.1 / T6.2 in `running`, T6.4 in `committing`, T6.5 / T6.6 for a dead
  verifier; T6.7 is not a death). `jobs.lease_crashes` counts only the deaths before the intent. The job's own
  attempts are `ownAttempts(attempt, lease_crashes)`: anything that decides "attempts left" uses it (T4's
  `jobOutcomeFor`, verify's `verifyDecision`, the backoff's key; each takes `leaseCrashes`). At `max_crashes`
  the outcome is **`crash_limit`**: `failed` before any intent (T6.2), `needs_human` after one (T6.6, which can
  be reverified). `MAX_VERIFY_PHASES` and `verify_exhausted` are gone (older rows may still carry the
  outcome). `lease_expired` is no longer produced. A test that wants the cap enqueues with a small `maxCrashes`
  (`EnqueueInput.maxCrashes`), not `maxAttempts: 1`. The model throws `ModelCheckViolation` where Postgres
  would refuse a T6 write.
- **A reconciler's deaths** (D59) are not in `jobs.crashes`. The claim that closes a dead reconcile phase
  `crashed` adds 1 to `jobs.reconcile_crashes`. At `max_crashes` the workers' pass abandons the job (R3,
  `RECONCILE_ABANDON_SQL`: token + 1, the lease released, the state kept), logs "reconcile: ABANDONED", counts
  `reconcile_abandoned_total`, and never claims it again. `rote reconcile --since` still does. An abandoned
  job is **settled** (`jobSettled`). `GET /jobs/:id` adds `reconcile` (`none` / `pending` / `reconciled` /
  `flagged` / `abandoned`, from `reconcileStatus`), `leaseCrashes`, `reconcileCrashes` and
  `reconcileAbandonedAt`. `claimReconcile` takes `log` / `metrics` / `onAbandoned`, and
  `createRecoverySweep` takes `metrics`.
- **Chaos** (D56, D58, D59): three families (`standard`, `--bank-fault` = `bank-fault-kills`, `--bank-fault
  --no-kills` = `bank-fault-only`), each judged on its own allowed final states (`src/chaos/families.ts`), and
  drained until every job is settled. The post-kill snapshot is re-read, each run writes `summary.json`, and
  logs come from `docker compose logs --since <run start>`. The standard family accepts a `needs_human` /
  `crash_limit` job only when `src/chaos/attribution.ts` matches every death to a scheduled kill or pause of
  that worker and the ledger has at most 1 row. Such a seed is "PASS with N escalated by crash cap
  (attributed)", exit 3, never a plain pass. Every family fails on a reconcile the pass abandoned.
  `npm run chaos-seeds -- --seeds N --jobs 500 --out <dir>` is the unattended, resumable batch (`seeds.json`,
  `tally.md`). **`--out` is required, and a folder holds one commit's seeds** (D60). It refuses, before writing
  anything, a folder whose finished seeds carry another stamp (`scripts/lib/git.ts`: the short HEAD, plus
  `+dirty`). So resume on the same commit, and commit a batch folder only after the batch has finished. To
  re-run the same seeds on new code, copy `seeds.json` into a new folder. **A batch folder committed before its
  run must already hold every seed in `seeds.json`.** If the runner extends it (a larger `--seeds`), it
  rewrites a tracked file, and every seed is stamped `+dirty`. `evidence/chaos/day2-exit-final/` holds all 20. It never runs the suite and stops the
  whole stack when done: run `docker compose up -d postgres` again before `npm test`. **Never edit a tracked
  file during a chaos or matrix run.** Each seed stamps the commit, and the crash matrix runs its workers and
  its migrations straight from the working tree.
- **Coverage counts in the test log** (D60, `src/testing/coverage.ts`): the property tests' coverage test,
  property 12 and model vs real print how often each path was reached, plus the watched paths NOT reached.
  They write to stdout directly, because vitest's default reporter hides a passing test's `console.log`. The
  property tests' random sequences never reach the reconcile cap ("NOT reached: reconcile:abandoned"). That's
  expected: property 12 has its own scenarios for it.
- **The mutation check has 12 mutants** (09, 10: D55; 11: D57, now on `leaseCrash`; 12: D58). When a change
  moves a mutant's context, regenerate the patch in the same commit (`git apply --check` in the script fails
  otherwise). On Windows, `git apply -R` can leave a reverted file with CRLF endings: `git status` shows it
  modified with an empty `git diff`, and `git checkout -- <file>` clears it. The default `--out
  evidence/mutation-check` deletes the folder first, so restore `ci-linux/` with `git checkout` afterwards.
- **The suite:** 66 files, 723 tests; about 205 s on this laptop.
- **PowerShell 5.1's `Set-Content -Encoding utf8` writes a BOM**, and a later Write-tool overwrite of the same
  file keeps it. A commit message from such a file starts with `ef bb bf`. Write message files fresh with the
  Write tool, and check with `git cat-file -p HEAD | sed -n '/^$/{n;p;q}' | head -c 3 | od -An -tx1` (in Bash:
  PowerShell's decoding can hide a leading BOM).

## Fleet Step 10a: backoff, reconcile, the zombie window, crash tests in CI (2026-11-14)

- **Migration `0004_day2_exit.sql`** (forward-only; ALL of Step 10's schema): `jobs.not_before` (+ CHECK
  `jobs_not_before_only_queued`), `jobs.reconcile_after` / `reconciled_at` (+ the partial index
  `jobs_reconcile_due`), and on `job_verifications` the reason `reconcile` with four decisions
  (`reconciled`, `duplicate_suspected`, `reconcile_unreadable`, `reconcile_deferred`) tied to it by a CHECK.
  Four migrations now; tests that list them name all four. `JobRowSchema` has the three new columns.
- **The requeue backoff** (D49): T4's requeue sets `not_before`; `CLAIM_TENANT_SQL` / `PICK_JOB_SQL` skip a
  job that is not due (fairness by due work only); `LEASE_SQL` clears it; T6.1 and T7 never set it. A test
  that requeues and dequeues again at once must move `not_before` (see `faults.db.test.ts`).
- **The reconcile pass** (D50): `src/worker/reconcile.ts` (R1 claim, R2 result, the batch).
  `createRecoverySweep({ reconcile: true })` claims at most one due reconcile when recovery claimed nothing;
  `Worker` runs it through the `reconcile` option; `jobSettled` (`src/fleet/stateMachine.ts`) is the
  `settled` of `GET /jobs/:id`. The verify lookup is `createLookup` in `verify.ts`, shared by both.
  `VERIFY_CYCLE_SQL` ignores reconcile rows. New counters `reconcile_decisions_total`,
  `duplicates_detected_total`. New setting `ROTE_RECONCILE_MARGIN_SECONDS` (25).
- **`npm run reconcile -- --since <duration>`** (D51): the end-of-day batch (needs `ROTE_CRED_*`).
- **`stall-after-intent`** (D52; `ROTE_FAULT_STALL_MS`): the one fault point that stalls instead of killing.
  `npm run verify-scenarios -- --family zombie` → `evidence/zombie-window-limit/`. Every verify-scenarios
  family now drains until settled.
- **Tests:** three vitest projects (D48): `unit-db`; `browser` and `slow` share group 1 and one pool of 3,
  in one longest-first queue (`vitest.sequencer.ts`: vitest's own order runs projects one after another).
  `npm run test:fast` leaves the slow files out (never a commit gate). `src/worker/crashSubmit.db.test.ts`
  binds the mock bank on :4100 like the matrix: stop the Compose bank before `npm test` (as before, never run
  the suite with the fleet up). The worker spawner is `src/testing/workerProcess.ts` (D53;
  `scripts/lib/harness.ts` is gone).
- **Two load flakes fixed at their cause** (`evidence/step-10/flakes.md`): model vs real's slack now covers
  a command's own real time; `recover.db.test.ts`'s concurrency tests have a 60 s timeout. Both showed up
  when the 8 GB laptop had 0.65 GB free and every run took 200–255 s instead of 165 s.
- **`npm run mutation-check`** (D54): `scripts/mutations/*.patch`, eight mutants; the CI job
  `mutation-check`; the CI `crash-matrix` job is no longer report-only and runs `--expect step-10`
  (`src/chaos/crashExpected.ts`: the resubmit paths reconciled; drained until settled;
  `--reconcile-margin-seconds 5`).
- **The suite:** 61 files, 627 tests. On this laptop the day's runs took 196–285 s (165 s in the morning before
  memory pressure set in); the final three took 223.9, 214.5 and 229.0 s, all 627/627
  (`evidence/step-10/README.md`). Group 1 (browser + slow, 3 at a time) is the long pole; D31's cap of 3 is the
  lever, and it is D31's decision.

## Fleet Step 9: verify (2026-11-13/14)

- **Migration `0003_verify.sql`** (forward-only): `job_verifications` gains the reason `resumed`, the
  decisions `deferred`, `handed_off` and `illegal_transition`, and the rule "decided ⇔ ended". Tests that
  list applied migrations name all three.
- **The state machine** (`src/fleet/stateMachine.ts`):
  - `jobOutcomeFor` sends every run that may have committed to `verifying` (T5) instead of `needs_human`.
  - New pure functions: `classifyLookup` (count / unavailable / transient / unreadable) and
    `verifyDecision`.
  - `recoveryAction` gains T6.4 (claim an expired commit), T6.5 (re-claim a dead verifier's job), T6.6
    (`verify_exhausted` after 3 dead phases) and T6.7 (resume a deferred or handed-off verify). **Step 8's
    T6.3 is gone.**
  - `src/fleet/model.ts` mirrors T5/T7/T8 and the claims; the model-vs-real test runs them.
- **The worker:**
  - `src/worker/verify.ts` runs one verify phase.
  - `src/worker/verifySql.ts` holds T5, T7, T8, the cycle read and the reverify hand-off.
  - `recover.ts` claims jobs to verify; the sweep stops at a claim.
  - `loop.ts` runs T5, then the same worker's verify phase.
  - New settings: `ROTE_VERIFY_SETTLE_MS` (5000; **must exceed the bank's history visibility delay**,
    D47), `ROTE_VERIFY_DEFER_BACKOFF_SECONDS` (5, doubling to 60) and
    `ROTE_VERIFY_DEFER_BUDGET_SECONDS` (600).
  - A 0-row fenced write whose token did not move is `illegal_transition`, a bug (D41). The counters
    `illegal_transitions_total` and `verify_decisions_total` live in process (`src/worker/metrics.ts`)
    until Day 3 exports them.
- **Lookup 1.2.0** (D42): `firstMatchRef`, and the 503 page is the known outcome `BANK_UNAVAILABLE`.
  Re-approved with the three tenant override digests (`committedApprovals.test.ts` checks them). The mock
  bank shows an empty filtered history as one "No matching transfers." row and gains
  `/control/history-lag/:ms`.
- **CLI:** `npm run jobs -- reverify <jobId> [--tenant] [--by]` (D46). Jobs parked `needs_human` /
  `commit_uncertain` by Steps 6–8 stay parked until someone runs it.
- **What a stuck job looks like now:** nothing waits for a human after a crash. An expired `committing`
  job is verified within lease + one poll + about 7 s (two lookups and the settle). `needs_human` means
  verify could not decide (`ambiguous`, `unreadable`, `verify_unavailable`, `verify_exhausted`). During a
  bank outage a job sits in `verifying` with its lease set to the backoff and its tenant slot held; it is
  not stuck.
- **Crash matrix** (D40 amendment): `--expect step-09` is the default. `--points` takes scenario names
  (`X>Y` for the 7 two-fault ones). The shared pieces are in `scripts/lib/harness.ts`. The CI job runs
  `--expect step-09` with a 60 s drain cap (still report-only). `evidence/crash-matrix/step-09/`: 23/23.
- **`scripts/verify-scenarios.ts`** (`npm run verify-scenarios`): `--family lag`
  (`evidence/settle-vs-history-lag/`) and `--family outage` (`evidence/verify-bank-outage-30s/`). Like the
  matrix, it needs port 4100 free and Postgres up.
- **Chaos** now saves `verifications.json`, lists the verify phases' decisions, and fails if any job is
  left `needs_human` (no bank faults are injected, so every job is decidable).
- **The suite:** 58 files, 571 tests, usually 162–176 s wall locally. Two of Step 9's nine full runs took
  243–246 s (the verify commit's, and the first of the final three). Their cumulative test time was
  591–682 s against 485–514 s, spread across all tests: machine contention, not one slow test. The
  3-minute line at which the slow integration tests move to a `slow` project (step-09 plan section 2) is
  therefore crossed on a busy machine. The move is a reviewed change, proposed in
  `docs/plans/step-10.md` (open question 6).

## Fleet Step 8: leases that mean something (2026-11-11/12)

- **Migration `0002_day2.sql`** (forward-only): the partial index `jobs_lease_expiry`,
  `job_attempts.commit_intent_at`, and `job_verifications` (written from Step 9). Two migrations now:
  tests that list applied migrations name both.
- **The state machine** is `src/fleet/stateMachine.ts` (`jobOutcomeFor` moved there from
  `src/worker/outcome.ts`; `completionAllowed`; `recoveryAction`). `src/fleet/model.ts` mirrors each SQL
  statement as a pure function; the property tests (`stateMachine.property.test.ts`, fast-check) and the
  model-vs-real test (`modelVsReal.db.test.ts`) both use it (D39). fast-check 4.10.2 is a new
  devDependency.
- **The worker** (D36–D38): a heartbeat (`src/worker/heartbeat.ts`, T2) every `ROTE_HEARTBEAT_SECONDS`
  (10) against a `ROTE_LEASE_SECONDS` (30) lease, refused unless `heartbeat * 2 < lease`; a lost lease
  aborts the run (`LeaseLostError`) and writes only `lease_lost` on the attempt row. The fenced commit
  intent (`src/worker/intent.ts`, T3) runs in `onIrreversible.before`; `FencingError` = the Submit was
  never clicked. T4 accepts `committing` (`succeeded`/`needs_human` only). Recovery
  (`src/worker/recover.ts`, T6) runs before every dequeue (`createRecoverySweep`, wired in `main.ts` and
  in the test env's `newWorker`): `running` → requeue / fail, `committing` → `needs_human`
  (Step 8 interim). Every recovery bumps the token.
- **What a stuck job looks like now:** a dead worker's job is recovered within lease + one poll. An
  expired `committing` job ends `needs_human` / `commit_uncertain` with "lease expired after the commit
  intent" until Step 9's verify; such jobs are never re-run automatically.
- **Crash matrix** (D40): `--heartbeat-seconds`, `--expect step-08`; a point passes only if it ends as
  `src/chaos/crashExpected.ts` says. `evidence/crash-matrix/step-08/`: 16/16 at 5 s / 2 s. The CI job
  `crash-matrix` runs it on Linux on every push, report-only until Step 10.
- **Chaos** (`evidence/chaos/step-08-seed-848183018/`): `RESULT: PASS`, 100 ok, 0 LOST, 0 duplicates,
  18 kills; the report now lists recoveries by T6 label and the protections that fired in the workers.
  The harness's `heldJobs` snapshot is taken just before `docker kill`/`pause` (which take a second or
  two on Docker Desktop), so it can show a job one step behind; `jobs.json`/`attempts.json` are the
  record.
- **CI actions** are pinned by commit SHA at their node24 majors (D35 amendment); the Node 20
  deprecation warning is gone.
- **`vitest.uncapped.config.ts` is gone**; reproduce the D31 A/B from `b9bc8da` (D31 amendment).
- **The suite is slower:** about 88 s → about 150 s wall locally (the lease integration tests wait on a
  deliberately slow bank; the property and model-vs-real tests add CPU). 55 files.
- **`intent.db.test.ts`'s Postgres-cut test cuts before connecting**: destroying a live pooled
  connection under `pg` on Windows surfaced as an unhandled `ECONNRESET` in vitest (no test failed, the
  run did), so the test uses the same cut as `faults.db.test.ts`. The "COMMIT result unknown" path is
  covered at the worker level (`lease.db.test.ts`: any non-`FencingError` from T3 → no click,
  `needs_human`).

## Fleet Step 7: the judges, CI, and three fixes (2026-11-11)

- **Approvals cover tenant overrides** (D30): `status/*.json` record `approvedOverrideDigests`; a tenant
  run whose override changed or was never approved is refused for that tenant only. Known limitation 6
  is closed.
- **Tests:** `npm test` = two vitest projects. `unit-db` (everything that doesn't launch Chromium,
  full parallelism) then `browser` (the 11 files in `vitest.browser-files.ts`, at most 3 at a time,
  D31). The Step-6 `ERR_INSUFFICIENT_RESOURCES` flake: 0 in 10 full runs after the cap, and the suite
  got faster (interleaved A/B: 94.3 s → 84.4 s). Test servers use `listenOnSafePort`
  (`src/testing/listen.ts`) because the OS once handed out port 2049, which Chromium and `fetch` refuse.
- **Run the suite from PowerShell, not Git Bash, on Windows:** Git Bash gives vitest a lower-case `c:/`
  cwd and every file fails with "Vitest failed to find the runner" (`evidence/step-07/flakes.md`).
  `scripts/npm-test-log.ps1 -Log <file>` keeps a full raw log with the exit code and wall time.
- `npm run typecheck` (`tsconfig.typecheck.json`) covers tests, `scripts/` and the vitest config; the
  two mock-app test errors are fixed. CI runs it.
- **The oracle** `src/oracle/` + `rote oracle check` / `npm run oracle` (D32). The Day-1 exit uses it.
- **The chaos harness** `npm run chaos` (`scripts/chaos.ts`, `src/chaos/schedule.ts`, D33) and **the
  crash-point matrix** `npm run crash-matrix` (`scripts/crash-matrix.ts`, D34). Both RED today, by
  design: `evidence/chaos/before-day2/`, `evidence/crash-matrix/before-day2/`. The matrix binds :4100
  itself, so stop the Compose bank first; chaos needs the Compose stack and stops it at the end.
- **Replay** gained the additive `onStep` hook (D34); **the worker** gained `ROTE_FAULT` /
  `ROTE_FAULT_ENABLE` (test-only, refused unless both are set).
- **CI** `.github/workflows/ci.yml` (D35): Node 22 + postgres:17 full suite, Node 25 unit tests, an
  image build. `engines.node` is `>=22`.
- **`vitest run --exclude …` does nothing to a project's file list.** `npm run test:unit` skips the DB
  files because `vitest.config.ts` reads `npm_lifecycle_event` / `ROTE_SKIP_DB_TESTS=1`, not because of
  a CLI flag (D35 amendment; CI's first run caught it).
- On Windows, `child.kill("SIGTERM")` is a hard terminate, and `process.kill(pid, "SIGKILL")` shows up
  as exit code 1, not a signal; the crash matrix records which it saw. CI (Linux) has real signals.
- ~~Not changed: the Compose lease is still 300 s with no heartbeat (Step 6).~~ Step 8 restored 30 s / 10 s.

## Fleet Step 6: worker, async API, Docker stack (2026-11-10)

- `src/worker/`: `main.ts` (entrypoint), `loop.ts` (poll loop, graceful stop), `runJob.ts`
  (preflight + `invokeCapability` with `approveRisky`), `outcome.ts` (`jobOutcomeFor`, D25),
  `complete.ts` (fenced completion), `credentials.ts` (`ROTE_CRED_<TENANT>_<INPUT>` + redactor),
  `bankForward.ts` (D26), `backoff.ts`. Transient-vs-fatal DB errors: `src/queue/transient.ts`.
- `catalog serve --queue` adds `?mode=async`, `GET /jobs/:id?tenant=` and `GET /healthz` (D27).
  `?tenant=` is scoping, **not authentication** (none exists, by scope).
- `docker compose up -d --build` runs postgres, bank (one), api (:8080) and `ROTE_WORKERS` (4)
  workers from one image `rote-fleet:local` (D28): first build 283 s cold, 3.58 GB
  (`evidence/step-06/docker/`). `docker compose up -d postgres` alone still needs no credentials.
- The Docker VM: 8 CPUs, ~3.8 GiB RAM, plus 8 GB swap (`.wslconfig`, set by the builder on
  2026-11-10 after the Docker engine stopped responding mid-build). The 100-job run peaked at
  ~260 MiB per worker.
- Day-1 exit: `npm run evidence:day1` → `evidence/fleet-day1-exit/check.txt`, `RESULT: PASS`.
- **Known flake (Step 6):** `net::ERR_INSUFFICIENT_RESOURCES` from Chromium in
  `src/replay/fleet.test.ts` once under the full parallel suite; the rerun passed
  (`evidence/step-06/flakes.md`). *Mitigated in Step 7 (D31): browser files capped at 3 concurrent.*
- Test files under `mock-app/` have two pre-existing TypeScript errors (`transfer.browser.test.ts`
  lines 89 and 121, `Object is of type 'unknown'`). They are invisible to `npm run build` because
  `tsconfig.json` excludes `*.test.ts`, and vitest does not typecheck. Present on HEAD before Step 6;
  not fixed here. **Fixed in Step 7 (A3):** a typed `ledgerEntries()` helper (`Response.json()` is
  `unknown` in current `@types/node`), and `npm run typecheck` (`tsconfig.typecheck.json`: everything,
  tests and `scripts/` included, no emit) is clean and runs in CI.

## Fleet Step 5: Postgres is required (2026-11-09)

- `docker compose up -d postgres` starts `postgres:17` (resolved digest
  `postgres@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f`, PostgreSQL 17.11)
  on `127.0.0.1:55432`, data in the named volume `pgdata`. Health: `pg_isready`.
- `npm test` needs it and fails loudly without it (`PostgresUnreachableError`); `npm run test:unit`
  runs everything except `*.db.test.ts`. Tests use the `rote_test` database (created on demand), one
  schema per test file (D20); the dev database is `rote`.
- `npm run db:migrate` applies `db/migrations/*.sql` to `ROTE_DATABASE_URL` (default
  `postgres://rote:rote_dev_only@127.0.0.1:55432/rote`; `.env.example` lists the variables).
- The queue lives in `src/queue/` (enqueue, dequeue, migrations, row schemas); design in
  `docs/plans/step-05.md`, decisions D16–D23.
- **Approvals are version-bound** (D15). All five committed status files name their version; the
  transfer pair was re-approved for 1.1.0 on new evidence (`evidence/transfer-replay-1.1.0/`).

## The seven questions

### 1. Language, framework, and how replay is invoked

TypeScript (strict, ESM, `tsx` to run, `tsc` to build), Node 20+. Zod for every schema, Playwright
for the browser, Express 5 for HTTP, pino for logs, vitest for tests, commander for the CLI.

Replay is one async function: `runReplay(options: ReplayOptions): Promise<ReplayResult>` in
`src/replay/replay.ts`. Three entry points call it:

| Entry point | Where | Notes |
| --- | --- | --- |
| Function | `runReplay` / `invokeCapability` (`src/catalog/invoke.ts`) | `invokeCapability` adds param validation + tenant override resolution, then calls `runReplay` |
| CLI | `src/cli/index.ts` — `replay`, `operator`, `catalog invoke` | `operator` passes an `EscalationController` so `needs_human` pauses instead of exiting |
| HTTP | `src/catalog/http.ts` — `POST /capabilities/:id/invoke` | Calls `invokeCapability` |

The fleet worker should call **`invokeCapability`** (it already does param validation and tenant
resolution), extended with the new options below.

### 2. Can replay run in a separate process? Shared state?

**Yes — verified by a spike.** Four `replay` CLI processes run at once against one mock bank
(members 10001/10002 alternating, different usernames) all returned `success` with the correct
balance for their own member, in 9 s wall-clock total. No crosstalk.

What each run touches, and whether two workers would fight over it:

| Resource | Shared? | Verdict for the fleet |
| --- | --- | --- |
| Browser | `WebSurface.launch()` starts a **whole new Chromium per run** and `close()` closes the browser | Works, but wasteful. The brief wants one browser per worker, one context per job → add a way to pass an existing `Browser` in (see "Changes to replay") |
| Evidence dir `evidence/<runId>/` | `runId` = capability id + timestamp + 8 random hex chars | No collisions |
| `status/<capabilityId>.json` (confidence/approval) | Written by `recordConfidenceRun` **only for draft capabilities**; approved ones are never written | Approved capabilities: safe. Draft capabilities: a known lost-update race (documented in `src/confidence/store.ts`). Fleet rule: only run **approved** capabilities unattended — which `checkApproval` already enforces |
| Module-level state in `src/` | None found (no top-level `let`, no singletons). `EscalationController` is per-run | Safe |
| Mock bank state | In-memory `Map`s in `mock-app/data.ts`, one process | Fine — workers are clients of it, not owners |
| Escalation console | Fixed port 4200, only in the `operator` CLI | Not used by fleet workers |

Conclusion: no shared-state fix is needed before Day 1. The "budget half of Day 1" risk in the
brief does not apply.

Re-verified 2026-11-09: four concurrent `replay` CLI processes against one mock bank (members
10001/10002 alternating, distinct usernames) all returned `success` with the right balance for their
own member ($4532.10 / $812.55). Two further details from re-reading the code:

- `defaultEvidenceBaseDir()` (`src/evidence/recorder.ts:13`) is `os.tmpdir()/rote-evidence-test`
  when `VITEST` is set and the cwd-relative `evidence/` otherwise. Fleet workers must pass
  `evidenceBaseDir` explicitly (a per-container volume), or every job writes screenshots into the
  repo's tracked `evidence/` folder.
- The replay path does one `readFile` of `status/<id>.json` per run (`checkApproval`); an approved
  capability is never written. All three committed capabilities are grandfathered `approved`, and
  the new transfer artifacts must be approved with a recorded reason before the fleet can run them.
  *Updated in Step 5: approvals are now bound to the artifact version (D15); all five status files
  record `approvedVersion`, and a run of a capability approved for a different version is refused.
  A capability approved for another version is recorded like a draft (it is written), so the fleet
  rule stays: run only capabilities approved for their current version, never `approveUnattended`.*

### 3. Where are irreversible steps marked?

Two places, and replay uses the **live** one:

- **Live classification (authoritative at replay time):** `policyGate()` in `src/safety/policy.ts`
  returns `risk: "risky"` for any `click` whose accessible name matches `DEFAULT_RISKY_CLICK_NAMES`
  (`/^confirm$/i`, `/^submit$/i`, `/^delete$/i`, `/^remove$/i`). Only `click` can ever be risky.
- **Recorded in the artifact:** each `Step` has `risk: "safe" | "risky"` (schema in
  `src/artifact/schema.ts`), set by what discovery observed. `open-sub-account-confirmed.json`'s
  final Confirm step is `"risky"`.

`runReplay` refuses a risky step unless `approveRisky: true` (otherwise it returns or pauses with
`needs_human`). The fleet reuses exactly this: the commit-intent write wraps **the step where
`decision.risk === "risky"`**, so there is one definition of "irreversible" in the codebase, not two.

**Correction / hazard found on verification.** `Step.risk` in the artifact is *not read by replay*
at all (`replay.ts` only uses `decision.risk` from `policyGate`; the field is informational). And
the live classification is fragile in one specific way: `clickTargetName()` (`policy.ts:91-96`)
uses the **`roleName` strategy's name if one exists, otherwise `describedAs`**. So a tenant
override that drops the `roleName` strategy and describes the button as, say, "Submit button"
would fail `/^submit$/i` and the click would be classified **safe** — silently skipping the
commit-intent hook. Tenant-c's hostile `<a>` buttons make a textAnchor-only override tempting.
Rule for the transfer artifacts and any override: keep a `roleName` strategy named exactly
"Submit" on the irreversible step, and add a test per tenant asserting the live gate says risky.

**Fixed in Step 4 (2026-11-09).** `runReplay` now treats a step as irreversible if the live gate
says risky **or** the artifact step has `risk: "risky"` (`replay.ts`, "Hardening"). `step.risk` is
read, and the override hazard above no longer skips the gate, the hooks or the post-attempt rules:
`src/replay/fleet.test.ts` replays a step-11 that has only a textAnchor and is described as
"Submit control" (the gate says safe). It is refused without `approveRisky` (0 rows), and with it,
`onIrreversible.before` runs. Evidence records `riskSources: {gate, artifact}`. The roleName rule
above still stands as good practice.

### 4. Transaction history page and memo field in the mock bank?

**Neither exists — and there is no transfer flow at all.** The mock bank has: login, member
lookup, member detail, and open-sub-account (form → confirm → "Created"). That is the only
irreversible action, and the "Confirm" POST **persists nothing**: it clears the session draft and
renders a flash page.

This is the biggest gap between the brief and the repo. See "Plan adjustments" below.

### 5. A ledger a test script can read directly?

**No.** Nothing in the mock bank records completed actions. Members and balances are a hard-coded
array; there is no database, file, or debug endpoint for writes.

The repo already has a pattern for test-only hooks: unprefixed `/control/*` routes (session
timeout, transient errors, unexpected dialog). A ledger read fits there: `GET /control/ledger`.

### 6. How does `POST /capabilities/:id/invoke` run today?

**Synchronously, in the request.** The handler `await`s `invokeCapability(...)`, which launches a
browser and replays to completion, then responds `200` with the `ReplayResult` — whatever its
status (`business_outcome`, `needs_human` and `failure` are normal outcomes, not HTTP errors).
`404` for an unknown id, `400` for invalid params. Artifacts are re-read from disk on every call.
No idempotency, no job id, no timeout.

The async mode in the brief is additive: keep this synchronous path as-is (existing tests and the
agent demo use it) and add `?mode=async` (or a `Prefer: respond-async` header) that enqueues.

### 7. Is Docker available on the builder's machine?

**Yes (confirmed 2026-11-09).** Windows AMD64, Docker Desktop running: `docker version` → client
and server 29.9.3 (linux/amd64, API 1.56); `docker compose version` → v5.7.0. The Docker VM has
**8 CPUs and ~4.0 GB RAM** (`docker info`), which is tight for 8 Chromium workers plus Postgres,
Jaeger, Prometheus and Grafana — see the open question in the Day-1 handoff. Installed
`playwright` is **1.62.1**, which is what the worker image tag must match. *(Step 12c: 1.65.1 now, and
`npm run check:playwright-pin` checks that the two match.)*

## Where the repo disagrees with the brief

1. **No transfers, no ledger, no history, no memo** (Q4/Q5). The brief's whole correctness story
   is "transfers, checked against the bank's ledger". The mock bank has to grow a transfer flow
   first.
2. **`CLAUDE.md` forbids this project.** Its non-negotiables say: "Do NOT build scaling infra
   (queues, clusters, multi-tenant plumbing). Single process." That was right for the original
   scope; the fleet deliberately reverses it. It must be updated in the first commit, or every
   future Claude Code session in this repo will push back against the fleet code.
3. **Per-run confidence is not in `ReplayResult`.** It is only written to the run's evidence log
   and read back by `readRunConfidence()` (the CLI's `--show-confidence`). The circuit breaker can
   reuse that function — no schema change needed.
4. **`runReplay` has no hook around the risky step.** The brief's commit-intent write must happen
   "right before the irreversible click" and only if the lease is still held. Today the only
   control is the boolean `approveRisky`.
5. **Test count matches** (83). Tests need Playwright's Chromium (`npx playwright install
   chromium`, as in the README). One test is flaky under load — see "Known flake".
6. **There are three tenants, not two, and the transfer flow must work on all of them.**
   `mock-app/tenants.ts` defines tenant-a (root `/`), tenant-b (`/tenant-b`, relabelled "Find
   Member" / "Savings Balance") and tenant-c (`/tenant-c`, **hostile markup**: `<a href>` instead
   of `<button>`, no `<label for>`, no `<table>`; same visible text as tenant-a). Every form field
   and button goes through `field()` / `actionControl()` in `mock-app/views.ts`, so new transfer
   views must use those helpers or tenant-c breaks. Sessions are per-tenant cookies. The first
   draft of these notes did not mention this.
7. **Docs elsewhere say the opposite of the fleet.** After the CLAUDE.md change, these comments
   are stale: `REPORT.md` (~line 39 "a single process is the simpler… choice", ~line 336
   "scaling infra CLAUDE.md says not to build") and the comment above `writeCapabilityStatus`
   in `src/confidence/store.ts:43-47`. Not edited in this step; fix when the fleet README lands.
   *(The `store.ts` comment was fixed in Step 5 Part A; `REPORT.md` was updated in Step 6, when the fleet README section landed.)*
8. **Mock-bank state is per-process and in memory** (`mock-app/data.ts`, `app.ts` module-level
   flags like `transientEnabled`). Under Compose the bank is one container; a restart wipes
   sessions *and* the ledger, so chaos scripts must never restart it mid-run.

## Plan adjustments (Day 1)

1. **First commit: update `CLAUDE.md`** — replace the "do not build scaling infra" rule with the
   fleet's scope and its single-machine limit. Logged in `docs/DECISIONS.md`.
2. **Mock bank: add a transfer flow** that mirrors the existing sub-account flow's shape, so
   locators and recognizers work the same way:
   - `GET/POST /member/:id/transfer` — from account, to member/account, amount, **memo** (free text)
   - `GET/POST /member/:id/transfer/confirm` — summary + a **"Submit"** button (matches the
     existing risky pattern, so `policyGate` classifies it with no change)
   - On submit, append to an in-memory **ledger** `{id, memberId, toAccount, amount, memo, at}`
   - `GET /member/:id/history` — server-rendered table of that member's transfers, memo column
     included (read-only; this is what recovery reads)
   - `GET /control/ledger` — JSON dump for the test oracle only; workers never call it
   - Fault knobs for the "bank slow or down" scenario: `/control/latency/:ms`, `/control/errors/on|off`
3. **Two new capability artifacts:** `transfer` (the irreversible job) and `transfer-history-lookup`
   (read-only, finds a memo — used by `commit.verify`). Discovery needs an API key and stops at
   confirmation screens by design, so the default is to **hand-author them in the same shape as
   `open-sub-account-confirmed.json`** (which is itself a hand-made fixture), validate them through
   `deserializeCapability`, approve them with a recorded reason, and add replay tests. Open
   question for the builder: re-run discovery for the read-only lookup later, as evidence?
4. **Replay gains three optional, additive options** (extend, don't fork; every existing call
   site keeps working unchanged). *Built in Step 4 (docs/plans/step-04.md, D10–D13); `after()`
   now runs once the bank has answered (D12), and `invokeCapability` passes all three through.*
   - `browser?: Browser` — reuse a worker's browser; `WebSurface` opens a fresh context per run and
     closes only that context
   - `onIrreversible?: { before(step): Promise<void>; after(step): Promise<void> }` — `before`
     writes the commit intent and throws if the fencing check fails (the click never happens);
     `after` is where the crash-after-submit fault flag fires
   - `signal?: AbortSignal` — aborted when the heartbeat loses the lease; replay closes the
     context immediately
5. **Chaos runs through Docker.** Windows has no `SIGSTOP`, and `SIGKILL` is just
   `TerminateProcess`; running workers as Compose services gives real `KILL` and real pause
   (`docker pause`) on any host OS. The CI integration tests (crash-before/after submit) use
   in-process fault flags, so they are OS-independent.

## Answers from the builder (2026-10-29)

- **Windows machine; Docker Desktop is installed and running** (WSL2 backend; verified 2026-11-09). So the brief's original design stands, with no workarounds:
  - `docker compose up` runs Postgres, the mock bank, the API, N workers, Jaeger, Prometheus and
    Grafana. Worker images build from the official Playwright image pinned to the repo's
    `playwright` version, so the browser inside matches the package.
  - Random kills use `docker kill --signal=KILL <worker>`; the zombie scenario uses
    `docker pause` / `docker unpause` (cgroup freezer — the real SIGSTOP/SIGCONT effect). The
    chaos script drives these through the Docker CLI, so it runs the same from PowerShell.
  - Unit and integration tests still run on the Windows host with `npm test`, against Postgres
    in a container. The crash-before/after-submit tests use in-process fault flags, so CI needs
    no Docker-in-Docker tricks beyond a Postgres service.
- **Transfer artifacts: hand-authored** (no API key, no cost), validated through
  `deserializeCapability` and tested like the existing fixtures.
- **Workflow:** the builder runs Claude Code in VS Code with GitHub access. Each step is handed
  to Claude Code as a prompt; Claude Code plans, the plan is reviewed, then it builds and ends
  with a handoff report that is reviewed before the next step.
