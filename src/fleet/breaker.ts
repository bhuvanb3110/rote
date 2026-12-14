// The circuit breaker, as pure functions (Step 14: docs/plans/step-14.md section 4; docs/DECISIONS.md D74). No SQL and
// no clock: like every fleet decision (D39), the SQL only locks, reads and writes what these functions return, and a
// model-vs-real test runs the same commands against both.
//
// One breaker per (capability, tenant) (reviewer decision 2). It moves on SIGNALS, one per recorded completion of a
// run (T4, or T5 for a run that may have committed: reviewer decision 3), never on a worker's death:
//
//   closed     a failure adds 1 to consecutive_failures; the K-th in a row opens it (consecutive_failures).
//              A success resets the count and appends the run's confidence to the rolling window (the last W runs);
//              once the window holds minSamples runs, a mean below θ opens it (low_confidence).
//   open       holds its (capability, tenant)'s jobs in the queue (the dequeue predicate, D75) until open_until
//              (now() + cooldown, the database clock). Signals from runs already in flight (stragglers) change
//              nothing. After the cooldown the next dequeue of that pair claims ONE job as the probe (cooldown_elapsed).
//   half_open  only the probe is dispatchable. Its own signal decides: a success at θ or above (or with no confidence
//              reported) closes it and clears the window (probe_succeeded); a failure (probe_failed) or a success
//              below θ (probe_low_confidence) opens it again with a fresh cooldown. A probe that ends any other way
//              (verified after a kill, the crash cap, a completion with no signal) reopens it (probe_lost, reviewer
//              decision 6). A probe that only crashed before its intent is requeued and stays the probe.
//   any        an operator's `rote breaker close` closes it and resets everything (operator).
//
// The confidence trigger reuses rote's own score: each sample is the run's computeRunConfidence (the number the
// evidence log records and auto-promotion counts), the rolling value is computeRunConfidence over the window, and
// θ is DEFAULT_CONFIDENCE_THRESHOLD, imported: one bar, used for promotion and for the breaker.
import { computeRunConfidence } from "../confidence/score.js";
import { DEFAULT_CONFIDENCE_THRESHOLD } from "../confidence/store.js";
import type { JobOutcome } from "./stateMachine.js";

export const BREAKER_STATES = ["closed", "open", "half_open"] as const;
export type BreakerState = (typeof BREAKER_STATES)[number];

export const BREAKER_REASONS = [
  "consecutive_failures",
  "low_confidence",
  "cooldown_elapsed",
  "probe_succeeded",
  "probe_failed",
  "probe_low_confidence",
  "probe_lost",
  "operator",
] as const;
export type BreakerReason = (typeof BREAKER_REASONS)[number];

/** The part of a `breakers` row the decisions read and write. */
export interface BreakerRow {
  state: BreakerState;
  consecutiveFailures: number;
  /** The rolling window, oldest first, at most `window` long. */
  recentConfidence: number[];
  /** Set exactly when half_open (0010's CHECK). */
  probeJobId: string | null;
  /** Every transition into `open` adds 1. */
  openedCount: number;
}

/** The row a (capability, tenant) has before its first signal (0010's defaults). */
export const CLOSED_ROW: Readonly<BreakerRow> = Object.freeze({ state: "closed", consecutiveFailures: 0, recentConfidence: [], probeJobId: null, openedCount: 0 });

export type BreakerSignal = { kind: "success"; confidence?: number } | { kind: "failure" };

export interface BreakerConfig {
  /** K: consecutive failures that open a closed breaker. */
  failures: number;
  /** How long an open breaker holds its jobs before one probe may run. */
  cooldownSeconds: number;
  /** W: the rolling window's length (runs). */
  window: number;
  /** The fewest runs in the window before the confidence trigger may open it. */
  minSamples: number;
  /** θ: a mean below this opens it; a probe below it reopens it. */
  confidenceThreshold: number;
}

/** Reviewer decision 5 (2026-12-12). θ is auto-promotion's threshold, imported, never copied. */
export const DEFAULT_BREAKER_CONFIG: Readonly<BreakerConfig> = Object.freeze({
  failures: 5,
  cooldownSeconds: 60,
  window: 10,
  minSamples: 5,
  confidenceThreshold: DEFAULT_CONFIDENCE_THRESHOLD,
});

/** 0010's CHECK on recent_confidence's length. */
export const MAX_BREAKER_WINDOW = 100;

