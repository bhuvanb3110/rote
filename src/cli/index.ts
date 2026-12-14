#!/usr/bin/env node
import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import pino from "pino";
import { runDiscovery } from "../agent/index.js";
import { runReplay } from "../replay/index.js";
import { commitUncertainWarning, deserializeCapability, type Capability, type ReplayResult } from "../artifact/index.js";
import { EscalationController, createOperatorConsole } from "../escalation/index.js";
import { resolveTenant, type TenantOverride } from "../tenant/index.js";
import { createApiGaugePool, createCatalogApp, findCapability, invokeCapability, listCapabilities, registerApiGauges, DEFAULT_ARTIFACTS_DIR } from "../catalog/index.js";
import { createTelemetry, NO_TELEMETRY, telemetrySettingsFromEnv, TELEMETRY_FLUSH_CAP_MS, type Telemetry } from "../telemetry/index.js";
import { approvalKeyWithOverrides, approveCapability, readRunConfidence } from "../confidence/index.js";
import { createPool, databaseUrlFromEnv, migrate, operatorCloseBreaker, readBreakers, redactDatabaseUrl } from "../queue/index.js";
import { breakerConfigFromEnv, DEFAULT_BREAKER_CONFIG, rollingConfidence } from "../fleet/breaker.js";
import { collectAndCheck, DEFAULT_BANK_URL, oracleJson, readJobIdsFile } from "../oracle/index.js";
import { reverifyJob } from "../worker/verifySql.js";
import { REVERIFIABLE_OUTCOMES } from "../fleet/stateMachine.js";
import { chromium, type Browser } from "playwright";
import { loadCapabilities } from "../catalog/registry.js";
import { createRedactor, loadTenantCredentials, redactInputNames } from "../worker/credentials.js";
import { InMemoryCounters } from "../worker/metrics.js";
import type { ErrorSummary } from "../http/errorHandler.js";
import { parseDurationSeconds, reconcileWindow } from "../worker/reconcile.js";

const logger = pino();
const program = new Command();

program
  .name("rote")
  .description("Computer-use automation CLI for legacy back-office UIs")
  .version("0.1.0");

/**
 * A distinct warning line when an irreversible action was attempted (docs/DECISIONS.md D10), so an
 * operator reading the log cannot miss it inside the full result dump. Exit code stays 1.
 */
function warnIfCommitUncertain(result: ReplayResult, command: string): void {
  if (result.status === "success" || !result.commitUncertain) return;
  logger.warn({ commitUncertain: result.commitUncertain }, `${command}: ${commitUncertainWarning(result)}`);
}

const DEFAULT_GOAL = "look up member 10001 and read their current savings balance";
const DEFAULT_URL = "http://localhost:4100";

program
  .command("discover")
  .description("Discover a UI task via LLM and compile it into a Capability artifact")
  .option("-g, --goal <text>", "natural-language goal", DEFAULT_GOAL)
  .option("-u, --url <url>", "entry URL of the target app", DEFAULT_URL)
  .option("--headless", "run the browser headless instead of headed", false)
  .option("--model <id>", "override the Claude model (default: claude-opus-5)")
  .option("--max-steps <n>", "max tool-call turns before giving up", (v) => Number(v))
  .action(async (opts: { goal: string; url: string; headless: boolean; model?: string; maxSteps?: number }) => {
    logger.info({ goal: opts.goal, url: opts.url, headless: opts.headless }, "discover: starting");
    const outcome = await runDiscovery({
      goal: opts.goal,
      entryUrl: opts.url,
      headless: opts.headless,
      model: opts.model,
      maxSteps: opts.maxSteps,
    });
    if (outcome.status === "success") {
      logger.info(
        { steps: outcome.steps, capabilityPath: outcome.capabilityPath, evidenceDir: outcome.evidenceDir },
        "discover: success",
      );
    } else {
      logger.warn(
        { status: outcome.status, reason: outcome.reason, steps: outcome.steps, evidenceDir: outcome.evidenceDir },
        "discover: did not succeed",
      );
      process.exitCode = 1;
    }
  });

const DEFAULT_ARTIFACT = "artifacts/member-lookup.json";

