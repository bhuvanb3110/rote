// Where the worker's Day-3 metrics are counted (docs/history/plans/step-13a.md section 3; step-13.md section 5), in one
// place so each call site is one line. Every function here only CALLS telemetry (never awaited, never throws:
// the Telemetry contract) and returns nothing: no decision reads anything from it (rule 8).
//
//   recordTerminal        rote_jobs_completed_total{outcome} + rote_job_duration_seconds (created_at -> now)
//   recordRequeue         rote_job_retries_total (T4's requeue after a failed attempt, T6.1)
//   recordRecovery        a T6.x the sweep won: worker_crashes_total{kind} for a death, T6.1 a retry, T6.2 / T6.6
//                         terminal, T6.6 an escalated recovery
//   recordVerifyDecision  a recorded verify decision: recoveries_total{result, kind} (the brief's three results;
//                         kind own_verify for T5, recovered for T6.x: 13c) and, when the decision ends the job,
//                         recordTerminal
//   recordReconcileClaim  a reconcile claim that closed a dead reconciler: worker_crashes_total{kind="reconciler"}
//
// Step 13b (docs/history/plans/step-13b.md, D68, D69): the job's spans, one trace per job across attempts and workers.
//   AttemptSpans    job.dequeue, browser.acquire, commit.intent, job.complete (T4) under job.attempt, then job.attempt
//                   itself: its deterministic id when THIS worker's T4 / T5 closed the attempt row, a fresh id otherwise
//                   (Step 14: job.dequeue carries a probe claim, job.attempt the breaker transition its write caused)
//   PhaseSpans      commit.verify / job.reconcile and their lookups, job.complete (T7): the same rule for the phase row
//   recordRecoverySpans   job.recover, and for a death it closed: job.attempt.recovered or a synthesized commit.verify
//   recordReconcileClaimSpans  a dead reconciler's job.reconcile, synthesized by the claim that closed it
// Every span is emitted AFTER the write it describes committed, with explicit start / end times, by plain calls that
// are never awaited; with traces off nothing here runs at all. Attributes pass names.ts's allowlist on top.
// A synthesized holder's `replica` is the DEAD worker's (parsed from its worker id), and the recovering process's own
// is `emitted_by_replica` (D83's amendment, Step 17b); job.recover is the recoverer's own span and keeps its replica.
import type { LookupReading, VerifyDecision } from "../fleet/stateMachine.js";
import { describeTransition, type BreakerTransition } from "../fleet/breaker.js";
import type { JobRow } from "../queue/index.js";
import { attemptSpanId, idempotencyKeyDigest, jobTraceOf, phaseSpanId, recoveryKind, type JobTrace, type SpanAttributes, type SpanName, type Telemetry } from "../telemetry/index.js";
import type { RecoveredJob } from "./recover.js";

const CRASH_KIND: Record<string, string> = { running: "before_intent", committing: "committing", verifying: "verifier" };

export function recordTerminal(telemetry: Telemetry, outcome: string | null | undefined, state: string, createdAt?: Date): void {
  telemetry.count("rote_jobs_completed_total", { outcome: outcome ?? state });
  if (createdAt instanceof Date) telemetry.observe("rote_job_duration_seconds", Math.max(0, (Date.now() - createdAt.getTime()) / 1000));
}

export function recordRequeue(telemetry: Telemetry): void {
  telemetry.count("rote_job_retries_total");
}

export function recordRecovery(telemetry: Telemetry, r: RecoveredJob): void {
  if (r.action.crash) telemetry.count("rote_worker_crashes_total", { kind: CRASH_KIND[r.from] ?? "other" });
  if (r.action.kind === "requeue") recordRequeue(telemetry);
  if (r.action.kind === "fail" || r.action.kind === "escalate") recordTerminal(telemetry, r.action.outcome, r.action.to, r.createdAt);
  // T6.6: a recovery escalated the job (reviewer decision 1 on 13b: kind="recovered").
  if (r.action.kind === "escalate") telemetry.count("rote_recoveries_total", { result: "escalated", kind: "recovered" });
}

const RECOVERY_RESULT: Partial<Record<VerifyDecision["decision"], string>> = {
  already_done: "already_done",
  resubmitted: "resubmitted",
  escalated: "escalated",
};

const TERMINAL_TO = new Set(["succeeded", "failed", "business_outcome", "needs_human"]);

/**
 * `phaseLabel`: the verify phase's label (VerifyClaim.label). T5 is the worker's own verify of its own run
 * (kind="own_verify"); T6.4 / T6.5 / T6.7 are phases the recovery sweep claimed (kind="recovered"; T6.7 resumes a
 * deferred or handed-off verify through the sweep, so it is "who verified", not "was there a crash").
 */
