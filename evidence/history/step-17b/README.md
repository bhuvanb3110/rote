# Step 17b: four follow-ups and a review round (D92, D93; amendments to D71, D83, D88, D90, D91)

The plan: [`docs/history/plans/step-17b.md`](../../../docs/history/plans/step-17b.md). Branch `chore/followups`, from
`main` at `59d6dd7`.

## Test runs

Every run's full log, passing or not (`scripts/npm-test-log.ps1`, which appends the exit code and wall time).

| Log | Command, before which commit | Files | Tests | Wall |
| --- | --- | ---: | --- | ---: |
| `test-logs/01-test-fast-orphan-rule.txt` | `test:fast`, the generalized orphan rule | 88 | 1023/1023 | 185 s |
| `test-logs/02-test-fast-synthesized-replica.txt` | `test:fast`, the synthesized span's replica | 88 | 1028/1028 | 196 s |
| `test-logs/03-test-fast-comment-paths-script.txt` | `test:fast`, the comment-path script | 89 | 1039/1039 | 191 s |
| `test-logs/04-test-fast-comment-paths-live-lines.txt` | `test:fast`, the script keeping live lines | 89 | 1041/1041 | 217 s |
| `test-logs/05-test-fast-comment-rewrite.txt` | `test:fast`, the comment rewrite itself | 89 | 1041/1041 | 222 s |
| `test-logs/06-npm-test-full.txt` | the full `npm test` (every project, Postgres up, no fleet), once before pushing | 97 | 1081/1081 | 470 s |

No failure and no flake in any of them. Also on the final code: `typecheck.txt` (clean), `npm-audit.txt` (0
vulnerabilities), `deadcode.txt` (`npm run deadcode`, exit 1 by design: the same 15 exports and 32 types D84 keeps as
Step 17, nothing new). The mutation check runs in CI.

## 1. The orphan rule, generalized (D92)

Tested in `src/telemetry/orphans.test.ts` (the rule), `scripts/lib/jaeger.test.ts` (the judge, and Step 17's attempt
10 judged again from its saved files), and `src/worker/recover.db.test.ts` / `reconcile.db.test.ts` (the recoverer's
name read back from the rows recovery really writes).

**Attempt 10, judged again** (`evidence/history/step-17/observability-attempt-10-orphans-recovering-worker-killed/`):
- With its events: 70 orphans, **70 explained**, 0 unexplained.
  - Its 13 are on job `a88b7e71`, explained as "recovery window". Attempt token 3 of `766e328ebc03-7-3bb2` was closed
    `crashed` at 11:20:03.993Z by the recovery of `fb4e3c8f3192-7-cd5c`.
  - That worker was killed by the kill of `rote-worker-2`, issued 11:20:04.148Z (155 ms later) and returned
    11:20:04.739Z.
- Without that one kill: **28 unexplained**. They are the 13 the run failed on, and 15 on job `717a0aa8`. The same
  kill explained those 15 under D71: that worker's own `success` write, 15 ms before.

