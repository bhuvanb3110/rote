// npm run check:links -- every relative link (and image) in README.md and docs/*.md must point at a file or folder
// that exists. docs/plans/ is not checked: the plans are a dated record and keep the paths of their time. Links to
// other sites and same-file anchors are not checked. CI's `test` job runs it; the parser is tested in
// scripts/lib/links.test.ts. Prints one line per broken link; exit 1 if there is any.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { extractLinks, isExternal, resolveLink } from "./lib/links.js";

const root = process.cwd();
const files = [
  "README.md",
  ...readdirSync(path.join(root, "docs"), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => `docs/${e.name}`)
    .sort(),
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
    console.log(`links: OK -- ${checked} relative links in ${files.length} files (${files.join(", ")}), every target exists`);
  }
} catch (err) {
  console.error(`links: ERROR -- ${(err as Error).message}`);
  process.exitCode = 1;
}
