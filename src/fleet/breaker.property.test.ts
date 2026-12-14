// Property tests of the breaker's pure decisions (docs/history/plans/step-14.md section 8; D39's pattern): random sequences of
// signals (from the probe or a straggler, success or failure, any confidence), probe claims, cooldown expiries, lost
// probes and operator closes, with the invariants checked after EVERY command, and a liveness check at the end. The
// reached paths are printed (D60, src/testing/coverage.ts).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { printCoverage } from "../testing/coverage.js";
import {
  CLOSED_ROW,
  DEFAULT_BREAKER_CONFIG,
  dispatchable,
  onOperatorClose,
  onProbeClaim,
  onProbeLost,
  onSignal,
  rollingConfidence,
  type BreakerConfig,
  type BreakerRow,
  type BreakerSignal,
  type BreakerStep,
} from "./breaker.js";

const SEED = 20261212;

type Command =
  | { kind: "signal"; from: "probe" | "straggler"; signal: BreakerSignal }
  | { kind: "cool" }
  | { kind: "claim"; job: "j1" | "j2" | "probe" }
  | { kind: "lose" }
  | { kind: "operator" };

const confidenceArb = fc.constantFrom<number | undefined>(undefined, 0, 0.1, 0.5, 0.79, 0.8, 0.95, 1);
const signalArb: fc.Arbitrary<BreakerSignal> = fc.oneof(
  fc.constant<BreakerSignal>({ kind: "failure" }),
  confidenceArb.map((c): BreakerSignal => (c === undefined ? { kind: "success" } : { kind: "success", confidence: c })),
);
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ kind: fc.constant("signal" as const), from: fc.constantFrom("probe" as const, "straggler" as const), signal: signalArb }) },
  { weight: 2, arbitrary: fc.constant({ kind: "cool" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("claim" as const), job: fc.constantFrom("j1" as const, "j2" as const, "probe" as const) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "lose" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "operator" as const }) },
);

/** The dequeue's view (DISPATCHABLE_SQL, then CLAIM_PROBE_SQL when the row is open): the first dispatchable job, claimed. */
function modelDequeue(row: BreakerRow, jobs: readonly string[], cooled: boolean): { job: string | null; step: BreakerStep | null } {
  const job = jobs.find((j) => dispatchable(row, j, cooled)) ?? null;
  if (job === null) return { job, step: null };
  return { job, step: row.state === "open" ? onProbeClaim(row, job) : null };
}

interface Trace {
  row: BreakerRow;
  cooled: boolean;
  opensSeen: number;
  events: number;
}

function check(cfg: BreakerConfig, commands: Command[], counts: Map<string, number>): void {
  const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
  const t: Trace = { row: { ...CLOSED_ROW, recentConfidence: [] }, cooled: false, opensSeen: 0, events: 0 };
  for (const cmd of commands) {
    const before = t.row;
    let step: BreakerStep;
    let straggler = false;
    switch (cmd.kind) {
      case "signal": {
        const jobId = cmd.from === "probe" && before.probeJobId ? before.probeJobId : "straggler";
        straggler = jobId === "straggler";
        step = onSignal(before, jobId, cmd.signal, cfg);
        break;
      }
      case "cool":
        if (before.state === "open") t.cooled = true;
        bump("cool");
        continue;
      case "claim": {
        const jobId = cmd.job === "probe" ? (before.probeJobId ?? "j3") : cmd.job;
        if (!dispatchable(before, jobId, t.cooled)) {
          bump(`held:${before.state}`);
          continue;
        }
        if (before.state === "half_open") bump("probe-redispatched"); // the probe requeued after a crash
        step = before.state === "open" ? onProbeClaim(before, jobId) : { row: before, transition: null, opens: false };
        break;
      }
      case "lose":
        step = onProbeLost(before);
        break;
      case "operator":
        step = onOperatorClose(before);
        break;
    }
    const after = step.row;
    const tr = step.transition;

    // half_open exactly when there is a probe (0010's CHECK); so at most one probe.
    expect(after.state === "half_open").toBe(after.probeJobId !== null);
    // The window: at most W values, each in [0, 1].
    expect(after.recentConfidence.length).toBeLessThanOrEqual(cfg.window);
    for (const c of after.recentConfidence) expect(c >= 0 && c <= 1).toBe(true);
    // A transition is a change, and every change is exactly one transition (one breaker_events row).
    if (tr) {
      expect(tr.from).toBe(before.state);
      expect(tr.to).toBe(after.state);
      expect(tr.from).not.toBe(tr.to);
      t.events += 1;
      bump(`${tr.from}->${tr.to}:${tr.reason}`);
    } else {
      expect(after.state).toBe(before.state);
    }
    // opens <=> a transition into open; opened_count counts exactly those.
    expect(step.opens).toBe(tr?.to === "open");
    if (step.opens) {
      t.opensSeen += 1;
      t.cooled = false; // a fresh cooldown
    }
    expect(after.openedCount).toBe(t.opensSeen);
    // closed -> open only on K consecutive failures, or a mean below θ over at least minSamples runs.
    if (tr?.from === "closed" && tr.to === "open") {
      if (tr.reason === "consecutive_failures") expect(after.consecutiveFailures).toBeGreaterThanOrEqual(cfg.failures);
      else {
        expect(tr.reason).toBe("low_confidence");
        const rolling = rollingConfidence(after.recentConfidence, cfg);
        expect(rolling).not.toBeNull();
        expect(rolling!).toBeLessThan(cfg.confidenceThreshold);
      }
    }
    // A closed breaker below K never has K failures in a row recorded.
    if (after.state === "closed") expect(after.consecutiveFailures).toBeLessThan(cfg.failures);
    // open never goes straight to closed except by the operator; half_open closes only on its probe's success or the operator.
    if (tr?.from === "open" && tr.to === "closed") expect(tr.reason).toBe("operator");
    if (tr?.from === "half_open" && tr.to === "closed") expect(["probe_succeeded", "operator"]).toContain(tr.reason);
    // Stragglers never move an open or half-open breaker, nor touch its row.
    if (straggler && before.state !== "closed") {
      expect(step).toEqual({ row: before, transition: null, opens: false });
      bump(`straggler-ignored:${before.state}`);
    }
    t.row = after;
  }
  // Liveness: from open, once the cooldown has passed and a dispatchable job exists, the dequeue claims a probe;
  // from half_open, the probe (and only the probe) is dispatched.
  if (t.row.state === "open") {
    expect(modelDequeue(t.row, ["j1", "j2"], false).job).toBeNull();
    const { job, step } = modelDequeue(t.row, ["j1", "j2"], true);
    expect(job).toBe("j1");
    expect(step?.row).toMatchObject({ state: "half_open", probeJobId: "j1" });
    bump("liveness:open-claimed");
  } else if (t.row.state === "half_open") {
    // Jobs no command ever names, so neither can be the probe (a claimed j1 or j2 may be).
    expect(modelDequeue(t.row, ["other-1", "other-2"], true).job).toBeNull();
    expect(modelDequeue(t.row, ["other-1", t.row.probeJobId!], true).job).toBe(t.row.probeJobId);
    bump("liveness:half_open-probe-only");
  }
}

