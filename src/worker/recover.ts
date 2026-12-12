// T6: recovery of expired leases, inside the dequeue loop (docs/plans/step-08.md section 4, seam 4).
// Every worker, on every loop iteration, before dequeue, recovers at most `max` (10) expired jobs, one
// transaction per job, so a backlog cannot starve dequeuing:
//
//   BEGIN
//   T6.0  claim the expired lease with the earliest expiry; rows another recoverer holds are SKIPPED,
//         not waited on (FOR UPDATE SKIP LOCKED): two recoverers never take the same job
//         (a `verifying` job: also read its verify cycle from job_verifications, VERIFY_CYCLE_SQL)
//   decide with the pure recoveryAction(row) (src/fleet/stateMachine.ts): T6.1 requeue (a crash, not an
//         attempt), T6.2 fail at the crash cap before the intent (crash_limit), T6.4 claim a `committing` job
//         to verify, T6.5 re-claim a dead verifier's job, T6.6 escalate at the crash cap after the intent
//         (needs_human / crash_limit), T6.7 resume a deferred / handed-off verify. The SQL only executes it.
//   UPDATE jobs: the decided state, fencing_token + 1 (EVERY recovery bumps it, reviewer decision 3,
//         so "the token changed" always means "the old holder is fenced"); crashes + 1 for every death
//         (all but T6.7: one budget, D58), lease_crashes + 1 for T6.1/T6.2 (D57). T6.1/T6.2/T6.6 clear the
//         lease; T6.4/T6.5/T6.7 make THIS worker the owner with a fresh lease. Fenced on the claimed
//         token and state and re-checked expired (database clock, D22).
//   UPDATE job_attempts: the dead holder's open attempt row -> crashed
//   UPDATE job_verifications: the dead verifier's open phase row -> crashed
//   INSERT job_verifications (T6.4/T6.5/T6.7): this worker's new phase
//   COMMIT
//
// A claim to verify ends the sweep: that job is this iteration's work (the worker verifies it at once,
// under a heartbeat). A kill in the middle (crash point recover-in-transaction) rolls the transaction
// back and Postgres releases the row lock when the connection drops: the job is still expired and the
// next recoverer takes it.
//
// The tenant cap: a `running`/`committing`/`verifying` job whose lease expired still counts as active
// until it is recovered; recovery runs before every dequeue, so a slot is held at most one poll past
// expiry. A verify claim keeps the job active (never more than the cap).
import { isTransientDbError, sweepLostProbes, withTransaction, type BreakerChange, type JobRow, type Pool } from "../queue/index.js";
import type { BreakerConfig } from "../fleet/breaker.js";
import {
  EMPTY_VERIFY_CYCLE,
  recoveryAction,
  type PriorStatus,
  type RecoverableState,
  type RecoveryAction,
  type VerifyCycle,
} from "../fleet/stateMachine.js";
import { DEFAULT_RECONCILE_DUE_SECONDS, RECONCILABLE_STATES_SQL, RECONCILE_TRIGGERED_SQL } from "./complete.js";
import type { WorkerLogger } from "./loop.js";
import type { WorkerMetrics } from "./metrics.js";
import { claimReconcile, type ReconcileClaim } from "./reconcile.js";
import { INSERT_PHASE_SQL, readVerifyCycle } from "./verifySql.js";
import { NO_FAULT, type FaultInjector } from "./fault.js";
import { NO_TELEMETRY, jobTraceOf, type JobTrace, type Telemetry } from "../telemetry/index.js";
import { recordReconcileClaim, recordReconcileClaimSpans, recordRecovery, recordRecoverySpans } from "./telemetryEvents.js";

export const DEFAULT_RECOVER_PER_ITERATION = 10;

/** T6.0: one expired lease, oldest first (served by the partial index jobs_lease_expiry). */
export const CLAIM_EXPIRED_SQL = `
SELECT id, state, attempt, max_attempts, crashes, max_crashes, lease_crashes, fencing_token, lease_owner, commit_intent_at, tenant_id, params, memo_key, created_at,
       trace_id, root_span_id, lease_expires_at
FROM jobs
WHERE state IN ('running', 'committing', 'verifying') AND lease_expires_at < now()
ORDER BY lease_expires_at, id
LIMIT 1
FOR UPDATE SKIP LOCKED`;