program
  .command("replay")
  .description("Replay a compiled Capability artifact deterministically, no LLM in the loop")
  .option("-a, --artifact <path>", "path to the Capability JSON file", DEFAULT_ARTIFACT)
  .option("-p, --params <json>", "JSON object of input params", "{}")
  .option("-u, --url <url>", "entry URL to replay against (ignored if --tenant is given)", DEFAULT_URL)
  .option(
    "--tenant <id>",
    "apply this tenant's override (overrides/<capabilityId>.<tenant>.json) before replaying, " +
      "including its own entry URL -- lets one base artifact replay against multiple tenants",
  )
  .option("--headed", "run the browser headed instead of headless", false)
  .option(
    "--approve-risky",
    "allow a risky/irreversible step (e.g. a final Confirm) to actually execute; " +
      "without this, replay stops at needs_human instead",
    false,
  )
  .option(
    "--approve-unattended",
    "replay a draft (not yet approved) capability unattended anyway; without this, an " +
      "unapproved capability is refused before any browser launches -- see \"catalog approve\"",
    false,
  )
  .option("--show-confidence", "print the run's confidence score, read back from its evidence log", false)
  .action(
    async (opts: {
      artifact: string;
      params: string;
      url: string;
      tenant?: string;
      headed: boolean;
      approveRisky: boolean;
      approveUnattended: boolean;
      showConfidence: boolean;
    }) => {
      const baseCapability = deserializeCapability(await readFile(opts.artifact, "utf8"));
      let params: Record<string, unknown>;
      try {
        params = JSON.parse(opts.params) as Record<string, unknown>;
      } catch (err) {
        logger.error({ err }, "replay: --params is not valid JSON");
        process.exitCode = 1;
        return;
      }

      let capability: Capability;
      let entryUrl: string;
      let override: TenantOverride | undefined;
      try {
        ({ capability, entryUrl, override } = await resolveTenant(baseCapability, opts.tenant, opts.url));
      } catch (err) {
        logger.error({ err, tenant: opts.tenant }, "replay: failed to load/apply tenant override");
        process.exitCode = 1;
        return;
      }

      logger.info(
        { artifact: opts.artifact, capabilityId: capability.id, tenant: opts.tenant, url: entryUrl, approveRisky: opts.approveRisky },
        "replay: starting",
      );
      const result = await runReplay({
        capability,
        approvalArtifact: baseCapability, // the approval covers the artifact, not the tenant-merged copy (D24)
        approvalOverride: override, // ...and this tenant's override, by digest (D30)
        params,
        entryUrl,
        headless: !opts.headed,
        approveRisky: opts.approveRisky,
        approveUnattended: opts.approveUnattended,
      });
      const confidence = opts.showConfidence
        ? await readRunConfidence(result.status === "needs_human" ? result.contextRef : result.evidenceRef)
        : undefined;
      if (result.status === "success") {
        logger.info({ outputs: result.outputs, evidenceRef: result.evidenceRef, confidence }, "replay: success");
      } else {
        logger.warn({ ...result, confidence }, "replay: did not succeed");
        warnIfCommitUncertain(result, "replay");
        process.exitCode = 1;
      }
    },
  );

const DEFAULT_OPERATOR_PORT = 4200;

