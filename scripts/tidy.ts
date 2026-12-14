// npm run tidy (Step 17, D90; the plan in docs/plans/day4-roadmap.md "Scope changes"): the repo tidy, MOVES ONLY.
//
//   1. evidence/proof/: only what the README and docs/FLEET_DESIGN.md cite, renamed without step or day names
//      (PROOF_MOVES below). evidence/history/: every other top-level entry of evidence/, names unchanged (computed,
//      so nothing is left behind). docs/history/: the plans and REPO_NOTES (DOC_MOVES). DECISIONS.md stays.
//   2. Every move is a `git mv`, so history follows each file. Nothing is deleted.
//   3. Every relative Markdown link and image in every tracked .md file is rewritten (scripts/lib/tidy.ts): resolved
//      from its file's old place, mapped through the table, written relative to the file's new place. Files whose
//      links do not change are not touched.
//   4. docs/history/MOVES.md: the whole table, so a path in an older record (a commit message, a code comment) can
//      still be followed.
//
// Refuses a tree with uncommitted tracked changes or untracked files under evidence/ or docs/, a table with a source
// moved twice, a source that does not exist, or a destination that does. Stages everything; commits nothing.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkMoves, mapPath, rewriteMarkdownLinks, unmapPath, type Move } from "./lib/tidy.js";

const run = promisify(execFile);
const git = async (args: string[]) => (await run("git", args, { maxBuffer: 64 * 1024 * 1024 })).stdout;

/** The folders and files the README and FLEET_DESIGN cite, and their names in evidence/proof/. Most specific first. */
const PROOF_MOVES: Move[] = [
  { from: "evidence/chaos/day2-exit-final", to: "evidence/proof/chaos-20-seeds" },
  { from: "evidence/step-11/day2-exit-final-check.txt", to: "evidence/proof/chaos-20-seeds-recount/recount.txt" },
  { from: "evidence/step-11/check-day2-exit-final.mjs", to: "evidence/proof/chaos-20-seeds-recount/recount.mjs" },
  { from: "evidence/crash-matrix/step-10-production-30-10", to: "evidence/proof/crash-matrix-30s-10s" },
  { from: "evidence/step-16/crash-matrix", to: "evidence/proof/crash-matrix-5s-2s" },
  { from: "evidence/step-14/breaker-demo-hard", to: "evidence/proof/breaker/demo-hard" },
  { from: "evidence/step-14/breaker-demo-hard-no-breaker", to: "evidence/proof/breaker/demo-hard-no-breaker" },
  { from: "evidence/step-14/breaker-demo-drift", to: "evidence/proof/breaker/demo-drift" },
  { from: "evidence/step-14/chaos-standard-seed-14", to: "evidence/proof/breaker/chaos-standard-seed-14" },
  { from: "evidence/step-14/chaos-bank-fault-kills-seed-14", to: "evidence/proof/breaker/chaos-bank-fault-kills-seed-14" },
  { from: "evidence/load-test", to: "evidence/proof/load-test" },
  { from: "evidence/zombie-window-limit", to: "evidence/proof/zombie-window-limit" },
  { from: "evidence/settle-vs-history-lag", to: "evidence/proof/settle-vs-history-lag" },
  { from: "evidence/verify-bank-outage-30s", to: "evidence/proof/verify-bank-outage-30s" },
  { from: "evidence/chaos/bank-fault-kills-seed-41379566", to: "evidence/proof/bank-fault-kills-seed-41379566" },
  { from: "evidence/chaos/bank-fault-kills-seed-41379566-after-d57", to: "evidence/proof/bank-fault-kills-seed-41379566-after-fix" },
  { from: "evidence/step-13c/chaos-telemetry-stopped-seed-2079684057", to: "evidence/proof/telemetry-failure/chaos-telemetry-stopped-seed-2079684057" },
  { from: "evidence/step-13a/crash-matrix-telemetry-dead", to: "evidence/proof/telemetry-failure/crash-matrix-telemetry-dead" },
];

