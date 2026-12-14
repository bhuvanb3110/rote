# Step 16: hardening, the evidence

The plan is `docs/plans/step-16.md`; the decisions are D81–D86. Every run below was written by a script; nothing was
edited by hand except this README, `flakes.md` and the header of `knip/kept-types.txt`.

## Test runs (every run of the step, full logs, passing or not)

| Log | Command, on the commit being made | Files | Tests | Wall |
| --- | --- | ---: | ---: | ---: |
| `test-logs/01-test-fast-plan.txt` | `test:fast`, the plan and clone-size | 84 | 956/956 | 181 s |
| `test-logs/02-npm-test-onstep-timeouts.txt` | `npm test`, the `onStep` timeouts | 92 | 996/996 | 387 s |
| `test-logs/03-npm-test-masking.txt` | `npm test`, screenshot masking | 93 | 1015/1015 | 416 s |
| `test-logs/04-test-fast-mutant-18.txt` | `test:fast`, mutant 18 | 85 | 975/975 | 176 s |
| `test-logs/05-test-fast-digest-pins.txt` | `test:fast`, digest pins | 85 | 983/983 | 211 s |
| `test-logs/06-npm-test-replica.txt` | `npm test`, the replica attribute | 93 | 1026/1026 | 431 s |
| `test-logs/07-npm-test-knip-exports.txt` | `npm test`, knip: unexported values | 93 | 1026/1026 | 457 s |
| `test-logs/08-test-fast-knip-types.txt` | `test:fast`, knip: the unused type | 85 | **985/986, 1 failed** | 239 s |
| `test-logs/09-test-fast-flake-fix.txt` | `test:fast`, the flake fixed, with the type deletion | 85 | 986/986 | 241 s |
| `test-logs/10-npm-test-final-run{1,2,3}.txt` | `npm test` ×3 back to back on `aa9233b` | 93 | 1026/1026 each | 388, 397, 415 s |

The one failure (run 08) is named, explained and fixed in `flakes.md` (D86). No test was skipped in any run. The
`test:fast` counts are lower because that script leaves out the `slow` and `bank-port` projects.

## The judges

| What | Command | Result |
| --- | --- | --- |
| `crash-matrix/` | `npm run crash-matrix -- --lease-seconds 5 --heartbeat-seconds 2 --expect step-10 --reconcile-margin-seconds 5 --drain-timeout 90s` on `aa9233b` (the matrix stamps no commit; the tree differed only by untracked evidence) | `matrix.md`: **23/23, RESULT: PASS**, 1 ledger row everywhere; `stdout.txt`. Its 594 screenshots were pruned in Step 17 to the screenshot rule (the reviewer's answer 5): 20 kept, `after-submit`'s; `screenshots-pruned.txt` |
| `mutation-check/` | `npm run mutation-check -- --out evidence/step-16/mutation-check` on `aa9233b` | `report.md`: **18/18 caught, RESULT: PASS**; mutant 18 (the screenshot mask dropped) by 8 tests in `webSurface.test.ts`, `mask.test.ts`, `replay.test.ts`; the tree unchanged afterwards |
| `chaos-standard-seed-16/` | `npm run chaos -- --seed 16 --out evidence/step-16/chaos-standard-seed-16` on clean `57c72d7` | `check.txt`: **RESULT: PASS**, 100/100 succeeded, 14 kills and the 45 s pause, 0 DUPLICATE, 0 LOST, no OOM; the stack peaked at 1,373.6 MiB |
| `typecheck.txt` | `npm run typecheck` | clean |
| `npm-audit.txt` | `npm audit` (reported, never `audit fix`) | 0 vulnerabilities |

The evidence credential gate (`npm run check:evidence-creds`) passed over the 915 evidence files this branch adds,
after they were committed (894 before the chaos run's folder; both runs PASS).

## The items

- `clone-size/`: `npm run clone-size` on `main` at `dea79b0`: `.git` 23.2 MiB, checkout 153.6 MiB (evidence 150.3 MiB);
  the reason the evidence diet was dropped (D85).
- `image-pins/`: `check-online.txt` (`npm run check:playwright-pin -- --online`: the Playwright tag still at its pin;
  `postgres:17` has moved on, reported), `compose-build.txt` (the fleet image built from the digest, exit 0),
  `postgres-up.txt` (Postgres recreated from the pin, the same image id, healthy). D82.
- `knip/`: `before.txt` (0 unused files, 0 unused dependencies, 108 exports, 33 types), `before-classified.tsv` (every
  name counted in its own file and everywhere else), `unexport.log` (the 89 `export` keywords dropped),
  `after-exports.txt`, `after.txt` (15 exports and 32 types left, all kept on purpose), `kept-types.txt` (the 28
  signature types, each with its uses). D84.
- `flakes.md`: the one failure of the step. D86.