program
  .command("operator")
  .description(
    "Replay an artifact with human-in-the-loop escalation: hosts an operator console and " +
      "PAUSES on needs_human (headed browser) instead of exiting, resuming once handed back",
  )
  .option("-a, --artifact <path>", "path to the Capability JSON file", DEFAULT_ARTIFACT)
  .option("-p, --params <json>", "JSON object of input params", "{}")
  .option("-u, --url <url>", "entry URL to replay against (ignored if --tenant is given)", DEFAULT_URL)
  .option(
    "--tenant <id>",
    "apply this tenant's override (overrides/<capabilityId>.<tenant>.json) before replaying, " +
      "including its own entry URL -- lets one base artifact replay against multiple tenants",
  )
  .option("--port <n>", "operator console port", (v) => Number(v), DEFAULT_OPERATOR_PORT)
  .option(
    "--approve-risky",
    "allow a risky/irreversible step to execute without pausing for a human at all",
    false,
  )
  .option(
    "--approve-unattended",
    "run a draft (not yet approved) capability anyway; without this, an unapproved capability " +
      "is refused before any browser launches, even under operator -- see \"catalog approve\"",
    false,
  )
  .action(
    async (opts: {
      artifact: string;
      params: string;
      url: string;
      tenant?: string;
      port: number;
      approveRisky: boolean;
      approveUnattended: boolean;
    }) => {
      const baseCapability = deserializeCapability(await readFile(opts.artifact, "utf8"));
      let params: Record<string, unknown>;
      try {
        params = JSON.parse(opts.params) as Record<string, unknown>;
      } catch (err) {
        logger.error({ err }, "operator: --params is not valid JSON");
        process.exitCode = 1;
        return;
      }

      let capability: Capability;
      let entryUrl: string;
      let override: TenantOverride | undefined;
      try {
        ({ capability, entryUrl, override } = await resolveTenant(baseCapability, opts.tenant, opts.url));
      } catch (err) {
        logger.error({ err, tenant: opts.tenant }, "operator: failed to load/apply tenant override");
        process.exitCode = 1;
        return;
      }

      const controller = new EscalationController();
      const app = createOperatorConsole(controller, {
        logError: (summary) => logger.error(summary, "operator: console request failed"),
      });
      const server = app.listen(opts.port, () => {
        logger.info({ port: opts.port }, `operator: console listening on http://localhost:${opts.port}`);
      });

      logger.info(
        { artifact: opts.artifact, capabilityId: capability.id, tenant: opts.tenant, url: entryUrl },
        "operator: starting replay (headed) -- will pause on needs_human instead of exiting",
      );

      const result = await runReplay({
        capability,
        approvalArtifact: baseCapability, // the approval covers the artifact, not the tenant-merged copy (D24)
        approvalOverride: override, // ...and this tenant's override, by digest (D30)
        params,
        entryUrl,
        headless: false, // a human must be able to see and click the SAME window
        approveRisky: opts.approveRisky,
        approveUnattended: opts.approveUnattended,
        controller,
      });

      if (result.status === "success") {
        logger.info({ outputs: result.outputs, evidenceRef: result.evidenceRef }, "operator: success");
      } else {
        logger.warn(result, "operator: did not succeed");
        warnIfCommitUncertain(result, "operator");
        process.exitCode = 1;
      }

      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  );

const DEFAULT_CATALOG_PORT = 4300;

const catalogCommand = program
  .command("catalog")
  .description("Agent-facing capability discovery and invocation over the existing replay path");

catalogCommand
  .command("list")
  .description("List every capability with a JSON-Schema-shaped view of its typed inputs/outputs")
  .option("--tenant <id>", "include the resolved entry URL where a per-tenant override exists")
  .option("-a, --artifacts-dir <dir>", "directory of Capability artifacts", DEFAULT_ARTIFACTS_DIR)
  .action(async (opts: { tenant?: string; artifactsDir: string }) => {
    const entries = await listCapabilities({ tenant: opts.tenant, artifactsDir: opts.artifactsDir });
    console.log(JSON.stringify(entries, null, 2));
  });

catalogCommand
  .command("invoke <id>")
  .description("Invoke a capability by id: validates params, then replays via the existing runReplay path")
  .option("-p, --params <json>", "JSON object of input params", "{}")
  .option(
    "--tenant <id>",
    "apply this tenant's override (overrides/<capabilityId>.<tenant>.json) before invoking, " +
      "including its own entry URL",
  )
  .option("-u, --url <url>", "entry URL to invoke against (ignored if --tenant is given)", DEFAULT_URL)
  .option("--headed", "run the browser headed instead of headless", false)
  .option(
    "--approve-risky",
    "allow a risky/irreversible step (e.g. a final Confirm) to actually execute; " +
      "without this, invoke stops at needs_human instead",
    false,
  )
  .option(
    "--approve-unattended",
    "invoke a draft (not yet approved) capability anyway; without this, an unapproved " +
      "capability is refused before any browser launches -- see \"catalog approve\"",
    false,
  )
  .option("--show-confidence", "print the run's confidence score, read back from its evidence log", false)
  .action(
    async (
      id: string,
      opts: {
        params: string;
        tenant?: string;
        url: string;
        headed: boolean;
        approveRisky: boolean;
        approveUnattended: boolean;
        showConfidence: boolean;
      },
    ) => {
      let params: Record<string, unknown>;
      try {
        params = JSON.parse(opts.params) as Record<string, unknown>;
      } catch (err) {
        logger.error({ err }, "catalog invoke: --params is not valid JSON");
        process.exitCode = 1;
        return;
      }

      let result;
      try {
        result = await invokeCapability({
          id,
          params,
          tenant: opts.tenant,
          entryUrl: opts.url,
          headless: !opts.headed,
          approveRisky: opts.approveRisky,
          approveUnattended: opts.approveUnattended,
        });
      } catch (err) {
        logger.error({ err, id, tenant: opts.tenant }, "catalog invoke: failed before replay started");
        process.exitCode = 1;
        return;
      }

      const confidence = opts.showConfidence
        ? await readRunConfidence(result.status === "needs_human" ? result.contextRef : result.evidenceRef)
        : undefined;
      if (result.status === "success") {
        logger.info({ outputs: result.outputs, evidenceRef: result.evidenceRef, confidence }, "catalog invoke: success");
      } else {
        logger.warn({ ...result, confidence }, "catalog invoke: did not succeed");
        warnIfCommitUncertain(result, "catalog invoke");
        process.exitCode = 1;
      }
    },
  );

catalogCommand
  .command("approve <id>")
  .description(
    "Promote a capability draft -> approved: auto-promotes if its confidence history already " +
      "qualifies, or force-approves with --reason as a human override",
  )
  .option("--reason <text>", "human override reason -- force-approves regardless of history")
  .action(async (id: string, opts: { reason?: string }) => {
    // An approval is bound to the artifact version it was given for (docs/DECISIONS.md D15), so the
    // version comes from the artifact on disk, never from the operator.
    const capability = await findCapability(id);
    if (!capability) {
      logger.error({ id }, "catalog approve: no capability with this id");
      process.exitCode = 1;
      return;
    }
    try {
      // The approval also names every tenant override file of the capability, by digest (D30).
      const status = await approveCapability(id, { ...(await approvalKeyWithOverrides(capability)), reason: opts.reason });
      logger.info(
        {
          capabilityId: status.capabilityId,
          approvedVersion: status.approvedVersion,
          approvedDigest: status.approvedDigest,
          approvedOverrideDigests: status.approvedOverrideDigests,
          approvedAt: status.approvedAt,
          reason: status.approvedReason,
        },
        "catalog approve: approved",
      );
    } catch (err) {
      logger.error({ err, id }, "catalog approve: does not yet qualify");
      process.exitCode = 1;
    }
  });

catalogCommand
  .command("serve")
  .description("Host the catalog's HTTP endpoint (GET /capabilities, POST /capabilities/:id/invoke)")
  .option("--port <n>", "catalog server port", (v) => Number(v), DEFAULT_CATALOG_PORT)
  .option(
    "--queue",
    "also serve the fleet's async mode (?mode=async, GET /jobs/:id, GET /healthz) on ROTE_DATABASE_URL; runs migrations at startup",
  )
  .option(
    "--metrics",
    "with --queue: serve GET /metrics (Prometheus text): the DB gauges on their own 1-connection pool with a 1 s statement_timeout (Day 3, reviewer decision 2)",
  )
  .action(async (opts: { port: number; queue?: boolean; metrics?: boolean }) => {
    let app;
    let apiTelemetry: Telemetry = NO_TELEMETRY;
    // A failed request is logged as its redacted summary only (D62).
    const logError = (summary: ErrorSummary) => logger.error(summary, "catalog: request failed");
    if (opts.metrics && !opts.queue) {
      logger.error({}, "catalog: --metrics needs --queue (its gauges read the job queue)");
      process.exitCode = 1;
      return;
    }
    if (opts.queue) {
      const url = databaseUrlFromEnv();
      const pool = createPool({
        connectionString: url,
        onIdleError: (err) => logger.warn({ err: err.message }, "catalog: idle Postgres connection dropped"),
      });
      try {
        await migrate(pool); // advisory lock: safe while workers migrate too (D17)
      } catch (err) {
        logger.error({ err, database: redactDatabaseUrl(url) }, "catalog: migrations failed; not serving");
        process.exitCode = 1;
        await pool.end();
        return;
      }
      // Telemetry never stops the API (rule 5): a bad OTEL_* setting is a warning, and the gauge pool connects lazily,
      // on the first scrape. Traces (job.enqueue, the trace root, Step 13b) are on when OTEL_EXPORTER_OTLP_ENDPOINT is
      // set; metrics with --metrics. Neither: the no-op.
      const { settings, warnings } = telemetrySettingsFromEnv(process.env, { serviceName: "rote-api", metrics: opts.metrics ? "on" : "off" });
      for (const warning of warnings) logger.warn({}, `telemetry: ${warning}`);
      const telemetry = createTelemetry(settings, { log: logger });
      let metrics: { telemetry: Telemetry } | undefined;
      if (opts.metrics) {
        // Step 14: the rolling-confidence gauge needs minSamples, read with the workers' parser. A bad value is a
        // warning here (telemetry never stops the API, rule 5); the workers refuse to start on it.
        let breaker = DEFAULT_BREAKER_CONFIG;
        try {
          breaker = breakerConfigFromEnv(process.env) ?? DEFAULT_BREAKER_CONFIG;
        } catch (err) {
          logger.warn({ err: (err as Error).message }, "telemetry: ROTE_BREAKER_* not understood; the breaker gauges use the defaults");
        }
        registerApiGauges(telemetry, createApiGaugePool(url, (err) => logger.warn({ err: err.message }, "catalog: idle metrics connection dropped")), breaker);
        metrics = { telemetry };
        logger.info({}, "catalog: serving /metrics (DB gauges on a dedicated pool)");
      }
      if (telemetry.enabled.traces) logger.info({}, "catalog: traces on (job.enqueue is each job's trace root)");
      app = createCatalogApp({ queue: { pool }, logError, metrics, telemetry });
      apiTelemetry = telemetry;
      logger.info({ database: redactDatabaseUrl(url) }, "catalog: async mode enabled");
    } else {
      app = createCatalogApp({ logError });
    }
    const server = app.listen(opts.port, () => {
      logger.info({ port: opts.port }, `catalog: serving on http://localhost:${opts.port}`);
    });
    // docker stop sends SIGTERM: stop accepting, let in-flight requests finish, then one flush of the spans capped at
    // 2 s (step-13.md rule 6; it never rejects, and it is the no-op without telemetry), exit.
    process.once("SIGTERM", () => server.close(() => void apiTelemetry.shutdown(TELEMETRY_FLUSH_CAP_MS).finally(() => process.exit(0))));
  });

const dbCommand = program.command("db").description("The fleet's Postgres job queue (docker compose up -d postgres)");

dbCommand
  .command("migrate")
  .description("Apply pending db/migrations/*.sql to ROTE_DATABASE_URL (safe to run concurrently)")
  .action(async () => {
    const url = databaseUrlFromEnv();
    const pool = createPool({ connectionString: url, max: 1 });
    try {
      const result = await migrate(pool);
      logger.info({ database: redactDatabaseUrl(url), ...result }, "db migrate: done");
    } catch (err) {
      logger.error({ err, database: redactDatabaseUrl(url) }, "db migrate: failed");
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  });

const jobsCommand = program.command("jobs").description("Operate on fleet jobs in Postgres (ROTE_DATABASE_URL)");

jobsCommand
  .command("reverify <id>")
  .description(
    "Hand ONE needs_human job that could not be decided (commit_uncertain, unreadable, verify_unavailable, " +
      "verify_exhausted, crash_limit) back to verify: it becomes verifying with an expired lease, and the next worker's " +
      "recovery reads the bank's history for its memo_key (T6.7). Never automatic; one job, by id.",
  )
  .option("--tenant <tenant>", "only if the job belongs to this tenant")
  .option("--by <name>", "who asked (recorded on the job and its verification row)", `reverify:${os.hostname()}`)
  .option("--database-url <url>", "Postgres URL (default: ROTE_DATABASE_URL or the Compose dev database)")
  .action(async (id: string, opts: { tenant?: string; by: string; databaseUrl?: string }) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      logger.error({ id }, "jobs reverify: not a job id (a uuid)");
      process.exitCode = 2;
      return;
    }
    const url = opts.databaseUrl ?? databaseUrlFromEnv();
    const pool = createPool({ connectionString: url, max: 1 });
    try {
      const res = await reverifyJob(pool, { jobId: id, tenant: opts.tenant, who: opts.by });
      if (res.moved) {
        logger.info({ jobId: id, fencingToken: res.fencingToken, priorStatus: res.priorStatus, by: opts.by }, "jobs reverify: handed to verify; the next worker's recovery verifies it");
      } else if (res.why === "not_found") {
        logger.error({ jobId: id, tenant: opts.tenant }, "jobs reverify: no such job (for this tenant)");
        process.exitCode = 1;
      } else {
        logger.error(
          { jobId: id, state: res.state, outcome: res.outcome, reverifiable: ["needs_human with outcome", ...REVERIFIABLE_OUTCOMES] },
          "jobs reverify: refused; only a needs_human job that could not be decided can be reverified",
        );
        process.exitCode = 1;
      }
    } catch (err) {
      logger.error({ err, database: redactDatabaseUrl(url) }, "jobs reverify: could not run");
      process.exitCode = 2;
    } finally {
      await pool.end();
    }
  });

