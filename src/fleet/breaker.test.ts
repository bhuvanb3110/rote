// The breaker's pure decisions (docs/history/plans/step-14.md section 4): every row of the signals table and the transitions
// table, the window, minSamples, the settings and their environment names.
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIDENCE_THRESHOLD } from "../confidence/store.js";
import { jobOutcomeFor, type JobOutcome, type RunEnd } from "./stateMachine.js";
import {
  breakerConfigFromEnv,
  breakerSignalFor,
  CLOSED_ROW,
  DEFAULT_BREAKER_CONFIG,
  describeTransition,
  dispatchable,
  onOperatorClose,
  onProbeClaim,
  onProbeLost,
  onSignal,
  rollingConfidence,
  validateBreakerConfig,
  type BreakerRow,
  type BreakerSignal,
} from "./breaker.js";
import type { ReplayResult } from "../artifact/index.js";
import { ATTRIBUTE_STRING_RE } from "../telemetry/names.js";

const cfg = DEFAULT_BREAKER_CONFIG;
const ok = (confidence?: number): BreakerSignal => (confidence === undefined ? { kind: "success" } : { kind: "success", confidence });
const fail: BreakerSignal = { kind: "failure" };
const row = (patch: Partial<BreakerRow> = {}): BreakerRow => ({ ...CLOSED_ROW, recentConfidence: [], ...patch });

/** Applies signals of one job id in order, from a closed row. */
function run(signals: BreakerSignal[], start: BreakerRow = row()): BreakerRow {
  return signals.reduce((r, s) => onSignal(r, "job", s, cfg).row, start);
}

describe("the settings (reviewer decision 5)", () => {
  it("defaults: K 5, cooldown 60 s, window 10, minSamples 5, θ = auto-promotion's threshold, imported", () => {
    expect(DEFAULT_BREAKER_CONFIG).toEqual({ failures: 5, cooldownSeconds: 60, window: 10, minSamples: 5, confidenceThreshold: 0.8 });
    expect(DEFAULT_BREAKER_CONFIG.confidenceThreshold).toBe(DEFAULT_CONFIDENCE_THRESHOLD);
    expect(validateBreakerConfig({ ...cfg })).toEqual(cfg);
  });

  it("from the environment: every ROTE_BREAKER_* name, defaults when unset, null when ROTE_BREAKER=off", () => {
    expect(breakerConfigFromEnv({})).toEqual(cfg);
    expect(breakerConfigFromEnv({ ROTE_BREAKER: "on", ROTE_BREAKER_FAILURES: "" })).toEqual(cfg);
    expect(
      breakerConfigFromEnv({
        ROTE_BREAKER_FAILURES: "3",
        ROTE_BREAKER_COOLDOWN_SECONDS: "2",
        ROTE_BREAKER_WINDOW: "4",
        ROTE_BREAKER_MIN_SAMPLES: "2",
        ROTE_BREAKER_CONFIDENCE_THRESHOLD: "0.5",
      }),
    ).toEqual({ failures: 3, cooldownSeconds: 2, window: 4, minSamples: 2, confidenceThreshold: 0.5 });
    expect(breakerConfigFromEnv({ ROTE_BREAKER: "off", ROTE_BREAKER_FAILURES: "3" })).toBeNull();
  });

  it("a bad value refuses to start, naming it: never a silent default", () => {
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER: "maybe" })).toThrow(/ROTE_BREAKER must be/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_FAILURES: "five" })).toThrow(/ROTE_BREAKER_FAILURES must be a number/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_FAILURES: "0" })).toThrow(/failures/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_FAILURES: "2.5" })).toThrow(/failures/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_COOLDOWN_SECONDS: "0" })).toThrow(/cooldownSeconds/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_WINDOW: "101" })).toThrow(/window/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_MIN_SAMPLES: "11" })).toThrow(/minSamples/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_CONFIDENCE_THRESHOLD: "1.2" })).toThrow(/confidenceThreshold/);
    expect(() => breakerConfigFromEnv({ ROTE_BREAKER_CONFIDENCE_THRESHOLD: "0" })).toThrow(/confidenceThreshold/);
  });
});

