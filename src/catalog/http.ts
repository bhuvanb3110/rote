// Minimal Express endpoint over the catalog: GET /capabilities (list) and POST
// /capabilities/:id/invoke (invoke). Same minimal style as src/escalation/console.ts -- no extra
// framework layers, Express is already a dependency. A ReplayResult is returned as-is with 200
// regardless of its own status field: business_outcome/needs_human/failure are normal outcomes
// per CLAUDE.md, not HTTP errors. Only a pre-replay problem (unknown id, invalid params) is an
// HTTP error.
//
// Fleet (docs/history/plans/step-06.md section 4, D27): with `{ queue: { pool } }` the same app also offers
//   POST /capabilities/:id/invoke?mode=async   (header Idempotency-Key)  -> enqueue a job
//   GET  /jobs/:id?tenant=<tenant>                                       -> job status
//   GET  /healthz                                                         -> Postgres reachable
// Without `queue` (every existing caller and test) the app is exactly the synchronous one, except
// that ?mode=async is refused (501) instead of being silently run synchronously.
//
// NOT AUTHENTICATION: the `tenant` in a request is whatever the caller says. Scoping GET /jobs/:id by
// ?tenant= only stops one tenant from reading another's job by id; this project has no auth by scope.
import express, { type Express, type Request, type Response } from "express";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { checkApproval } from "../confidence/index.js";
import { DEFAULT_OVERRIDES_DIR, deserializeTenantOverride, type TenantOverride } from "../tenant/index.js";
import {
  createPool,
  CredentialsInParamsError,
  enqueue,
  IdempotencyKeyConflict,
  InvalidParamsError,
  JobRowSchema,
  ReservedParamError,
  sqlState,
  validateJobParams,
  type JobRow,
  type Pool,
} from "../queue/index.js";
import { isTransientDbError } from "../queue/index.js";
import { jobSettled, reconcileStatus } from "../fleet/stateMachine.js";
import { redactingErrorHandler, requestId, type ErrorSummaryLog } from "../http/errorHandler.js";
import { createGaugeReader, GAUGE_CONNECT_TIMEOUT_MS, GAUGE_READ_CAP_MS, GAUGE_STATEMENT_TIMEOUT_MS, type Telemetry } from "../telemetry/index.js";
import type { BreakerConfig } from "../fleet/breaker.js";
import { DEFAULT_ARTIFACTS_DIR, findCapability, listCapabilities } from "./registry.js";
import { invokeCapability } from "./invoke.js";

export interface CatalogQueueOptions {
  pool: Pool;
  artifactsDir?: string;
  /** Where the enqueue-time approval check reads status/ (default "status"). */
  statusDir?: string;
  /** Where the enqueue-time approval check reads the tenant override (default "overrides", D30). */
  overridesDir?: string;
}