/**
 * T6.1/T6.2/T6.6: the decided state ($4) and outcome ($5; NULL keeps it, for a requeue), token + 1,
 * lease cleared, crashes + $8 (1: every one of these is a worker death, D58), lease_crashes + $9 (1 for
 * T6.1/T6.2: the lease died before its intent, so it is not one of the job's attempts, D57; 0 for T6.6). The
 * jobs_queued_has_attempts_left and jobs_queued_under_crash_cap CHECKs still refuse a requeue with no own
 * attempt left or at the crash cap (D21, 0006, 0007).
 * A crash requeue (T6.1) does not back off (not_before NULL, D49): the bank did nothing wrong, and the
 * lease expiry already cost a full lease. T6.2 (failed) on a job a verify read [0, 0] on earlier (it was
 * resubmitted) marks it for the reconcile pass, $7 seconds out (D55): the earlier attempt's zombie can
 * still click.
 */
export const RECOVER_JOB_SQL = `
UPDATE jobs
SET state = $4, outcome = COALESCE($5, outcome), error = $6, not_before = NULL, crashes = crashes + $8, lease_crashes = lease_crashes + $9,
    reconcile_after = CASE WHEN $4 IN (${RECONCILABLE_STATES_SQL}) AND ${RECONCILE_TRIGGERED_SQL}
                      THEN now() + make_interval(secs => $7) ELSE reconcile_after END,
    fencing_token = fencing_token + 1, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
WHERE id = $1 AND fencing_token = $2 AND state = $3 AND lease_expires_at < now()
RETURNING fencing_token`;

/**
 * T6.4/T6.5/T6.7: claim to verify. This worker becomes the owner with a fresh lease (its verify phase
 * runs under a heartbeat on the new token); outcome commit_uncertain while it verifies. crashes + $7: 1 for
 * T6.4 / T6.5 (the holder died: one budget, D58), 0 for T6.7 (a deferred or handed-off verify ended on purpose).
 */
export const CLAIM_TO_VERIFY_SQL = `
UPDATE jobs
SET state = 'verifying', outcome = 'commit_uncertain', error = $6, crashes = crashes + $7,
    fencing_token = fencing_token + 1, lease_owner = $4, lease_expires_at = now() + make_interval(secs => $5), updated_at = now()
WHERE id = $1 AND fencing_token = $2 AND state = $3 AND lease_expires_at < now()
RETURNING fencing_token`;

/** The dead holder's attempt row. RETURNING (13b, D68): what its synthesized span (job.attempt.recovered) says. */
export const CLOSE_DEAD_ATTEMPT_SQL = `
UPDATE job_attempts
SET ended_at = now(), outcome = 'crashed', error = $3
WHERE job_id = $1 AND fencing_token = $2 AND ended_at IS NULL
RETURNING attempt, worker_id, started_at, commit_intent_at`;

/**
 * The dead verifier's phase row (only an open one: a deferred or handed-off phase is already closed). RETURNING (13b,
 * D68): what its synthesized commit.verify says.
 */
export const CLOSE_DEAD_PHASE_SQL = `
UPDATE job_verifications
SET ended_at = now(), decision = 'crashed', error = $3
WHERE job_id = $1 AND fencing_token = $2 AND ended_at IS NULL
RETURNING worker_id, started_at, reason`;

/** The job a recovery claimed to verify: what the verify phase needs. */
export interface VerifyClaim {
  /** lease_crashes: what verify's own-attempt count needs (D57); crashes: the budget, for the logs (D58). */
  job: Pick<JobRow, "id" | "tenant_id" | "params" | "memo_key" | "attempt" | "max_attempts" | "crashes" | "lease_crashes"> & {
    /** For telemetry's job_duration_seconds at the verify's terminal write (Step 13a); absent in older callers. */
    created_at?: Date;
  };
  /** This phase's token (the new one). */
  fencingToken: number;
  /** How the phase began. */
  label: "T5" | "T6.4" | "T6.5" | "T6.7";
  priorStatus: PriorStatus;
  /** Where the phase's spans hang (13b, D68): the job's trace and root. Absent: no spans for this phase. */
  trace?: JobTrace;
}

