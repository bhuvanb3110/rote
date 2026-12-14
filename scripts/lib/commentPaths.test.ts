// scripts/lib/commentPaths.ts (Step 17b, D90 amendment): comments found, strings never; the pre-tidy paths in them
// mapped through the move table, only when the old path is gone and the new one exists; the `#` files' proof.
import { describe, expect, it } from "vitest";
import { hashContentLines, lexComments, parseMoves, proveHashCommentsOnly, rewriteHashComments, rewritePaths, rewriteTsComments } from "./commentPaths.js";

const MOVES = parseMoves(
  [
    "| Old path | New path |",
    "| --- | --- |",
    "| `evidence/step-14/breaker-demo-hard` | `evidence/proof/breaker/demo-hard` |",
    "| `evidence/README.md` | `evidence/history/README.md` |",
    "| `evidence/step-14` | `evidence/history/step-14` |",
    "| `docs/plans` | `docs/history/plans` |",
    "| `docs/REPO_NOTES.md` | `docs/history/REPO_NOTES.md` |",
  ].join("\n"),
);
// The tree today: the new places exist, the old ones do not (but a NEW evidence/README.md does).
const TREE = new Set(["evidence/README.md", "evidence/history/README.md", "evidence/history/step-14", "evidence/proof/breaker/demo-hard", "docs/history/plans", "docs/history/plans/step-14.md", "docs/history/REPO_NOTES.md"]);
const exists = (p: string) => TREE.has(p);

describe("parseMoves", () => {
  it("reads every backticked row of the table, not the header", () => {
    expect(MOVES).toHaveLength(5);
    expect(MOVES[0]).toEqual({ from: "evidence/step-14/breaker-demo-hard", to: "evidence/proof/breaker/demo-hard" });
  });
});

describe("lexComments", () => {
  it("finds line and block comments, and none inside strings, templates or regexes", () => {
    const src = [
      `// one`,
      `const a = "// not a comment"; /* two */`,
      "const t = `/* not ${'// either'} ${`nested ${1 /* three */}`} */`;",
      `const r = /\\/\\/ no [/] comment/g.test(a) ? 1 / 2 : 3; // four`,
      `const d = x / y / z; /** five */`,
      `if (ok) return /re/; // six`,
    ].join("\n");
    const { comments } = lexComments(src);
    expect(comments.map((c) => src.slice(c.start, c.end))).toEqual(["// one", "/* two */", "/* three */", "// four", "/** five */", "// six"]);
  });

  it("its code view drops comments and keeps everything else", () => {
    expect(lexComments('a /* x */ + "b" // y\n').code).toBe('a  + "b" \n');
  });

  it("refuses what it cannot close", () => {
    for (const bad of ['const s = "open', "const t = `open", "/* open", "x = /open\n"]) expect(() => lexComments(bad), bad).toThrow(/unterminated/);
  });
});

describe("rewritePaths", () => {
  it("maps a gone path whose new place exists, the most specific row first; a full stop is not part of it", () => {
    const r = rewritePaths("see docs/plans/step-14.md and evidence/step-14/breaker-demo-hard/check.txt, evidence/step-14.", MOVES, (p) => exists(p) || p.endsWith("check.txt") && p.startsWith("evidence/proof"));
    expect(r.text).toBe("see docs/history/plans/step-14.md and evidence/proof/breaker/demo-hard/check.txt, evidence/history/step-14.");
    expect(r.changed.map((c) => c.from)).toEqual(["docs/plans/step-14.md", "evidence/step-14/breaker-demo-hard/check.txt", "evidence/step-14"]);
  });

  it("keeps a path that exists today (the NEW evidence/README.md), one no row maps, and one whose target is missing", () => {
    const r = rewritePaths("evidence/README.md; evidence/step-NN/x; evidence/step-14/gone.txt; docs/history/plans/a.md", MOVES, exists);
    expect(r.text).toBe("evidence/README.md; evidence/step-NN/x; evidence/step-14/gone.txt; docs/history/plans/a.md");
    expect(r.kept).toEqual([
      { path: "evidence/README.md", why: "exists" },
      { path: "evidence/step-NN/x", why: "no move" },
      { path: "evidence/step-14/gone.txt", why: "target missing" },
    ]);
  });

  it("never matches inside a longer path or word", () => {
    expect(rewritePaths("my-evidence/step-14 x.evidence/step-14 docs/history/plans", MOVES, exists).changed).toEqual([]);
  });
});

