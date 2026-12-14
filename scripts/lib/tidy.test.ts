// The tidy's pure parts (scripts/lib/tidy.ts, D90): the move table and the link rewriting.
import { describe, expect, it } from "vitest";
import { checkMoves, mapPath, rewriteMarkdownLinks, rewriteTarget, unmapPath, type Move } from "./tidy.js";

const MOVES: Move[] = [
  { from: "evidence/step-14/breaker-demo-hard", to: "evidence/proof/breaker/demo-hard" },
  { from: "evidence/step-14", to: "evidence/history/step-14" },
  { from: "evidence/load-test", to: "evidence/proof/load-test" },
  { from: "evidence/README.md", to: "evidence/history/README.md" },
  { from: "docs/plans", to: "docs/history/plans" },
  { from: "docs/REPO_NOTES.md", to: "docs/history/REPO_NOTES.md" },
];

describe("mapPath / unmapPath", () => {
  it("the most specific move wins; a path no move covers is unchanged", () => {
    expect(mapPath("evidence/step-14/breaker-demo-hard/check.txt", MOVES)).toBe("evidence/proof/breaker/demo-hard/check.txt");
    expect(mapPath("evidence/step-14/README.md", MOVES)).toBe("evidence/history/step-14/README.md");
    expect(mapPath("evidence/step-14", MOVES)).toBe("evidence/history/step-14");
    expect(mapPath("evidence/step-14x/a", MOVES)).toBe("evidence/step-14x/a");
    expect(mapPath("README.md", MOVES)).toBe("README.md");
  });

  it("unmapPath inverts it", () => {
    for (const p of ["evidence/step-14/breaker-demo-hard/check.txt", "evidence/step-14/README.md", "docs/plans/step-03.md", "docs/FLEET_DESIGN.md"]) {
      expect(unmapPath(mapPath(p, MOVES), MOVES)).toBe(p);
    }
  });

  it("checkMoves finds a source moved twice and a destination used twice", () => {
    expect(checkMoves(MOVES)).toEqual([]);
    expect(checkMoves([...MOVES, { from: "evidence/load-test", to: "x" }, { from: "y", to: "evidence/proof/load-test" }])).toEqual([
      "evidence/load-test is moved twice",
      "evidence/proof/load-test is a destination twice",
    ]);
  });
});

describe("rewriteTarget", () => {
  it("an unmoved file linking a moved target", () => {
    expect(rewriteTarget("evidence/step-14/breaker-demo-hard/check.txt", "README.md", "README.md", MOVES)).toBe("evidence/proof/breaker/demo-hard/check.txt");
    expect(rewriteTarget("../evidence/load-test/summary.md#every-run", "docs/FLEET_DESIGN.md", "docs/FLEET_DESIGN.md", MOVES)).toBe("../evidence/proof/load-test/summary.md#every-run");
  });

  it("a moved file linking an unmoved target: one level deeper", () => {
    expect(rewriteTarget("../../docs/FLEET_DESIGN.md", "evidence/step-14/README.md", "evidence/history/step-14/README.md", MOVES)).toBe("../../../docs/FLEET_DESIGN.md");
    expect(rewriteTarget("../DECISIONS.md", "docs/plans/step-16.md", "docs/history/plans/step-16.md", MOVES)).toBe("../../DECISIONS.md");
  });

  it("a moved file linking a sibling that moved with it is unchanged", () => {
    expect(rewriteTarget("step-15.md", "docs/plans/step-16.md", "docs/history/plans/step-16.md", MOVES)).toBeNull();
    expect(rewriteTarget("breaker-demo-hard/", "evidence/step-14/README.md", "evidence/history/step-14/README.md", MOVES)).toBe("../../proof/breaker/demo-hard/");
  });

  it("keeps a trailing slash, a leading ./, a query; leaves external, anchor-only and outside-the-repo links", () => {
    expect(rewriteTarget("./evidence/load-test/", "README.md", "README.md", MOVES)).toBe("./evidence/proof/load-test/");
    expect(rewriteTarget("evidence/load-test?x=1", "README.md", "README.md", MOVES)).toBe("evidence/proof/load-test?x=1");
    expect(rewriteTarget("https://example.com/evidence/load-test", "README.md", "README.md", MOVES)).toBeNull();
    expect(rewriteTarget("#results", "README.md", "README.md", MOVES)).toBeNull();
    expect(rewriteTarget("../outside.md", "README.md", "README.md", MOVES)).toBeNull();
    expect(rewriteTarget("/evidence/load-test/summary.md", "docs/OPERATING.md", "docs/OPERATING.md", MOVES)).toBe("/evidence/proof/load-test/summary.md");
  });

  it("a %-escaped target is mapped decoded and written escaped", () => {
    expect(rewriteTarget("evidence/load-test/a%20b.md", "README.md", "README.md", MOVES)).toBe("evidence/proof/load-test/a%20b.md");
  });
});

describe("rewriteMarkdownLinks", () => {
  it("rewrites inline links, images and reference definitions; leaves code spans and fenced blocks", () => {
    const md = [
      "See [the summary](evidence/load-test/summary.md) and ![chart](evidence/load-test/throughput.svg \"Throughput\").",
      "In code: `[x](evidence/load-test/summary.md)` stays.",
      "```",
      "[y](evidence/load-test/summary.md)",
      "```",
      "[ref]: evidence/step-14/breaker-demo-hard/check.txt",
      "Two on a line: [a](evidence/step-14/x.txt), [b](<evidence/load-test/summary.md> \"t\").",
    ].join("\r\n");
    const { text, changed } = rewriteMarkdownLinks(md, "README.md", "README.md", MOVES);
    expect(changed).toBe(5);
    expect(text.split("\r\n")).toEqual([
      "See [the summary](evidence/proof/load-test/summary.md) and ![chart](evidence/proof/load-test/throughput.svg \"Throughput\").",
      "In code: `[x](evidence/load-test/summary.md)` stays.",
      "```",
      "[y](evidence/load-test/summary.md)",
      "```",
      "[ref]: evidence/proof/breaker/demo-hard/check.txt",
      "Two on a line: [a](evidence/history/step-14/x.txt), [b](<evidence/proof/load-test/summary.md> \"t\").",
    ]);
  });

  it("a file with nothing to change comes back byte for byte", () => {
    const md = "# Title\n\n[ok](docs/FLEET_DESIGN.md) and [web](https://example.com).\n";
    expect(rewriteMarkdownLinks(md, "README.md", "README.md", MOVES)).toEqual({ text: md, changed: 0 });
  });
});