export interface RecoveredJob {
  jobId: string;
  from: RecoverableState;
  action: RecoveryAction;
  attempt: number;
  maxAttempts: number;
  /** jobs.crashes after this recovery (+ 1 for every death: all but T6.7, D58). */
  crashes: number;
  /** jobs.lease_crashes after this recovery (+ 1 for T6.1/T6.2, D57). */
  leaseCrashes: number;
  /** The holder whose lease expired. */
  deadOwner: string | null;
  /** The token before and after (always previous + 1). */
  previousToken: number;
  fencingToken: number;
  /** A verifying job's cycle as recovery read it (dead phases, deferrals...). */
  verifyCycle?: VerifyCycle;
  /** jobs.created_at: telemetry's job_duration_seconds when this recovery is a terminal write (T6.2, T6.6). */
  createdAt?: Date;
  /** T6.4/T6.5/T6.7: this worker now holds the job to verify it. */
  claim?: VerifyClaim;
  /** 13b (D68): the job's trace; the lease expiry T6.0 read; the rows this recovery closed `crashed`, for their spans. */
  trace?: JobTrace;
  leaseExpiresAt?: Date | null;
  deadAttempt?: { attempt: number; workerId: string; startedAt: Date; commitIntent: boolean };
  deadPhase?: { workerId: string; startedAt: Date; reason: string };
}

export interface RecoverOptions {
  workerId: string;
  /** The lease a verify claim takes (the worker's lease). */
  leaseSeconds: number;
  /** Test-only crash point recover-in-transaction: after the claim's updates, before COMMIT (D34). */
  fault?: FaultInjector;
  /** T6.2 on a job a verify read [0, 0] on: seconds until the reconcile pass re-reads it (D55). Default 60. */
  reconcileDueSeconds?: number;
}