**The chaos run** (`chaos-observability/`): one standard run with `--observability`, as the README's Quickstart runs
it, on `6627bcb` (this branch's final code). Seed 590105642: 100 jobs, 4 workers, 16 kills and a 45 s freeze.
- **RESULT: PASS.**
  - The oracle: ok=100, 0 duplicates, 0 lost.
  - The traces: 100/100 read back, 1,901 spans.
  - Credential values: none in traces, rows, logs or evidence.
- **15 orphan spans on 1 job, 15 explained, 0 unexplained.**
  - All 15 are the after-complete window: attempt token 1 of `7abcfbf26904-6-a745`, closed `success` at
    13:36:47.145Z; the kill of `rote-worker-4` was issued 234 ms later.
  - This run had no recovering worker killed in its own window, so the new branch of the rule was not exercised live.
    Attempt 10's replay above is that case.

## 2. A synthesized span's replica (D83 amendment)

Tested in `src/telemetry/telemetry.test.ts`, `src/worker/telemetryEvents.test.ts` and
`src/telemetry/redaction.test.ts`. The chaos run cannot show it: chaos saves only the traces that hold orphans (its
one orphan trace had no synthesized span), and Jaeger's in-memory store stops with the fleet.

## 3. The two older crash matrices, pruned (D88 amendment)

| Folder | Scenarios | PNGs before | Deleted | Kept |
| --- | --- | ---: | ---: | ---: |
| `evidence/history/step-14/crash-matrix/` | 23/23 passed; canonical `after-submit` | 594 | 574 | 20 |
| `evidence/proof/telemetry-failure/crash-matrix-telemetry-dead/` | 23/23 passed; canonical `after-submit` | 594 | 574 | 20 |

Each folder's `screenshots-pruned.txt` gives the counts per scenario; 6.5 MiB became 0.2 MiB in each. The seven
matrices from before the rule were left for the reviewer, who answered yes: see section 5.

## 4. Pre-tidy paths in code comments (D90 amendment)

`comment-paths-report.txt` is the output of `npx tsx scripts/comment-paths.ts --write`, every path listed.

- **Rewritten:** 158 paths in 157 comment lines in 112 files (106 TypeScript; 6 YAML, Dockerfile or PowerShell).
- **The proof:**
  - a `--removeComments` emit of the whole tree by `tsc` (`tsconfig.typecheck.json`, tests included), before and
    after: 251 files, every one byte-identical, each changed file covered;
  - the `#` files changed only full-line comments outside any block;
  - the diff: 157 lines out, 157 in, every one a comment line.
- **Kept, listed in the report:**
  - 12 paths on lines that state what the code does today (an `--out` default, a usage line, `collect()`'s
    behaviour);
  - 21 that exist today or that no row maps;
  - `db/migrations/` (10 comment lines; never edited once applied), the tidy's own files, string literals.
- A second dry run on the result rewrites 0.

Step 17's "~135 comments" counted only some path forms. This count is every path MOVES.md maps, found by the
script.

The 12 "live" lines are gone since section 6: each stated an old default, and now states the new one. A dry run on
`2cd789d` rewrites 0 and keeps no live line.

# Review round: both open questions answered yes

The reviewer approved PR #13 and asked for both in this PR.

## 5. The seven pre-rule crash matrices, pruned (D88 amendment)

`npm run crash-matrix:prune` on each (commit `7316e94`). Only `.png` files were deleted; every `run.jsonl`, log and
JSON file is kept. No doc linked a PNG in any of them (searched first; `check:links` OK).

| Folder | Scenarios | PNGs before | Deleted | Kept |
| --- | --- | ---: | ---: | ---: |
| `evidence/history/crash-matrix/before-day2/` | 1/16 passed (15 `LOST`, the bug Day 2 fixed); canonical `after-complete` | 111 | 0 | 111 |
| `evidence/history/crash-matrix/step-08/` | 16/16; canonical `after-submit` | 243 | 233 | 10 |
| `evidence/history/crash-matrix/step-09/` | 23/23; canonical `after-submit` | 554 | 534 | 20 |
| `evidence/history/crash-matrix/step-10a/` | 23/23; canonical `after-submit` | 594 | 574 | 20 |
| `evidence/history/crash-matrix/step-10b-final-5-2/` | 23/23; canonical `after-submit` | 594 | 574 | 20 |
| `evidence/history/step-12/crash-matrix/` | 23/23; canonical `after-submit` | 594 | 574 | 20 |
| `evidence/proof/crash-matrix-30s-10s/` | 23/23; its canonical `after-submit` run kept | 594 | 574 | 20 |
| **Total** | | **3,284** | **3,063** | **221** |

With sections 3 and 5, and the matrices pruned by hand in 12c, 13b and 13c, every committed matrix now follows the rule
(each `matrix.md` checked).

## 6. Every default output under a git-ignored `evidence/runs/<script>/` (D93)

`src/evidence/runs.ts`'s `defaultRunDir` builds every default, and `.gitignore` ignores `evidence/runs/` (commit
`2cd789d`).
- **What moved:**
  - the `--out` defaults of `chaos`, `crash-matrix`, `breaker-demo`, `evidence-day1-exit`, `mutation-check`,
    `observability-proof` and `verify-scenarios`;
  - the fixed outputs of `evidence-queue`, `evidence-tenant-confidence` and `evidence-transfer-replay`;
  - the CLI recorder: `evidence/<runId>/` became `evidence/runs/cli/<runId>/`.
- **Examples:** those in the `chaos-seeds` and `load-test` messages, the usage lines, and the two `.ps1` usage
  examples.
- **Docs:** the README Quickstart's report path (`evidence/runs/chaos/<time>-seed-<n>/check.txt`), and
  `docs/OPERATING.md` ("Where runs write", the chaos default). `docs/CAPABILITIES.md` names where discovery writes.
- **Tested** in `src/evidence/runs.test.ts`:
  - `git check-ignore` agrees on `runs/`, and not on `proof/` or `history/`;
  - a guard fails on any non-test `path.join` / `path.resolve` that builds a folder under `evidence/` outside
    `defaultRunDir`.
    - Applied to the code before the change (`7316e94`), its pattern finds 11 lines: the 10 defaults, plus one
      trailing comment in `comment-paths.ts` that quoted one. After the change it finds 0.
    - It cannot see a bare `"evidence"` string, which is what the CLI recorder returned; that default now comes from
      `defaultRunDir("cli")` too.

**Test runs of the review round.**

| Log | Command | Files | Tests | Wall |
| --- | --- | ---: | --- | ---: |
| `test-logs/07-test-fast-runs-defaults.txt` | `test:fast`, before `2cd789d` | 90 | **1 failed**, 1045 passed | 226 s |
| `test-logs/08-test-fast-runs-defaults-rerun.txt` | `test:fast` again, before `2cd789d` | 90 | 1046/1046 | 249 s |
| `test-logs/09-test-fast-fleet-stopped.txt` | `test:fast` from scratch, only Postgres up, on `c1ff373` | 90 | 1046/1046 | 252 s |
| `test-logs/10-npm-test-full.txt` | the full `npm test`, once before pushing, only Postgres up, on `c1ff373` | 98 | 1086/1086 | 508 s |

**Logs 07 and 08 do not count as proof.** The whole Compose stack (4 workers, API, bank, Jaeger, Prometheus, Grafana)
had been started at 19:19 local time, before both, and was not checked. OPERATING says never to run the suite with the
fleet up on this 8 GB laptop. It was then stopped (everything but Postgres; `docker compose stop`, data kept). Logs
09 and 10 are the proof, run from scratch on the final code.

**A flake, reported.** Log 07's one failure was `src/catalog/apiMetrics.db.test.ts`, "a gauge query held by a
lock…". One API request during the blocked scrape took 1,028 ms against its bound of 288 ms (baseline 38 ms).
Nothing in this change touches the API or its metrics. The 4-worker fleet running beside it is the likely cause. The
file passed 3 of 3 alone, and every later run passed.
