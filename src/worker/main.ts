// Fleet worker entry point (docs/history/plans/step-06.md section 1). In Docker this is the image's CMD:
//   node dist/src/worker/main.js
//
// Order: Playwright version check -> bank forwarder (ROTE_BANK_FORWARD) -> wait for Postgres ->
// migrate (advisory lock, D17) -> credentials check (refuse to start if any is missing) -> launch
// Chromium -> poll loop (recovery of expired leases before every dequeue, T6, then at most one due
// reconcile, R1/R2; a heartbeat on every job, T2; the fenced commit intent before every Submit, T3) -> on
// SIGTERM/SIGINT a graceful stop (a second signal aborts) -> exit 0.
// A fatal error exits 1, loudly.
//
// Environment (defaults in brackets):
//   ROTE_DATABASE_URL        [postgres://rote:…@127.0.0.1:55432/rote]
//   ROTE_WORKER_ID           [<hostname>-<pid>-<4 hex>]  (hostname = container id in Docker)
//   ROTE_LEASE_SECONDS       [30]    the lease (D36); every dequeue, heartbeat and commit intent sets now() + this
//   ROTE_HEARTBEAT_SECONDS   [10]    heartbeat interval; refused unless heartbeat * 2 < lease
//   ROTE_VERIFY_SETTLE_MS    [5000]  verify: wait this long after a 0-match lookup before looking again.
//                                    MUST exceed the bank's history visibility delay (D47)
//   ROTE_VERIFY_DEFER_BUDGET_SECONDS  [600]  verify: give up deferring (bank unavailable) this long
//                                    after the first deferral -> needs_human / verify_unavailable (D44)
//   ROTE_VERIFY_DEFER_BACKOFF_SECONDS [5]    verify: first backoff after a deferral; doubles, capped at 60 s
//                                    (the reconcile pass defers with the same backoff and budget)
//   ROTE_RECONCILE_MARGIN_SECONDS     [25]   a job that succeeded after a resubmit is re-read in the bank's
//                                    history lease + settle + this after it succeeded (30 + 5 + 25 = 60 s;
//                                    the reconcile pass, D50)
//   ROTE_BREAKER             [on]     circuit breaker per (capability, tenant) (Step 14, D74-D76); "off" records
//                                    no signals (the demo's counterfactual only)
//   ROTE_BREAKER_FAILURES    [5]      consecutive failures that open it
//   ROTE_BREAKER_COOLDOWN_SECONDS [60] open this long before one probe job is let through
//   ROTE_BREAKER_WINDOW      [10]     the rolling confidence covers the last this-many successful runs
//   ROTE_BREAKER_MIN_SAMPLES [5]      runs in the window before low confidence can open it
//   ROTE_BREAKER_CONFIDENCE_THRESHOLD [0.8]  mean confidence below this opens it
//                                    (a value that does not parse, or is out of range, refuses the start)
//   ROTE_SHUTDOWN_GRACE_MS   [30000]
//   ROTE_EVIDENCE_DIR        [<tmpdir>/rote-worker-evidence]  never the repo's evidence/
//   ROTE_BANK_FORWARD        [unset]  e.g. bank:4100 -> forward 127.0.0.1:4100 there
//   ROTE_HEALTH_FILE         [unset]  touched after every loop iteration (Compose healthcheck)
//   ROTE_CRED_<TENANT>_<INPUT>        per-tenant credentials (credentials.ts)
//   PLAYWRIGHT_VERSION       [unset]  baked into the image; must equal the installed playwright
//   ROTE_FAULT / ROTE_FAULT_ENABLE   [unset]  TEST-ONLY crash point (fault.ts, D34); refused unless both
//   ROTE_FAULT_STALL_MS      [unset]  TEST-ONLY: the stall of ROTE_FAULT=stall-after-intent (D52); needs it, refused otherwise
//   Day 3 telemetry (src/telemetry/config.ts; OFF unless configured, and never a reason to stop):
//   OTEL_EXPORTER_OTLP_ENDPOINT [unset]  e.g. http://jaeger:4318: spans to <endpoint>/v1/traces (OTLP/HTTP)
//   OTEL_SERVICE_NAME        [rote-worker]
//   ROTE_METRICS_PORT        [unset]  serve /metrics here (Compose: 9464); a port that can't be bound is one warning
//   ROTE_METRICS_HOST        [127.0.0.1]  (Compose: 0.0.0.0)
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { chromium, type Browser } from "playwright";
import { loadCapabilities } from "../catalog/registry.js";
import { createPool, databaseUrlFromEnv, migrate, redactDatabaseUrl, type Pool } from "../queue/index.js";
import { createBackoff, sleep } from "./backoff.js";
import { parseHostPort, startTcpForwarder, type Forwarder } from "./bankForward.js";
import { createRedactor, loadTenantCredentials, redactInputNames } from "./credentials.js";
import { isTransientDbError } from "../queue/index.js";
import { Worker } from "./loop.js";
import { createRecoverySweep } from "./recover.js";
import { checkPlaywrightVersion } from "./playwrightVersion.js";
import { createFaultInjector, parseFaultConfig, parseStallMs } from "./fault.js";
import { DEFAULT_HEARTBEAT_SECONDS, DEFAULT_LEASE_SECONDS, validateLeaseTiming } from "./heartbeat.js";
import { runJob } from "./runJob.js";
import { InMemoryCounters } from "./metrics.js";
import { createTelemetry, forwardingMetrics, startMetricsServer, telemetrySettingsFromEnv, telemetryShutdownCapMs } from "../telemetry/index.js";
import { DEFAULT_VERIFY_SETTLE_MS, runVerifyPhase, type VerifyContext } from "./verify.js";
import { runReconcilePhase } from "./reconcile.js";
import { DEFAULT_DEFER_CONFIG, DEFAULT_RECONCILE_MARGIN_SECONDS, reconcileDueSeconds, type DeferConfig } from "../fleet/stateMachine.js";
import { breakerConfigFromEnv } from "../fleet/breaker.js";

