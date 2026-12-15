// D93: every default output folder is under the git-ignored evidence/runs/, built by defaultRunDir.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultRunDir, RUNS_DIR } from "./runs.js";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** Non-test TypeScript under scripts/ and src/, as repo-relative paths. */
function sourceFiles(): string[] {
  const out: string[] = [];
  for (const top of ["scripts", "src"]) {
    for (const rel of readdirSync(path.join(ROOT, top), { recursive: true, encoding: "utf8" })) {
      const f = `${top}/${rel.split(path.sep).join("/")}`;
      if (f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("scripts/mutations/")) out.push(f);
    }
  }
  return out.sort();
}

describe("defaultRunDir (D93)", () => {
  it("builds evidence/runs/<script>/<parts...>", () => {
    expect(RUNS_DIR).toBe(path.join("evidence", "runs"));
    expect(defaultRunDir("chaos", "t-seed-1")).toBe(path.join("evidence", "runs", "chaos", "t-seed-1"));
    expect(defaultRunDir("mutation-check")).toBe(path.join("evidence", "runs", "mutation-check"));
    expect(defaultRunDir("cli")).toBe(path.join("evidence", "runs", "cli"));
  });

  it("refuses a name that is not a script's, and a part that would leave the script's folder", () => {
    for (const bad of ["", "Chaos", "evidence:day1", "../proof", "a/b", "-x"]) expect(() => defaultRunDir(bad), bad).toThrow(/not a script name/);
    for (const bad of ["", "..", "../x", path.resolve("/abs")]) expect(() => defaultRunDir("chaos", bad), bad).toThrow(/not a folder name/);
  });

  it("is ignored by git, so a run never shows as untracked", () => {
    for (const p of ["evidence/runs/chaos/2026-12-14T00-00-00-000Z-seed-1/check.txt", "evidence/runs/cli/run-1/step-001.png"]) {
      // check-ignore exits 0 when the path is ignored, 1 when it is not (execFileSync throws on 1).
      expect(execFileSync("git", ["check-ignore", "-q", "--no-index", p], { cwd: ROOT, stdio: "pipe" }).toString()).toBe("");
    }
    // evidence/ itself, proof/ and history/ are not ignored.
    for (const p of ["evidence/README.md", "evidence/proof/x.txt", "evidence/history/x.txt"]) {
      expect(() => execFileSync("git", ["check-ignore", "-q", "--no-index", p], { cwd: ROOT, stdio: "pipe" }), p).toThrow();
    }
  });

  it("is the only way a script or module builds a folder under evidence/ (no path.join/resolve(..., \"evidence\", ...))", () => {
    const pattern = /path\.(join|resolve)\(([^()]*?,\s*)?["'`]evidence["'`]\s*,/;
    const offenders = sourceFiles()
      .filter((f) => f !== "src/evidence/runs.ts")
      .flatMap((f) =>
        readFileSync(path.join(ROOT, f), "utf8")
          .split(/\r?\n/)
          .map((line, i) => ({ line, at: `${f}:${i + 1}` }))
          .filter(({ line }) => pattern.test(line) && !/^\s*\/\//.test(line))
          .map(({ at }) => at),
      );
    expect(offenders).toEqual([]);
  });

  it("the guard's pattern catches the shapes the old defaults had", () => {
    const pattern = /path\.(join|resolve)\(([^()]*?,\s*)?["'`]evidence["'`]\s*,/;
    expect(pattern.test(`const OUT = argValue("out") ?? path.join("evidence", "chaos", stamp);`)).toBe(true);
    expect(pattern.test(`path.resolve(ROOT, "evidence", "mutation-check")`)).toBe(true);
    expect(pattern.test(`const evidence = await bytesUnder(path.join(clone, "evidence"));`)).toBe(false);
  });
});