export function recordVerifyDecision(telemetry: Telemetry, decision: VerifyDecision, createdAt?: Date, phaseLabel?: string): void {
  const result = RECOVERY_RESULT[decision.decision];
  if (result) telemetry.count("rote_recoveries_total", { result, kind: recoveryKind(phaseLabel) });
  if (TERMINAL_TO.has(decision.to)) recordTerminal(telemetry, decision.outcome, decision.to, createdAt);
}

export function recordReconcileClaim(telemetry: Telemetry, claim: { deadReconciler?: boolean }): void {
  if (claim.deadReconciler) telemetry.count("rote_worker_crashes_total", { kind: "reconciler" });
}

// ------------------------------------------------------------------------------------------------- spans (13b)

/** Rule 2 for the code around the telemetry calls too: nothing here may throw into the job path. */
function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // Telemetry never changes behaviour.
  }
}

interface Emit {
  trace: JobTrace;
  /** Default: the job's root. */
  parentSpanId?: string;
  /** A deterministic id (a holder span): only for the one write that closed the row. */
  spanId?: string;
  start: number;
  end?: number;
  attributes: SpanAttributes;
  events?: string[];
  /** A holder synthesized for this DEAD worker (its worker id): the span's `replica` is that worker's (D83 amendment). */
  synthesizedFor?: string;
}

/**
 * The replica (container hostname) a worker id was minted on: `<hostname>-<pid>-<4 hex>` (src/worker/main.ts). Null
 * for an id of another shape (a ROTE_WORKER_ID override, a test's "w-1"): unknown, never guessed.
 */
export function replicaOfWorkerId(workerId: string): string | null {
  const m = /^(.+)-\d+-[0-9a-f]{4}$/.exec(workerId);
  return m ? m[1]! : null;
}

/** One finished span, start and end given. */
function emit(telemetry: Telemetry, name: SpanName, e: Emit): void {
  const span = telemetry.startSpan(name, {
    traceId: e.trace.traceId,
    rootSpanId: e.trace.rootSpanId,
    parentSpanId: e.parentSpanId,
    spanId: e.spanId,
    startTime: e.start,
    attributes: e.attributes,
    ...(e.synthesizedFor === undefined ? {} : { synthesizedFor: { replica: replicaOfWorkerId(e.synthesizedFor) } }),
  });
  for (const event of e.events ?? []) span.addEvent(event);
  span.end(Math.max(e.start, e.end ?? Date.now()));
}

const time = (d: Date | null | undefined): number | undefined => (d instanceof Date && Number.isFinite(d.getTime()) ? d.getTime() : undefined);

/** The attempt's trace context, handed to runJob (RunJobOptions.trace): where its steps hang, and the run's confidence. */
export interface AttemptTrace extends JobTrace {
  attemptSpanId: string;
  /** Replay's run_end confidence (D65 amendment), for job.complete. */
  confidence?: number;
}

/** How an attempt ended without this worker closing its row: its span gets a fresh id and says why. */
export type AttemptNotClosed = "lease_lost" | "illegal_transition" | "not_recorded";

/** One attempt's spans (Worker.process). Inert when traces are off. */
export class AttemptSpans {
  readonly trace: AttemptTrace | undefined;

  constructor(
    private readonly telemetry: Telemetry,
    private readonly job: JobRow,
    private readonly workerId: string,
    private readonly startedAt: number,
  ) {
    let trace: AttemptTrace | undefined;
    safe(() => {
      if (telemetry.enabled.traces) trace = { ...jobTraceOf(job), attemptSpanId: attemptSpanId(job.trace_id, job.fencing_token) };
    });
    this.trace = trace;
  }

  private child(name: SpanName, start: number, attributes: SpanAttributes, events?: string[]): void {
    const trace = this.trace;
    if (!trace) return;
    safe(() => emit(this.telemetry, name, { trace, parentSpanId: trace.attemptSpanId, start, attributes, events }));
  }

  /**
   * job.dequeue: from the dequeue call to now; queue_wait_ms from when the job was ready (not_before or its requeue).
   * Step 14: `probe`, when this lease claimed the job as its breaker's probe (breaker_probe + a breaker.probe event).
   */
  dequeued(readyAt: Date | undefined, probe?: BreakerTransition | null): void {
    const ready = time(readyAt);
    this.child(
      "job.dequeue",
      this.startedAt,
      {
        job_id: this.job.id,
        tenant: this.job.tenant_id,
        capability_id: this.job.capability_id,
        attempt: this.job.attempt,
        ...(ready === undefined ? {} : { queue_wait_ms: Math.max(0, Date.now() - ready) }),
        ...(probe ? { breaker_probe: describeTransition(probe) } : {}),
      },
      probe ? ["breaker.probe"] : undefined,
    );
  }

