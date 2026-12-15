// Every metric and span name the fleet emits, in one place (docs/history/plans/step-13a.md section 3; step-13.md
// sections 4 and 5; reviewer decision 4: every metric is prefixed `rote_`). The metric table in docs/FLEET_DESIGN.md
// ("Telemetry") maps each one to the brief's name, from `brief` below.
//
// Labels are small fixed sets (a decision, a kind, an outcome code, a tenant or capability id), never a job id
// or anything a client chose. A label value that is not a plain identifier is replaced by "other" (labelValue).

export const COUNTERS = {
  rote_jobs_completed_total: { labels: ["outcome"], brief: "jobs_completed_total{outcome}", help: "Jobs a worker moved to a terminal state (T4, T7, T6.2, T6.6), by outcome." },
  rote_job_retries_total: { labels: [], brief: "job_retries_total", help: "Requeues a worker performed: T4 after a failed attempt, and T6.1 after a dead worker's lease." },
  rote_recoveries_total: {
    labels: ["result", "kind"],
    brief: "recoveries_total{result}",
    help: "Verify decisions after a possible commit, as the brief's three results (already_done, resubmitted, escalated); T6.6 counts as escalated. kind: own_verify (the worker verifying its own run, T5) or recovered (a phase the recovery sweep claimed: T6.4, T6.5, T6.7; and T6.6).",
  },
  rote_worker_crashes_total: { labels: ["kind"], brief: "worker_crashes_total{kind}", help: "Worker deaths, counted by the worker that recovered the job: before_intent, committing, verifier, reconciler." },
  rote_screenshot_retries_total: { labels: [], brief: "screenshot_retries_total", help: "Screenshot captures retried inside WebSurface.perceive (D8)." },
  rote_illegal_transitions_total: { labels: [], brief: "illegal_transitions_total", help: "Fenced writes the state guard refused with the token unchanged: a bug (D41)." },
  rote_verify_decisions_total: { labels: ["decision"], brief: "verify_decisions_total{decision}", help: "Finished verify phases, by decision (D43)." },
  rote_reconcile_decisions_total: { labels: ["decision"], brief: "reconcile_decisions_total{decision}", help: "Recorded reconcile runs, by decision (D50, D55)." },
  rote_duplicates_detected_total: { labels: [], brief: "duplicates_detected_total", help: "Reconciles that found 2+ transfers for one succeeded job (duplicate_suspected)." },
  rote_unrecorded_commits_detected_total: { labels: [], brief: "unrecorded_commits_detected_total", help: "Reconciles that found 1+ transfers for a failed / business_outcome job (D55)." },
  rote_reconcile_abandoned_total: { labels: [], brief: "reconcile_abandoned_total", help: "Reconciles the workers' pass abandoned at the reconcile crash cap (R3, D59)." },
  rote_telemetry_errors_total: { labels: ["kind"], brief: "telemetry_errors_total{kind}", help: "Telemetry's own failures, swallowed: span_export, span_dropped, gauge_query, call, flush, metrics_port." },
} as const;

export const HISTOGRAMS = {
  rote_job_duration_seconds: {
    brief: "job_duration_seconds",
    help: "From jobs.created_at to the terminal write, in seconds.",
    buckets: [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1800],
  },
} as const;

/** Up/down counters (a gauge the process moves itself). */
export const UP_DOWN = {
  rote_browser_contexts_in_use: { brief: "browser_contexts_in_use", help: "Browser contexts open for a job or a lookup in this worker (0 or 1: one at a time)." },
} as const;