describe("rewriteTsComments", () => {
  it("rewrites comments only: the same path in a string stays", () => {
    const src = `// From docs/plans/step-14.md\nconst p = "docs/plans/step-14.md"; /* evidence/step-14 */\n`;
    const r = rewriteTsComments(src, MOVES, exists);
    expect(r.text).toBe(`// From docs/history/plans/step-14.md\nconst p = "docs/plans/step-14.md"; /* evidence/history/step-14 */\n`);
    expect(r.comments).toEqual([
      { line: 1, changed: [{ from: "docs/plans/step-14.md", to: "docs/history/plans/step-14.md" }] },
      { line: 2, changed: [{ from: "evidence/step-14", to: "evidence/history/step-14" }] },
    ]);
    expect(lexComments(r.text).code).toBe(lexComments(src).code);
  });

  it("keeps a live line (a default the code still builds), and still rewrites the record on the next line", () => {
    const src = `// --out (default evidence/step-14/x/)\n// Step 14's run is in evidence/step-14/.\nconst OUT = path.join("evidence", "step-14");\n`;
    const r = rewriteTsComments(src, MOVES, exists, ["(default evidence/step-14/"]);
    expect(r.text).toBe(`// --out (default evidence/step-14/x/)\n// Step 14's run is in evidence/history/step-14/.\nconst OUT = path.join("evidence", "step-14");\n`);
    expect(r.kept).toEqual([{ line: 1, path: "evidence/step-14/x/", why: "live" }]);
  });
});

describe("the `#` files", () => {
  const yaml = ["# from docs/plans/step-14.md", "steps:", "  - run: |", "      # evidence/step-14 (a shell comment: YAML content)", "      echo hi", "  # evidence/step-14 again", "  - run: echo"].join("\n");

  it("keeps a live `#` line (a usage example)", () => {
    const r = rewriteHashComments("# Usage: x -Log evidence/step-14/<n>.txt\n# see evidence/step-14", MOVES, exists, ["# Usage:"]);
    expect(r.text).toBe("# Usage: x -Log evidence/step-14/<n>.txt\n# see evidence/history/step-14");
  });

  it("rewrites full-line comments, never a `#` line inside a YAML block scalar", () => {
    const r = rewriteHashComments(yaml, MOVES, exists);
    expect(r.text.split("\n")).toEqual(["# from docs/history/plans/step-14.md", "steps:", "  - run: |", "      # evidence/step-14 (a shell comment: YAML content)", "      echo hi", "  # evidence/history/step-14 again", "  - run: echo"]);
    expect(proveHashCommentsOnly(yaml, r.text)).toEqual([]);
  });

  it("knows a PowerShell here-string and a Dockerfile heredoc are content", () => {
    expect([...hashContentLines(["$x = @'", "# inside", "'@", "# outside"])]).toEqual([1, 2]);
    expect([...hashContentLines(["RUN <<EOF", "# inside", "EOF", "# outside"])]).toEqual([1, 2]);
  });

  it("the proof refuses a changed code line, a changed block line, or a changed line count", () => {
    expect(proveHashCommentsOnly("a: 1\n# c", "a: 2\n# c")).toEqual(["line 1 changed outside a full-line comment"]);
    expect(proveHashCommentsOnly(yaml, yaml.replace("(a shell", "(the shell"))).toEqual(["line 4 changed outside a full-line comment"]);
    expect(proveHashCommentsOnly("# a", "# a\n# b")).toEqual(["line count changed: 1 -> 2"]);
  });
});