const TENANT_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * The tenant's override of this capability, for the enqueue-time approval check (D30), or undefined
 * when there is none (the worker's preflight then fails the job as invalid_job) or the tenant id is
 * not a plain name (never used to build a path; the tenant FK answers 404 for it).
 */
async function enqueueTimeOverride(capabilityId: string, tenant: string, overridesDir: string): Promise<TenantOverride | undefined> {
  if (!TENANT_ID_RE.test(tenant)) return undefined;
  try {
    return deserializeTenantOverride(await readFile(path.join(overridesDir, `${capabilityId}.${tenant}.json`), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export interface CatalogAppOptions {
  queue?: CatalogQueueOptions;
  /**
   * Where a failed request's redacted summary goes (D62; default: one JSON line on stderr). Only the summary:
   * never the body, headers or the error's message.
   */
  logError?: ErrorSummaryLog;
  /**
   * Day 3 (Step 13a): serve GET /metrics (Prometheus text) from this telemetry. The DB gauges are registered on
   * it by the caller, on their own pool (apiMetricsTelemetry). Absent: no /metrics, the app is unchanged.
   */
  metrics?: { telemetry: Telemetry };
  /**
   * Step 13b (D68): the API's spans. An async enqueue emits job.enqueue, the job's trace ROOT (its id is the row's
   * root_span_id, chosen by enqueue; nothing is read back from telemetry). Only ever called, never awaited. Absent:
   * no spans, the app is unchanged.
   */
  telemetry?: Telemetry;
}

/** job.enqueue: the trace's root for a new job; a child of that root for a re-send (deduplicated). Never throws. */
function enqueueSpan(telemetry: Telemetry | undefined, job: JobRow, created: boolean, startedAt: number): void {
  if (!telemetry?.enabled.traces) return;
  try {
    const rootSpanId = job.root_span_id ?? null;
    const span = telemetry.startSpan("job.enqueue", {
      traceId: job.trace_id,
      rootSpanId,
      ...(created && rootSpanId ? { root: true, spanId: rootSpanId } : {}),
      startTime: startedAt,
      attributes: { job_id: job.id, tenant: job.tenant_id, capability_id: job.capability_id, deduplicated: !created },
    });
    span.end();
  } catch {
    // Telemetry never changes a request.
  }
}

/**
 * The API's telemetry with its DB gauges (reviewer decision 2): read per scrape on `gaugePool`, a SMALL,
 * DEDICATED pool (createApiGaugePool) with a short statement_timeout, so a slow metrics query never touches the
 * API's own pool or delays a request. `breaker` (Step 14): the settings whose minSamples gates
 * rote_breaker_rolling_confidence; the caller reads ROTE_BREAKER_* with the workers' parser (breakerConfigFromEnv).
 */
export function registerApiGauges(telemetry: Telemetry, gaugePool: Pool, breaker?: Pick<BreakerConfig, "minSamples">): void {
  telemetry.registerGauges(createGaugeReader(gaugePool, telemetry, breaker), GAUGE_READ_CAP_MS);
}

/** The API's metrics pool: one connection, statement_timeout and connect timeout of 1 s. */
export function createApiGaugePool(connectionString: string, onIdleError?: (err: Error) => void): Pool {
  return createPool({
    connectionString,
    max: 1,
    statementTimeoutMillis: GAUGE_STATEMENT_TIMEOUT_MS,
    connectionTimeoutMillis: GAUGE_CONNECT_TIMEOUT_MS,
    onIdleError,
  });
}

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const ASYNC_BODY_KEYS = new Set(["tenant", "params"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jobLink(job: Pick<JobRow, "id" | "tenant_id">): string {
  return `/jobs/${job.id}?tenant=${encodeURIComponent(job.tenant_id)}`;
}

/** The public shape of a job. Never credentials: they are never stored (D23). */
function jobView(job: JobRow) {
  return {
    id: job.id,
    tenant: job.tenant_id,
    capabilityId: job.capability_id,
    state: job.state,
    attempt: job.attempt,
    maxAttempts: job.max_attempts,
    /**
     * Every worker death on the job, before or after its intent (D58): one budget. At maxCrashes the job ends
     * crash_limit: failed before any intent, needs_human after one.
     */
    crashes: job.crashes,
    /** The deaths before the intent (D57, D58): they used no attempt, so the job's own attempts are attempt - leaseCrashes. */
    leaseCrashes: job.lease_crashes,
    maxCrashes: job.max_crashes,
    outcome: job.outcome,
    error: job.error,
    result: job.result,
    memoKey: job.memo_key,
    traceId: job.trace_id,
    /** A queued job that failed an attempt is retried no earlier than this (the requeue backoff, D49). */
    notBefore: job.not_before?.toISOString() ?? null,
    /**
     * Terminal AND no reconcile due (D50, step-10 reviewer decision 3; D55). A succeeded, failed or
     * business_outcome job that is not yet settled ended after a [0, 0] verify (e.g. a resubmit) and will be
     * re-read in the bank's history; until then it can still change to needs_human (duplicate_suspected /
     * unrecorded_commit_suspected / reconcile_unreadable).
     */
    settled: jobSettled(job),
    /**
     * Which kind of settled (D59): none (never needed), pending (not settled yet), reconciled (the history
     * agreed), flagged (moved to needs_human), or abandoned: settled WITHOUT being confirmed duplicate-free --
     * no automatic check runs again, but the end-of-day `rote reconcile --since` still can.
     */
    reconcile: reconcileStatus(job),
    /** Reconcilers that died on the job (D59), counted apart from `crashes`; at maxCrashes the pass abandons it. */
    reconcileCrashes: job.reconcile_crashes,
    reconcileAbandonedAt: job.reconcile_abandoned_at?.toISOString() ?? null,
    createdAt: job.created_at.toISOString(),
    updatedAt: job.updated_at.toISOString(),
  };
}

function databaseUnavailable(res: Response): void {
  res.status(503).set("Retry-After", "2").json({ error: "job queue database unavailable; retry shortly" });
}

async function handleAsyncInvoke(queue: CatalogQueueOptions, req: Request, res: Response, telemetry?: Telemetry): Promise<void> {
  const startedAt = Date.now();
  const key = req.get("Idempotency-Key");
  if (!key || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    res.status(400).json({ error: `Idempotency-Key header is required (1..${MAX_IDEMPOTENCY_KEY_LENGTH} characters)` });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const extra = Object.keys(body).filter((k) => !ASYNC_BODY_KEYS.has(k));
  if (extra.length > 0) {
    // approveRisky / approveUnattended / entryUrl in particular: async jobs never take run-time
    // approvals or targets from the client.
    res.status(400).json({ error: `async invoke accepts only "tenant" and "params"; not allowed: ${extra.join(", ")}` });
    return;
  }
  if (typeof body.tenant !== "string" || body.tenant === "") {
    res.status(400).json({ error: `"tenant" is required` });
    return;
  }
  const params = body.params ?? {};
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    res.status(400).json({ error: `"params" must be an object` });
    return;
  }

  const capability = await findCapability(String(req.params.id), queue.artifactsDir ?? DEFAULT_ARTIFACTS_DIR);
  if (!capability) {
    res.status(404).json({ error: `No capability with id "${req.params.id}".` });
    return;
  }
  try {
    validateJobParams(capability, params as Record<string, unknown>);
  } catch (err) {
    if (err instanceof CredentialsInParamsError || err instanceof ReservedParamError || err instanceof InvalidParamsError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
  // Fail fast (reviewer decision B4); the worker's run-time check is still the authoritative one.
  // The tenant's override must be approved too (D30).
  const approval = await checkApproval(capability, {
    statusDir: queue.statusDir,
    tenantOverride: await enqueueTimeOverride(capability.id, body.tenant, queue.overridesDir ?? DEFAULT_OVERRIDES_DIR),
  });
  if (!approval.allowed) {
    res.status(422).json({ error: approval.reason });
    return;
  }

  try {
    const { job, created } = await enqueue(queue.pool, {
      capability,
      tenantId: body.tenant,
      idempotencyKey: key,
      params: params as Record<string, unknown>,
    });
    enqueueSpan(telemetry, job, created, startedAt);
    const link = jobLink(job);
    res
      .status(created ? 201 : 200)
      .set("Location", link)
      .json({
        jobId: job.id,
        state: job.state,
        tenant: job.tenant_id,
        capabilityId: job.capability_id,
        memoKey: job.memo_key,
        links: { self: link },
      });
  } catch (err) {
    if (err instanceof IdempotencyKeyConflict) {
      res.status(409).json({ error: err.message, jobId: err.existingJobId });
      return;
    }
    if (sqlState(err) === "23503") {
      res.status(404).json({ error: `No tenant "${body.tenant}".` });
      return;
    }
    if (isTransientDbError(err)) {
      databaseUnavailable(res);
      return;
    }
    throw err;
  }
}

async function handleGetJob(queue: CatalogQueueOptions, req: Request, res: Response): Promise<void> {
  const tenant = typeof req.query.tenant === "string" ? req.query.tenant : "";
  if (!tenant) {
    res.status(400).json({ error: `?tenant= is required (scoping only; this is not authentication)` });
    return;
  }
  const id = String(req.params.id);
  const notFound = () => res.status(404).json({ error: `No job "${id}" for tenant "${tenant}".` });
  if (!UUID_RE.test(id)) {
    notFound();
    return;
  }
  try {
    const { rows } = await queue.pool.query("SELECT * FROM jobs WHERE id = $1 AND tenant_id = $2", [id, tenant]);
    if (rows.length === 0) {
      // Another tenant's job looks exactly like a missing one.
      notFound();
      return;
    }
    res.json(jobView(JobRowSchema.parse(rows[0])));
  } catch (err) {
    if (isTransientDbError(err)) {
      databaseUnavailable(res);
      return;
    }
    throw err;
  }
}

export function createCatalogApp(options: CatalogAppOptions = {}): Express {
  const app = express();
  app.use(requestId());
  app.use(express.json());
  const queue = options.queue;

  app.get("/capabilities", async (req, res) => {
    const tenant = typeof req.query.tenant === "string" ? req.query.tenant : undefined;
    const entries = await listCapabilities({ tenant });
    res.json(entries);
  });

  app.post("/capabilities/:id/invoke", async (req, res) => {
    const mode = req.query.mode;
    if (mode !== undefined && mode !== "sync" && mode !== "async") {
      res.status(400).json({ error: `mode must be "sync" or "async"` });
      return;
    }
    if (mode === "async") {
      if (!queue) {
        res.status(501).json({ error: "async mode needs the job queue (catalog serve --queue)" });
        return;
      }
      try {
        await handleAsyncInvoke(queue, req, res, options.telemetry);
      } catch (err) {
        res.status(500).json({ error: `internal error: ${(err as Error).name}` });
      }
      return;
    }

    const body = (req.body ?? {}) as {
      params?: Record<string, unknown>;
      tenant?: string;
      entryUrl?: string;
      approveRisky?: boolean;
      approveUnattended?: boolean;
    };
    try {
      const result = await invokeCapability({
        id: req.params.id,
        params: body.params ?? {},
        tenant: body.tenant,
        entryUrl: body.entryUrl,
        approveRisky: body.approveRisky,
        approveUnattended: body.approveUnattended,
      });
      res.json(result);
    } catch (err) {
      const message = (err as Error).message;
      const status = message.startsWith("No capability with id") ? 404 : 400;
      res.status(status).json({ error: message });
    }
  });

  if (queue) {
    app.get("/jobs/:id", async (req, res) => {
      try {
        await handleGetJob(queue, req, res);
      } catch (err) {
        res.status(500).json({ error: `internal error: ${(err as Error).name}` });
      }
    });

    app.get("/healthz", async (_req, res) => {
      try {
        await queue.pool.query("SELECT 1");
        res.json({ ok: true });
      } catch {
        databaseUnavailable(res);
      }
    });
  }

  const metricsHandler = options.metrics?.telemetry.metricsHandler();
  if (metricsHandler) {
    // Prometheus pulls (rule 4). The handler answers from memory plus the gauges' own pool; never the API's.
    app.get("/metrics", (req, res) => metricsHandler(req, res));
  }

  // Last: every error that reaches Express (a malformed JSON body above all) is answered and logged
  // redacted here, never by Express's default handler (D62).
  app.use(redactingErrorHandler({ format: "json", log: options.logError }));
  return app;
}
