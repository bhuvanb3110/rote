// npm run check:links -- every relative link (and image) in README.md, REPORT.md, every .md under docs/ (docs/history/
// included since the repo tidy, D90: its links were rewritten with the moves) and the evidence indexes
// (evidence/README.md, evidence/history/README.md) must point at a file or folder that exists. Links to other sites
// and same-file anchors are not checked. CI's `test` job runs it; the parser is tested in scripts/lib/links.test.ts.
// Prints one line per broken link; exit 1 if there is any.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { extractLinks, isExternal, resolveLink } from "./lib/links.js";

const root = process.cwd();

/** Every .md file under `dir`, repository-relative with forward slashes, sorted. */
function markdownUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...markdownUnder(rel));
    else if (e.isFile() && e.name.endsWith(".md")) out.push(rel);
  }
  return out.sort();
}

const files = [
  "README.md",
  "REPORT.md",
  ...markdownUnder("docs"),
  ...["evidence/README.md", "evidence/history/README.md"].filter((f) => existsSync(path.join(root, f))),
];

try {
  let checked = 0;
  const broken: string[] = [];
  for (const file of files) {
    const abs = path.join(root, file);
    for (const link of extractLinks(readFileSync(abs, "utf8"))) {
      if (isExternal(link.target)) continue;
      checked++;
      if (!existsSync(resolveLink(abs, link.target, root))) broken.push(`${file}:${link.line}  ${link.target}`);
    }
  }
  if (broken.length > 0) {
    console.error(`links: ${broken.length} BROKEN of ${checked} relative links in ${files.length} files\n${broken.map((b) => `  - ${b}`).join("\n")}`);
    process.exitCode = 1;
  } else {
    console.log(`links: OK -- ${checked} relative links in ${files.length} files (README.md, REPORT.md, docs/ with docs/history/, the evidence indexes), every target exists`);
  }
} catch (err) {
  console.error(`links: ERROR -- ${(err as Error).message}`);
  process.exitCode = 1;
}
