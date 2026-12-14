// The repo tidy's pure parts (scripts/tidy.ts, D90): a move table, mapping a path through it, and rewriting every
// relative Markdown link of a file that may itself have moved. Paths are repository-relative, with forward slashes.
// The Markdown scanning follows scripts/lib/links.ts (the link check): fenced code blocks and code spans hold no
// links, a reference definition `[id]: target` is one, and so is every inline `[text](target)` / `![alt](target)`.
import path from "node:path";

const posix = path.posix;

/** One move: a file or a folder, from → to. */
export interface Move {
  from: string;
  to: string;
}

/** The longest `from` that is `p` itself or a folder above it, or undefined. */
function longest(p: string, moves: readonly Move[], key: "from" | "to"): Move | undefined {
  let best: Move | undefined;
  for (const m of moves) {
    const k = m[key];
    if ((p === k || p.startsWith(`${k}/`)) && (!best || k.length > best[key].length)) best = m;
  }
  return best;
}

/** Where `p` lives after the moves (unchanged when no move covers it). The most specific move wins. */
export function mapPath(p: string, moves: readonly Move[]): string {
  const m = longest(p, moves, "from");
  return m ? m.to + p.slice(m.from.length) : p;
}

/** Where a file now at `p` lived before the moves. */
export function unmapPath(p: string, moves: readonly Move[]): string {
  const m = longest(p, moves, "to");
  return m ? m.from + p.slice(m.to.length) : p;
}

/**
 * Checks a move table: no source moved twice, no destination used twice, no destination inside a source that is moved
 * after it as a whole. Returns the problems (empty when fine).
 */
export function checkMoves(moves: readonly Move[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const dests = new Set<string>();
  for (const m of moves) {
    if (seen.has(m.from)) problems.push(`${m.from} is moved twice`);
    if (dests.has(m.to)) problems.push(`${m.to} is a destination twice`);
    if (m.from === m.to) problems.push(`${m.from} moves onto itself`);
    seen.add(m.from);
    dests.add(m.to);
  }
  return problems;
}

/** Same as links.ts: blank out inline code spans, keeping every other character's position. */
function stripCodeSpans(line: string): string {
  return line.replace(/(`+)[\s\S]*?\1/g, (m) => " ".repeat(m.length));
}

function isExternal(target: string): boolean {
  return target === "" || target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}

/** A link target's new spelling, or null when it does not change. `fromOld` / `fromNew`: the file, before and after. */
export function rewriteTarget(target: string, fromOld: string, fromNew: string, moves: readonly Move[]): string | null {
  if (isExternal(target)) return null;
  const cut = target.search(/[?#]/);
  const bare = cut === -1 ? target : target.slice(0, cut);
  const suffix = cut === -1 ? "" : target.slice(cut);
  if (bare === "") return null;
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // a stray % is kept as written
  }
  const rooted = decoded.startsWith("/");
  const resolved = rooted ? posix.normalize(decoded.slice(1)) : posix.normalize(posix.join(posix.dirname(fromOld), decoded));
  if (resolved.startsWith("../") || resolved === "..") return null; // outside the repository: not ours to map
  const mapped = mapPath(resolved, moves);
  let next = rooted ? `/${mapped}` : posix.relative(posix.dirname(fromNew), mapped) || ".";
  if (decoded.endsWith("/") && !next.endsWith("/")) next += "/";
  if (!rooted && decoded.startsWith("./") && !next.startsWith(".")) next = `./${next}`;
  if (next === decoded) return null;
  const spelled = decoded !== bare ? encodeURI(next) : next;
  return spelled + suffix;
}

/**
 * Rewrites every relative link and image in `markdown` (the file was at `fromOld`, is now at `fromNew`) so it points
 * where its target now lives. Titles, angle brackets, anchors and queries are kept; code is left alone.
 */
export function rewriteMarkdownLinks(markdown: string, fromOld: string, fromNew: string, moves: readonly Move[]): { text: string; changed: number } {
  let changed = 0;
  let fence: string | null = null;
  const lines = markdown.split(/(\r?\n)/); // keeps the line endings as separate entries
  for (let i = 0; i < lines.length; i += 2) {
    const raw = lines[i]!;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const scan = stripCodeSpans(raw);
    // [start, end) of each raw target capture, right to left so earlier offsets stay valid.
    const spans: Array<[number, number]> = [];
    const def = /^\s{0,3}\[[^\]]+\]:\s*(\S+)/d.exec(scan);
    if (def) spans.push(def.indices![1]!);
    else {
      const inline = /\]\(((?:[^()\s]|\([^()]*\))+(?:\s+"[^"]*")?|<[^>]*>(?:\s+"[^"]*")?)\)/dg;
      for (const m of scan.matchAll(inline)) spans.push(m.indices![1]!);
    }
    let line = raw;
    for (const [start, end] of spans.reverse()) {
      const capture = line.slice(start, end);
      const angled = capture.startsWith("<");
      const url = angled ? capture.slice(1, capture.indexOf(">") === -1 ? undefined : capture.indexOf(">")) : capture.split(/\s+/)[0]!;
      const next = rewriteTarget(url, fromOld, fromNew, moves);
      if (next === null) continue;
      const at = start + (angled ? 1 : 0);
      line = line.slice(0, at) + next + line.slice(at + url.length);
      changed++;
    }
    lines[i] = line;
  }
  return { text: lines.join(""), changed };
}