/** Gauges the API reads from Postgres on every scrape (apiGauges.ts, reviewer decision 2). */
export const API_GAUGES = {
  rote_queue_depth: { labels: ["tenant"], brief: "queue_depth{tenant}", help: "Queued jobs per tenant." },
  rote_breaker_state: {
    labels: ["capability", "tenant"],
    brief: "breaker_state{capability} (+ tenant: one breaker per capability and bank)",
    help: "Circuit breaker state per (capability, tenant): 0 closed, 1 half-open, 2 open.",
  },
  rote_jobs_crashes_sum: { labels: [], brief: "(added) jobs_crashes_sum", help: "Sum of jobs.crashes over non-terminal jobs: the crash budget in use." },
  rote_breaker_consecutive_failures: {
    labels: ["capability", "tenant"],
    brief: "(added) breaker_consecutive_failures{capability, tenant}",
    help: "Consecutive failures a breaker has counted (it opens at ROTE_BREAKER_FAILURES, default 5).",
  },
  rote_breaker_rolling_confidence: {
    labels: ["capability", "tenant"],
    brief: "(added) breaker_rolling_confidence{capability, tenant}",
    help: "Mean run confidence over a breaker's window; absent below ROTE_BREAKER_MIN_SAMPLES runs. Below the threshold (0.8) it opens.",
  },
  rote_breaker_opens_total: {
    labels: ["capability", "tenant"],
    brief: "(added) breaker_opens_total{capability, tenant}",
    help: "Times a breaker has opened (breakers.opened_count; monotonic in the database, so use increase()).",
  },
  rote_breaker_held_jobs: {
    labels: ["capability", "tenant"],
    brief: "(added) breaker_held_jobs{capability, tenant}",
    help: "Queued jobs an open or half-open breaker is holding back.",
  },
} as const;

/** Not emitted by any process: a Prometheus recording rule over `up` (13c). Listed for docs/FLEET_DESIGN.md's metric table. */
export const RECORDING_RULES = {
  rote_workers_alive: { brief: "workers_alive", help: 'sum(up{job="worker"}), a recording rule: a dead worker cannot report itself.' },
} as const;

export type CounterName = keyof typeof COUNTERS;
export type HistogramName = keyof typeof HISTOGRAMS;
export type UpDownName = keyof typeof UP_DOWN;
export type ApiGaugeName = keyof typeof API_GAUGES;

/**
 * The known values of the closed label sets, seeded at 0 so a series exists before its first event. A counter with two
 * labels is seeded with every combination (seedCombinations).
 */
export const SEEDED_LABELS: Partial<Record<CounterName, Record<string, readonly string[]>>> = {
  // Step 13c (reviewer decision 1 on 13b): who verified, the worker on its own run or a recovery.
  rote_recoveries_total: { result: ["already_done", "resubmitted", "escalated"], kind: ["own_verify", "recovered"] },
  rote_worker_crashes_total: { kind: ["before_intent", "committing", "verifier", "reconciler"] },
  rote_verify_decisions_total: { decision: ["already_done", "resubmitted", "exhausted", "not_committed_final", "escalated", "deferred"] },
  rote_reconcile_decisions_total: { decision: ["reconciled", "duplicate_suspected", "unrecorded_commit_suspected", "reconcile_unreadable", "reconcile_deferred"] },
  rote_telemetry_errors_total: { kind: ["span_export", "span_dropped", "gauge_query", "call", "flush", "metrics_port"] },
};

/** Every combination of a counter's seeded label values (one label: one series per value), in the labels' order. */
export function seedCombinations(sets: Record<string, readonly string[]>): Array<Record<string, string>> {
  let out: Array<Record<string, string>> = [{}];
  for (const [label, values] of Object.entries(sets)) out = out.flatMap((partial) => values.map((v) => ({ ...partial, [label]: v })));
  return Object.keys(sets).length === 0 ? [] : out;
}

/** rote_recoveries_total's kind (reviewer decision 1 on 13b): T5 is the worker's own verify; every T6.x is a recovery's. */
export type RecoveryKind = "own_verify" | "recovered";
export function recoveryKind(phaseLabel: string | undefined): RecoveryKind {
  return phaseLabel === "T5" ? "own_verify" : "recovered";
}

export type TelemetryErrorKind ="span_export" | "span_dropped" | "gauge_query" | "call" | "flush" | "metrics_port";