describe("breakerSignalFor: one signal per recorded outcome (section 4's table, reviewer decision 3)", () => {
  const result = (r: Partial<ReplayResult> & { status: ReplayResult["status"] }) => r as ReplayResult;
  const outcome = (end: RunEnd, extra: { attempt?: number; irreversibleStarted?: boolean } = {}): JobOutcome =>
    jobOutcomeFor(end, { attempt: extra.attempt ?? 1, maxAttempts: 3, irreversibleStarted: extra.irreversibleStarted ?? false });
  const success = result({ status: "success", outputs: {}, evidenceRef: "evidence://x" } as never);
  const business = result({ status: "business_outcome", code: "NO_SUCH_MEMBER", detail: "no", evidenceRef: "evidence://x" } as never);
  const failure = result({ status: "failure", category: "unknown", atStepId: "step-06", expected: "a", observed: "b", evidenceRef: "evidence://x" } as never);
  const needsHuman = result({ status: "needs_human", atStepId: "step-11", reason: "risky", contextRef: "evidence://x" } as never);
  const afterSubmit = result({ status: "failure", category: "unknown", atStepId: "step-12", expected: "a", observed: "b", evidenceRef: "evidence://x", commitUncertain: { detail: "after Submit" } } as never);

  it("succeeded: a success, carrying the run's confidence", () => {
    expect(breakerSignalFor(outcome({ kind: "result", result: success }), 0.75)).toEqual({ kind: "success", confidence: 0.75 });
    expect(breakerSignalFor(outcome({ kind: "result", result: success }), undefined)).toEqual({ kind: "success" });
  });

  it("business_outcome (\"no such member\"): a SUCCESS -- the capability worked and the bank said no", () => {
    expect(breakerSignalFor(outcome({ kind: "result", result: business }), 1)).toEqual({ kind: "success", confidence: 1 });
  });

  it("a replay failure: a failure, whether requeued or failed for good", () => {
    expect(outcome({ kind: "result", result: failure }).state).toBe("queued");
    expect(breakerSignalFor(outcome({ kind: "result", result: failure }), 0.5)).toEqual({ kind: "failure" });
    expect(outcome({ kind: "result", result: failure }, { attempt: 3 }).state).toBe("failed");
    expect(breakerSignalFor(outcome({ kind: "result", result: failure }, { attempt: 3 }), undefined)).toEqual({ kind: "failure" });
  });

  it("a throw before anything irreversible (not an abort): a failure", () => {
    expect(breakerSignalFor(outcome({ kind: "thrown", error: new Error("net::ERR_CONNECTION_REFUSED"), aborted: false }), undefined)).toEqual({ kind: "failure" });
  });

  it("commit uncertain (an error after Submit; T5 records it): a FAILURE (reviewer decision 3)", () => {
    const viaResult = outcome({ kind: "result", result: afterSubmit });
    expect(viaResult.state).toBe("verifying");
    expect(breakerSignalFor(viaResult, undefined)).toEqual({ kind: "failure" });
    const viaThrow = outcome({ kind: "thrown", error: new Error("boom"), aborted: false }, { irreversibleStarted: true });
    expect(viaThrow.state).toBe("verifying");
    expect(breakerSignalFor(viaThrow, undefined)).toEqual({ kind: "failure" });
  });

  it("an abort (the worker shutting down), before or after Submit: no signal", () => {
    expect(breakerSignalFor(outcome({ kind: "thrown", error: new Error("stop"), aborted: true }), undefined)).toBeNull();
    expect(breakerSignalFor(outcome({ kind: "thrown", error: new Error("stop"), aborted: true }, { attempt: 3 }), undefined)).toBeNull();
    expect(breakerSignalFor(outcome({ kind: "thrown", error: new Error("stop"), aborted: true }, { irreversibleStarted: true }), undefined)).toBeNull();
  });

  it("invalid_job (the job's fault) and needs_human (a safety escalation): no signal", () => {
    expect(breakerSignalFor(outcome({ kind: "invalid", error: new Error("bad params") }), undefined)).toBeNull();
    expect(breakerSignalFor(outcome({ kind: "result", result: needsHuman }), 1)).toBeNull();
  });

  it("a confidence outside [0, 1] or not a number counts as not reported", () => {
    const s = outcome({ kind: "result", result: success });
    expect(breakerSignalFor(s, Number.NaN)).toEqual({ kind: "success" });
    expect(breakerSignalFor(s, 1.5)).toEqual({ kind: "success" });
    expect(breakerSignalFor(s, -0.1)).toEqual({ kind: "success" });
  });
});

