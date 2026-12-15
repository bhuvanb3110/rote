// The pure parts of scripts/comment-paths.ts (Step 17b, D90 amendment): find the comments of a source file, and rewrite
// the pre-tidy paths in them through docs/history/MOVES.md. Nothing here touches the disk.
//
// TypeScript comments are found by a small lexer (strings, template literals with nested `${}`, regex literals,
// line and block comments). The lexer is not the proof: the script proves each rewrite by the project's own
// compiler (a `--removeComments` emit before and after must be identical), so a lexer mistake can only make the
// script refuse, never let a code change through.
import { mapPath, type Move } from "./tidy.js";

/** The move table of docs/history/MOVES.md: every "| `old` | `new` |" row. */
export function parseMoves(markdown: string): Move[] {
  const moves: Move[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*$/.exec(line);
    if (m) moves.push({ from: m[1]!, to: m[2]! });
  }
  return moves;
}

/** A comment's [start, end) in its source. */
export interface Range {
  start: number;
  end: number;
}

const REGEX_AFTER_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/**
 * The comments of a TypeScript / JavaScript source, and its code with every comment removed (the lexer's own
 * self-check: a rewrite must leave that code identical). Throws on an unterminated string, template, regex or comment.
 */
export function lexComments(src: string): { comments: Range[]; code: string } {
  const comments: Range[] = [];
  let code = "";
  // What `/` means depends on the token before it: after a value it divides, elsewhere it starts a regex.
  let prev: "none" | "value" | "word" | "punct" = "none";
  let prevWord = "";
  // `{` of code ("brace") or `${` of a template ("template"): a `}` closes the innermost.
  const stack: Array<"brace" | "template"> = [];
  let i = 0;
  const n = src.length;
  const fail = (what: string): never => {
    throw new Error(`lexComments: unterminated ${what} at offset ${i}`);
  };

  /** Scans template text from i (just past "`" or a closing "}") to its end "`" or a "${"; returns which. */
  const templateText = (): "end" | "expr" => {
    for (;;) {
      if (i >= n) fail("template literal");
      const c = src[i]!;
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") {
        i += 1;
        return "end";
      }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        return "expr";
      }
      i += 1;
    }
  };

  while (i < n) {
    const c = src[i]!;
    const start = i;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "﻿") {
      i += 1;
      code += c === "\n" ? "\n" : " ";
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      comments.push({ start, end: i });
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      if (close === -1) fail("block comment");
      i = close + 2;
      comments.push({ start, end: i });
      continue;
    }
    if (c === '"' || c === "'") {
      i += 1;
      while (i < n && src[i] !== c) {
        if (src[i] === "\\") i += 1;
        else if (src[i] === "\n") fail("string");
        i += 1;
      }
      if (i >= n) fail("string");
      i += 1;
      prev = "value";
    } else if (c === "`") {
      i += 1;
      if (templateText() === "expr") stack.push("template");
      prev = "value";
    } else if (c === "}" && stack.at(-1) === "template") {
      stack.pop();
      i += 1;
      if (templateText() === "expr") stack.push("template");
      prev = "value";
    } else if (c === "/" && (prev === "none" || prev === "punct" || (prev === "word" && REGEX_AFTER_WORDS.has(prevWord)))) {
      i += 1;
      let inClass = false;
      for (;;) {
        if (i >= n || src[i] === "\n") fail("regex literal");
        const r = src[i]!;
        if (r === "\\") i += 1;
        else if (r === "[") inClass = true;
        else if (r === "]") inClass = false;
        else if (r === "/" && !inClass) break;
        i += 1;
      }
      i += 1;
      while (i < n && /[a-z]/i.test(src[i]!)) i += 1;
      prev = "value";
    } else if (/[A-Za-z_$\u0080-￿]/.test(c)) {
      while (i < n && /[\w$\u0080-￿]/.test(src[i]!)) i += 1;
      prevWord = src.slice(start, i);
      prev = REGEX_AFTER_WORDS.has(prevWord) ? "word" : "value";
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      while (i < n && /[\w.]/.test(src[i]!)) i += 1;
      prev = "value";
    } else {
      i += 1;
      if (c === "{") stack.push("brace");
      else if (c === "}") stack.pop();
      // After ) ] } a `/` divides (a regex right after a block's `}` would be refused by the proof, never missed).
      prev = c === ")" || c === "]" || c === "}" ? "value" : "punct";
    }
    code += src.slice(start, i);
  }
  return { comments, code };
}

/** One path rewritten in a comment. */
export interface PathChange {
  from: string;
  to: string;
}

/** One path left as it was, and why. "live": its line describes what the code does today (a default, a usage line). */
export interface PathKept {
  path: string;
  why: "exists" | "no move" | "target missing" | "live";
}

/**
 * Lines of a file whose paths describe what the code does TODAY (an `--out` default, a usage line, a function's
 * behaviour), not a record of where something was: the line's text contains one of these. Kept as they are.
 */
export type LiveLines = readonly string[];

// A pre-tidy path: under docs/plans/, docs/REPO_NOTES.md, or under evidence/. Not preceded by a word character, `.`
// or `-` (so `docs/history/plans/` and `my-evidence/` never match).
const OLD_PATH_RE = /(?<![\w.-])(?:docs\/plans(?:\/[\w.\-/]*)?|docs\/REPO_NOTES\.md|evidence\/[\w.\-/]*)/g;

/**
 * Rewrites the pre-tidy paths in one piece of comment text. A path is rewritten only when it no longer exists
 * (`exists`: a tracked file, or a folder holding one) and the path the move table gives does; anything else is kept and
 * reported. Trailing `.` (a sentence's full stop) is not part of a path.
 */
