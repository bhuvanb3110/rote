// The relative-link check (scripts/check-links.ts): every relative link in README.md and docs/*.md must point at a
// file or folder that exists. Pure functions here; the CLI reads the files. No dependency: a small Markdown scanner
// that knows what GitHub treats as a link and what it does not (code spans, fenced code blocks).
import path from "node:path";

/** One link found in a Markdown file: its target as written, and the 1-based line it starts on. */
export interface MarkdownLink {
  target: string;
  line: number;
}

/** Remove inline code spans (`…`, ``…``) so a link written as code is not taken as a link. */
function stripCodeSpans(line: string): string {
  return line.replace(/(`+)[\s\S]*?\1/g, (m) => " ".repeat(m.length));
}

/** The target of `(target "title")` / `(<target with spaces>)`: drop the optional title and the angle brackets. */
function cleanTarget(raw: string): string {
  const t = raw.trim();
  if (t.startsWith("<")) {
    const end = t.indexOf(">");
    return end === -1 ? t.slice(1) : t.slice(1, end);
  }
  return t.split(/\s+/)[0] ?? "";
}

/**
 * Every inline link and image (`[text](target)`, `![alt](target)`) and every reference definition (`[id]: target`)
 * outside fenced code blocks and code spans. Autolinks (`<https://…>`) are not relative, so they are not returned.
 */
export function extractLinks(markdown: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  const lines = markdown.split(/\r?\n/);
  let fence: string | null = null;
  lines.forEach((rawLine, i) => {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return;
    }
    if (fence !== null) return;
    const line = stripCodeSpans(rawLine);
    const def = /^\s{0,3}\[[^\]]+\]:\s*(\S+)/.exec(line);
    if (def) {
      links.push({ target: cleanTarget(def[1]!), line: i + 1 });
      return;
    }
    // `](` then the target up to the matching `)`, allowing one level of balanced parentheses inside it.
    const inline = /\]\(((?:[^()\s]|\([^()]*\))+(?:\s+"[^"]*")?|<[^>]*>(?:\s+"[^"]*")?)\)/g;
    for (const m of line.matchAll(inline)) links.push({ target: cleanTarget(m[1]!), line: i + 1 });
  });
  return links;
}

/** True for a link that names another site or scheme, or only an anchor in the same file: nothing on disk to check. */
export function isExternal(target: string): boolean {
  return target === "" || target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}

/**
 * The repository path a relative link points at, the way GitHub resolves it: relative to the file's folder, or to the
 * repository root when it starts with `/`; the `#fragment` and `?query` dropped and %-escapes decoded.
 */
export function resolveLink(fromFile: string, target: string, repoRoot: string): string {
  const bare = target.split("#")[0]!.split("?")[0]!;
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // A stray % is kept as written; the existence check then reports it.
  }
  return decoded.startsWith("/") ? path.join(repoRoot, decoded) : path.join(path.dirname(fromFile), decoded);
}

/**
 * The README rule for public docs (D90): a linked path must not carry a step or day name (`step-16`, `day2-exit`,
 * `fleet-day1-exit`). Returns the offending path segment, or null. External links and anchors are not paths.
 */
export function stepOrDayName(target: string): string | null {
  if (isExternal(target)) return null;
  const bare = target.split("#")[0]!.split("?")[0]!;
  for (const segment of bare.split("/")) if (/(^|[-_.])(step|day)-?\d/i.test(segment)) return segment;
  return null;
}
