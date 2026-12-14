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

## Built (2026-12-14)

Everything above was built; the evidence is indexed in `evidence/step-16/README.md`. Where the build differs from the
plan:
- **Masking's fallback is a solid image, not a re-take with `html` masked.** The gate plans the masks, takes the
  screenshot, plans again, and keeps the screenshot only if both plans match (the URL and each frame's indices) and no
  flagged text escapes its box. After 3 failed passes, or if planning throws, the screenshot is a solid `#FF00FF` PNG of
  the viewport, built in Node (`solidPng`): the page cannot restyle it. The run's `result` entry records
  `screenshotFullMasks` when it is not 0. An ancestor that clips the value's overflow counts as an escape, so it gives
  a solid image (safe, not precise). D81.
- **CI's `mutation-check` job installs Chromium**, since mutant 18 is caught by browser tests.
- **knip ran through `npm exec --before=2026-12-06 --package=knip@6.52.0`**, not `npx`, so its own dependencies
  resolve under the cooling-off too.
- **knip: one commit per kind that had findings.** It found 0 unused files and 0 unused dependencies, so there is no
  files commit and no dependencies commit. The exports commit (`8c5899f`) unexports 93 values; the types commit
  (`9f64d1a`) deletes `SpanAttributeValue`.
- **Kept, with the reason** (`evidence/step-16/knip/after.txt`, 15 exports and 32 types):
  - 15 Zod schemas (the artifact's parts, `ReplayResult`'s, the status files', the jobs table's state) and 4 `z.infer`
    types beside them: CLAUDE.md is schema-first, and each part of a persisted shape stays importable.
  - 28 types that name a parameter, option, field or return value of an exported function, class or type
    (`evidence/step-16/knip/kept-types.txt`, each with its uses): unexported, a caller could not name what it passes
    or gets back.
- **The flake** (section 6) appeared once: `src/cli/breaker.db.test.ts`'s status test, in `test-logs/08`. Its
  cooldown column was pinned to `4\d s`, a wall-clock countdown that a slow CLI start under load drove to `39 s`.
  Fixed at the cause (bounded by measured elapsed time, `1288825`); `evidence/step-16/flakes.md`, D86.

**Commits:** `b05d839` plan and clone-size; `fc9dea0` Step 15 answers; `09b8cb0` `onStep` timeouts; `b97c32a` masking;
`2981e4e` mutant 18; `406a68e` digest pins; `8f81c3c` replica; `8c5899f` knip exports; `1288825` the flake;
`9f64d1a` knip types; `aa9233b` docs and D81–D86; `57c72d7` final evidence; then the evidence index, the README's
results rows and this section.

**Proof:** `npm test` ×3 on `aa9233b`, 93 files, 1026/1026 each; typecheck clean; `check:links` OK; `npm audit` 0
vulnerabilities; crash matrix 5/2 23/23; mutation check 18/18; chaos seed 16 PASS (100/100, 0 duplicates, 0 lost);
the evidence credential gate PASS over all 915 evidence files the branch adds.

**Open questions for the reviewer:**
1. "The credential gate covers screenshots": the byte-level gate (`check:evidence-creds`) cannot read pixels, so the
   screenshot side is enforced where the image is made (the fail-closed gate in `WebSurface`), plus the pixel tests and
   mutant 18. Is that the reading you meant, or should an image-level check of committed PNGs be added?
2. Discovery's screenshots are not masked: discovery has no capability, so no `redact` marks yet. Mask the login
   credentials discovery is given, from the start?
3. `postgres:17` has moved on since the pin (`97fb5337…`). Adopt it in a dependency step, or stay on the tested image
   until Postgres itself is upgraded?
4. knip as a devDependency and a CI gate (through D61's process), or keep it as a periodic audit with the committed
   `knip.json`?

## Reviewer answers (2026-12-14)

Given with the Step 17 instruction, after PR #11 merged into `main` (`7aa2cb6`). Built in Step 17
(`docs/plans/step-17.md`) where there is something to build.
1. **Screenshots are checked where they are made** (the fail-closed gate in `WebSurface`, the pixel tests, mutant 18):
   accepted. No OCR scan of committed PNGs.
2. **Discovery masks too.** Discovery is given the login credentials up front, so it masks those values from its
   first screenshot, failing closed the same way. Tests, and a mutant if cheap.
3. **`postgres:17` stays on the tested pin.** Adopting the moved tag is a future dependency step.
4. **knip becomes a pinned devDependency** (through D61's cooling-off), run by `npm run deadcode` with the committed
   `knip.json`. A periodic audit, NOT a CI gate.
5. **A slip to correct:** `evidence/step-16/crash-matrix/` kept 594 screenshots across all 23 scenarios. The rule is
   the failing scenarios plus one canonical run. Prune it to that rule before the tidy moves it, and make the
   crash-matrix script itself enforce the rule from now on.
