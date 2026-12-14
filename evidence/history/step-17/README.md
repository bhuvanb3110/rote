# Step 17: final polish (D87–D91)

The plan: [`docs/history/plans/step-17.md`](../../../docs/history/plans/step-17.md). The runs the README cites went
straight into `evidence/proof/` (the mutation check, the observability proof, the clean-clone check); this folder
holds the step's own test logs and the knip records.

## Test runs

Every run's full log, passing or not (`scripts/npm-test-log.ps1`, which appends the exit code and wall time).

| Log | Command, before which commit | Files | Tests | Wall |
| --- | --- | ---: | --- | ---: |
| `test-logs/01-test-fast-discovery-mask.txt` | `test:fast`, discovery masking | 86 | 989/989 | 178 s |
| `test-logs/02-test-fast-mutant-19.txt` | `test:fast`, mutant 19 | 86 | 989/989 | 180 s |
| `test-logs/03-test-fast-screenshot-rule.txt` | `test:fast`, the crash matrix's screenshot rule | 87 | 997/997 | 176 s |
| `test-logs/04-test-fast-knip.txt` | `test:fast`, knip as a devDependency | 87 | 997/997 | 194 s |
| `test-logs/05-test-fast-tidy-script.txt` | `test:fast`, the tidy script and `check:links` | 88 | 1007/1007 | 180 s |
| `test-logs/06-test-fast-tidy.txt` | `test:fast` on the staged tidy: **1 failed** (below) | 88 | 1006/1007 | 186 s |
| `test-logs/07-test-fast-tidy-rerun.txt` | `test:fast`, the tidy with the stamp fix | 88 | 1007/1007 | 195 s |
| `test-logs/08-test-fast-defaults.txt` | `test:fast`, script defaults and `CLAUDE.md` | 88 | 1007/1007 | 182 s |
| `test-logs/09-test-fast-proof-pick.txt` | `test:fast`, the trace picker and the later dashboard | 88 | 1008/1008 | 178 s |
| `test-logs/10-test-fast-dashboard-trigger.txt` | `test:fast`, the dashboard trigger counting kills from the chaos run (the tree also held the uncommitted link-rule tests: +2) | 88 | 1010/1010 | 220 s |
| `test-logs/11-test-fast.txt` | `test:fast`, the trigger counting recovered crashes | 88 | 1008/1008 | 227 s |
| `test-logs/12-test-fast-proof-pass-through.txt` | `test:fast`, the proof script passing `--jobs` and `--duration` through | 88 | 1008/1008 | 235 s |
| `test-logs/13-test-fast-creds-gate-renames.txt` | `test:fast`, the credential gate skipping pure renames | 88 | 1010/1010 | 247 s |
| `test-logs/14-test-fast-intent-required.txt` | `test:fast`, the trace pick requiring A's intent and preferring its Submit | 88 | 1010/1010 | 218 s |
| `test-logs/15-test-fast-public-link-rule.txt` | `test:fast`, `check:links` failing a public doc that links a step or day path | 88 | 1012/1012 | 228 s |
| `test-logs/16-npm-test-full.txt` | the full `npm test` (every project, Postgres up, no fleet), once before pushing | 96 | 1052/1052 | 440 s |

**The one failure (run 06)** was not a flake: `src/chaos/batchCommit.test.ts` runs `chaos-seeds` in a temp folder and
expects the tree's commit stamp. With the tidy's 11,230 renames staged, `git status --porcelain` printed more than
`execFile`'s default 1 MiB buffer, the call threw, and `gitCommitStamp` returned `unknown` instead of `+dirty`. Fixed
at the cause (a 256 MiB buffer, `scripts/lib/git.ts`), in the tidy's own commit; run 07 is the same tree with the fix.

## knip (D89)

- `knip/lockdiff.txt`: the lockfile change of `npm install --save-dev --save-exact knip@6.52.0 --before=2026-12-07`:
  knip and its dependencies, all dev; one existing dev transitive moved (`tinyexec` 1.3.0 → 1.5.1).
- `knip/deadcode.txt`: `npm run deadcode`, exit 1 by design: the 15 exports and 32 types D84 keeps, nothing else.
- `knip/npm-audit.txt`: `npm audit` after the install: 0 vulnerabilities.
- `npm-audit-final.txt`: `npm audit` on the final tree, before pushing: 0 vulnerabilities.

## The observability proof's attempts

Each attempt is one `npm run observability-proof` on a clean tree; every one that failed is kept here as it
finished, and the one that passed went to [`evidence/proof/observability/`](../../proof/observability/).