/** T6 for at most one job. null = no expired lease that another recoverer is not already holding. */
export async function recoverOne(pool: Pool, options: RecoverOptions): Promise<RecoveredJob | null> {
  return withTransaction(pool, async (client) => {
    const claimed = await client.query<{
      id: string;
      state: RecoverableState;
      attempt: number;
      max_attempts: number;
      crashes: number;
      max_crashes: number;
      lease_crashes: number;
      fencing_token: number;
      lease_owner: string | null;
      tenant_id: string;
      params: Record<string, unknown>;
      memo_key: string;
      created_at: Date;
      trace_id: string;
      root_span_id: string | null;
      lease_expires_at: Date | null;
    }>(CLAIM_EXPIRED_SQL);
    const row = claimed.rows[0];
    if (!row) return null;
    // The row is locked; its job_verifications rows are only written by holders of its token, which
    // can no longer commit anything but their own phase's lease_lost note (dead either way).
    const cycle = row.state === "verifying" ? await readVerifyCycle(client, row.id) : EMPTY_VERIFY_CYCLE;
    const action = recoveryAction({
      state: row.state,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      crashes: row.crashes,
      maxCrashes: row.max_crashes,
      leaseCrashes: row.lease_crashes,
      verify: row.state === "verifying" ? cycle : undefined,
    });
    const crashes = row.crashes + (action.crash ? 1 : 0);
    const leaseCrashes = row.lease_crashes + (action.leaseCrash ? 1 : 0);
    const note = `${action.error} (${action.label}: the lease of ${row.lease_owner ?? "?"} expired; recovered by ${options.workerId})`;
    const updated =
      action.kind === "verify"
        ? await client.query<{ fencing_token: number }>(CLAIM_TO_VERIFY_SQL, [
            row.id,
            row.fencing_token,
            row.state,
            options.workerId,
            options.leaseSeconds,
            note,
            action.crash ? 1 : 0,
          ])
        : await client.query<{ fencing_token: number }>(RECOVER_JOB_SQL, [
            row.id,
            row.fencing_token,
            row.state,
            action.to,
            action.outcome,
            note,
            options.reconcileDueSeconds ?? DEFAULT_RECONCILE_DUE_SECONDS,
            action.crash ? 1 : 0,
            action.leaseCrash ? 1 : 0,
          ]);
    if (updated.rowCount !== 1) {
      // Impossible while we hold the row lock; if it ever happens, roll back and say so loudly.
      throw new Error(`recovery: job ${row.id} changed under its row lock (token ${row.fencing_token}, state ${row.state})`);
    }
    const token = updated.rows[0]!.fencing_token;
    const dead = `lease expired in ${row.state}; recovered by ${options.workerId} (${action.label} ${action.kind})`;
    const deadAttempt = (
      await client.query<{ attempt: number; worker_id: string; started_at: Date; commit_intent_at: Date | null }>(CLOSE_DEAD_ATTEMPT_SQL, [row.id, row.fencing_token, dead])
    ).rows[0];
    const deadPhase = (await client.query<{ worker_id: string; started_at: Date; reason: string }>(CLOSE_DEAD_PHASE_SQL, [row.id, row.fencing_token, dead])).rows[0];
    const trace = jobTraceOf(row);
    let claim: VerifyClaim | undefined;
    if (action.kind === "verify") {
      const priorStatus = action.reason === "lease_expired_in_committing" ? null : cycle.priorStatus;
      await client.query(INSERT_PHASE_SQL, [row.id, token, options.workerId, action.reason, priorStatus]);
      claim = {
        job: { id: row.id, tenant_id: row.tenant_id, params: row.params, memo_key: row.memo_key, attempt: row.attempt, max_attempts: row.max_attempts, crashes, lease_crashes: leaseCrashes, created_at: row.created_at },
        fencingToken: token,
        label: action.label,
        priorStatus,
        trace,
      };
    }
    // Crash point: everything written, nothing committed. The kill drops the connection: rollback.
    (options.fault ?? NO_FAULT).at("recover-in-transaction");
    return {
      jobId: row.id,
      from: row.state,
      action,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      crashes,
      leaseCrashes,
      deadOwner: row.lease_owner,
      previousToken: row.fencing_token,
      fencingToken: token,
      verifyCycle: row.state === "verifying" ? cycle : undefined,
      claim,
      createdAt: row.created_at,
      trace,
      leaseExpiresAt: row.lease_expires_at,
      ...(deadAttempt
        ? { deadAttempt: { attempt: deadAttempt.attempt, workerId: deadAttempt.worker_id, startedAt: deadAttempt.started_at, commitIntent: deadAttempt.commit_intent_at !== null } }
        : {}),
      ...(deadPhase ? { deadPhase: { workerId: deadPhase.worker_id, startedAt: deadPhase.started_at, reason: deadPhase.reason } } : {}),
    };
  });
}

/**
 * T6 repeated until nothing is expired, `max` jobs were recovered, or one was claimed to verify (that
 * job is this iteration's work: the caller verifies it now).
 */
export async function recoverExpired(
  pool: Pool,
  options: RecoverOptions & { max?: number; onRecovered?: (r: RecoveredJob) => void },
): Promise<{ recovered: RecoveredJob[]; claim: VerifyClaim | null }> {
  const max = options.max ?? DEFAULT_RECOVER_PER_ITERATION;
  const recovered: RecoveredJob[] = [];
  while (recovered.length < max) {
    const r = await recoverOne(pool, options);
    if (!r) break;
    recovered.push(r);
    options.onRecovered?.(r);
    if (r.claim) return { recovered, claim: r.claim };
  }
  return { recovered, claim: null };
}

/**
 * The worker's beforeDequeue (seam 4): recover, log each recovery, and on a TRANSIENT database error
 * log and carry on to the dequeue (which has its own backoff). Any other error is a bug and propagates:
 * the worker exits loudly rather than loop on it. Resolves with the job claimed to verify, if any; with
 * `reconcile`, when nothing was claimed to verify, with at most ONE due reconcile (R1, Step 10, D50).
 */
