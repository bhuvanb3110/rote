// The screenshot rule (scripts/lib/screenshotRule.ts, D88): failing scenarios keep their PNGs, one canonical passing
// scenario keeps its, the rest are deleted.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { planScreenshotPrune, pruneCrashMatrixScreenshots, pruneReport, scenarioDirName, verdictsFromMatrixMd } from "./screenshotRule.js";

const s = (name: string, passed: boolean, n = 2) => ({ name, passed, pngs: Array.from({ length: n }, (_, i) => `${scenarioDirName(name)}/w/step-00${i + 1}.png`) });

describe("planScreenshotPrune", () => {
  it("all passing: only after-submit's PNGs are kept", () => {
    const plan = planScreenshotPrune([s("after-dequeue", true), s("after-submit", true, 3), s("before-submit>verify-after-count", true)]);
    expect(plan.canonical).toBe("after-submit");
    expect(plan.keep).toEqual(["after-submit/w/step-001.png", "after-submit/w/step-002.png", "after-submit/w/step-003.png"]);
    expect(plan.remove).toHaveLength(4);
    expect(plan.remove).toContain("before-submit__verify-after-count/w/step-001.png");
  });

  it("a failing scenario keeps every PNG, alongside the canonical one", () => {
    const plan = planScreenshotPrune([s("after-dequeue", false), s("after-submit", true), s("before-complete", true)]);
    expect(plan.canonical).toBe("after-submit");
    expect(plan.keep.sort()).toEqual(["after-dequeue/w/step-001.png", "after-dequeue/w/step-002.png", "after-submit/w/step-001.png", "after-submit/w/step-002.png"]);
    expect(plan.remove).toEqual(["before-complete/w/step-001.png", "before-complete/w/step-002.png"]);
  });

  it("without a passing after-submit, the first passing scenario in run order is canonical", () => {
    expect(planScreenshotPrune([s("after-step-03", false), s("after-step-05", true), s("after-step-06", true)]).canonical).toBe("after-step-05");
    expect(planScreenshotPrune([s("after-step-05", true), s("after-submit", false), s("after-step-06", true)]).canonical).toBe("after-step-05");
  });

  it("nothing passed: nothing is deleted, and no canonical scenario", () => {
    const plan = planScreenshotPrune([s("a", false), s("b", false)]);
    expect(plan.canonical).toBeNull();
    expect(plan.remove).toEqual([]);
    expect(plan.keep).toHaveLength(4);
  });
});

describe("verdictsFromMatrixMd", () => {
  it("reads each row's scenario and verdict, in order", () => {
    const md = [
      "# Crash-point matrix",
      "",
      "| Scenario | Fault(s) fired | Fault worker(s) | Expected | Final state | Attempt | Ledger rows | Verify phases | Oracle | Verdict |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| `after-dequeue` | yes | signal SIGKILL | requeued | succeeded | 1 | 1 | - | ok | ok |",
      "| `before-submit>verify-after-count` | yes / yes | exit 137 | verified | succeeded / resubmitted | 2 | 1 | crashed, resubmitted | ok | ok |",
      "| `after-submit` | **no** | exit 0 | verified | failed | 1 | 0 | - | LOST | **fault did not fire; LOST** |",
      "",
      "RESULT: FAIL",
    ].join("\n");
    expect(verdictsFromMatrixMd(md)).toEqual([
      { name: "after-dequeue", passed: true },
      { name: "before-submit>verify-after-count", passed: true },
      { name: "after-submit", passed: false },
    ]);
  });

  it("throws on a file with no scenario rows", () => {
    expect(() => verdictsFromMatrixMd("# nothing\n")).toThrow(/no scenario rows/);
  });
});

describe("pruneReport", () => {
  it("lists every scenario's count and fate, and the totals", () => {
    const scenarios = [s("after-dequeue", true, 12), s("after-submit", true, 20), s("before-complete", false, 4)];
    const text = pruneReport(scenarios, planScreenshotPrune(scenarios));
    expect(text).toContain("2/3 scenarios passed; canonical: after-submit.");
    expect(text).toMatch(/after-dequeue\s+12 deleted/);
    expect(text).toMatch(/after-submit\s+20 kept \(canonical\)/);
    expect(text).toMatch(/before-complete\s+4 kept \(failing\)/);
    expect(text).toContain("total before: 36; kept: 24");
  });
});

describe("pruneCrashMatrixScreenshots (files)", () => {
  it("deletes only the planned PNGs, keeps every other file, and writes the report", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rote-prune-"));
    try {
      for (const scenario of ["after-dequeue", "after-submit", "before-submit__verify-after-count"]) {
        const run = path.join(dir, scenario, "worker-evidence", "transfer-1");
        await mkdir(run, { recursive: true });
        await writeFile(path.join(run, "run.jsonl"), "{}\n");
        await writeFile(path.join(run, "step-001.png"), "png");
        await writeFile(path.join(dir, scenario, "check.txt"), "ok\n");
      }
      const { plan } = await pruneCrashMatrixScreenshots(dir, [
        { name: "after-dequeue", passed: true },
        { name: "after-submit", passed: true },
        { name: "before-submit>verify-after-count", passed: false },
      ]);
      expect(plan.remove).toEqual([path.join("after-dequeue", "worker-evidence", "transfer-1", "step-001.png")]);
      expect(await readdir(path.join(dir, "after-dequeue", "worker-evidence", "transfer-1"))).toEqual(["run.jsonl"]);
      expect((await readdir(path.join(dir, "after-submit", "worker-evidence", "transfer-1"))).sort()).toEqual(["run.jsonl", "step-001.png"]);
      expect((await readdir(path.join(dir, "before-submit__verify-after-count", "worker-evidence", "transfer-1"))).sort()).toEqual(["run.jsonl", "step-001.png"]);
      expect(await readFile(path.join(dir, "screenshots-pruned.txt"), "utf8")).toContain("total before: 3; kept: 2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