| Folder | Chaos run | Why the script failed |
| --- | --- | --- |
| `observability-attempt-1-no-dashboard/` | PASS, 100/100 | The trigger read recoveries with `increase()` only, which cannot see a counter series that first appears at 1: it never saw enough, and took no dashboard picture. Fixed: kills counted from the chaos run's own event lines. |
| `observability-attempt-2-few-verify-recoveries/` | PASS, 100/100 | It asked `rote_recoveries_total` for 3; that counter holds verify decisions only (3 in the whole run, 2 seen). Fixed: recovered crashes are `rote_worker_crashes_total`, plus 1 verify decision. |
| `observability-attempt-3-trace-clipped/` | PASS, 100/100 | Dashboard taken. The one qualifying job's trace lost worker A's commit.intent and Submit (the kill took their export batch). |
| `observability-attempt-4-trace-clipped/` | PASS, 100/100 | Dashboard taken. The qualifying job's trace kept A's commit.intent but not its Submit. |
| `observability-attempt-5-no-qualifying-job/` | PASS, 100/100 | No job qualified by its rows: the one verify (already_done) was not a clean kill-after-Submit. |
| `observability-attempt-6-no-dashboard/` | PASS, 100/100 | No kill landed after a commit intent (recoveries: requeued after a crash only): no verify decision, so no dashboard trigger, and no trace candidate either. |
| `observability-attempt-7-no-dashboard/` | PASS, 100/100 | The same as 6. |
| `observability-attempt-8-no-qualifying-job/` | PASS, 100/100 | Dashboard taken. The one kill after an intent ended in a resubmit, not already_done. |
| `observability-attempt-9-no-dashboard/` | PASS, 100/100 | One already_done verify, too late in the run for Prometheus to show it before the end. |
| `observability-attempt-10-orphans-recovering-worker-killed/` | **FAIL**: 300/300 ok, 0 duplicates, 0 lost, but 13 unexplained orphan spans on one job | 300 jobs over 450 s. Not a ledger failure: a telemetry finding, below. |
| `observability-attempt-11-no-submit-span/` | PASS, 300/300 | Dashboard taken; 2 jobs qualified, the best showed A's commit.intent but not its Submit. The rule then changed (below). |
| [`evidence/proof/observability/`](../../proof/observability/) (attempt 12) | PASS, 300/300 | Nothing: both pictures taken. 6 jobs qualified; the pick shows A's commit.intent **and** its Submit. |

Attempts 3 to 9 show the cause: a trace candidate needs a kill between a job's commit intent and its completion,
a second or two per job, and a 100-job, 150 s run holds one or two such kills at most; the full story also needs
that kill to land after the Submit step's span was exported. The script then took `--jobs` and `--duration` (D91),
and the next attempt ran 300 jobs over 450 s.

**Attempt 10's orphans: the recovering worker killed inside its own export window.** Job `a88b7e71…`: worker
`766e328ebc03-7-3bb2` (rote-worker-4) wrote attempt token 3's commit intent and was killed; at 11:20:03.993Z
rote-worker-2 (`fb4e3c8f3192-7-cd5c`) recovered it (T6.4: the attempt closed `crashed`, its verify phase token 4
claimed) and emitted the synthesized `job.attempt.recovered` holder right after its transaction
(`src/worker/telemetryEvents.ts` `recordRecoverySpans`). The chaos schedule killed rote-worker-2 at 11:20:04.744Z,
751 ms later, inside the 500 ms batch delay plus the export: the holder never reached Jaeger, and worker A's 13
exported children have no parent. Token 5 (rote-worker-1) then decided `already_done`; 1 ledger row. It is the same
after-complete window D71 allows, but for the worker that closed the row as `crashed` (the recovery), which the rule
(`src/telemetry/orphans.ts`) deliberately never explains. The rule is the reviewer's, so it is unchanged here and the
run stays a failure; it is an open question in the step's handoff.

**Why no trace showed the Submit.** The Submit step's span ends only when the confirmation page shows (167–799 ms,
median 305, over the 18 traces saved in this repo); then step-12 (68–313 ms, median 139) and the completion follow. A
kill late enough for the 500 ms batch to have exported the Submit is almost always after the job completed, and then
the job is no candidate. Attempts 3, 4 and 11 had 4 qualifying traces: 0 showed the Submit, 2 the intent. The request
was that the picker *prefer* such a job; it had been made a requirement. The pick now requires A's commit.intent
(written just before the Submit click) and still prefers the Submit (D91).
