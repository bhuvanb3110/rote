// rote_recoveries_total's kind label (step-13.md "Reviewer decisions on 13b", decision 1; docs/plans/step-13c.md
// section 2): own_verify for the worker's verify of its own run (T5), recovered for every phase the recovery sweep
// claimed (T6.4, T6.5, T6.7) and for T6.6's escalation. A fake Telemetry records the counts; no OpenTelemetry.
import { describe, expect, it } from "vitest";
import type { VerifyDecision } from "../fleet/stateMachine.js";
import { NO_TELEMETRY, recoveryKind, seedCombinations, type Labels, type Telemetry } from "../telemetry/index.js";
import type { RecoveredJob } from "./recover.js";
import { recordRecovery, recordVerifyDecision } from "./telemetryEvents.js";

function counting(): { telemetry: Telemetry; counts: Array<{ name: string; labels?: Labels }> } {
  const counts: Array<{ name: string; labels?: Labels }> = [];
  return { telemetry: { ...NO_TELEMETRY, count: (name, labels) => void counts.push({ name, labels }) }, counts };
}

const decision = (d: VerifyDecision["decision"], to: string): VerifyDecision => ({ decision: d, to }) as unknown as VerifyDecision;
const recoveries = (counts: Array<{ name: string; labels?: Labels }>) => counts.filter((c) => c.name === "rote_recoveries_total").map((c) => c.labels);

describe("rote_recoveries_total{result, kind}", () => {
  it("T5 (the worker's own verify) is own_verify; T6.4, T6.5 and T6.7 (claimed by the sweep) are recovered", () => {
    for (const [label, kind] of [["T5", "own_verify"], ["T6.4", "recovered"], ["T6.5", "recovered"], ["T6.7", "recovered"]] as const) {
      const { telemetry, counts } = counting();
      recordVerifyDecision(telemetry, decision("already_done", "succeeded"), undefined, label);
      expect(recoveries(counts), label).toEqual([{ result: "already_done", kind }]);
    }
  });

  it("each of the brief's three results carries the kind; deferred and the other decisions are not recoveries", () => {
    const { telemetry, counts } = counting();
    recordVerifyDecision(telemetry, decision("resubmitted", "queued"), undefined, "T5");
    recordVerifyDecision(telemetry, decision("escalated", "needs_human"), undefined, "T6.4");
    recordVerifyDecision(telemetry, decision("deferred", "verifying"), undefined, "T6.4");
    recordVerifyDecision(telemetry, decision("exhausted", "failed"), undefined, "T6.4");
    expect(recoveries(counts)).toEqual([
      { result: "resubmitted", kind: "own_verify" },
      { result: "escalated", kind: "recovered" },
    ]);
  });

  it("T6.6's escalation is a recovery's: escalated / recovered", () => {
    const { telemetry, counts } = counting();
    const r = { from: "verifying", action: { kind: "escalate", crash: true, label: "T6.6", to: "needs_human", outcome: "crash_limit" } } as unknown as RecoveredJob;
    recordRecovery(telemetry, r);
    expect(recoveries(counts)).toEqual([{ result: "escalated", kind: "recovered" }]);
  });

  it("recoveryKind: only T5 is own_verify (an absent label is a recovery's, the conservative reading)", () => {
    expect([recoveryKind("T5"), recoveryKind("T6.4"), recoveryKind("T6.7"), recoveryKind(undefined)]).toEqual(["own_verify", "recovered", "recovered", "recovered"]);
  });

  it("seedCombinations: the cartesian product for two labels, one series per value for one, nothing for none", () => {
    expect(seedCombinations({ result: ["a", "b"], kind: ["x", "y"] })).toEqual([
      { result: "a", kind: "x" },
      { result: "a", kind: "y" },
      { result: "b", kind: "x" },
      { result: "b", kind: "y" },
    ]);
    expect(seedCombinations({ kind: ["p", "q"] })).toEqual([{ kind: "p" }, { kind: "q" }]);
    expect(seedCombinations({})).toEqual([]);
  });
});