// --- Spans -----------------------------------------------------------------------------------------------
// The attribute ALLOWLIST per span name (step-13.md section 2 rule 10, section 4's table). Anything else a
// caller offers is dropped before the span sees it: params, credentials, memo text, URLs and error messages
// are never copied in. 13a emitted capability.step only; 13b adds the rest of section 4 (docs/history/plans/step-13b.md
// section 3). No span carries a param, an amount, a member id, a credential, the client's raw Idempotency-Key, a URL
// or an error message. The memo appears once, as commit.intent's memo_key (reviewer decision 3: raw), and the
// client's key only as its "sha256:" prefix (jobTrace.ts idempotencyKeyDigest).
export const SPAN_ATTRIBUTES = {
  /** API, POST ?mode=async: the trace's root (its id is jobs.root_span_id); a re-send is its child. */
  "job.enqueue": ["job_id", "tenant", "capability_id", "deduplicated"],
  /** Worker, the lease transaction; a child of job.attempt. queue_wait_ms = lease - ready (not_before, or the requeue). */
  "job.dequeue": ["job_id", "tenant", "capability_id", "attempt", "queue_wait_ms", "breaker_probe"],
  /**
   * Worker, one attempt (a lease); its id is deterministic when this worker's T4/T5 closed the attempt row. Step 14:
   * breaker_transition (e.g. `closed-open:consecutive_failures`) when that write moved its breaker. On job.attempt, not
   * job.complete: a requeue and T5 record signals too, and neither emits job.complete.
   */
  "job.attempt": ["attempt", "worker_id", "fencing_token", "outcome", "breaker_transition"],
  /** Worker, getting its one browser (D13); a child of job.attempt. */
  "browser.acquire": ["pool_size", "wait_ms"],
  "capability.step": ["step_index", "step_id", "irreversible", "locator_strategy", "retries", "ended"],
  /** Worker, T3 right before the Submit; a child of job.attempt. */
  "commit.intent": ["idempotency_key", "memo_key", "fencing_token", "result"],
  /** Worker, one verify phase (T5, T6.4, T6.5, T6.7), or a dead verifier's, synthesized by its recoverer. */
  "commit.verify": ["phase", "result", "decision", "outcome", "worker_id", "fencing_token", "synthesized"],
  /** Each history read of a verify phase; a child of commit.verify. */
  "verify.lookup": ["lookup_index", "classification", "count"],
  /** Worker, a T6.x transition it won. */
  "job.recover": ["transition", "crashes", "lease_crashes", "result", "worker_id"],
  /** The recovering worker's record of a killed worker's attempt (its deterministic id), always synthesized=true. */
  "job.attempt.recovered": ["attempt", "worker_id", "fencing_token", "commit_intent", "transition", "synthesized"],
  /** Worker, one reconcile (R1 -> R2), or a dead reconciler's, synthesized by the next claim. */
  "job.reconcile": ["decision", "state", "reconcile_crashes", "worker_id", "fencing_token", "synthesized"],
  /** The reconcile's history read; a child of job.reconcile. */
  "reconcile.lookup": ["lookup_index", "classification", "count"],
  /** Worker, a terminal write: T4 (a child of job.attempt) or T7 (a child of commit.verify). */
  "job.complete": ["outcome", "state", "confidence"],
} as const;

export type SpanName = keyof typeof SPAN_ATTRIBUTES;

/**
 * Attributes the telemetry instance itself puts on EVERY span it starts, from its own configuration, never from a
 * caller (allowedAttributes drops them like any other unlisted key). `replica`: the emitting process's replica, the
 * container's hostname (13c reviewer decision 7, D83), so a reader can tell "another process on the same replica"
 * (same replica, another service.instance.id) from "another replica". Set by the worker only.
 * On a synthesized span (StartSpanOptions.synthesizedFor, Step 17b), `replica` is the DEAD worker's replica, the one the
 * span describes, and `emitted_by_replica` the recovering process's own.
 */
export const PROCESS_SPAN_ATTRIBUTES = ["replica", "emitted_by_replica"] as const;

/** Span events (step-13.md section 4): names only, never attributes. */
export const SPAN_EVENTS = ["lease.lost", "illegal_transition", "screenshot.retry", "breaker.probe", "breaker.opened", "breaker.closed"] as const;

/** Attribute values allowed through: numbers, booleans, and strings that are plain identifiers. */
export const ATTRIBUTE_STRING_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const LABEL_VALUE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** A label value as exported: itself when it is a plain identifier, else "other". */
export function labelValue(value: unknown): string {
  return typeof value === "string" && LABEL_VALUE_RE.test(value) ? value : "other";
}

/** The worker's existing counter names (src/worker/metrics.ts) and their exported names. */
export const WORKER_COUNTER_EXPORT: Record<string, CounterName> = {
  illegal_transitions_total: "rote_illegal_transitions_total",
  verify_decisions_total: "rote_verify_decisions_total",
  reconcile_decisions_total: "rote_reconcile_decisions_total",
  duplicates_detected_total: "rote_duplicates_detected_total",
  unrecorded_commits_detected_total: "rote_unrecorded_commits_detected_total",
  reconcile_abandoned_total: "rote_reconcile_abandoned_total",
};