const DOC_MOVES: Move[] = [
  { from: "docs/plans", to: "docs/history/plans" },
  { from: "docs/REPO_NOTES.md", to: "docs/history/REPO_NOTES.md" },
];

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  if ((await git(["status", "--porcelain", "--untracked-files=no"])).trim() !== "") throw new Error("uncommitted tracked changes: commit or stash first");
  const untracked = (await git(["status", "--porcelain", "--untracked-files=all", "--", "evidence", "docs"])).trim();
  if (untracked !== "") throw new Error(`untracked files under evidence/ or docs/ would move unrecorded:\n${untracked}`);

  // Everything else at the top of evidence/ goes to evidence/history/, under its own name.
  const proofSources = new Set(PROOF_MOVES.map((m) => m.from));
  // Dotfiles (evidence/.gitkeep) stay: they keep the folder itself.
  const top = (await readdir("evidence")).filter((name) => !name.startsWith(".") && name !== "proof" && name !== "history").sort();
  const historyMoves: Move[] = top.filter((name) => !proofSources.has(`evidence/${name}`)).map((name) => ({ from: `evidence/${name}`, to: `evidence/history/${name}` }));
  const moves = [...PROOF_MOVES, ...historyMoves, ...DOC_MOVES];

  const problems = checkMoves(moves);
  for (const m of moves) {
    if (!existsSync(m.from)) problems.push(`${m.from} does not exist`);
    if (existsSync(m.to)) problems.push(`${m.to} already exists`);
  }
  if (problems.length > 0) throw new Error(`the move table is wrong:\n  ${problems.join("\n  ")}`);
  console.log(`tidy: ${PROOF_MOVES.length} moves into evidence/proof/, ${historyMoves.length} into evidence/history/, ${DOC_MOVES.length} into docs/history/`);
  if (dryRun) {
    for (const m of moves) console.log(`  ${m.from} -> ${m.to}`);
    return;
  }

  // 1-2. git mv, most specific first (PROOF_MOVES), then the folders they came out of.
  for (const m of moves) {
    await mkdir(path.dirname(m.to), { recursive: true });
    await git(["mv", m.from, m.to]);
  }

  // 3. Every tracked Markdown file's links.
  const mdFiles = (await git(["ls-files", "-z", "--", "*.md"])).split("\0").filter(Boolean);
  const byArea = new Map<string, { files: number; links: number }>();
  for (const now of mdFiles) {
    const before = unmapPath(now, moves);
    const text = await readFile(now, "utf8");
    const { text: next, changed } = rewriteMarkdownLinks(text, before, now, moves);
    if (changed === 0) continue;
    await writeFile(now, next);
    await git(["add", "--", now]);
    const area = now.startsWith("evidence/") ? now.split("/").slice(0, 2).join("/") + "/" : now.startsWith("docs/history/") ? "docs/history/" : now;
    const a = byArea.get(area) ?? { files: 0, links: 0 };
    a.files++;
    a.links += changed;
    byArea.set(area, a);
  }
  console.log("links rewritten:");
  for (const [area, a] of [...byArea].sort()) console.log(`  ${area.padEnd(40)} ${String(a.files).padStart(4)} file(s), ${String(a.links).padStart(5)} link(s)`);

  // 4. The map.
  const rows = moves.map((m) => `| \`${m.from}\` | \`${m.to}\` |`);
  const doc = [
    "# Where the files moved (the repo tidy)",
    "",
    "The repo tidy moved files only (`git mv`, so `git log --follow` traces each one), made by [`scripts/tidy.ts`](../../scripts/tidy.ts).",
    "Every Markdown link was rewritten by the same script. A path written in an older record (a commit message, a code",
    "comment, a log inside the evidence) is the path of its time: find its new place in this table. The most specific",
    "row wins: `evidence/step-14/breaker-demo-hard/` is in `evidence/proof/`, the rest of `evidence/step-14/` in",
    "`evidence/history/`.",
    "",
    "| Old path | New path |",
    "| --- | --- |",
    ...rows,
    "",
  ].join("\n");
  await mkdir("docs/history", { recursive: true });
  await writeFile("docs/history/MOVES.md", doc);
  await git(["add", "--", "docs/history/MOVES.md"]);
  console.log(`tidy: done (${moves.length} moves; docs/history/MOVES.md). Staged, not committed.`);
}

main().catch((err) => {
  console.error(`tidy: ${(err as Error).message}`);
  process.exitCode = 1;
});