const breakerCommand = program
  .command("breaker")
  .description("The circuit breakers, one per (capability, tenant), in Postgres (ROTE_DATABASE_URL)");

breakerCommand
  .command("status")
  .description("Every breaker: state, consecutive failures, rolling confidence, cooldown left, held jobs. Exit 0 when all are closed, 1 when any is not.")
  .option("--json", "one JSON document instead of the table")
  .option("--database-url <url>", "Postgres URL (default: ROTE_DATABASE_URL or the Compose dev database)")
  .action(async (opts: { json?: boolean; databaseUrl?: string }) => {
    const url = opts.databaseUrl ?? databaseUrlFromEnv();
    const pool = createPool({ connectionString: url, max: 1 });
    try {
      const config = breakerConfigFromEnv(process.env) ?? DEFAULT_BREAKER_CONFIG;
      const rows = (await readBreakers(pool)).map((b) => ({
        capability: b.capabilityId,
        tenant: b.tenantId,
        state: b.row.state,
        consecutiveFailures: b.row.consecutiveFailures,
        rollingConfidence: rollingConfidence(b.row.recentConfidence, config),
        windowRuns: b.row.recentConfidence.length,
        cooldownLeftSeconds: b.row.state === "open" ? Math.ceil(b.cooldownLeftSeconds) : null,
        probeJobId: b.row.probeJobId,
        heldJobs: b.heldJobs,
        openedCount: b.row.openedCount,
        lastReason: b.lastReason,
      }));
      if (opts.json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      else if (rows.length === 0) process.stdout.write("no breakers yet (none has recorded a run)\n");
      else {
        const head = ["capability", "tenant", "state", "failures", "confidence", "cooldown", "held", "opened", "last reason"];
        const body = rows.map((r) => [
          r.capability,
          r.tenant,
          r.state,
          String(r.consecutiveFailures),
          r.rollingConfidence === null ? `- (${r.windowRuns} runs)` : r.rollingConfidence.toFixed(2),
          r.cooldownLeftSeconds === null ? "-" : `${r.cooldownLeftSeconds} s`,
          String(r.heldJobs),
          String(r.openedCount),
          r.lastReason ?? "-",
        ]);
        const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)));
        const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
        process.stdout.write(`${[line(head), ...body.map(line)].join("\n")}\n`);
      }
      if (rows.some((r) => r.state !== "closed")) process.exitCode = 1;
    } catch (err) {
      logger.error({ err, database: redactDatabaseUrl(url) }, "breaker status: could not run");
      process.exitCode = 2;
    } finally {
      await pool.end();
    }
  });