export function rewritePaths(text: string, moves: readonly Move[], exists: (p: string) => boolean, live = false): { text: string; changed: PathChange[]; kept: PathKept[] } {
  const changed: PathChange[] = [];
  const kept: PathKept[] = [];
  const out = text.replace(OLD_PATH_RE, (whole) => {
    const p = whole.replace(/\.+$/, "");
    const tail = whole.slice(p.length);
    const bare = p.replace(/\/+$/, "");
    if (live && mapPath(p, moves) !== p) {
      kept.push({ path: p, why: "live" });
      return whole;
    }
    if (exists(bare)) {
      kept.push({ path: p, why: "exists" });
      return whole;
    }
    const to = mapPath(p, moves);
    if (to === p) {
      kept.push({ path: p, why: "no move" });
      return whole;
    }
    if (!exists(to.replace(/\/+$/, ""))) {
      kept.push({ path: p, why: "target missing" });
      return whole;
    }
    changed.push({ from: p, to });
    return to + tail;
  });
  return { text: out, changed, kept };
}

/** A rewrite of one file: the new text, and each comment changed (1-based line of its start). */
export interface FileRewrite {
  text: string;
  comments: Array<{ line: number; changed: PathChange[] }>;
  kept: Array<{ line: number } & PathKept>;
}

const lineOf = (src: string, offset: number) => src.slice(0, offset).split("\n").length;

/** Is this line one of the file's live lines (LiveLines)? */
const isLive = (line: string, live: LiveLines) => live.some((s) => line.includes(s));

/** Rewrites the paths in a TypeScript / JavaScript file's comments, and only there; line by line, so a live line is kept. */
export function rewriteTsComments(src: string, moves: readonly Move[], exists: (p: string) => boolean, live: LiveLines = []): FileRewrite {
  const { comments } = lexComments(src);
  let text = "";
  let at = 0;
  const changes: FileRewrite["comments"] = [];
  const kept: FileRewrite["kept"] = [];
  // The full source line of each of a comment's lines decides "live" (a `//` comment's line can hold code too).
  const srcLines = src.split("\n");
  for (const c of comments) {
    const first = lineOf(src, c.start);
    const parts = src.slice(c.start, c.end).split("\n");
    const out = parts.map((part, k) => {
      const line = first + k;
      const r = rewritePaths(part, moves, exists, isLive(srcLines[line - 1] ?? "", live));
      if (r.changed.length > 0) changes.push({ line, changed: r.changed });
      for (const kp of r.kept) kept.push({ line, ...kp });
      return r.text;
    });
    text += src.slice(at, c.start) + out.join("\n");
    at = c.end;
  }
  return { text: text + src.slice(at), comments: changes, kept };
}

/**
 * Rewrites the paths in a file's full-line `#` comments (YAML, a Dockerfile, PowerShell), and only there. A `#` line
 * inside a YAML block scalar (`key: |`), a PowerShell here-string (`@'` ... `'@`) or a Dockerfile heredoc (`<<WORD`) is
 * content, not a comment, and is never touched.
 */
export function rewriteHashComments(src: string, moves: readonly Move[], exists: (p: string) => boolean, live: LiveLines = []): FileRewrite {
  const lines = src.split("\n");
  const changes: FileRewrite["comments"] = [];
  const kept: FileRewrite["kept"] = [];
  const content = hashContentLines(lines);
  const out = lines.map((line, idx) => {
    if (content.has(idx) || !/^\s*#/.test(line)) return line;
    const r = rewritePaths(line, moves, exists, isLive(line, live));
    if (r.changed.length > 0) changes.push({ line: idx + 1, changed: r.changed });
    for (const k of r.kept) kept.push({ line: idx + 1, ...k });
    return r.text;
  });
  return { text: out.join("\n"), comments: changes, kept };
}

/** Indexes of the lines that are content of a YAML block scalar, a PowerShell here-string or a Dockerfile heredoc. */
export function hashContentLines(lines: readonly string[]): Set<number> {
  const content = new Set<number>();
  const indent = (l: string) => l.length - l.trimStart().length;
  let block: { kind: "yaml"; indent: number } | { kind: "until"; end: RegExp } | null = null;
  lines.forEach((raw, idx) => {
    const line = raw.replace(/\r$/, "");
    if (block?.kind === "yaml") {
      if (line.trim() === "" || indent(line) > block.indent) {
        content.add(idx);
        return;
      }
      block = null;
    } else if (block?.kind === "until") {
      content.add(idx);
      if (block.end.test(line)) block = null;
      return;
    }
    if (/^\s*#/.test(line)) return;
    if (/(?:^|[:\s-])[|>][-+0-9]*\s*(?:#.*)?$/.test(line)) block = { kind: "yaml", indent: indent(line) };
    else if (/@['"]\s*$/.test(line)) block = { kind: "until", end: /^['"]@/ };
    else {
      const h = /<<-?\s*["']?(\w+)["']?/.exec(line);
      if (h) block = { kind: "until", end: new RegExp(`^\\s*${h[1]}\\s*$`) };
    }
  });
  return content;
}

/**
 * The proof for a `#`-comment file: the same number of lines, and every line that differs is a full-line `#` comment
 * outside any block (before and after). Empty: proven.
 */
export function proveHashCommentsOnly(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length !== b.length) return [`line count changed: ${a.length} -> ${b.length}`];
  const contentA = hashContentLines(a);
  const contentB = hashContentLines(b);
  const problems: string[] = [];
  a.forEach((line, idx) => {
    if (line === b[idx]) return;
    const comment = (l: string, content: Set<number>) => !content.has(idx) && /^\s*#/.test(l);
    if (!comment(line, contentA) || !comment(b[idx]!, contentB)) problems.push(`line ${idx + 1} changed outside a full-line comment`);
  });
  return problems;
}