  /** browser.acquire: the worker's one browser (D13), relaunched if it had died. */
  browserAcquired(start: number): void {
    this.child("browser.acquire", start, { pool_size: 1, wait_ms: Math.max(0, Date.now() - start) });
  }

  /** commit.intent (T3): the client's key as its sha256 prefix, never the key; memo_key raw (reviewer decision 3). */
  intent(start: number, result: "written" | "fenced" | "unknown"): void {
    if (!this.trace) return;
    let key: string | undefined;
    safe(() => {
      key = idempotencyKeyDigest(this.job.idempotency_key);
    });
    this.child("commit.intent", start, { ...(key ? { idempotency_key: key } : {}), memo_key: this.job.memo_key, fencing_token: this.job.fencing_token, result });
  }

  /** job.complete for T4's terminal write. */
  completed(outcome: string | null | undefined, state: string): void {
    const confidence = this.trace?.confidence;
    this.child("job.complete", Date.now(), { outcome: outcome ?? state, state, ...(confidence === undefined ? {} : { confidence }) });
  }

  /**
   * job.attempt with its deterministic id: THIS worker's T4 / T5 closed the attempt row. Step 14: `breaker`, when that
   * same transaction moved the job's breaker (breaker_transition + breaker.opened / breaker.closed).
   */
  closed(outcome: string, breaker?: BreakerTransition | null): void {
    const trace = this.trace;
    if (!trace) return;
    const events = breaker?.to === "open" ? ["breaker.opened"] : breaker?.to === "closed" ? ["breaker.closed"] : undefined;
    safe(() =>
      emit(this.telemetry, "job.attempt", {
        trace,
        spanId: trace.attemptSpanId,
        start: this.startedAt,
        attributes: {
          attempt: this.job.attempt,
          worker_id: this.workerId,
          fencing_token: this.job.fencing_token,
          outcome,
          ...(breaker ? { breaker_transition: describeTransition(breaker) } : {}),
        },
        events,
      }),
    );
  }

  /** job.attempt under a fresh id: the row was not closed by this worker (recovery closes it, D68). */
  notClosed(why: AttemptNotClosed): void {
    const trace = this.trace;
    if (!trace) return;
    const events = why === "lease_lost" ? ["lease.lost"] : why === "illegal_transition" ? ["illegal_transition"] : [];
    safe(() =>
      emit(this.telemetry, "job.attempt", {
        trace,
        start: this.startedAt,
        attributes: { attempt: this.job.attempt, worker_id: this.workerId, fencing_token: this.job.fencing_token, outcome: why },
        events,
      }),
    );
  }
}

/** A lookup reading's span attributes: its classification and (a count) the number of matches. */
function readingAttributes(index: number, reading: LookupReading): SpanAttributes {
  return { lookup_index: index, classification: reading.kind, ...(reading.kind === "count" ? { count: reading.n } : {}) };
}

/** commit.verify's `result`: what the history said, from the decision (step-13.md section 4). */
export function verifyResult(decision: VerifyDecision["decision"]): string {
  if (decision === "already_done") return "already_done";
  if (decision === "deferred") return "unavailable";
  if (decision === "escalated") return "ambiguous";
  return "not_found"; // resubmitted, exhausted, not_committed_final: [0, 0]
}

/** One verify phase's or one reconcile's spans (verify.ts, reconcile.ts). Inert when traces are off or the trace is unknown. */
export class PhaseSpans {
  private readonly trace: JobTrace | undefined;
  readonly spanId: string | undefined;

  constructor(
    private readonly telemetry: Telemetry,
    private readonly name: "commit.verify" | "job.reconcile",
    trace: JobTrace | undefined,
    private readonly fencingToken: number,
    private readonly workerId: string,
    private readonly startedAt: number,
  ) {
    let id: string | undefined;
    safe(() => {
      if (telemetry.enabled.traces && trace) id = phaseSpanId(trace.traceId, fencingToken);
    });
    this.trace = id ? trace : undefined;
    this.spanId = id;
  }

  /** verify.lookup / reconcile.lookup: one history read (lookup_index counts the retries too). */
  lookup(index: number, start: number, reading: LookupReading): void {
    const trace = this.trace;
    if (!trace) return;
    safe(() =>
      emit(this.telemetry, this.name === "commit.verify" ? "verify.lookup" : "reconcile.lookup", { trace, parentSpanId: this.spanId, start, attributes: readingAttributes(index, reading) }),
    );
  }

