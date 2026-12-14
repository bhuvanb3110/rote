// The test files that launch Chromium (directly, through WebSurface.launch, through runReplay /
// invokeCapability against the mock bank, through the worker test env, or in worker child processes),
// split in two lists (docs/DECISIONS.md D31, D48). Both run after the unit/DB files, in ONE pool of at
// most BROWSER_TEST_WORKERS files at a time, because parallel Chromium caused
// net::ERR_INSUFFICIENT_RESOURCES (evidence/history/step-06/flakes.md):
//   BROWSER_TEST_FILES  the "browser" project
//   SLOW_TEST_FILES     the "slow" project: integration files that mostly WAIT (leases expiring, a
//                       deliberately slow bank, a 30 s outage, worker child processes). Still part of
//                       `npm test` and CI, never skipped; `npm run test:fast` leaves them out for a quick
//                       local loop.
//   BANK_PORT_TEST_FILES the "bank-port" project (D78): the files that start the mock bank on the fixed
//                       :4100 (listenBank, src/testing/workerProcess.ts), which only one process can hold.
//                       They also spawn worker children (Chromium), so they are "slow" files too, but they
//                       run ONE AT A TIME, in their own group after the browser and slow files. Two of them
//                       in the shared pool collided on CI ("port 4100 is in use").
// Every other test file stays in the fully parallel "unit-db" project. src/testing/browserProject.test.ts
// fails if a test file that launches a browser is in none of the lists, a file is in two, a listed file no
// longer exists, or a file that starts the bank on :4100 is outside BANK_PORT_TEST_FILES.
export const BROWSER_TEST_FILES = [
  "mock-app/transfer.browser.test.ts",
  "src/agent/discoverMask.test.ts",
  "src/catalog/catalog.test.ts",
  "src/catalog/invoke.test.ts",
  "src/replay/confidenceGate.test.ts",
  "src/replay/fleet.test.ts",
  "src/replay/replay.test.ts",
  "src/replay/transfer.test.ts",
  "src/surface/locate.test.ts",
  "src/surface/mask.test.ts",
  "src/telemetry/metricsPort.db.test.ts",
  "src/tenant/multiTenant.test.ts",
  "src/tenant/tenantConfidence.test.ts",
  "src/worker/worker.db.test.ts",
];

export const SLOW_TEST_FILES = [
  "src/worker/faults.db.test.ts",
  "src/worker/lease.db.test.ts",
  "src/worker/reconcileBank.db.test.ts",
  "src/worker/telemetry.db.test.ts",
  "src/worker/trace.db.test.ts",
  "src/worker/verify.db.test.ts",
];

export const BANK_PORT_TEST_FILES = [
  "src/worker/breakerProbe.db.test.ts",
  "src/worker/crashSubmit.db.test.ts",
];

/**
 * Max concurrent browser test files, chosen by measurement (D31,
 * evidence/history/step-07/flake-cap/). ROTE_BROWSER_TEST_WORKERS overrides it for measuring.
 */
export const BROWSER_TEST_WORKERS = 3;
