# Mutation check: 2026-12-14T10:04:17.291Z

Each planted bug is a patch in `scripts/mutations/`; it must turn its tests red, and the tree must be exactly as before afterwards.

| Mutant | What it plants | Tests run | Verdict | Failing tests |
| --- | --- | --- | --- | --- |
| 01 `01-t6-requeues-committing.patch` | Step 8 / Step 9's M2: recovery requeues an expired `committing` job (a blind retry after the intent) | `stateMachine.property.test.ts`, `stateMachine.test.ts` | caught | 32 |
| 02 `02-t2-revives-expired-lease.patch` | Step 8: the heartbeat (T2) extends a lease that already expired (no `lease_expires_at > now()`) | `modelVsReal.db.test.ts` | caught | 3 |
| 03 `03-t6-no-token-bump.patch` | Step 8: recovery (T6.1/T6.2/T6.6) does not bump the fencing token | `modelVsReal.db.test.ts` | caught | 3 |
| 04 `04-m1-single-zero-decides.patch` | Step 9's M1: one 0-match lookup decides (no settle, no second lookup) | `stateMachine.property.test.ts` | caught | 14 |
| 05 `05-m3-zero-one-not-committed.patch` | Step 9's M3: lookups [0, 1] read as not committed | `stateMachine.property.test.ts` | caught | 2 |
| 06 `06-m4-refusal-retried.patch` | Step 9's M4: a refusal shown after Submit is retried instead of final | `stateMachine.property.test.ts` | caught | 1 |
| 07 `07-reconcile-ignores-duplicates.patch` | Step 10: the reconcile pass reads 2+ matches as reconciled (the duplicate stays silent) | `stateMachine.property.test.ts`, `stateMachine.test.ts` | caught | 11 |
| 08 `08-t4-requeue-without-not-before.patch` | Step 10: T4's requeue after a failure sets no not_before (retries do not back off) | `modelVsReal.db.test.ts`, `complete.db.test.ts` | caught | 3 |
| 09 `09-reconcile-ignores-unrecorded-commits.patch` | Step 10b (D55): the reconcile reads 1+ matches on a failed / business_outcome job as reconciled (the unrecorded commit stays silent) | `stateMachine.property.test.ts`, `stateMachine.test.ts` | caught | 10 |
| 10 `10-reconcile-marks-only-resubmitted.patch` | Step 10b (D55): only a `resubmitted` verify marks a terminal job for the reconcile pass (a T6.4 [0, 0] that fails the job outright, `exhausted`, is never re-read) | `stateMachine.property.test.ts` | caught | 3 |
| 11 `11-crash-requeue-uses-an-attempt.patch` | Step 10b (D57): a crash requeue (T6.1) is not counted as a lease crash, so the dead lease consumes one of the job's attempts again (the bank-fault+kills failure) | `stateMachine.property.test.ts`, `stateMachine.test.ts`, `recover.db.test.ts` | caught | 28 |
| 12 `12-verify-deaths-separate-low-cap.patch` | Step 10b (D58): verify-phase deaths use a separate low cap again (3 dead verify phases escalate, below the one crash budget: the day2-exit seed 1 failure) | `stateMachine.property.test.ts`, `stateMachine.test.ts` | caught | 7 |
| 13 `13-error-handler-logs-message.patch` | Step 12b (D62): the redacting error handler logs `err.message` (body-parser's strict-mode message quotes the request body) | `errorHandler.test.ts` | caught | 7 |
| 14 `14-otel-flush-rethrows-exporter-error.patch` | Step 13a (D63): the OTel wrapper rethrows an exporter error from flush/shutdown (a worker would exit 1 over telemetry at shutdown) | `telemetry.test.ts` | caught | 3 |
| 15 `15-await-flush-after-commit-intent.patch` | Step 13b (D66 amendment): the worker awaits a telemetry flush right after commit.intent, before the Submit (telemetry in the job path: a slow or dead collector delays the click) | `spans.db.test.ts` | caught | 1 |
| 16 `16-span-attributes-not-allowlisted.patch` | Step 13a (D63): span attributes copy whatever the caller passes (params included): the per-span allowlist is skipped | `redaction.test.ts` | caught | 5 |
| 17 `17-half-open-admits-any-job.patch` | Step 14 (D75): a half-open breaker admits every job of its (capability, tenant), not only its probe (the dequeue predicate's `probe_job_id <> q.id` becomes `false`) | `dequeue.db.test.ts`, `breakerModelVsReal.db.test.ts` | caught | 3 |
| 18 `18-screenshot-mask-dropped.patch` | Step 16 (D81): the screenshot is taken with an empty mask list (the planned masks are dropped), so a credential the page shows lands in the evidence | `webSurface.test.ts`, `mask.test.ts`, `replay.test.ts` | caught | 8 |
| 19 `19-discovery-mask-dropped.patch` | Step 17 (D87): discovery launches its surface without the mask values, so the credentials it types and the page then shows land in its screenshots (and in the images sent to the model) | `discoverMask.test.ts` | caught | 1 |

Caught: 19/19.

RESULT: PASS
