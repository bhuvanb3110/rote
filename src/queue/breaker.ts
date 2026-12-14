// The circuit breaker's SQL (Step 14: docs/plans/step-14.md sections 5 and 6; D74-D76). Every statement on `breakers`
// and `breaker_events` is here; every DECISION is in src/fleet/breaker.ts (pure). The SQL only locks, reads and
// writes what those functions return (D39), and src/fleet/breakerModelVsReal.db.test.ts runs both side by side.
//
// One breaker per (capability, tenant) (reviewer decision 2). Lock order, everywhere: a path takes at most ONE breaker
// row, and takes it LAST (after any tenant or job row it holds), and nobody holding a breaker row waits for a tenant
// or job row. So no cycle, and no deadlock:
//   dequeue          tenant row -> job row (SKIP LOCKED) -> the breaker row (only to claim a probe)
//   T4 / T5          job row -> attempt row -> the breaker row
//   the sweep        breaker rows only (SKIP LOCKED)
//   operator close   the breaker row only
//
// Clock rule (D22): every time is the database's now(); no statement takes a timestamp parameter.
import type { Pool, PoolClient, Queryable } from "./db.js";
import { withTransaction } from "./db.js";
import {
  CLOSED_ROW,
  DEFAULT_BREAKER_CONFIG,
  onOperatorClose,
  onProbeClaim,
  onProbeLost,
  onSignal,
  rollingConfidence,
  type BreakerConfig,
  type BreakerRow,
  type BreakerSignal,
  type BreakerState,
  type BreakerStep,
  type BreakerTransition,
} from "../fleet/breaker.js";

export interface BreakerKey {
  capabilityId: string;
  tenantId: string;
}

/**
 * May queued job `q` be dequeued, as far as its breaker is concerned? Mirrors `dispatchable` (src/fleet/breaker.ts).
 * No row or closed: yes. Open: only once open_until has passed (that job becomes the probe). Half-open: only the
 * probe itself. Inserted where the `not_before` test already is (the tenant claim's EXISTS and ORDER BY, and the
 * pick), for the same reason: a tenant whose only due jobs are held is never claimed in vain.
 */
export const DISPATCHABLE_SQL = (q: string): string => `NOT EXISTS (
    SELECT 1 FROM breakers b
    WHERE b.capability_id = ${q}.capability_id AND b.tenant_id = ${q}.tenant_id
      AND ((b.state = 'open' AND b.open_until > now())
        OR (b.state = 'half_open' AND b.probe_job_id <> ${q}.id)))`;

/** B1: the row exists (two first completions at once: ON CONFLICT settles it). */
export const ENSURE_BREAKER_SQL = `
INSERT INTO breakers (capability_id, tenant_id) VALUES ($1, $2) ON CONFLICT (capability_id, tenant_id) DO NOTHING`;

/** B2: lock and read. Under READ COMMITTED, after waiting for another holder, this returns the row as that holder left it. */
export const LOCK_BREAKER_SQL = `
SELECT state, consecutive_failures, recent_confidence, probe_job_id, opened_count
FROM breakers WHERE capability_id = $1 AND tenant_id = $2
FOR UPDATE`;

/**
 * B3: write the pure step's row. $6 = "this step opens it": opened_at = now(), open_until = now() + $7 seconds (the
 * database clock), opened_count + 1. Only a probe claim (CLAIM_PROBE_SQL) ever starts a probe, so here the probe is
 * either kept as it is or cleared.
 */
export const WRITE_BREAKER_SQL = `
UPDATE breakers
SET state = $3, consecutive_failures = $4, recent_confidence = $5::double precision[],
    opened_at  = CASE WHEN $6 THEN now() WHEN $3 = 'closed' THEN NULL ELSE opened_at END,
    open_until = CASE WHEN $6 THEN now() + make_interval(secs => $7) WHEN $3 = 'open' THEN open_until END,
    probe_job_id     = $8::uuid,
    probe_started_at = CASE WHEN $8::uuid IS NULL THEN NULL ELSE probe_started_at END,
    opened_count = opened_count + CASE WHEN $6 THEN 1 ELSE 0 END,
    last_reason  = COALESCE($9, last_reason),
    updated_at   = now()
WHERE capability_id = $1 AND tenant_id = $2`;

