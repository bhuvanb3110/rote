# Project context for Claude Code
Computer-use automation for legacy bank/credit-union back-office apps with no API.
Flow: LLM discovers a UI task once -> compile to a typed, versioned Capability artifact ->
replay deterministically with no LLM in the loop -> escalate to a human on the same live
session when stuck -> stay inside safety guardrails.

## Non-negotiable design decisions
- Language: TypeScript, strict mode, ESM. Schema-first with Zod (one definition = type +
  JSON serialization + runtime validator).
- Surface abstraction: all UI interaction goes through a `Surface` interface
  (perceive/act/locate). `WebSurface` (Playwright) is the only concrete impl now; the point
  is that a future `DesktopSurface` (OS accessibility tree) would swap in without changing
  the artifact schema.
- Locators are SEMANTIC-FIRST and RANKED. An element is an `ElementDescriptor` with an
  ordered list of strategies: role+accessible-name -> label/text anchor -> table-relative ->
  css -> visual/coordinate fallback (described in words). Never a single brittle CSS selector.
- Replay result is a discriminated union: success | business_outcome | needs_human | failure.
  "No such member" is a business_outcome, NOT a failure. This distinction is load-bearing.
- Error taxonomy: after each action, recognizers classify observed state into
  expected-next | known-business-outcome | recoverable-interstitial | transient(retry) |
  session-timeout | unknown. Map to the three required classes: business outcomes /
  recoverable / hard failure.
- Safety: a single policy gate enforces an allowlist (URL patterns + allowed action types) in
  BOTH discovery and replay. Actions are classified safe(reversible) vs risky(irreversible).
  Discovery STOPS at confirmation screens rather than committing irreversible actions.
- Redaction: credentials/tokens/full PII never land in artifacts, logs, or screenshots.
  The mock app uses fake data so evidence is safe to commit; redaction is still implemented.
- Escalation: an explicit control-transfer state machine with an owner token
  (automation|human). The human operates the SAME live browser session, then hands back.
- Scope: a SINGLE-MACHINE fleet, specified in docs/FLEET_BRIEF.md: Postgres job queue
  (`SELECT … FOR UPDATE SKIP LOCKED`), worker processes, leases and fencing tokens, Docker
  Compose. Multi-machine (Kubernetes, autoscaling, distributed anything) stays OUT of scope, as
  do desktop surfaces; those remain DESIGN-ONLY: multi-machine in docs/FLEET_DESIGN.md ("Beyond one
  machine"), desktop surfaces in REPORT.md. (Reverses the earlier
  "single process, no queues" rule for the fleet only -- see docs/DECISIONS.md D1.)

## Repo layout
surface/ agent/ artifact/ replay/ safety/ escalation/ evidence/ catalog/ cli/ mock-app/
queue/ (src/queue: Postgres job queue) db/migrations/ (forward-only SQL, never edited once applied)
worker/ (src/worker: fleet worker process) Dockerfile + docker-compose.yml (bank, api, workers)
oracle/ (src/oracle: the ledger oracle, D32) chaos/ (src/chaos: seeded chaos schedule) testing/ (test helpers)
scripts/ chaos.ts, crash-matrix.ts, evidence-day1-exit.ts (+ scripts/lib) .github/workflows/ci.yml (D35)
evidence/ (since the repo tidy, D90): evidence/proof/ holds only what README.md and docs/FLEET_DESIGN.md cite;
evidence/history/ holds every other run under its old name (the old index is evidence/history/README.md).
docs/history/: plans/ (every step's plan) and REPO_NOTES.md; docs/DECISIONS.md stays in docs/. Code comments and
older records cite pre-tidy paths (docs/plans/…, docs/REPO_NOTES.md, evidence/step-NN/…): docs/history/MOVES.md
maps each old path to its new one.

## Fleet build — working agreement
Applies to all work under docs/FLEET_BRIEF.md. Repo facts live in docs/history/REPO_NOTES.md.
- Reading: read this file and the step's plan in full. For docs/DECISIONS.md and docs/history/REPO_NOTES.md, search
  for the relevant entries instead of reading them whole.
- Plan before coding. Present the plan for review; build only after it is approved.
- Small commits, each with passing tests.
- All existing tests must pass after every step. Proof by risk:
  - Docs-only changes: run `npm run check:links` (scripts/check-links.ts); no local suite (CI runs it).
  - Code outside the fleet core: `npm run test:fast` before each commit; the full `npm test` ONCE before
    pushing; CI runs the crash matrix and the mutation check.
  - Fleet-core changes (src/queue, src/worker, src/fleet, src/replay, recovery/verify/reconcile,
    db/migrations): the full proof as before: `npm test` before each commit, ×3 at the end, the crash
    matrix, the mutation check, and chaos.
  `npm test` needs Postgres (`docker compose up -d postgres`) and fails loudly without it; `npm run
  test:unit` runs everything except `*.db.test.ts`, without Docker. The old screenshot flake is fixed
  (D8); if any test flakes, rerun to confirm and report it, never hide it.
- Never push on a red test run, in every case.
- Each step's plan is saved to docs/history/plans/step-NN.md and committed; the next step reads it.
- Every design choice goes in docs/DECISIONS.md (Decision, Alternatives considered, Why, Date).
- Never claim a result without a script-checked run saved under evidence/ (a step's runs in
  evidence/history/step-NN/; a number the README cites in evidence/proof/). "Zero duplicates"
  means a script read the mock bank's ledger and the output is committed.
- Extend replay; never fork it. New behavior enters `runReplay` as optional, additive options so
  every existing call site keeps working unchanged.
- No cuts. Quality over schedule; every deliverable gets built. (See the 2026-11-09 amendments at
  the end of docs/FLEET_BRIEF.md.)
- Don't run `npm audit fix`. Dependency upgrades get their own reviewed step.
- End every step with the handoff report: Summary / Commits (hash + message) / Tests (command,
  passed/failed/skipped) / REPO_NOTES verification / Docker check / Decisions added / Open
  questions for the reviewer / Plan for next step.