  /** job.complete for T7's terminal write. */
  completed(outcome: string | null | undefined, state: string): void {
    const trace = this.trace;
    if (!trace) return;
    safe(() => emit(this.telemetry, "job.complete", { trace, parentSpanId: this.spanId, start: Date.now(), attributes: { outcome: outcome ?? state, state } }));
  }

  /** The phase span with its deterministic id: THIS worker's T7 / T8 / R2 closed the phase row. */
  closed(attributes: SpanAttributes): void {
    const trace = this.trace;
    if (!trace) return;
    safe(() =>
      emit(this.telemetry, this.name, {
        trace,
        spanId: this.spanId,
        start: this.startedAt,
        attributes: { ...attributes, worker_id: this.workerId, fencing_token: this.fencingToken },
      }),
    );
  }

  /** The phase span under a fresh id: this worker did not close the row (lease lost, a bug, stopped). */
  notClosed(attributes: SpanAttributes, event?: "lease.lost" | "illegal_transition"): void {
    const trace = this.trace;
    if (!trace) return;
    safe(() =>
      emit(this.telemetry, this.name, {
        trace,
        start: this.startedAt,
        attributes: { ...attributes, worker_id: this.workerId, fencing_token: this.fencingToken },
        events: event ? [event] : [],
      }),
    );
  }
}

const PHASE_LABEL: Record<string, string> = { commit_uncertain: "T5", lease_expired_in_committing: "T6.4", lease_expired_in_verifying: "T6.5", resumed: "T6.7" };

/**
 * A T6.x the sweep won (called after its transaction committed): job.recover, and for each row it closed `crashed`
 * the dead holder's span under the holder's deterministic id, synthesized (D68): job.attempt.recovered for an attempt
 * (start = the attempt row's started_at, end = the lease expiry T6.0 read; database clock), a commit.verify for a verify
 * phase. So the dead worker's exported children (steps, intent, lookups) have their parent.
 */
export function recordRecoverySpans(telemetry: Telemetry, r: RecoveredJob, workerId: string): void {
  if (!telemetry.enabled.traces || !r.trace) return;
  const trace = r.trace;
  const now = Date.now();
  safe(() =>
    emit(telemetry, "job.recover", {
      trace,
      start: now,
      attributes: { transition: r.action.label, crashes: r.crashes, lease_crashes: r.leaseCrashes, result: r.action.kind, worker_id: workerId },
    }),
  );
  const end = time(r.leaseExpiresAt) ?? now;
  if (r.deadAttempt) {
    const a = r.deadAttempt;
    safe(() =>
      emit(telemetry, "job.attempt.recovered", {
        trace,
        spanId: attemptSpanId(trace.traceId, r.previousToken),
        start: Math.min(time(a.startedAt) ?? end, end),
        end,
        attributes: { attempt: a.attempt, worker_id: a.workerId, fencing_token: r.previousToken, commit_intent: a.commitIntent, transition: r.action.label, synthesized: true },
        synthesizedFor: a.workerId,
      }),
    );
  }
  if (r.deadPhase) {
    const p = r.deadPhase;
    safe(() =>
      emit(telemetry, "commit.verify", {
        trace,
        spanId: phaseSpanId(trace.traceId, r.previousToken),
        start: Math.min(time(p.startedAt) ?? end, end),
        end,
        attributes: { phase: PHASE_LABEL[p.reason] ?? "other", result: "crashed", worker_id: p.workerId, fencing_token: r.previousToken, synthesized: true },
        synthesizedFor: p.workerId,
      }),
    );
  }
}

/** A dead reconciler a reconcile claim (R1) or the pass's abandon (R3) closed `crashed`: its job.reconcile, synthesized. */
export function recordReconcileClaimSpans(
  telemetry: Telemetry,
  claim: { trace?: JobTrace; previousToken?: number; leaseExpiresAt?: Date | null; state: string; deadPhase?: { workerId: string; startedAt: Date }; reconcileCrashes?: number },
): void {
  if (!telemetry.enabled.traces || !claim.trace || !claim.deadPhase || claim.previousToken === undefined) return;
  const trace = claim.trace;
  const p = claim.deadPhase;
  const end = time(claim.leaseExpiresAt) ?? Date.now();
  safe(() =>
    emit(telemetry, "job.reconcile", {
      trace,
      spanId: phaseSpanId(trace.traceId, claim.previousToken!),
      start: Math.min(time(p.startedAt) ?? end, end),
      end,
      attributes: {
        decision: "crashed",
        state: claim.state,
        ...(claim.reconcileCrashes === undefined ? {} : { reconcile_crashes: claim.reconcileCrashes }),
        worker_id: p.workerId,
        fencing_token: claim.previousToken!,
        synthesized: true,
      },
      synthesizedFor: p.workerId,
    }),
  );
}
