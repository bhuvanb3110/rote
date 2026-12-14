// The relative-link check (scripts/check-links.ts): what counts as a link, and where it points.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractLinks, isExternal, resolveLink, stepOrDayName } from "./links.js";

describe("extractLinks", () => {
  it("finds inline links, images and reference definitions, with their line numbers", () => {
    const md = [
      "# Title",
      "See [the design](docs/FLEET_DESIGN.md) and ![a picture](evidence/x.png).",
      "Two on one line: [a](a.md), [b](b/c.md#section).",
      "[ref]: docs/OPERATING.md",
    ].join("\n");
    expect(extractLinks(md)).toEqual([
      { target: "docs/FLEET_DESIGN.md", line: 2 },
      { target: "evidence/x.png", line: 2 },
      { target: "a.md", line: 3 },
      { target: "b/c.md#section", line: 3 },
      { target: "docs/OPERATING.md", line: 4 },
    ]);
  });

  it("drops a title and angle brackets, and keeps balanced parentheses inside a target", () => {
    const md = '[t](docs/A.md "A title") [s](<docs/with space.md>) [p](docs/f(1).md)';
    expect(extractLinks(md).map((l) => l.target)).toEqual(["docs/A.md", "docs/with space.md", "docs/f(1).md"]);
  });

  it("ignores links inside fenced code blocks (``` and ~~~) and inline code spans, on CRLF text too", () => {
    const md = [
      "```",
      "[not](a-link.md)",
      "```",
      "~~~~",
      "[nor](this.md)",
      "~~~~",
      "Code: `[x](code.md)` and ``[y](y.md)``, but [real](real.md).",
    ].join("\r\n");
    expect(extractLinks(md)).toEqual([{ target: "real.md", line: 7 }]);
  });

  it("does not close a fence on a shorter or different marker", () => {
    const md = ["````", "```", "[inside](in.md)", "~~~~", "````", "[after](after.md)"].join("\n");
    expect(extractLinks(md)).toEqual([{ target: "after.md", line: 6 }]);
  });
});

describe("isExternal", () => {
  it("skips other sites, schemes and same-file anchors; keeps relative paths", () => {
    for (const t of ["https://github.com/x", "http://127.0.0.1:3000", "mailto:a@b.c", "//cdn.example/x", "#results", ""]) {
      expect(isExternal(t)).toBe(true);
    }
    for (const t of ["docs/A.md", "./A.md", "../evidence/README.md", "/REPORT.md", "evidence/x.png#frag"]) {
      expect(isExternal(t)).toBe(false);
    }
  });
});

describe("resolveLink", () => {
  const root = path.resolve("/repo");
  it("resolves against the file's folder, or the repository root for a leading /", () => {
    expect(resolveLink(path.join(root, "docs", "OPERATING.md"), "../evidence/README.md", root)).toBe(path.join(root, "evidence", "README.md"));
    expect(resolveLink(path.join(root, "docs", "OPERATING.md"), "/REPORT.md", root)).toBe(path.join(root, "REPORT.md"));
    expect(resolveLink(path.join(root, "README.md"), "docs/FLEET_DESIGN.md", root)).toBe(path.join(root, "docs", "FLEET_DESIGN.md"));
  });

  it("drops the fragment and query and decodes %-escapes", () => {
    expect(resolveLink(path.join(root, "README.md"), "docs/A%20B.md#part?x=1", root)).toBe(path.join(root, "docs", "A B.md"));
    expect(resolveLink(path.join(root, "README.md"), "evidence/chaos?q=1", root)).toBe(path.join(root, "evidence", "chaos"));
  });
});

describe("stepOrDayName (the public docs' rule, D90)", () => {
  it("flags a step or day name in any segment of a linked path", () => {
    expect(stepOrDayName("evidence/history/step-16/crash-matrix/matrix.md")).toBe("step-16");
    expect(stepOrDayName("../evidence/history/chaos/day2-exit/tally.md")).toBe("day2-exit");
    expect(stepOrDayName("evidence/history/fleet-day1-exit/check.txt")).toBe("fleet-day1-exit");
    expect(stepOrDayName("docs/history/plans/step-17.md#built")).toBe("step-17.md");
  });

  it("passes proof paths, words that only contain step or day, and external links", () => {
    expect(stepOrDayName("evidence/proof/crash-matrix-5s-2s/matrix.md")).toBeNull();
    expect(stepOrDayName("evidence/proof/chaos-20-seeds/tally.md")).toBeNull();
    expect(stepOrDayName("docs/steps.md")).toBeNull();
    expect(stepOrDayName("evidence/history/replay-tenant-b/")).toBeNull();
    expect(stepOrDayName("https://example.com/step-1")).toBeNull();
  });
});