describe("closed", () => {
  it("failures below K count up; the K-th in a row opens it (consecutive_failures), with a fresh cooldown and opened_count + 1", () => {
    const four = run([fail, fail, fail, fail]);
    expect(four).toMatchObject({ state: "closed", consecutiveFailures: 4, openedCount: 0 });
    const step = onSignal(four, "job", fail, cfg);
    expect(step.transition).toEqual({ from: "closed", to: "open", reason: "consecutive_failures" });
    expect(step.opens).toBe(true);
    expect(step.row).toMatchObject({ state: "open", consecutiveFailures: 5, openedCount: 1, probeJobId: null });
  });

  it("a success resets the count, so failures must be CONSECUTIVE", () => {
    expect(run([fail, fail, fail, fail, ok(1), fail, fail, fail, fail])).toMatchObject({ state: "closed", consecutiveFailures: 4 });
  });

  it("a business_outcome is a success: it resets the count too", () => {
    const signal = breakerSignalFor({ state: "business_outcome", outcome: "business_outcome", attemptOutcome: "business_outcome" }, 1)!;
    expect(run([fail, fail, fail, fail, signal]).consecutiveFailures).toBe(0);
  });

  it("the window keeps the last W confidences, oldest first; a success with no confidence adds none", () => {
    const r = run([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1, 1].map((c) => ok(c > 0.85 ? c : 1)));
    expect(r.recentConfidence).toHaveLength(10);
    expect(run([ok(1), ok(), ok(1)]).recentConfidence).toEqual([1, 1]);
    const many = Array.from({ length: 12 }, (_, i) => ok(i < 2 ? 0.5 : 1));
    expect(run(many).recentConfidence).toEqual(Array(10).fill(1));
  });

  it("the confidence trigger waits for minSamples runs, then opens on a mean below θ (low_confidence)", () => {
    // Four runs at 0: below θ, but fewer than minSamples (5), so it stays closed.
    const four = run([ok(0), ok(0), ok(0), ok(0)]);
    expect(four.state).toBe("closed");
    expect(rollingConfidence(four.recentConfidence, cfg)).toBeNull();
    const step = onSignal(four, "job", ok(0), cfg);
    expect(step.transition).toEqual({ from: "closed", to: "open", reason: "low_confidence" });
    expect(step.row).toMatchObject({ state: "open", consecutiveFailures: 0, openedCount: 1 });
  });

  it("a mean exactly at θ stays closed; just below opens", () => {
    expect(run([ok(1), ok(1), ok(1), ok(1), ok(0)]).state).toBe("closed"); // mean 0.8
    expect(run([ok(1), ok(1), ok(1), ok(0.99), ok(0)]).state).toBe("open"); // mean 0.798
  });

  it("rollingConfidence is computeRunConfidence over the window (the same average as a run's)", () => {
    expect(rollingConfidence([1, 0, 1, 0, 1], cfg)).toBeCloseTo(0.6, 12);
    expect(rollingConfidence([1, 1], { minSamples: 2 })).toBe(1);
  });
});

describe("open", () => {
  const opened = onSignal(run([fail, fail, fail, fail]), "job", fail, cfg).row;

  it("any signal from a run already in flight (a straggler) changes nothing", () => {
    for (const s of [fail, ok(1), ok(0), ok()]) expect(onSignal(opened, "straggler", s, cfg)).toEqual({ row: opened, transition: null, opens: false });
  });

  it("a claim after the cooldown makes that job the probe (cooldown_elapsed)", () => {
    const step = onProbeClaim(opened, "probe-1");
    expect(step).toEqual({ row: { ...opened, state: "half_open", probeJobId: "probe-1" }, transition: { from: "open", to: "half_open", reason: "cooldown_elapsed" }, opens: false });
  });

  it("only an open breaker can be claimed; a lost probe needs a half-open one", () => {
    expect(onProbeClaim(row(), "j").transition).toBeNull();
    expect(onProbeClaim(onProbeClaim(opened, "a").row, "b").transition).toBeNull();
    expect(onProbeLost(opened).transition).toBeNull();
    expect(onProbeLost(row()).transition).toBeNull();
  });
});

