# Step 16: hardening (plan, written first)

Reads `CLAUDE.md`, `docs/plans/day4-roadmap.md` (row 16, as changed below), the 13c reviewer decisions 1, 2 and 7
(`docs/plans/step-13.md`, "Reviewer decisions on 13c"), REPO_NOTES known limitation 1, D8 (the screenshot retry), D61
(the cooling-off), D67 and D72 (the credential gates). Branch `feat/day4-16-hardening`, from `main` at `dea79b0`
(PR #10 merged). Per the step's request, this plan is written first and the build follows it directly (no separate
approval round). The next free D-number is D81; mutant 18 is unused.

## 0. Reviewer answers on Step 15, and the scope changes

Recorded in `docs/plans/step-15.md` ("Reviewer answers") and `docs/plans/day4-roadmap.md`:
- (1) The discarded first matrix stays. (4) `evidence/load-test/` stays. (5) and (6) accepted.
- (2) No clock recording. FLEET_DESIGN and D80 say "likely thermal throttling, not measured".
- (3) The README's load-test row gains: "4 workers is the operating point on this laptop; beyond that, add CPU or
  machines."
- **Dropped: the evidence diet.** Git stores identical files once, so a clone is much smaller than the files on disk.
  A script (`scripts/clone-size.ts`) clones `origin` into a temporary folder and measures both: the `.git` folder a
  clone downloads, and the checked-out files (evidence/ on its own too). Its output goes in
  `evidence/step-16/clone-size/`, and the roadmap gives both numbers as the reason.
- **Deferred: `transfer-history-lookup` 1.3.0** (reading every duplicate's reference). It becomes a documented
  follow-up in FLEET_DESIGN's "What is guaranteed, and what is not", next to the limit it would lift.
- **Added to Step 17 (planned here, built there): a repo tidy, moves only, no code.** The roadmap row lists it as
  given: `evidence/proof/` (only what the README and FLEET_DESIGN cite, renamed without "step"/"day"),
  `evidence/history/` (everything else), `docs/history/` (the plans and REPO_NOTES; DECISIONS.md stays), every link
  rewritten by a script and checked by `check:links` (extended to `docs/history/` if cheap), and no step/day name in
  any path the README or docs link.

## 1. Credential masking in screenshots (fleet core: full proof)

**Where:** `WebSurface` (`src/surface/webSurface.ts`), fed by `runReplay`. The `Surface` interface is unchanged:
masking is a construction option of the web surface, and a future `DesktopSurface` would mask its own way.

- **What gets masked is driven by the capability, not by selectors.** `runReplay` takes every input with
  `redact: true` (`sensitiveKeysFromInputs`, the same helper as evidence redaction), reads its value from `params`, and
  passes the non-empty string values to `WebSurface.launch({ maskValues })`. Not an option of `runReplay`: every caller
  gets it, because it changes only screenshot pixels. Nothing else in a run changes.
- **Before every screenshot** (`captureScreenshot`, the one place, retries included), one `evaluateAll` per frame over
  `body, body *` finds:
  - every `input`/`textarea` whose current value contains a mask value ("any input that held a redacted input"; a
    password field too, since its dots show the length);
  - the smallest elements whose text contains a mask value: an element whose `textContent` contains it while none of
    its child elements' does. So "Signed in as <b>al</b>ice" still masks the `div`. Case-insensitive, so CSS
    `text-transform` cannot hide a match; over-masking is the safe direction.
  
  Each is passed to `page.screenshot({ mask, maskColor })` as `locator.nth(i)` of that same locator: read-only, the
  bank's DOM is never changed.
- **The gate (fail closed).** Playwright paints each mask over its element's box. Text can overflow its box, so before
  the screenshot is kept, the same evaluation checks that each flagged element's rendered text (a `Range` over its
  contents) lies inside its own box. If any does not, or anything in the evaluation throws, the screenshot is taken
  again with the whole page masked (`html`), and the surface counts it (`screenshotFullMasks`). A run never fails
  because of masking, and an unmasked credential never reaches the evidence.