breakerCommand
  .command("close <capability>")
  .description(
    "Close ONE breaker by hand (e.g. the bank confirmed its fix and you will not wait for the probe): closed, counts and " +
      "window reset, one `operator` event with your reason. A probe still running counts afterwards as an ordinary run.",
  )
  .requiredOption("--tenant <tenant>", "the tenant (bank) whose breaker to close")
  .requiredOption("--reason <text>", "why (recorded on the event; 1..500 characters)")
  .option("--by <name>", "who closes it (the event's worker_id)", `operator:${os.hostname()}`)
  .option("--database-url <url>", "Postgres URL (default: ROTE_DATABASE_URL or the Compose dev database)")
  .action(async (capability: string, opts: { tenant: string; reason: string; by: string; databaseUrl?: string }) => {
    const url = opts.databaseUrl ?? databaseUrlFromEnv();
    const pool = createPool({ connectionString: url, max: 1 });
    try {
      const res = await operatorCloseBreaker(pool, { capabilityId: capability, tenantId: opts.tenant }, opts.by, opts.reason, breakerConfigFromEnv(process.env) ?? DEFAULT_BREAKER_CONFIG);
      if (!res.found) {
        logger.error({ capability, tenant: opts.tenant }, "breaker close: no such breaker (it has never recorded a run)");
        process.exitCode = 1;
      } else if (res.change) {
        logger.info({ capability, tenant: opts.tenant, from: res.change.transition.from, by: opts.by, reason: opts.reason }, "breaker close: closed");
      } else {
        logger.info({ capability, tenant: opts.tenant }, "breaker close: it was already closed (counts reset, no event)");
      }
    } catch (err) {
      if (err instanceof RangeError) {
        logger.error({ err: err.message }, "breaker close: refused");
        process.exitCode = 2;
      } else {
        logger.error({ err, database: redactDatabaseUrl(url) }, "breaker close: could not run");
        process.exitCode = 2;
      }
    } finally {
      await pool.end();
    }
  });