const WATCHED = [
  "closed->open:consecutive_failures",
  "closed->open:low_confidence",
  "open->half_open:cooldown_elapsed",
  "half_open->closed:probe_succeeded",
  "half_open->open:probe_failed",
  "half_open->open:probe_low_confidence",
  "half_open->open:probe_lost",
  "open->closed:operator",
  "half_open->closed:operator",
  "straggler-ignored:open",
  "straggler-ignored:half_open",
  "held:open",
  "held:half_open",
  "probe-redispatched",
  "liveness:open-claimed",
  "liveness:half_open-probe-only",
];

describe("the breaker's invariants hold over random command sequences (D39)", () => {
  it("small settings (K 3, window 4, minSamples 2): every path reached, every invariant after every command", () => {
    const counts = new Map<string, number>();
    const cfg: BreakerConfig = { failures: 3, cooldownSeconds: 1, window: 4, minSamples: 2, confidenceThreshold: DEFAULT_BREAKER_CONFIG.confidenceThreshold };
    fc.assert(
      fc.property(fc.array(commandArb, { minLength: 1, maxLength: 60 }), (commands) => check(cfg, commands, counts)),
      { numRuns: 5000, seed: SEED },
    );
    printCoverage("breaker property, small settings, 5000 sequences", counts, WATCHED);
    for (const path of WATCHED) expect(counts.has(path), `never reached: ${path}`).toBe(true);
  }, 60_000); // ~1.5 s alone, ~7 s under the full suite's load

  it("the default settings (reviewer decision 5): the same invariants, every path reached", () => {
    // At K = 5 a uniform mix rarely strings five failures together, so a "burst" (K failures from the current probe or
    // a straggler) is one more command here; it expands to K ordinary signal commands before the check.
    const cfg = DEFAULT_BREAKER_CONFIG;
    const burstArb = fc.record({ kind: fc.constant("burst" as const), from: fc.constantFrom("probe" as const, "straggler" as const) });
    const withBursts = fc.oneof({ weight: 6, arbitrary: commandArb }, { weight: 1, arbitrary: burstArb });
    const expand = (cmds: (Command | { kind: "burst"; from: "probe" | "straggler" })[]): Command[] =>
      cmds.flatMap((c) =>
        c.kind === "burst" ? Array.from({ length: cfg.failures }, (): Command => ({ kind: "signal", from: c.from, signal: { kind: "failure" } })) : [c],
      );
    const counts = new Map<string, number>();
    fc.assert(
      fc.property(fc.array(withBursts, { minLength: 1, maxLength: 120 }), (commands) => check(cfg, expand(commands), counts)),
      { numRuns: 3000, seed: SEED + 1 },
    );
    printCoverage("breaker property, default settings, 3000 sequences", counts, WATCHED);
    for (const path of WATCHED) expect(counts.has(path), `never reached: ${path}`).toBe(true);
  }, 60_000);
});