const log = pino({ base: { service: "worker" } });

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer (got "${raw}")`);
  return n;
}

async function waitForPostgres(pool: Pool, url: string, stop: AbortSignal): Promise<void> {
  const backoff = createBackoff({ baseMs: 250, capMs: 5000 });
  for (let attempt = 1; !stop.aborted; attempt += 1) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (err) {
      if (!isTransientDbError(err)) throw err;
      log.warn({ db: redactDatabaseUrl(url), attempt, err: (err as Error).message }, "worker: waiting for Postgres");
      await sleep(backoff.next(), stop);
    }
  }
  throw new Error("stopped while waiting for Postgres");
}

async function main(): Promise<void> {
  // First: a bad fault flag refuses the start before anything is touched (D34).
  const faultPoint = parseFaultConfig(process.env);
  const fault = createFaultInjector(faultPoint, { stallMs: parseStallMs(process.env, faultPoint) });
  const playwrightVersion = checkPlaywrightVersion(process.env.PLAYWRIGHT_VERSION);
  // The shape <hostname>-<pid>-<4 hex> is read back by telemetryEvents.ts replicaOfWorkerId (a synthesized span's replica).
  const workerId = process.env.ROTE_WORKER_ID || `${os.hostname()}-${process.pid}-${randomBytes(2).toString("hex")}`;
  const leaseSeconds = intEnv("ROTE_LEASE_SECONDS", DEFAULT_LEASE_SECONDS);
  const heartbeatSeconds = intEnv("ROTE_HEARTBEAT_SECONDS", DEFAULT_HEARTBEAT_SECONDS);
  validateLeaseTiming(leaseSeconds, heartbeatSeconds); // refuse to start on a lease one missed beat could lose
  const shutdownGraceMs = intEnv("ROTE_SHUTDOWN_GRACE_MS", 30_000);
  const settleMs = intEnv("ROTE_VERIFY_SETTLE_MS", DEFAULT_VERIFY_SETTLE_MS);
  const backoffBase = intEnv("ROTE_VERIFY_DEFER_BACKOFF_SECONDS", DEFAULT_DEFER_CONFIG.backoffBaseSeconds);
  const defer: DeferConfig = {
    budgetSeconds: intEnv("ROTE_VERIFY_DEFER_BUDGET_SECONDS", DEFAULT_DEFER_CONFIG.budgetSeconds),
    backoffBaseSeconds: Math.max(1, backoffBase),
    backoffCapSeconds: Math.max(backoffBase, DEFAULT_DEFER_CONFIG.backoffCapSeconds),
  };
  const reconcileMarginSeconds = intEnv("ROTE_RECONCILE_MARGIN_SECONDS", DEFAULT_RECONCILE_MARGIN_SECONDS);
  const reconcileDue = reconcileDueSeconds(leaseSeconds, settleMs, reconcileMarginSeconds);
  const evidenceBaseDir = process.env.ROTE_EVIDENCE_DIR || path.join(os.tmpdir(), "rote-worker-evidence");
  const healthFile = process.env.ROTE_HEALTH_FILE;
  // Step 14: the circuit breaker's settings; a bad value refuses the start (throws), never a silent default.
  const breaker = breakerConfigFromEnv(process.env);
  const dbUrl = databaseUrlFromEnv();

  // Telemetry (Day 3): built before anything else can fail, so even a startup failure is a normal exit. Nothing
  // here touches the network; the metrics port is bound in the background (one warning if it can't be).
  // replica: the container's hostname on every span (D83), so a restarted process on the same replica (a new
  // worker id) reads differently from another replica.
  const { settings: telemetrySettings, warnings: telemetryWarnings } = telemetrySettingsFromEnv(process.env, { serviceName: "rote-worker", instanceId: workerId, replica: os.hostname() });
  for (const warning of telemetryWarnings) log.warn({ workerId }, `telemetry: ${warning}`);
  const telemetry = createTelemetry(telemetrySettings, { log });
  const metricsHandler = telemetry.metricsHandler();
  if (metricsHandler && telemetrySettings.listen) {
    void startMetricsServer(metricsHandler, telemetrySettings.listen, {
      log,
      onError: () => telemetry.count("rote_telemetry_errors_total", { kind: "metrics_port" }),
    }).then((server) => {
      if (server) log.info({ workerId, port: server.port, host: telemetrySettings.listen!.host }, "telemetry: serving /metrics");
    });
  }

  let worker: Worker | null = null;
  let stopRequestedAt: number | null = null;
  const early = new AbortController();
  const onSignal = (signal: string) => {
    stopRequestedAt ??= Date.now();
    log.info({ workerId, signal }, "worker: signal received");
    if (worker) worker.stop();
    else early.abort();
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));

  // 1. Bank forwarder first: Chromium must find http://localhost:4100 (reviewer decision B1).
  let forwarder: Forwarder | null = null;
  if (process.env.ROTE_BANK_FORWARD) {
    const target = parseHostPort(process.env.ROTE_BANK_FORWARD);
    forwarder = await startTcpForwarder({
      listenHost: "127.0.0.1",
      listenPort: 4100,
      targetHost: target.host,
      targetPort: target.port,
      onError: (err) => log.warn({ err: err.message }, "worker: bank forwarder connection error"),
    });
    log.info({ listen: "127.0.0.1:4100", target: process.env.ROTE_BANK_FORWARD }, "worker: bank forwarder listening");
  }

  // 2. Postgres, migrations.
  const pool = createPool({
    connectionString: dbUrl,
    max: 4,
    onIdleError: (err) => log.warn({ err: err.message }, "worker: idle Postgres connection dropped"),
  });
  await waitForPostgres(pool, dbUrl, early.signal);
  await migrate(pool);

  // 3. Credentials for every tenant x every redact input of every committed capability.
  const tenants = (await pool.query<{ id: string }>("SELECT id FROM tenants ORDER BY id")).rows.map((r) => r.id);
  const capabilities = await loadCapabilities();
  const credentials = loadTenantCredentials(process.env, tenants, redactInputNames(capabilities));
  const redact = createRedactor(credentials);

  // 4. One Chromium per worker, relaunched if it dies.
  let browser: Browser | null = null;
  const getBrowser = async (): Promise<Browser> => {
    if (!browser || !browser.isConnected()) {
      if (browser) log.warn({ workerId }, "worker: Chromium disconnected; relaunching");
      browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
    }
    return browser;
  };
  await getBrowser();

  if (faultPoint) {
    const stallMs = fault.stallMs(faultPoint);
    log.warn(
      { workerId, faultPoint, ...(stallMs > 0 ? { stallMs } : {}) },
      stallMs > 0
        ? "worker: FAULT INJECTION ENABLED: this worker freezes after its commit intent (heartbeat suspended), then clicks (test-only)"
        : "worker: FAULT INJECTION ENABLED: this worker SIGKILLs itself at the point (test-only)",
    );
  }
  log.info(
    { workerId, playwrightVersion, leaseSeconds, heartbeatSeconds, shutdownGraceMs, settleMs, defer, reconcileDueSeconds: reconcileDue, breaker: breaker ?? "off", evidenceBaseDir, db: redactDatabaseUrl(dbUrl), tenants },
    "worker: ready",
  );

  // In-process counters (illegal_transitions_total, verify_decisions_total, reconcile_decisions_total,
  // duplicates_detected_total); Day 3 forwards every inc() to telemetry too (rote_*), call sites unchanged.
  const metrics = forwardingMetrics(new InMemoryCounters(), telemetry);
  const verifyCtx: VerifyContext = {
    pool,
    workerId,
    leaseSeconds,
    heartbeatSeconds,
    settleMs,
    defer,
    reconcileDueSeconds: reconcileDue,
    getBrowser,
    credentials,
    evidenceBaseDir,
    fault,
    log,
    metrics,
    redact,
    telemetry,
  };
  worker = new Worker({
    pool,
    workerId,
    leaseSeconds,
    heartbeatSeconds,
    shutdownGraceMs,
    getBrowser,
    redact,
    log,
    fault,
    metrics,
    telemetry,
    reconcileDueSeconds: reconcileDue,
    // Step 14: every recorded completion also records the run's breaker signal (null: ROTE_BREAKER=off).
    breaker,
    runJob: (job, options) => runJob({ credentials, evidenceBaseDir, fault, telemetry }, job, options),
    // Step 9: a job that may have committed is verified in the bank's history (T5/T6.4-T6.7 -> T7/T8).
    verify: (claim, controller, hardSignal) => runVerifyPhase(verifyCtx, claim, controller, hardSignal),
    // Step 10: a terminal job a verify once read [0, 0] on is re-read once it is due (R1 -> lookup -> R2,
    // D50, D55).
    reconcile: (claim, controller, hardSignal) => runReconcilePhase(verifyCtx, claim, controller, hardSignal),
    // Seam 4: every loop iteration recovers up to 10 expired leases before it dequeues (T6, D38); a
    // claim to verify (T6.4/T6.5/T6.7) is the iteration's work; otherwise at most one due reconcile is
    // (R1, D50). T6.2 marks a resubmitted job it fails for the reconcile pass (D55).
    // Step 14: the same sweep reopens a breaker whose probe ended without its own completion (probe_lost).
    beforeDequeue: createRecoverySweep({ pool, workerId, leaseSeconds, log, fault, reconcile: true, reconcileDueSeconds: reconcileDue, metrics, telemetry, breaker }),
    onTick: healthFile
      ? () => {
          writeFile(healthFile, new Date().toISOString()).catch(() => undefined);
        }
      : undefined,
  });
  if (early.signal.aborted) worker.stop();

  try {
    await worker.run();
  } finally {
    await (browser as Browser | null)?.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await forwarder?.close();
    // Rule 6: one flush, capped at 2 s and taken from INSIDE the shutdown grace, never added to it. It never
    // rejects; a flush that times out is dropped (counted, one warning).
    await telemetry.shutdown(telemetryShutdownCapMs(stopRequestedAt, shutdownGraceMs));
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    log.fatal({ err: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err) }, "worker: fatal");
    process.exit(1);
  },
);
