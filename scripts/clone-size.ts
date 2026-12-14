// npm run clone-size -- --out <folder>: how big a fresh clone of the repo is, against the files it checks out.
//
// Clones the `origin` remote (a full clone, every branch's history) into a temporary folder, then measures:
//   - the .git folder: what a clone downloads and keeps (git stores identical files once, compressed);
//   - the checked-out files, and evidence/ on its own: what the same commit takes on disk.
// Writes <out>/clone-size.json and <out>/summary.md, then deletes the temporary clone. Exit 1 on any error.
// The reason the evidence diet was dropped (docs/history/plans/day4-roadmap.md, "Scope changes").
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

function argValue(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) return argv[i + 1];
  return argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function git(args: string[], cwd?: string): Promise<string> {
  return (await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

/** Total bytes of the files under `dir` (recursively), skipping the top-level names in `skip`. */
async function bytesUnder(dir: string, skip: ReadonlySet<string> = new Set()): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await bytesUnder(full);
      bytes += sub.bytes;
      files += sub.files;
    } else if (entry.isFile()) {
      bytes += (await stat(full)).size;
      files += 1;
    }
  }
  return { bytes, files };
}

const mib = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MiB`;

async function main(): Promise<void> {
  const out = argValue("out");
  if (!out) throw new Error("--out <folder> is required");
  const remote = await git(["remote", "get-url", "origin"]);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rote-clone-size-"));
  const clone = path.join(tmp, "rote");
  try {
    const started = Date.now();
    await git(["clone", "--quiet", remote, clone]);
    const cloneSeconds = (Date.now() - started) / 1000;
    const head = await git(["rev-parse", "--short", "HEAD"], clone);
    const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], clone);
    const gitDir = await bytesUnder(path.join(clone, ".git"));
    const checkout = await bytesUnder(clone, new Set([".git"]));
    const evidence = await bytesUnder(path.join(clone, "evidence"));
    const countObjects = await git(["count-objects", "-v"], clone);
    // Each tracked evidence file's blob id and size: how many distinct contents there are behind the file count.
    const blobs = (await git(["ls-tree", "-r", "-l", "HEAD", "--", "evidence"], clone))
      .split(/\r?\n/)
      .map((line) => /^\d+ blob ([0-9a-f]+)\s+(\d+)\t/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ id: m[1]!, size: Number(m[2]) }));
    const distinct = new Map(blobs.map((b) => [b.id, b.size]));
    const evidenceBlobs = {
      trackedFiles: blobs.length,
      trackedBytes: blobs.reduce((s, b) => s + b.size, 0),
      distinctContents: distinct.size,
      distinctBytes: [...distinct.values()].reduce((s, n) => s + n, 0),
    };
    const result = {
      measuredAt: new Date().toISOString(),
      remote,
      branch,
      head,
      cloneSeconds,
      gitDirBytes: gitDir.bytes,
      checkoutBytes: checkout.bytes,
      checkoutFiles: checkout.files,
      evidenceBytes: evidence.bytes,
      evidenceFiles: evidence.files,
      evidenceBlobs,
      countObjects: Object.fromEntries(countObjects.split(/\r?\n/).map((l) => l.split(": ") as [string, string])),
    };
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "clone-size.json"), `${JSON.stringify(result, null, 2)}\n`);
    const summary = [
      "# Clone size against size on disk",
      "",
      `Measured ${result.measuredAt} by \`npm run clone-size -- --out ${out.split(path.sep).join("/")}\`: a full clone of \`${remote}\` (${branch} at \`${head}\`) into a temporary folder, deleted afterwards.`,
      "",
      "| What | Size | Files |",
      "| --- | ---: | ---: |",
      `| The clone's \`.git\` folder (what a clone downloads and keeps) | **${mib(result.gitDirBytes)}** | |`,
      `| The checked-out files (the working tree, \`.git\` excluded) | **${mib(result.checkoutBytes)}** | ${result.checkoutFiles} |`,
      `| of which \`evidence/\` | ${mib(result.evidenceBytes)} | ${result.evidenceFiles} |`,
      "",
      `\`git count-objects -v\` in the clone: ${countObjects.split(/\r?\n/).join("; ")}.`,
      "",
      `Why: git stores each distinct file content once, compressed. The ${evidenceBlobs.trackedFiles} tracked files under \`evidence/\` (${mib(evidenceBlobs.trackedBytes)}) hold ${evidenceBlobs.distinctContents} distinct contents (${mib(evidenceBlobs.distinctBytes)} before compression), from \`git ls-tree -r -l HEAD -- evidence\`.`,
      "",
    ].join("\n");
    await writeFile(path.join(out, "summary.md"), summary);
    console.log(`clone-size: .git ${mib(result.gitDirBytes)}; checkout ${mib(result.checkoutBytes)} (${result.checkoutFiles} files), evidence/ ${mib(result.evidenceBytes)}; ${branch} at ${head}`);
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((err) => {
  console.error(`clone-size: ERROR ${(err as Error).message}`);
  process.exitCode = 1;
});
