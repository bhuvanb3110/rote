# Step 13b evidence: traces, one trace per job across workers

The plan is `docs/plans/step-13b.md`. The decisions are D67 (evidence redaction and gate), D68 (trace identity) and
D69 (the span catalogue), plus amendments to D35, D63, D65 and D66. The reviewer decisions it starts from are in
`docs/plans/step-13.md`, "Reviewer decisions on 13a and 12c".

Every number below was written by a script. The final proof ran on **`a7598b5`** (the last code/docs commit), with
the fleet down for every test run.

| Proof | Files | Result |
| --- | --- | --- |
| Baseline on `main` (`344f759`), before any change | `npm-test-baseline-main.txt` | 73 files, **787/787**, 341.9 s |
| `npm test` per commit | `npm-test-item9-ci-node.txt`, `npm-test-item11-evidence-redaction.txt`, `npm-test-0009.txt`, `npm-test-telemetry-seam.txt`, `npm-test-worker-spans.txt` (+ `npm-test-worker-spans-run1-RED-flake.txt`), `npm-test-trace-test.txt`, `npm-test-mutant15-ci.txt` | all green: 787, 793, 794, 802, 809, 810, 810. **One red first run, kept:** commit 4's first run had 2 failed of 809, both in `fleet.test.ts`'s `onStep` tests, timed out at 5 s under load. See `flakes.md`; the rerun passed |
| **`npm test` ×3 on the final commit** | `npm-test-final-1.txt`, `-2`, `-3` | **76 files, 810/810, each run**: 357.6 s, 341.8 s, 333.7 s. No flake. The D60 coverage lines are as before (`reconcile:abandoned` not reached by the random sequences, as always) |
| Typecheck | (run before each commit and on the final one) | clean |
| **Crash matrix at 5/2, telemetry off** | `crash-matrix/` (`check.txt`, `matrix.md`), `crash-matrix-stdout.txt`, `crash-matrix-pruned.txt` | **23/23, RESULT: PASS**, 502 s |
| **Crash matrix at 5/2, `--telemetry dead`** | `crash-matrix-telemetry-dead/`, `crash-matrix-telemetry-dead-stdout.txt`, `crash-matrix-telemetry-dead-pruned.txt` | **23/23, RESULT: PASS**, 472 s. Every worker exported OTLP to a closed port and served `/metrics`; the logs hold 24 rate-limited `telemetry: degraded` warnings and nothing else changed |
| **Mutation check** | `mutation-check/` (`report.md`, `check.txt`, one JSON per mutant), `mutation-check-stdout.txt` | **16/16 caught, RESULT: PASS.** Mutant 15 (await a flush after `commit.intent`) is caught by `spans.db.test.ts` (1 test). Mutant 16 is now caught by 4 tests (13a: 2), because the extended redaction tests catch it too |
| **Chaos, one standard seed, telemetry on** (seed 412432443, as in 12, 12c and 13a) | `chaos-seed-412432443/`, `chaos-stdout.txt` | **RESULT: PASS**, stamped `a7598b5` (clean). 100/100 succeeded (99 `success`, 1 `already_done`); 15 kills + the 45 s pause; **0 DUPLICATE, 0 LOST**; settled in 65 s after the schedule; worker peaks 196–288 MiB |
| The image | `image.txt` | 3,752,846,959 bytes: +72,485 over 12c (compiled code; no new dependency) |
| Evidence credential gate (D67) | (its line in chaos's `check.txt`; and by hand) | none found: chaos's 14 files; each matrix report's 274 files; all of `evidence/step-13b/` (601 files) |

## What the chaos run shows

- **Compose's telemetry is on, and the collector does not exist yet (13c adds Jaeger).**
  - The API now exports too. It logged `catalog: traces on (job.enqueue is each job's trace root)` and then **one**
    `telemetry: degraded` warning (rate-limited).
  - The workers logged 16 warnings across their 15 restarts.
  - The run's verdicts match 13a's run of the same seed (`evidence/step-13a/chaos-seed-412432443/`): PASS, 0
    DUPLICATE, 0 LOST, 100/100 succeeded. The split between `success` and `already_done` differs (99/1 vs 98/2).
    Chaos is seeded on the schedule, not the interleaving (D33), so runs are compared by verdict.
- **`worker-inspect.json` is redacted** (D67). Every `ROTE_CRED_*` and `ROTE_DATABASE_URL` reads `[redacted]`, while
  plain settings such as `OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318` are kept. The run's own gate line says none
  found.

## Screenshots (step-13.md reviewer decision 6)

Each matrix copied 594 PNGs. All 23 scenarios passed in both runs, so only the canonical `after-submit`'s 20 are kept
in each. `crash-matrix-pruned.txt` and `crash-matrix-telemetry-dead-pruned.txt` list per scenario what was deleted.
Every `run.jsonl`, log and JSON file is kept. Chaos and the mutation check copy no screenshots.

## How the per-commit runs were made

From commit 3 on, each commit's `npm test` ran in a second git worktree (`../rote-test`, `node_modules` a junction)
holding **exactly that commit's files** on top of the previous commit, while the next commit was being written. The
commit was made only after the run passed. Each log's first lines are the worktree's `git status`.

- A first attempt at commit 2's run did not copy its files (a comma list passed through `powershell -File`). It
  re-tested the previous commit; its 793 tests (not 794) showed it. It was discarded and rerun valid (794), and the
  helper now fails on a path that exists in neither tree.
- The final three runs ran in the main checkout, on the committed tree.

## Reproduce

```
docker compose up -d postgres
npm test                                           # x3
npm run crash-matrix -- --lease-seconds 5 --heartbeat-seconds 2 --expect step-10 --reconcile-margin-seconds 5 --drain-timeout 90s --out <dir>
npm run crash-matrix -- ... --telemetry dead --out <dir>
npm run mutation-check -- --out <dir>              # not the default --out (it deletes evidence/mutation-check/)
npm run chaos -- --seed 412432443 --out <dir>      # builds the image; stops the fleet at the end
npm run check:evidence-creds -- --dir <dir>        # before committing any evidence
```