/** B4: one row per state change. */
export const INSERT_BREAKER_EVENT_SQL = `
INSERT INTO breaker_events (capability_id, tenant_id, from_state, to_state, reason, job_id, worker_id, consecutive_failures, rolling_confidence, note)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;

/**
 * The probe claim, in the dequeue's transaction, right after the pick and before the lease. Two dequeuers never race
 * here (both would need the tenant's row lock, which the claim takes FOR UPDATE SKIP LOCKED); the conditional UPDATE
 * still guards against an operator close landing between the pick and this statement. now() is the transaction's
 * start, the same instant the pick tested open_until against.
 */
export const CLAIM_PROBE_SQL = `
UPDATE breakers
SET state = 'half_open', probe_job_id = $3, probe_started_at = now(), last_reason = 'cooldown_elapsed', updated_at = now()
WHERE capability_id = $1 AND tenant_id = $2 AND state = 'open' AND open_until <= now()
RETURNING consecutive_failures, recent_confidence, opened_count`;

/**
 * The lost-probe sweep's read (reviewer decision 6): half-open breakers whose probe job is no longer live (it ended
 * without its own signal: verified after a kill, the crash cap, a completion that records no signal). SKIP LOCKED: a
 * row T4 is writing right now is left to the next sweep, and when that T4 is the probe's own, it has already moved
 * the row off half_open, which the FOR UPDATE re-check then sees.
 */
export const LOST_PROBES_SQL = `
SELECT b.capability_id, b.tenant_id, b.state, b.consecutive_failures, b.recent_confidence, b.probe_job_id, b.opened_count
FROM breakers b
WHERE b.state = 'half_open'
  AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = b.probe_job_id AND j.state IN ('queued', 'running', 'committing', 'verifying'))
ORDER BY b.capability_id, b.tenant_id
FOR UPDATE OF b SKIP LOCKED`;

export const READ_BREAKERS_SQL = `
SELECT capability_id, tenant_id, state, consecutive_failures, recent_confidence, probe_job_id, probe_started_at,
       opened_at, open_until, opened_count, last_reason, updated_at,
       GREATEST(0, EXTRACT(EPOCH FROM (open_until - now())))::double precision AS cooldown_left_seconds,
       (SELECT count(*)::int FROM jobs q WHERE q.capability_id = breakers.capability_id AND q.tenant_id = breakers.tenant_id
          AND q.state = 'queued' AND NOT ${DISPATCHABLE_SQL("q")}) AS held_jobs