describe("half_open", () => {
  const halfOpen = onProbeClaim(onSignal(run([fail, fail, fail, fail]), "job", fail, cfg).row, "probe-1").row;
  const lowWindow = onProbeClaim(run([ok(0), ok(0), ok(0), ok(0), ok(0)]), "probe-1").row;

  it("the probe's success at θ or above closes it, resets the count and CLEARS the window", () => {
    for (const s of [ok(1), ok(0.8), ok()]) {
      const step = onSignal(lowWindow, "probe-1", s, cfg);
      expect(step.transition).toEqual({ from: "half_open", to: "closed", reason: "probe_succeeded" });
      expect(step.row).toMatchObject({ state: "closed", consecutiveFailures: 0, recentConfidence: [], probeJobId: null, openedCount: 1 });
      expect(step.opens).toBe(false);
    }
    // Without clearing, the old zeros would re-trip it on the next success.
    const closed = onSignal(lowWindow, "probe-1", ok(1), cfg).row;
    expect(run([ok(1)], closed).state).toBe("closed");
  });

  it("the probe's failure reopens it (probe_failed), with a fresh cooldown", () => {
    const step = onSignal(halfOpen, "probe-1", fail, cfg);
    expect(step).toMatchObject({ transition: { from: "half_open", to: "open", reason: "probe_failed" }, opens: true });
    expect(step.row).toMatchObject({ state: "open", probeJobId: null, openedCount: 2, consecutiveFailures: 6 });
  });

  it("the probe's success below θ reopens it (probe_low_confidence)", () => {
    const step = onSignal(halfOpen, "probe-1", ok(0.5), cfg);
    expect(step).toMatchObject({ transition: { from: "half_open", to: "open", reason: "probe_low_confidence" }, opens: true });
    expect(step.row).toMatchObject({ state: "open", probeJobId: null, openedCount: 2 });
  });

  it("a straggler's signal (not the probe) changes nothing", () => {
    for (const s of [fail, ok(1), ok(0)]) expect(onSignal(halfOpen, "other", s, cfg)).toEqual({ row: halfOpen, transition: null, opens: false });
  });

  it("a probe that ended without its own signal reopens it (probe_lost, reviewer decision 6)", () => {
    const step = onProbeLost(halfOpen);
    expect(step).toMatchObject({ transition: { from: "half_open", to: "open", reason: "probe_lost" }, opens: true });
    expect(step.row).toMatchObject({ state: "open", probeJobId: null, openedCount: 2, consecutiveFailures: 5 });
  });
});

describe("the operator's close", () => {
  it("closes from any state and resets everything; on a closed breaker it resets with no event", () => {
    const opened = onSignal(run([fail, fail, fail, fail]), "job", fail, cfg).row;
    const halfOpen = onProbeClaim(opened, "p").row;
    for (const r of [opened, halfOpen]) {
      const step = onOperatorClose(r);
      expect(step.transition).toEqual({ from: r.state, to: "closed", reason: "operator" });
      expect(step.row).toMatchObject({ state: "closed", consecutiveFailures: 0, recentConfidence: [], probeJobId: null, openedCount: 1 });
    }
    const closed = onOperatorClose(run([fail, ok(0.5), fail]));
    expect(closed.transition).toBeNull();
    expect(closed.row).toMatchObject({ state: "closed", consecutiveFailures: 0, recentConfidence: [] });
  });

  it("the probe's later completion lands on a closed breaker as an ordinary signal", () => {
    const closed = onOperatorClose(onProbeClaim(onSignal(run([fail, fail, fail, fail]), "job", fail, cfg).row, "p").row).row;
    expect(onSignal(closed, "p", fail, cfg).row).toMatchObject({ state: "closed", consecutiveFailures: 1 });
  });
});

describe("dispatchable (mirrors DISPATCHABLE_SQL)", () => {
  it("no row, or closed: yes; open: only after the cooldown; half_open: only the probe itself", () => {
    expect(dispatchable(undefined, "j", false)).toBe(true);
    expect(dispatchable(row(), "j", false)).toBe(true);
    expect(dispatchable({ state: "open", probeJobId: null }, "j", false)).toBe(false);
    expect(dispatchable({ state: "open", probeJobId: null }, "j", true)).toBe(true);
    expect(dispatchable({ state: "half_open", probeJobId: "p" }, "p", true)).toBe(true);
    expect(dispatchable({ state: "half_open", probeJobId: "p" }, "j", true)).toBe(false);
  });
});

it("describeTransition is a plain identifier, so the span allowlist keeps it (D69)", () => {
  expect(describeTransition({ from: "closed", to: "open", reason: "consecutive_failures" })).toBe("closed-open:consecutive_failures");
  for (const from of ["closed", "open", "half_open"] as const) {
    for (const reason of ["consecutive_failures", "low_confidence", "cooldown_elapsed", "probe_succeeded", "probe_failed", "probe_low_confidence", "probe_lost", "operator"] as const) {
      expect(describeTransition({ from, to: "half_open", reason })).toMatch(ATTRIBUTE_STRING_RE);
    }
  }
});