export function createRecoverySweep(options: {
  pool: Pool;
  workerId: string;
  leaseSeconds: number;
  max?: number;
  log?: WorkerLogger;
  fault?: FaultInjector;
  onRecovered?: (r: RecoveredJob) => void;
  /** Also claim one due reconcile (R1) when recovery claimed nothing to verify. The entrypoint sets it. */
  reconcile?: boolean;
  /** T6.2's reconcile mark (D55): lease + settle + margin. Default 60. */
  reconcileDueSeconds?: number;
  /** reconcile_abandoned_total (R3, D59). */
  metrics?: WorkerMetrics;
  /** Day 3 (Step 13a): crashes, retries and terminal recoveries counted (telemetryEvents.ts). Default: none. */
  telemetry?: Telemetry;
  /** Step 14: the breaker settings; set, every sweep also reopens breakers whose probe was lost. Default: none. */
  breaker?: BreakerConfig | null;
  onBreakerChange?: (change: BreakerChange) => void;
}): () => Promise<VerifyClaim | ReconcileClaim | null> {
  const telemetry = options.telemetry ?? NO_TELEMETRY;
  return async () => {
    try {
      const { claim } = await recoverExpired(options.pool, {
        workerId: options.workerId,
        leaseSeconds: options.leaseSeconds,
        fault: options.fault,
        max: options.max,
        reconcileDueSeconds: options.reconcileDueSeconds,
        onRecovered: (r) => {
          options.log?.warn(
            {
              workerId: options.workerId,
              jobId: r.jobId,
              from: r.from,
              action: r.action.kind,
              label: r.action.label,
              to: r.action.to,
              attempt: r.attempt,
              crashes: r.crashes,
              deadOwner: r.deadOwner,
              fencingToken: r.fencingToken,
              ...(r.verifyCycle ? { deadVerifyPhases: r.verifyCycle.deadPhases, deferrals: r.verifyCycle.deferrals } : {}),
            },
            r.claim ? "worker: recovered an expired lease and claimed the job to verify it" : "worker: recovered an expired lease",
          );
          recordRecovery(telemetry, r);
          // After its transaction committed: job.recover, and the dead holder's span under its own id (D68).
          recordRecoverySpans(telemetry, r, options.workerId);
          options.onRecovered?.(r);
        },
      });
      // Step 14 (reviewer decision 6): a half-open breaker whose probe job ended by any path other than its own
      // completion (verified after a kill, the crash cap) opens again: probe_lost. After recovery, which is what
      // usually ends such a probe; one statement, rows a T4 holds are skipped until the next sweep.
      if (options.breaker) {
        for (const change of await sweepLostProbes(options.pool, { workerId: options.workerId, config: options.breaker })) {
          options.log?.warn(
            { workerId: options.workerId, capability: change.capabilityId, tenant: change.tenantId, jobId: change.jobId, from: change.transition.from, to: change.transition.to, reason: change.transition.reason },
            `worker: breaker for ${change.capabilityId} at ${change.tenantId} OPEN again: its probe ended without its own completion (probe_lost)`,
          );
          options.onBreakerChange?.(change);
        }
      }
      if (claim || !options.reconcile) return claim;
      // A due job at the reconcile cap is abandoned on the way, logged and counted (R3, D59).
      const due = await claimReconcile(options.pool, {
        workerId: options.workerId,
        leaseSeconds: options.leaseSeconds,
        log: options.log,
        metrics: options.metrics,
        onAbandoned: (a) => {
          recordReconcileClaim(telemetry, a);
          recordReconcileClaimSpans(telemetry, a);
        },
      });
      if (due) {
        recordReconcileClaim(telemetry, due);
        recordReconcileClaimSpans(telemetry, due);
      }
      if (due) options.log?.info({ workerId: options.workerId, jobId: due.job.id, fencingToken: due.fencingToken }, "worker: a terminal job a verify once read [0, 0] on is due; reconciling it (R1)");
      return due;
    } catch (err) {
      if (!isTransientDbError(err)) throw err;
      options.log?.warn({ workerId: options.workerId, err: (err as Error).message }, "worker: Postgres unavailable during recovery; continuing to dequeue");
      return null;
    }
  };
}