/** Throws a RangeError naming the first bad setting. */
export function validateBreakerConfig(cfg: BreakerConfig): BreakerConfig {
  const int = (v: number, lo: number, hi: number) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!int(cfg.failures, 1, 1000)) throw new RangeError(`breaker failures must be an integer in 1..1000 (got ${cfg.failures})`);
  if (!(Number.isFinite(cfg.cooldownSeconds) && cfg.cooldownSeconds > 0 && cfg.cooldownSeconds <= 86_400)) {
    throw new RangeError(`breaker cooldownSeconds must be in (0, 86400] (got ${cfg.cooldownSeconds})`);
  }
  if (!int(cfg.window, 1, MAX_BREAKER_WINDOW)) throw new RangeError(`breaker window must be an integer in 1..${MAX_BREAKER_WINDOW} (got ${cfg.window})`);
  if (!int(cfg.minSamples, 1, cfg.window)) throw new RangeError(`breaker minSamples must be an integer in 1..window (${cfg.window}) (got ${cfg.minSamples})`);
  if (!(Number.isFinite(cfg.confidenceThreshold) && cfg.confidenceThreshold > 0 && cfg.confidenceThreshold <= 1)) {
    throw new RangeError(`breaker confidenceThreshold must be in (0, 1] (got ${cfg.confidenceThreshold})`);
  }
  return cfg;
}

export interface BreakerTransition {
  from: BreakerState;
  to: BreakerState;
  reason: BreakerReason;
}

export interface BreakerStep {
  row: BreakerRow;
  /** A state change (one breaker_events row), or null. */
  transition: BreakerTransition | null;
  /** This step opens the breaker: opened_at = now(), open_until = now() + cooldown, opened_count + 1. */
  opens: boolean;
}

const unchanged = (row: BreakerRow): BreakerStep => ({ row, transition: null, opens: false });

function open(row: BreakerRow, from: BreakerState, reason: BreakerReason, patch: Partial<BreakerRow> = {}): BreakerStep {
  return {
    row: { ...row, ...patch, state: "open", probeJobId: null, openedCount: row.openedCount + 1 },
    transition: { from, to: "open", reason },
    opens: true,
  };
}

/** computeRunConfidence over the window once it holds minSamples runs; null before that. */
export function rollingConfidence(window: readonly number[], cfg: Pick<BreakerConfig, "minSamples">): number | null {
  return window.length >= cfg.minSamples ? computeRunConfidence([...window]) : null;
}

/** A reported confidence the window can hold (a number in [0, 1]); anything else counts as not reported. */
function usableConfidence(confidence: number | undefined): number | undefined {
  return typeof confidence === "number" && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? confidence : undefined;
}

/**
 * Whether the capability worked, from the outcome T4 or T5 is about to record (section 4's table; reviewer decision
 * 3). Never about the worker, never about the job's data:
 *   succeeded, business_outcome            success (the bank answered; "no such member" is the capability working)
 *   queued / failed after a failure        failure (a ReplayResult failure, or a throw before anything irreversible)
 *   verifying (commit uncertain)           failure (an error after Submit: the bank is unhealthy; T5 records it)
 *   needs_human, invalid_job, an abort     none (a safety escalation, the job's own fault, the worker's own shutdown)
 * Crashes, lease_lost and illegal_transition never reach here: nothing is recorded for them.
 */
export function breakerSignalFor(outcome: Pick<JobOutcome, "state" | "outcome" | "attemptOutcome">, confidence: number | undefined): BreakerSignal | null {
  if (outcome.attemptOutcome === "aborted") return null;
  switch (outcome.state) {
    case "succeeded":
    case "business_outcome": {
      const c = usableConfidence(confidence);
      return c === undefined ? { kind: "success" } : { kind: "success", confidence: c };
    }
    case "needs_human":
      return null;
    case "queued":
    case "failed":
      return outcome.outcome === "invalid_job" ? null : { kind: "failure" };
    case "verifying":
      return { kind: "failure" };
  }
}

/** One recorded signal of job `jobId` on this breaker. */
export function onSignal(row: BreakerRow, jobId: string, signal: BreakerSignal, cfg: BreakerConfig): BreakerStep {
  const confidence = signal.kind === "success" ? usableConfidence(signal.confidence) : undefined;
  switch (row.state) {
    case "closed": {
      if (signal.kind === "failure") {
        const failures = row.consecutiveFailures + 1;
        if (failures >= cfg.failures) return open(row, "closed", "consecutive_failures", { consecutiveFailures: failures });
        return unchanged({ ...row, consecutiveFailures: failures });
      }
      const window = confidence === undefined ? row.recentConfidence : [...row.recentConfidence, confidence].slice(-cfg.window);
      const next: BreakerRow = { ...row, consecutiveFailures: 0, recentConfidence: window };
      const rolling = rollingConfidence(window, cfg);
      if (rolling !== null && rolling < cfg.confidenceThreshold) return open(next, "closed", "low_confidence");
      return unchanged(next);
    }
    case "open":
      // A run dequeued before the breaker opened (a straggler): it says nothing the trip did not already say.
      return unchanged(row);
    case "half_open": {
      if (jobId !== row.probeJobId) return unchanged(row); // a straggler while the probe is out
      if (signal.kind === "failure") return open(row, "half_open", "probe_failed", { consecutiveFailures: row.consecutiveFailures + 1 });
      if (confidence !== undefined && confidence < cfg.confidenceThreshold) return open(row, "half_open", "probe_low_confidence");
      // The probe proved the capability works: start again from nothing (the old low values would re-trip it at once).
      return {
        row: { ...row, state: "closed", consecutiveFailures: 0, recentConfidence: [], probeJobId: null },
        transition: { from: "half_open", to: "closed", reason: "probe_succeeded" },
        opens: false,
      };
    }
  }
}