program
  .command("reconcile")
  .description(
    "End-of-day reconciliation (D51, D55): re-read the bank's history for EVERY job in the window that ended succeeded, " +
      "failed or business_outcome after a [0, 0] verify (e.g. a resubmit), regardless of whether the workers' reconcile " +
      "pass already ran, and flag it exactly like that pass: a succeeded job with 2+ matches (needs_human / " +
      "duplicate_suspected), a failed / business_outcome job with 1+ (needs_human / unrecorded_commit_suspected). " +
      "Read-only toward the bank (the history lookup only). Needs the tenants' ROTE_CRED_* variables, like a worker. " +
      "Exit 0: nothing flagged; 1: something flagged or left undecided; 2: could not run.",
  )
  .requiredOption("--since <duration>", "the window, e.g. 24h, 30m, 2d (jobs whose reconcile_after is within it)")
  .option("--tenant <tenant>", "only this tenant's jobs")
  .option("--by <name>", "who runs it (the reconcile lease owner and the verification rows' worker_id)", `reconcile:${os.hostname()}`)
  .option("--database-url <url>", "Postgres URL (default: ROTE_DATABASE_URL or the Compose dev database)")
  .option("--evidence-dir <dir>", "where the lookups write their evidence", path.join(os.tmpdir(), "rote-reconcile-evidence"))
  .option("--lease-seconds <n>", "the reconcile lease per job", (v) => Number(v), 30)
  .action(async (opts: { since: string; tenant?: string; by: string; databaseUrl?: string; evidenceDir: string; leaseSeconds: number }) => {
    let sinceSeconds: number;
    try {
      sinceSeconds = parseDurationSeconds(opts.since);
    } catch (err) {
      logger.error({ since: opts.since }, `reconcile: ${(err as Error).message}`);
      process.exitCode = 2;
      return;
    }
    if (!(Number.isInteger(opts.leaseSeconds) && opts.leaseSeconds >= 1 && opts.leaseSeconds <= 3600)) {
      logger.error({ leaseSeconds: opts.leaseSeconds }, "reconcile: --lease-seconds must be an integer in 1..3600");
      process.exitCode = 2;
      return;
    }
    const url = opts.databaseUrl ?? databaseUrlFromEnv();
    const pool = createPool({ connectionString: url, max: 2 });
    let browser: Browser | null = null;
    try {
      const tenants = (await pool.query<{ id: string }>("SELECT id FROM tenants ORDER BY id")).rows.map((r) => r.id);
      const credentials = loadTenantCredentials(process.env, tenants, redactInputNames(await loadCapabilities()));
      const metrics = new InMemoryCounters();
      const report = await reconcileWindow(
        {
          pool,
          workerId: opts.by,
          leaseSeconds: opts.leaseSeconds,
          settleMs: 0,
          getBrowser: async () => (browser ??= await chromium.launch({ headless: true })),
          credentials,
          redact: createRedactor(credentials),
          evidenceBaseDir: opts.evidenceDir,
          metrics,
          log: logger,
        },
        { sinceSeconds, tenant: opts.tenant },
      );
      for (const r of report.rows) {
        logger.info(
          { jobId: r.jobId, tenant: r.tenant, state: r.state, result: r.result, matches: r.matches, detail: r.detail, wasAbandonedAt: r.wasAbandonedAt?.toISOString() ?? null },
          r.wasAbandonedAt ? "reconcile: job (the workers' pass had abandoned it, D59)" : "reconcile: job",
        );
      }
      logger.info(
        {
          since: opts.since,
          jobs: report.rows.length,
          flagged: report.flagged,
          undecided: report.undecided,
          duplicates_detected_total: metrics.get("duplicates_detected_total"),
          unrecorded_commits_detected_total: metrics.get("unrecorded_commits_detected_total"),
        },
        report.flagged > 0 ? "reconcile: FLAGGED jobs for a human (needs_human)" : report.undecided > 0 ? "reconcile: some jobs could not be decided; run it again" : "reconcile: every job in the window reconciled",
      );
      if (report.flagged > 0 || report.undecided > 0) process.exitCode = 1;
    } catch (err) {
      logger.error({ err, database: redactDatabaseUrl(url) }, "reconcile: could not run");
      process.exitCode = 2;
    } finally {
      await (browser as Browser | null)?.close().catch(() => undefined);
      await pool.end();
    }
  });

