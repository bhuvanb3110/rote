// npx tsx scripts/comment-paths.ts [--write] [--report <file>]  (Step 17b, D90 amendment)
//
// Rewrites the pre-tidy paths (docs/plans/…, docs/REPO_NOTES.md, evidence/step-NN/…) in the CODE's comments through
// docs/history/MOVES.md (the most specific row wins), and proves that nothing but comment text changed. Without
// --write it only reports what it would do.
//
// Which files: every tracked TypeScript / JavaScript file, YAML file, Dockerfile and PowerShell script, except
//   - db/migrations/*.sql (forward-only: never edited once applied, comments included);
//   - scripts/tidy.ts, scripts/lib/tidy.ts and its test (their old paths ARE the move table), and this script, its
//     library and its test (their old paths are examples);
//   - docs/ and evidence/ (Markdown links were rewritten by the tidy itself; logs are records of their time).
// Only comments are read: a path in a string literal (test data, an example in a message) is never touched.
//
// The proof, or nothing is written (the originals are put back and the script exits 1):
//   - TypeScript / JavaScript: the whole tree is emitted by the project's own compiler with --removeComments
//     (`tsc -p tsconfig.typecheck.json`, every file, tests included) before and after; every emitted file must be
//     byte-identical, and every changed file must be one the emit covers. Also the lexer's own check: each file's
//     code with its comments removed is identical.
//   - `#` files: the same number of lines, and every changed line is a full-line `#` comment, outside any YAML block
//     scalar, PowerShell here-string or Dockerfile heredoc, before and after.
// --write refuses a dirty tree, so the before is the commit. Lines listed in LIVE are kept: their paths say what the
// code does today (a default, a usage line), not where a record was.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { lexComments, parseMoves, proveHashCommentsOnly, rewriteHashComments, rewriteTsComments, type FileRewrite, type LiveLines } from "./lib/commentPaths.js";

const WRITE = process.argv.includes("--write");
const reportArg = process.argv.indexOf("--report");
const REPORT = reportArg === -1 ? null : process.argv[reportArg + 1];

/**
 * Comment lines whose old paths describe what the code does TODAY, not where a record was: kept (reviewed by hand in
 * Step 17b; the report lists each as "live"). An `--out` default the code still builds, a usage line that names it,
 * a function's own behaviour.
 */
const LIVE: Record<string, LiveLines> = {
  "scripts/chaos.ts": ["(default evidence/chaos/"], // the --out default: path.join("evidence", "chaos", ...)
  "scripts/evidence-day1-exit.ts": ["(default evidence/fleet-day1-exit/)", "[-- --out evidence/fleet-day1-exit-oracle]"], // OUT's default; the usage line
  "scripts/evidence-transfer-replay.ts": ["Moves the run's evidence folder from evidence/<runId>/"], // collect()'s own behaviour
  "scripts/load-report.ts": ["npm run load-report -- --out evidence/load-test"], // usage; load-test.ts's message gives the same example
  "scripts/load-test.ts": ["npm run load-test -- --out evidence/load-test"], // usage, as its --out error message
  "scripts/mutation-check.ts": ["[--out evidence/mutation-check]"], // usage = the --out default
  "scripts/verify-scenarios.ts": ["[--out evidence/"], // usage = the three --out defaults (OUT)
  "scripts/npm-test-log.ps1": ["# Usage:"], // a usage example
  "scripts/measure-test-run.ps1": ["# Usage:"], // a usage example
};