- **The mask colour** is fixed (`#FF00FF`, Playwright's default, named in code) so the tests can count it.
- **Not covered, recorded in REPO_NOTES:** text drawn in a `<canvas>`, CSS-generated content, closed shadow roots, and
  discovery's screenshots (discovery has no capability inputs yet when it starts; it is an open question below).
- **Tests:**
  - `src/surface/mask.test.ts` (new, browser project): a page showing "Signed in as <value>" and an input holding it.
    The PNG is decoded in the browser (a canvas, no new dependency) and the text's region, measured on the page, is
    all mask colour; the same page without `maskValues` has none. A split value, a value in an iframe, and a
    case-changed value are masked too. Overflowing text triggers the full-page mask and the counter. An empty value
    masks nothing.
  - `src/replay/replay.test.ts`: a member-lookup replay against the mock bank. The screenshots that show the username
    (the typed User ID field, then the home page's "Signed in as") contain mask colour; the member page, which shows
    no credential, has none.
  - **Mutant 18:** the mask list is dropped (`mask: []`). `mask.test.ts` and `replay.test.ts` must catch it.
- **Docs:** REPO_NOTES limitation 1 marked fixed; D81.

## 2. Images pinned by digest (outside the fleet core)

- `postgres:17` in `docker-compose.yml` and the three CI workflows' services becomes `postgres:17@sha256:<index>`, the
  image every run so far used (the one pulled locally, `PG_VERSION=17.11`, past the cooling-off). Pinning what was
  tested is not an upgrade.
- The Dockerfile's two `FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble` gain `@sha256:<index>`, held
  in one `ARG PLAYWRIGHT_DIGEST`, resolved from MCR for `v1.65.1-noble`, its push date checked against D61's 7 days.
- `check:playwright-pin` also checks, offline: both `FROM` lines carry the digest ARG, the ARG is a well-formed
  `sha256:<64 hex>`, and every `postgres` image in Compose and the workflows is pinned to one and the same digest.
  `--online` also resolves both tags (`docker buildx imagetools inspect`) and reports whether each still points at the
  pinned digest. That is for a human: a moved tag is news, not a broken build, so CI runs the offline check only (the
  `docker` job's build proves the digest exists).
- Tests in `scripts/lib/playwrightPin.test.ts`. Proof: `test:fast`, plus `docker compose build` and
  `docker compose up -d postgres` locally.
- D82.

## 3. The replica name on every worker span (fleet core: full proof)

13c decision 7. `os.hostname()` (the container's hostname) becomes the attribute `replica` on every span a worker
emits, so a reader can tell "another process on the same replica" from "another replica". It is the emitting
process's replica, like `service.instance.id`. Set once in `OtelTelemetry` (a config field, passed through
`telemetrySettingsFromEnv`'s defaults from `src/worker/main.ts`), and only if it passes the attribute value rule
(`ATTRIBUTE_STRING_RE`); the API sets none. Tests in `src/telemetry/telemetry.test.ts`. D83.

## 4. The three remaining `onStep` tests get 30 s

13c decision 1: in `src/replay/fleet.test.ts`, "a throw before…", "a throw AFTER…" and "not called for a step that
failed…" get `30_000`, like the two 13c changed. Test-only.

## 5. Dead code with knip

- **Version under D61:** the newest `knip` published on or before 2026-12-06, run as `npx knip@<exact>`. Not added to
  `package.json`: a one-off audit, not a build tool. Its config (`knip.json`, the entry points: `src/cli`,
  `src/worker/main.ts`, `mock-app/index.ts`, `scripts/*.ts`, `examples/`, the vitest config) is committed, so the run
  is repeatable.
- The full report is saved in `evidence/step-16/knip/` before and after.
- **One commit per kind:** unused files, unused exports (and types), unused dependencies. Each finding is checked by
  hand before removal (a grep, including docs and scripts). Removals that touch the fleet core get `npm test` first.
- **Kept, with the reason,** listed in this plan's "Built" section and in D84 (e.g. an export only a test or a
  script uses, a public type of the artifact schema).

## 6. The unnamed flake

Every `npm test` and `test:fast` run in this step writes its full log to `evidence/step-16/test-logs/`
(`scripts/npm-test-log.ps1`, given a `-Script` parameter so it can run `test:fast` too). If any test fails even once,
it is named from the log, and its cause is fixed, or recorded precisely if it cannot be fixed here (D-entry and
REPO_NOTES).

## Proof

Items 1 and 3 (and possibly 5) touch the fleet core, so the full proof:
- `npm test` before each code commit, and ×3 at the end;
- `npm run typecheck`, `npm run check:links`, `npm audit` (reported, never `audit fix`);
- the crash matrix at 5/2, the mutation check (18/18), one standard chaos run;
- the evidence credential gate over everything new under `evidence/`.

The suite never runs while a fleet is up, and the fleet is stopped when not in use (the 8 GB laptop). Evidence goes in
`evidence/step-16/` (it moves to `evidence/history/` in Step 17).

## Docs

README (the load-test row, the mutation count and link, the masked screenshots as a guarantee if the README states
the redaction rule), FLEET_DESIGN (the drift wording, the lookup follow-up, the replica attribute in Telemetry), REPO_NOTES
(a Step 16 section, limitation 1 fixed), DECISIONS (D81–D85; D85 is the scope changes), the evidence index. Public docs
follow the README rules: no Day, Step or D-numbers, and every number linked to its evidence.

## Commits (planned order)

1. This plan, the roadmap's scope changes, the Step 15 answers, the clone-size script and its evidence (whose numbers
   the roadmap cites): `test:fast` and `check:links`.
2. The Step 15 answers in README, FLEET_DESIGN and D80, and the lookup follow-up (docs: `check:links`).
3. The `onStep` timeouts.
4. Masking in `WebSurface`, wired from `runReplay`, with its tests.
5. Mutant 18.
6. Digest pins and the extended check.
7. The replica attribute.
8. knip: files, exports, dependencies (one commit each).
9. Docs and decisions.
10. Evidence: the final runs.

Then push, open the PR into `main` ("chore: hardening: masked screenshots, digest pins, dead code"), report its four
required checks and the handoff. Not merged.