/** A dequeue claims job `jobId` as the probe of an open breaker whose cooldown has passed (the caller checks the time). */
export function onProbeClaim(row: BreakerRow, jobId: string): BreakerStep {
  if (row.state !== "open") return unchanged(row);
  return { row: { ...row, state: "half_open", probeJobId: jobId }, transition: { from: "open", to: "half_open", reason: "cooldown_elapsed" }, opens: false };
}

/** The probe job ended without its own signal (reviewer decision 6): open again, with a fresh cooldown. */
export function onProbeLost(row: BreakerRow): BreakerStep {
  if (row.state !== "half_open") return unchanged(row);
  return open(row, "half_open", "probe_lost");
}

/** `rote breaker close`: closed, with every count and the window reset. A closed breaker is reset with no event. */
export function onOperatorClose(row: BreakerRow): BreakerStep {
  const reset: BreakerRow = { ...row, state: "closed", consecutiveFailures: 0, recentConfidence: [], probeJobId: null };
  if (row.state === "closed") return unchanged(reset);
  return { row: reset, transition: { from: row.state, to: "closed", reason: "operator" }, opens: false };
}

/**
 * May job `jobId` of this (capability, tenant) be dequeued? Mirrors DISPATCHABLE_SQL exactly (src/queue/breaker.ts;
 * the model-vs-real test compares them). `cooled`: the open breaker's open_until has passed (the database's clock).
 */
export function dispatchable(row: Pick<BreakerRow, "state" | "probeJobId"> | undefined, jobId: string, cooled: boolean): boolean {
  if (!row) return true;
  switch (row.state) {
    case "closed":
      return true;
    case "open":
      return cooled; // the job picked becomes the probe
    case "half_open":
      return row.probeJobId === jobId;
  }
}

/**
 * "closed-open:consecutive_failures", the span attribute's value: a plain identifier, so it passes D69's allowlist
 * (ATTRIBUTE_STRING_RE has no ">"). The states have no "-", so the first "-" separates them.
 */
export function describeTransition(t: BreakerTransition): string {
  return `${t.from}-${t.to}:${t.reason}`;
}

/**
 * The breaker settings from the environment (reviewer decision 5): ROTE_BREAKER_FAILURES, _COOLDOWN_SECONDS, _WINDOW,
 * _MIN_SAMPLES, _CONFIDENCE_THRESHOLD, each defaulting to DEFAULT_BREAKER_CONFIG; ROTE_BREAKER=off (the demo's
 * counterfactual only) returns null: no signals are recorded. A value that does not parse or is out of range throws
 * (the worker refuses to start), never a silent default.
 */
export function breakerConfigFromEnv(env: Record<string, string | undefined>): BreakerConfig | null {
  const mode = env.ROTE_BREAKER?.trim();
  if (mode !== undefined && mode !== "" && mode !== "on" && mode !== "off") throw new RangeError(`ROTE_BREAKER must be "on" or "off" (got "${mode}")`);
  if (mode === "off") return null;
  const num = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new RangeError(`${name} must be a number (got "${raw}")`);
    return value;
  };
  return validateBreakerConfig({
    failures: num("ROTE_BREAKER_FAILURES", DEFAULT_BREAKER_CONFIG.failures),
    cooldownSeconds: num("ROTE_BREAKER_COOLDOWN_SECONDS", DEFAULT_BREAKER_CONFIG.cooldownSeconds),
    window: num("ROTE_BREAKER_WINDOW", DEFAULT_BREAKER_CONFIG.window),
    minSamples: num("ROTE_BREAKER_MIN_SAMPLES", DEFAULT_BREAKER_CONFIG.minSamples),
    confidenceThreshold: num("ROTE_BREAKER_CONFIDENCE_THRESHOLD", DEFAULT_BREAKER_CONFIG.confidenceThreshold),
  });
}