const EXCLUDED = new Set(["scripts/tidy.ts", "scripts/lib/tidy.ts", "scripts/lib/tidy.test.ts", "scripts/comment-paths.ts", "scripts/lib/commentPaths.ts", "scripts/lib/commentPaths.test.ts"]);
const isTs = (f: string) => /\.(ts|mts|cts|tsx|js|mjs|cjs)$/.test(f);
const isHash = (f: string) => /\.(ya?ml|ps1)$/.test(f) || path.posix.basename(f) === "Dockerfile";

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Every emitted file of a comment-free emit of the whole tree, by relative path. */
function emit(): Map<string, string> {
  const out = mkdtempSync(path.join(os.tmpdir(), "comment-paths-emit-"));
  try {
    execFileSync(process.execPath, [path.join("node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.typecheck.json", "--noEmit", "false", "--removeComments", "--outDir", out], { stdio: "inherit" });
    const files = new Map<string, string>();
    for (const rel of readdirSync(out, { recursive: true, encoding: "utf8" })) {
      const full = path.join(out, rel);
      if (/\.(c|m)?js$/.test(rel)) files.set(rel.split(path.sep).join("/"), readFileSync(full, "utf8"));
    }
    return files;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function main(): void {
  if (WRITE && git(["status", "--porcelain"]).trim() !== "") throw new Error("the tree is not clean: commit or stash first, so the before is a commit");
  const tracked = git(["ls-files"]).split("\n").filter((f) => f !== "");
  const trackedSet = new Set(tracked);
  const folders = new Set<string>();
  for (const f of tracked) for (let d = path.posix.dirname(f); d !== "."; d = path.posix.dirname(d)) folders.add(d);
  const exists = (p: string) => trackedSet.has(p) || folders.has(p);
  const moves = parseMoves(readFileSync(path.join("docs", "history", "MOVES.md"), "utf8"));
  if (moves.length === 0) throw new Error("no moves read from docs/history/MOVES.md");

  const candidates = tracked.filter((f) => !/^(docs|evidence|node_modules|db\/migrations)\//.test(f) && !EXCLUDED.has(f) && (isTs(f) || isHash(f)));
  const rewrites = new Map<string, { before: string; r: FileRewrite }>();
  for (const f of candidates) {
    const before = readFileSync(f, "utf8");
    const live = LIVE[f] ?? [];
    const r = isTs(f) ? rewriteTsComments(before, moves, exists, live) : rewriteHashComments(before, moves, exists, live);
    if (r.comments.length > 0 || r.kept.length > 0) rewrites.set(f, { before, r });
  }
  const changedFiles = [...rewrites].filter(([, { r }]) => r.comments.length > 0);

  // The lexer's own check, and the `#` files' proof, before anything is written.
  const lexerProblems: string[] = [];
  const hashProblems: string[] = [];
  const emitProblems: string[] = [];
  const listProblems: string[] = [];
  for (const [f, { before, r }] of changedFiles) {
    if (isTs(f)) {
      if (lexComments(before).code !== lexComments(r.text).code) lexerProblems.push(`${f}: the code outside comments changed (lexer check)`);
    } else for (const p of proveHashCommentsOnly(before, r.text)) hashProblems.push(`${f}: ${p}`);
  }

  // The report.
  const comments = changedFiles.reduce((s, [, { r }]) => s + r.comments.length, 0);
  const paths = changedFiles.reduce((s, [, { r }]) => s + r.comments.reduce((t, c) => t + c.changed.length, 0), 0);
  const lines: string[] = [];
  lines.push(`comment-paths ${WRITE ? "--write" : "(dry run)"} on ${git(["rev-parse", "--short", "HEAD"]).trim()}`);
  lines.push(`moves read from docs/history/MOVES.md: ${moves.length}; files scanned: ${candidates.length}`);
  lines.push(`rewritten: ${paths} path(s) in ${comments} comment(s) in ${changedFiles.length} file(s)`);
  lines.push("");
  for (const [f, { r }] of changedFiles) for (const c of r.comments) for (const ch of c.changed) lines.push(`  ${f}:${c.line}  ${ch.from} -> ${ch.to}`);
  const kept = [...rewrites].flatMap(([f, { r }]) => r.kept.map((k) => ({ f, ...k })));
  lines.push("");
  lines.push(`kept in comments: ${kept.length} path(s)`);
  const why = { exists: "exists today: a current path", "no move": "no row of MOVES.md maps it", "target missing": "the mapped path does not exist", live: "live: the line describes what the code does today (a default, a usage line)" } as const;
  for (const k of kept) lines.push(`  ${k.f}:${k.line}  ${k.path}  (${why[k.why]})`);
  // A LIVE entry that matched nothing is a stale list: refuse.
  for (const [f, subs] of Object.entries(LIVE)) {
    const text = existsSync(f) ? readFileSync(f, "utf8") : "";
    for (const s of subs) if (!text.includes(s)) listProblems.push(`${f}: the live line "${s}" is not in the file (stale LIVE list)`);
  }

  lines.push("");
  lines.push(`proof (lexer): each changed file's code outside its comments identical: ${lexerProblems.length === 0 ? "ok" : "FAILED"}`);
  lines.push(
    `proof (# files): ${changedFiles.filter(([f]) => isHash(f)).length} file(s); line counts equal, every changed line a full-line comment outside any block: ${hashProblems.length === 0 ? "ok" : "FAILED"}`,
  );
  if (lexerProblems.length === 0 && hashProblems.length === 0 && listProblems.length === 0 && WRITE && changedFiles.length > 0) {
    const tsChanged = changedFiles.filter(([f]) => isTs(f)).map(([f]) => f);
    const before = emit();
    for (const [f, { r }] of changedFiles) writeFileSync(f, r.text);
    const after = emit();
    const covered = new Set([...before.keys()].map((js) => js.replace(/\.(c|m)?js$/, "")));
    for (const f of tsChanged) if (!covered.has(f.replace(/\.(ts|mts|cts|tsx|js|mjs|cjs)$/, ""))) emitProblems.push(`${f}: not covered by the tsconfig.typecheck.json emit`);
    if (before.size === 0) emitProblems.push("the emit produced no files");
    if (before.size !== after.size) emitProblems.push(`the emit's file count changed: ${before.size} -> ${after.size}`);
    for (const [js, text] of before) if (after.get(js) !== text) emitProblems.push(`${js}: the comment-free emit differs`);
    lines.push(
      `proof (TypeScript): a --removeComments emit of the whole tree (tsconfig.typecheck.json, tests included), before and after: ${before.size} files, ` +
        `${emitProblems.length === 0 ? "every one byte-identical" : "DIFFERENT"}; ${tsChanged.length} changed file(s), each covered by the emit`,
    );
    if (emitProblems.length > 0) for (const [f, { before: original }] of changedFiles) writeFileSync(f, original);
  } else lines.push("proof (TypeScript): the emit runs with --write");
  const problems = [...listProblems, ...lexerProblems, ...hashProblems, ...emitProblems];
  const proven = problems.length === 0;
  if (!proven) {
    lines.push("");
    lines.push(`NOT WRITTEN: ${problems.length} problem(s)`);
    for (const p of problems) lines.push(`  ${p}`);
  } else lines.push(WRITE ? "written." : "dry run: nothing written (pass --write).");
  const text = lines.join("\n") + "\n";
  process.stdout.write(text);
  if (REPORT) {
    if (!existsSync(path.dirname(REPORT))) throw new Error(`no folder for --report: ${path.dirname(REPORT)}`);
    writeFileSync(REPORT, text);
  }
  if (!proven) process.exitCode = 1;
}

try {
  main();
} catch (err) {
  console.error(`comment-paths: ${(err as Error).message}`);
  process.exitCode = 1;
}