FROM breakers ORDER BY capability_id, tenant_id`;

interface DbBreakerRow {
  state: BreakerState;
  consecutive_failures: number;
  recent_confidence: number[];
  probe_job_id: string | null;
  opened_count: number;
}

export function toBreakerRow(r: DbBreakerRow): BreakerRow {
  return {
    state: r.state,
    consecutiveFailures: Number(r.consecutive_failures),
    recentConfidence: (r.recent_confidence ?? []).map(Number),
    probeJobId: r.probe_job_id,
    openedCount: Number(r.opened_count),
  };
}

export interface BreakerChange extends BreakerKey {
  transition: BreakerTransition;
  jobId: string | null;
}

/** Who wrote a step, and the settings it was decided with. */
export interface BreakerWriteContext {
  jobId: string | null;
  workerId: string;
  config: BreakerConfig;
  /** The operator's reason (an `operator` event only; the schema requires it there and refuses it elsewhere). */
  note?: string;
}

function sameRow(a: BreakerRow, b: BreakerRow): boolean {
  return (
    a.state === b.state &&
    a.consecutiveFailures === b.consecutiveFailures &&
    a.probeJobId === b.probeJobId &&
    a.openedCount === b.openedCount &&
    a.recentConfidence.length === b.recentConfidence.length &&
    a.recentConfidence.every((c, i) => c === b.recentConfidence[i])
  );
}

/** B3 and B4 for a step the pure machine decided on a row this transaction holds. Nothing is written for no change. */
export async function writeBreakerStep(db: Queryable, key: BreakerKey, before: BreakerRow, step: BreakerStep, ctx: BreakerWriteContext): Promise<BreakerChange | null> {
  if (!step.transition && sameRow(before, step.row)) return null;
  const r = step.row;
  await db.query(WRITE_BREAKER_SQL, [
    key.capabilityId,
    key.tenantId,
    r.state,
    r.consecutiveFailures,
    r.recentConfidence,
    step.opens,
    ctx.config.cooldownSeconds,
    r.probeJobId,
    step.transition?.reason ?? null,
  ]);
  if (!step.transition) return null;
  await insertBreakerEvent(db, key, step.transition, r, ctx);
  return { ...key, transition: step.transition, jobId: ctx.jobId };
}

async function insertBreakerEvent(db: Queryable, key: BreakerKey, t: BreakerTransition, after: BreakerRow, ctx: BreakerWriteContext): Promise<void> {
  await db.query(INSERT_BREAKER_EVENT_SQL, [
    key.capabilityId,
    key.tenantId,
    t.from,
    t.to,
    t.reason,
    ctx.jobId,
    ctx.workerId,
    after.consecutiveFailures,
    rollingConfidence(after.recentConfidence, ctx.config),
    ctx.note ?? null,
  ]);
}

/**
 * B1-B4: record one signal of job `jobId` on its breaker, inside the caller's transaction (T4 or T5, after their fenced
 * UPDATE matched: a fenced-out completion never counts). Returns the state change, if any.
 */
export async function recordBreakerSignal(client: Queryable, key: BreakerKey, jobId: string, signal: BreakerSignal, ctx: Omit<BreakerWriteContext, "jobId">): Promise<BreakerChange | null> {
  await client.query(ENSURE_BREAKER_SQL, [key.capabilityId, key.tenantId]);
  const locked = (await client.query<DbBreakerRow>(LOCK_BREAKER_SQL, [key.capabilityId, key.tenantId])).rows[0];
  const before = locked ? toBreakerRow(locked) : { ...CLOSED_ROW, recentConfidence: [] };
  return writeBreakerStep(client, key, before, onSignal(before, jobId, signal, ctx.config), { ...ctx, jobId });
}

/**
 * The dequeue's probe claim (open, cooled -> half_open on job `jobId`), in its transaction. false: the row changed
 * since the pick (an operator close); the caller rolls back and excludes the tenant.
 */
export async function claimProbe(client: Queryable, key: BreakerKey, jobId: string, ctx: Omit<BreakerWriteContext, "jobId">): Promise<BreakerChange | null> {
  const claimed = (await client.query<Omit<DbBreakerRow, "state" | "probe_job_id">>(CLAIM_PROBE_SQL, [key.capabilityId, key.tenantId, jobId])).rows[0];
  if (!claimed) return null;
  const before = toBreakerRow({ ...claimed, state: "open", probe_job_id: null });
  const step = onProbeClaim(before, jobId);
  await insertBreakerEvent(client, key, step.transition!, step.row, { ...ctx, jobId });
  return { ...key, transition: step.transition!, jobId };
}

/**
 * The lost-probe sweep (reviewer decision 6), one transaction: every half-open breaker whose probe job ended without
 * its own signal opens again, with a fresh cooldown (probe_lost). Run by every worker's recovery sweep.
 */
export async function sweepLostProbes(pool: Pool, ctx: Omit<BreakerWriteContext, "jobId">): Promise<BreakerChange[]> {
  return withTransaction(pool, async (client: PoolClient) => {
    const lost = (await client.query<DbBreakerRow & { capability_id: string; tenant_id: string }>(LOST_PROBES_SQL)).rows;
    const changes: BreakerChange[] = [];
    for (const r of lost) {
      const key = { capabilityId: r.capability_id, tenantId: r.tenant_id };
      const before = toBreakerRow(r);
      const change = await writeBreakerStep(client, key, before, onProbeLost(before), { ...ctx, jobId: before.probeJobId });
      if (change) changes.push(change);
    }
    return changes;
  });
}

/**
 * `rote breaker close`: closed, everything reset, one `operator` event (none for a breaker already closed). A
 * (capability, tenant) with no row has nothing to close: found false. `who` is recorded as the event's worker_id and
 * `reason` as its note (required: 1..500 characters).
 */
export async function operatorCloseBreaker(
  pool: Pool,
  key: BreakerKey,
  who: string,
  reason: string,
  config: BreakerConfig = DEFAULT_BREAKER_CONFIG,
): Promise<{ found: boolean; change: BreakerChange | null }> {
  const note = reason.trim();
  if (note.length < 1 || note.length > 500) throw new RangeError("operatorCloseBreaker: a reason of 1..500 characters is required");
  return withTransaction(pool, async (client: PoolClient) => {
    const locked = (await client.query<DbBreakerRow>(LOCK_BREAKER_SQL, [key.capabilityId, key.tenantId])).rows[0];
    if (!locked) return { found: false, change: null };
    const before = toBreakerRow(locked);
    const change = await writeBreakerStep(client, key, before, onOperatorClose(before), { jobId: null, workerId: who, config, note });
    return { found: true, change };
  });
}

export interface BreakerStatus extends BreakerKey {
  row: BreakerRow;
  openedAt: Date | null;
  openUntil: Date | null;
  cooldownLeftSeconds: number;
  probeStartedAt: Date | null;
  lastReason: string | null;
  heldJobs: number;
  updatedAt: Date;
}

/** Every breaker, for `rote breaker status` and the scripts. */
export async function readBreakers(db: Queryable): Promise<BreakerStatus[]> {
  const rows = (await db.query(READ_BREAKERS_SQL)).rows as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    capabilityId: String(r.capability_id),
    tenantId: String(r.tenant_id),
    row: toBreakerRow(r as unknown as DbBreakerRow),
    openedAt: (r.opened_at as Date | null) ?? null,
    openUntil: (r.open_until as Date | null) ?? null,
    cooldownLeftSeconds: Number(r.cooldown_left_seconds ?? 0),
    probeStartedAt: (r.probe_started_at as Date | null) ?? null,
    lastReason: (r.last_reason as string | null) ?? null,
    heldJobs: Number(r.held_jobs ?? 0),
    updatedAt: r.updated_at as Date,
  }));
}
