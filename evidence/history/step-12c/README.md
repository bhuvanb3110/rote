# Step 12c evidence: Playwright 1.65.1, then fast-check 4.11.0

Branch `chore/playwright-12c`, from `main` at `6b6e208`. The plan: `docs/plans/step-12c.md`. The decisions: the D61 and
D28 amendments. Everything here was written by the commands named, on this laptop (Windows 11, Docker Desktop 29.9.3,
8 GB), on 2026-12-08. Every resolution used `--before=2026-12-01` (D61). The fleet was down for every `npm test`, and
it was stopped after every fleet run.

| Proof | Files | Result |
| --- | --- | --- |
| **The baseline on untouched `main`** after the three-week break | `npm-test-baseline-main.txt`, `audit-before.txt`, `outdated-before.txt` | `npm ci` clean, typecheck clean, **72 files, 780 passed**, 302.5 s; audit 0 |
| The release notes read (1.63.0 → 1.65.2; there is no 1.62.2) | `playwright-release-notes/` | checked item by item in the plan's section 2; stop rule not triggered |
| **The pin check** (commit A, on 1.62.1) | `npm-test-commitA-pin-check.txt`, `pin-check-red.txt` | 73 files, **787 passed** (7 new); the check fails, exit 1, on a mismatched copy |
| **Playwright 1.65.1** (commit B) | `playwright-lockdiff.txt` | `playwright` and `playwright-core` 1.62.1 → 1.65.1 (published 2026-11-13). `fsevents` 2.3.2 (1.62.1's darwin-only optional dependency) dropped out. No other path |
| **`npm test` ×3 on 1.65.1**, back to back (`825de1d`) | `npm-test-final-1.txt`, `-2`, `-3` | **73 files, 787 passed, 0 failed, 0 skipped**, each run; 258.5 s, 266.9 s, 281.7 s; no `Unable to capture screenshot`, no flake |
| typecheck | (each commit) | clean |
| **Crash matrix, 5 s / 2 s, `--expect step-10`**, as CI runs it | `crash-matrix/` (`matrix.md`, `check.txt`, logs), `crash-matrix-stdout.txt`, `crash-matrix-pruned.txt` | **23/23, RESULT: PASS**, 8.6 min. 0 screenshot errors in the worker logs. **Screenshots:** every scenario passed, so only `after-submit`'s 20 PNGs are kept, of 594 |
| **Mutation check** on 1.65.1 | `mutation-check/`, `mutation-check-stdout.txt` | **15/15 caught** (01–14, 16); the tree clean afterwards |
| **Chaos, standard, seed 412432443**, Compose's telemetry on, on the image rebuilt from `d2dc5aa` | `chaos-seed-412432443/`, `chaos-stdout.txt` | **RESULT: PASS**: 100/100 succeeded (97 `success`, 3 `already_done`), 15 kills + the 45 s pause, 9 crashed attempts recovered, **0 DUPLICATE, 0 LOST**, 0 `needs_human`; worker peaks 206–215 MiB |
| **The image** | `image.txt` | **Node v26.13.1** (was 24.18.1), npm 11.20.0, playwright 1.65.1, Chromium r1255; **+150.7 MB (+4.2 %)**; base digests |
| **Screenshot retries (D8), before / after** | `retry-scrape.ts`, `retry-scrape-before/`, `-before-2/`, `-after/`, `-after-2/` | 40 jobs per run, 4 workers, no kills, all 160 succeeded. `rote_screenshot_retries_total`: **5 and 2 on 1.62.1, 2 and 2 on 1.65.1**. Every retry succeeded |
| **`npm audit`** | `audit-after.txt`, `audit-after-runtime.txt`, `audit-final.txt` | **0**, after the bump and on the final tree. Nothing new appeared during the break |
| **fast-check 4.11.0** (commit C, `6c1b865`) | `fast-check-lockdiff.txt`, `npm-test-fast-check.txt`, `fast-check-coverage-diff.txt` | one path, 4.10.2 → 4.11.0 (dev, 2026-11-21); 73 files, **787 passed**, 297.9 s; **every D60 coverage count identical** |
| **Mutation check on fast-check 4.11.0** | `mutation-check-fast-check/`, `mutation-check-fast-check-stdout.txt` | **15/15 caught**; each mutant's failing-test count identical to the 4.10.2 run |

## Compared with earlier runs of the same seed

| Step | Image | Verdict | Crashed attempts | `already_done` | Worker peaks |
| --- | --- | --- | --- | --- | --- |
| 12 | 1.62.1, Node 24, no telemetry | PASS, 0 DUPLICATE, 0 LOST | 8 | 1 | 216–303 MiB |
| 13a | 1.62.1, Node 24, telemetry on | PASS, 0 DUPLICATE, 0 LOST | 12 | 2 | 219–295 MiB |
| **12c** | **1.65.1, Node 26**, telemetry on | **PASS, 0 DUPLICATE, 0 LOST** | 9 | 3 | 206–215 MiB |

Chaos is seeded on its schedule, not on the interleaving (D33), so runs compare by verdict and by the final-state
distribution, not row by row. Telemetry in the logs matches 13a's exactly: 19 `telemetry: serving /metrics` and 14
rate-limited `telemetry: degraded` (the `jaeger` name doesn't resolve until 13c). There are no Node deprecation or
experimental warnings on Node 26.

## Two notes

- **`chaos-seed-412432443/worker-inspect.json` contains the fake `ROTE_CRED_*` values** (24 occurrences): it is
  `docker inspect` of the workers, whose environment carries them. The same is true of all 36 `worker-inspect.json`
  files committed since Day 1. They are the public fakes from `.env.example`, and the file is kept as the runner wrote
  it. But the harnesses (`scripts/chaos.ts`, `scripts/evidence-day1-exit.ts`) don't redact `Config.Env`, which would
  matter against a real bank. That is an open question in the handoff, not fixed here.
- **The screenshot-retry numbers are small samples.** Four runs of 40 jobs give 2–5 retries each, on both browsers.
  The claim is "not worse", not "better".

## Reproduce

```
docker compose up -d postgres
npm run check:playwright-pin
npm test                                                   # x3: scripts/npm-test-log.ps1 -Log <file>
npm run crash-matrix -- --lease-seconds 5 --heartbeat-seconds 2 --expect step-10 --reconcile-margin-seconds 5 --drain-timeout 90s --out <dir>
npm run mutation-check -- --out <dir>
npm run chaos -- --seed 412432443 --out <dir>              # builds the image; stops the fleet at the end
npx tsx evidence/step-12c/retry-scrape.ts --label <x> --expect-playwright 1.65.1
```
