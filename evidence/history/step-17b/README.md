# Step 17b: four follow-ups (D92; amendments to D71, D83, D88, D90, D91)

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

Each folder's `screenshots-pruned.txt` gives the counts per scenario; 6.5 MiB became 0.2 MiB in each. **Not pruned
(not part of the request):** seven matrices from before the rule still hold 3,284 PNGs.

| Folder | PNGs |
| --- | ---: |
| `evidence/history/crash-matrix/before-day2/` | 111 |
| `evidence/history/crash-matrix/step-08/` | 243 |
| `evidence/history/crash-matrix/step-09/` | 554 |
| `evidence/history/crash-matrix/step-10a/` | 594 |
| `evidence/history/crash-matrix/step-10b-final-5-2/` | 594 |
| `evidence/history/step-12/crash-matrix/` | 594 |
| `evidence/proof/crash-matrix-30s-10s/` | 594 |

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