const oracleCommand = program.command("oracle").description("The ledger oracle: judge jobs by the bank's own ledger (D32)");

oracleCommand
  .command("check")
  .description(
    "Read jobs from Postgres and GET /control/ledger from the bank, print the oracle report " +
      "(ends in RESULT: PASS or RESULT: FAIL) and exit 1 on FAIL",
  )
  .option("--database-url <url>", "Postgres URL (default: ROTE_DATABASE_URL or the Compose dev database)")
  .option("--bank <url>", "mock bank base URL", DEFAULT_BANK_URL)
  .option("--job-ids <file>", "only these jobs (one uuid per line, or a JSON array); default: every job")
  .option("--drain-timed-out", "the run's drain timed out: non-terminal jobs are LOST (default: PENDING)", false)
  .option("--out <dir>", "also write oracle.json and check.txt here")
  .action(async (opts: { databaseUrl?: string; bank: string; jobIds?: string; drainTimedOut: boolean; out?: string }) => {
    const url = opts.databaseUrl ?? databaseUrlFromEnv();
    const pool = createPool({ connectionString: url, max: 2 });
    try {
      const jobIds = opts.jobIds ? await readJobIdsFile(opts.jobIds) : undefined;
      const run = await collectAndCheck({ pool, bankUrl: opts.bank, jobIds, drainTimedOut: opts.drainTimedOut });
      process.stdout.write(`${run.report.text}\n`);
      if (opts.out) {
        await mkdir(opts.out, { recursive: true });
        await writeFile(path.join(opts.out, "oracle.json"), oracleJson(run));
        await writeFile(path.join(opts.out, "check.txt"), `${run.report.text}\n`);
      }
      if (!run.report.pass) process.exitCode = 1;
    } catch (err) {
      logger.error({ err, database: redactDatabaseUrl(url) }, "oracle check: could not run");
      process.exitCode = 2;
    } finally {
      await pool.end();
    }
  });

program.parse();
