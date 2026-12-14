# Step 12c — Playwright 1.65.1, then fast-check 4.11.0

Branch `chore/playwright-12c`, from `main` at `6b6e208` (PR #4, Step 13a, merged). Reads `CLAUDE.md`,
`docs/REPO_NOTES.md`, `docs/DECISIONS.md` (D61, D62 and the D61 amendments), `docs/plans/step-12b.md` section 4 (this
step's starting point) and `docs/plans/step-13.md`. It comes before 13c, so 13c's screenshots are taken on the browser
that ships.

D61 applies to every change: named packages only, never `npm audit fix`, one commit per item after a full `npm test`,
and the 7-day cooling-off. **Today is 2026-12-08, so every resolution runs with `--before=2026-12-01`.**

## 0. Baseline after the three-week break (untouched `main`, `6b6e208`)

| Check | Result |
| --- | --- |
| `npm ci` | 177 packages, `found 0 vulnerabilities`; the lockfile unchanged |
| `npm run typecheck` | clean |
| `npm test` (`evidence/step-12c/npm-test-baseline-main.txt`) | **72 files, 780 passed**, 302.5 s; no flake, every D60 watched path reached |
| `npm audit` (`audit-before.txt`) | 0 |

Nothing was red, so the step goes ahead. Only Postgres was up; the fleet's containers had been stopped for two weeks.

## 1. Which Playwright: the newest published before the cutoff

From the `time` field (`npm view <pkg> version --before` ignores `--before`, D61 amendment of 13a):

| Version | `playwright` published (UTC) | Before `2026-12-01`? |
| --- | --- | --- |
| 1.62.1 (today's) | 2026-07-30 | yes |
| 1.63.0 | 2026-09-04 | yes |
| 1.64.0 / 1.64.1 | 2026-10-07 / 2026-10-14 | yes |
| 1.65.0 | 2026-11-05 | yes |
| **1.65.1** | 2026-11-13 21:15 (`playwright-core` 21:36) | **yes: the newest that is** |
| 1.65.2 | 2026-12-01 17:53 (`playwright-core` 18:46) | **no**: the date-only cutoff is 2026-12-01 00:00. It becomes resolvable on 2026-12-09 |
| 1.66.0 | only `-alpha` builds (`next`) | not a release |

- **There is no 1.62.2.** The line goes 1.62.0, 1.62.1, then 1.63.0, so the notes read are 1.63.0 through 1.65.1, plus
  1.65.2 to know what is left behind.
- **The pick is 1.65.1**, the version the reviewer named three weeks ago. Nothing newer has passed the cooling-off.
- **What 1.65.2 would add:** its whole release note is "#44468 chore(deps): bump dependencies with advisories". That PR
  changes only the Playwright monorepo's own root `package-lock.json` (`cross-spawn` 7.0.6 → 7.1.0, GHSA-ghv9-86vm-4v8m,
  in their dev tooling). The published `playwright-core` has no dependencies, and this repo's tree has no `cross-spawn`.
  It lists no browser change. So waiting a day for it buys nothing, and the rule says 1.65.1.

**The stop rule.** 1.65.1 is not a major. The notes have one "Breaking changes" section (1.64) and one "Notable
Changes ⚠️" section (1.65). Three of those items touch APIs this repo calls: actions (`click`/`fill`), `getByRole`
with a name, and `locator.ariaSnapshot()`. Each change applies only to a case the repo doesn't have (below, checked by
grep): no iframes, no `inert`, no text the browser doesn't render. All three were already in step-12b section 4's
table when the reviewer named 1.65.1. **So the stop rule is not triggered,** and the step goes ahead. The handoff
repeats this so the reviewer can overrule it.

## 2. Release notes 1.63.0 → 1.65.2, against this repo

The notes are saved in `evidence/step-12c/playwright-release-notes/` (from `gh api repos/microsoft/playwright/releases`).
Only the library matters here: the repo uses `playwright` (`chromium.launch`, contexts, locators, `screenshot`,
`ariaSnapshot`), not `@playwright/test`. Test-runner, reporter, video, MCP/CLI and component-testing items are left out.

| Version | Change | Locators / screenshots / ariaSnapshot / lifecycle / headless shell? | Here |
| --- | --- | --- | --- |
| 1.63 | `locator.visible()`, `frameLocator()` with no selector, `ariaSnapshotJSON()`, `dialogclosed` events, `httpCredentials` arrays, `opfs` | new APIs only | unused |
| 1.63 | `npx playwright install` removes other installs' browsers unless `--no-remove` | the local browser cache | after the bump, going back to `main` on this laptop needs `npx playwright install chromium` again |
| 1.63 | Ubuntu 20.04 unsupported; Chrome for Testing on Linux arm64 | the browser build | CI is `ubuntu-24.04`; the image is `noble` amd64 |
| 1.64 ⚠️ | `screen` forwarded from device descriptors | context options | no `devices[...]` (grep) |
| 1.64 ⚠️ | elements inside hidden iframes are hidden for actions and `isVisible()` | actions | no iframes in `mock-app/` (grep) |
| 1.64 | `locator.within()`, `page.getByRef()`, `content({ includeShadow })`, API-request cookies | new APIs only | unused |
| 1.64.1 | Chromium 155+ aborted a preflighted cross-origin redirect whenever a route is registered (fixed) | network | no `page.route` (grep) |
| 1.65 ⚠️ | **actions wait for the element to be not `inert`** | `click`/`fill` | no `inert` in `mock-app/` (grep) |
| 1.65 ⚠️ | **text the browser doesn't render (unslotted, inside a closed `<details>`) leaves accessible names and aria snapshots** | **`getByRole` with a name (the `roleName` strategy) and `body.ariaSnapshot()` in `WebSurface.perceive`** | the bank has no `<details>`, `<slot>`, `hidden` or `display:none` (grep). The aria snapshot feeds only discovery's prompt (`src/agent/discover.ts`), never replay or a recognizer |
| 1.65 ⚠️ | cookie matching follows RFC 6265 in `context.cookies(url)` | context | no `.cookies(` (grep); the tenants' cookies are only sent by the browser |
| 1.65 ⚠️ | proxy credentials answer proxy challenges only | launch | no proxy |
| 1.65 | `cdpSession.send({ timeout, signal })` | new API | unused |
| 1.65 | **Docker images ship Node.js 26 instead of 24**; no testing on Node 20 | **the worker image's Node** | `engines` is `>=22`. Recorded from inside the image (section 4) |
| 1.65.1 | test-runner fixes only; **Chromium 159.0.8154.6** (1.62.1 ships Chromium 151.0.7922.34, `node_modules/playwright-core/browsers.json`) | the browser build: screenshot timing (D8's retry), headless shell | the whole proof runs on it |
| 1.65.2 | the monorepo's own lockfile (above) | none | not taken |

**The headless shell:** no note changes it. `chromium.launch({ headless: true })` (the worker, the tests) uses the
`chromium-headless-shell` build that `npx playwright install chromium` installs with Chromium, and the base image ships
it. Its version moves with Chromium (151 → 159 across this bump).

## 3. The change (two commits, each after a full `npm test`)

**Commit A: the pin check, on today's 1.62.1** (so it is proven green before the bump, and fails if the bump forgets
the image):
- `scripts/lib/playwrightPin.ts`, pure functions:
  - `dockerfilePlaywrightVersion(text)`: the default of `ARG PLAYWRIGHT_VERSION=` (refuses no ARG, no default, or two
    ARGs that disagree);
  - `lockfilePlaywrightVersions(json)`: `node_modules/playwright` and `node_modules/playwright-core`;
  - `checkPlaywrightPin(...)`: every version is equal, or it lists each one that differs.
- `scripts/check-playwright-pin.ts` (`npm run check:playwright-pin`): reads the real files, prints one line, exits 1 on
  a mismatch.
- `scripts/lib/playwrightPin.test.ts`: the parsers' edge cases, a mismatch in each direction, **and the repo's own
  `Dockerfile` and `package-lock.json` agree**. So `npm test` catches a mismatch locally too, not only CI.
- CI: a step `npm run check:playwright-pin` in the `test` job, right after `npm ci`, before the browser install. It
  fails fast and is part of a required check.
- `scripts/evidence-day1-exit.ts` reads the base-image tag through `dockerfilePlaywrightVersion` instead of the literal
  `v1.62.1`, so it can't drift again. (The script isn't re-run here: it needs the whole stack, and its evidence is
  Step 6's. `npm run typecheck` covers it.)

**Commit B: Playwright 1.65.1.**
- `npm install playwright@1.65.1 --before=2026-12-01`: the floor moves to `^1.65.1`, and `playwright-core` comes with
  it. The lockfile diff goes to `evidence/step-12c/playwright-lockdiff.txt`, with each path's publish time.
- `Dockerfile`: `ARG PLAYWRIGHT_VERSION=1.65.1` (base `mcr.microsoft.com/playwright:v1.65.1-noble`; amd64 manifest
  `sha256:766137e2…`; the digest is recorded from the build).
- `src/worker/worker.test.ts`: the example version in the startup-check test.
- The local browser: `npx playwright install chromium`.
- CI's `npx playwright install --with-deps chromium` already follows the lockfile; the new check step guards the image.
- The REPO_NOTES pin notes (section 6).

**The base image's Node.** 1.65's image has Node 26. The worker image will run Node 26 while CI tests on 22 and 25,
and this laptop runs 25. `node --version`, `npm --version` and `npm ls playwright playwright-core` from inside a
container go in the evidence. The chaos run is the proof that the worker runs on it. Whether CI should test on 26
is an open question (section 7), not changed here.

## 4. The proof, on 1.65.1 (fleet down for every test run; stopped when not in use)

| Proof | Command | Pass |
| --- | --- | --- |
| `npm test` ×3, back to back | `scripts/npm-test-log.ps1 -Log evidence/step-12c/npm-test-final-N.txt` | 72+ files, all passed, each run |
| typecheck | `npm run typecheck` | clean |
| crash matrix at 5/2, as CI runs it | `npm run crash-matrix -- --lease-seconds 5 --heartbeat-seconds 2 --expect step-10 --reconcile-margin-seconds 5 --drain-timeout 90s --out evidence/step-12c/crash-matrix` | 23/23 |
| mutation check | `npm run mutation-check -- --out evidence/step-12c/mutation-check` (not the default `--out`, which deletes `evidence/mutation-check/`) | 15/15 (01–14, 16) |
| one standard chaos run, telemetry on (Compose's default) | `npm run chaos -- --seed 412432443 --out evidence/step-12c/chaos-seed-412432443`: the same seed as Steps 12 and 13a, so the verdicts compare | oracle PASS, 0 DUPLICATE, 0 LOST |
| the image | `docker image inspect`, plus `node --version`, `npm ls playwright` inside a container | size before/after; Node 26 recorded |
| `npm audit` | `npm audit` → `audit-after.txt` | 0, or each new finding listed with a fix plan (no runtime major applied) |

**Screenshots in the evidence (13a's review rule): only for failing scenarios, plus one canonical run.** The matrix
copies every worker's evidence folder, PNGs included (13a's matrix committed 594 of them). After the run, the
PNGs of every passing scenario are deleted, except one canonical scenario: **`after-submit`**, the crash-after-Submit
path that the fleet exists for. Every `run.jsonl` is kept. The README lists what was pruned. Chaos and the mutation
check copy no screenshots.

**Screenshot retries (D8), before and after.** The suite doesn't count successful retries anywhere. Only a third
failure is visible (`Unable to capture screenshot`), and the three logs are searched for it. Since 13a, each worker
exports `rote_screenshot_retries_total`. So:
- `evidence/step-12c/retry-scrape.ts`, a one-off script kept with its output like Step 11's checker, enqueues 40
  transfers through the API (tenants a/b/c round robin), waits until all are terminal, and reads each worker's
  `/metrics` through `docker compose exec`. It writes `rote_screenshot_retries_total` and
  `rote_jobs_completed_total` per worker.
- It runs **twice before** the bump, on today's `rote-fleet:local` (1.62.1, built from 13a's code), and **twice
  after**, on the rebuilt image. One run of 40 jobs is a small sample: the two before-runs gave 5 and 2. The fleet is
  stopped after each run.
- Chaos's workers count too, but a kill resets the counter and chaos tears the stack down, so chaos gives no total.
  Its compose logs are searched for `Unable to capture screenshot`.

## 5. fast-check, its own commit (commit C)

- **Version:** 4.10.3 was named. **4.11.0** (2026-11-21) is the newest before the cutoff, so it is taken. It is a minor.
  - 4.10.3 (2026-11-18): bug fixes in regex arbitraries, scheduler clones and plugin types, plus performance work.
  - 4.11.0: `noDefaultPlugins` and `noGlobalPlugins` options, post-installed global plugins, and sync predicates in
    `asyncProperty`. All additive.
  - The repo uses `fc.property`/`fc.asyncProperty` with fixed seeds. It uses no regex arbitraries, no scheduler and no
    plugins (grep).
- `npm install fast-check@4.11.0 --save-dev --before=2026-12-01`. The floor moves to `^4.11.0`. Lockfile diff:
  `fast-check-lockdiff.txt`.
- **Before the commit:** `npm test` (one run) and typecheck.
- **The seeded tests may now draw different sequences.** The D60 coverage lines (how often each path was reached, and
  any NOT-reached watched path) are compared between the last 1.65.1 run and the fast-check run, in
  `fast-check-coverage-diff.txt`. A watched path that newly goes unreached is reported, not hidden.
- **The mutation check runs again after this commit.** Several mutants are caught by the seeded property tests and
  model-vs-real, so a new generator could let one escape. Output: `mutation-check-fast-check/`, 15/15.
- The matrix and chaos don't use fast-check, so they don't re-run.

## 6. Docs, then the PR

- **The D61 amendment:**
  - the rule picks the newest version past the cooling-off, even when the reviewer named an older one;
  - when that version is the named one, a newer release inside the window (1.65.2) is read and recorded, not
    waited for;
  - fast-check 4.11.0 took the place of the named 4.10.3 the same way;
  - the held list now.
- **The D28 amendment:** the Playwright pin is checked, so the lockfile and the `Dockerfile` can't disagree (a test
  plus CI's fail-fast step). The Day-1 script reads the tag instead of repeating it.
- **REPO_NOTES:** a "Fleet Step 12c" section (the new pin, Node 26 in the image, the pin check, going back to `main`
  locally, the screenshot-pruning rule). Q7's "Installed `playwright` is 1.62.1" is marked as superseded.
- `evidence/step-12c/README.md`.
- **Push; open the PR** "chore: playwright 1.65.1 (Step 12c)" into `main`, not merged; report its four required
  checks (`test`, `docker`, `crash-matrix`, `mutation-check`).

## 7. Open questions for the reviewer (also in the handoff)

1. **The stop rule (section 1):** 1.65's ⚠️ items touch actions, `getByRole` with a name and `ariaSnapshot`, but only
   in cases the repo doesn't have, and they were in 12b's reviewed table. Treated as not triggering the stop.
2. **Node 26 in the worker image** while CI tests on 22 and 25: move `unit-node25` to 26, add a job, or leave it?
3. **1.65.2** becomes resolvable tomorrow. It changes nothing in the published package. Take it in a later
   dependency step, or skip it until a release that changes something?
4. **(Found while building) `worker-inspect.json` holds the workers' environment, fake `ROTE_CRED_*` values
   included.**
   - Every chaos and Day-1 folder since Day 1 has one. The values are the public fakes, so nothing secret is
     committed.
   - But the harnesses don't redact `Config.Env`, which would matter against a real bank.
   - Redact it in `scripts/chaos.ts` / `scripts/evidence-day1-exit.ts` in a later step (13c touches chaos)? Or drop
     `Env` from the file?

## Built (2026-12-08)

| Commit | What |
| --- | --- |
| `4e79261` | this plan; the baseline on `main` (72 files, 780/780), `audit-before` 0, the release notes |
| `ecf80a3` | `retry-scrape.ts`; screenshot retries on 1.62.1: 5 and 2 per 40 jobs |
| `2f414e4` | commit A: the pin check (script, test, CI step, the Day-1 line); 73 files, 787/787; shown to fail on a mismatch |
| `825de1d` | commit B: Playwright 1.65.1, the `Dockerfile` ARG, the test's example version |
| `d2dc5aa` | `npm test` ×3 (787/787 each), the matrix 23/23 (594 → 20 PNGs), the mutation check 15/15 |
| `40cec15` | chaos PASS on the rebuilt image (Node 26.13.1), the image record (+150.7 MB), retries 2 and 2, audit 0 |
| `6c1b865` | commit C: fast-check 4.11.0; 787/787; the coverage counts identical |
| (docs) | the mutation check on 4.11.0 (15/15, identical counts), the D61 and D28 amendments, REPO_NOTES, `evidence/step-12c/README.md` |

**Off-plan:**
- The retry scrape ran twice per side instead of once.
- fast-check's mutation check compared each mutant's failing-test count, not just the verdicts.
- Open question 4 came up while checking the chaos evidence for credential values.
