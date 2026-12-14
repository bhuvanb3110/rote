// Guards vitest.browser-files.ts (docs/DECISIONS.md D31, D48, D78): every test file that launches Chromium must
// be in the capped "browser" project, the "slow" project or the "bank-port" project, never in the fully parallel
// unit-db one, or the cap silently stops covering it and the parallel-Chromium flake (evidence/history/step-06/flakes.md)
// can return. A file "launches Chromium" if it calls chromium.launch / WebSurface.launch, uses the worker test
// env (which launches one), replays (runReplay / invokeCapability) against the in-process mock bank, or
// spawns worker child processes (src/testing/workerProcess.ts: each launches its own Chromium).
// And (D78) every file that starts the mock bank on the fixed :4100 must be in "bank-port", the project that runs
// one file at a time after the others: two of them in the shared pool collided on CI ("port 4100 is in use").
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BANK_PORT_TEST_FILES, BROWSER_TEST_FILES, BROWSER_TEST_WORKERS, SLOW_TEST_FILES } from "../../vitest.browser-files.js";
import config from "../../vitest.config.js";

const ROOTS = ["src", "mock-app", "scripts", "examples"];
const SELF = "src/testing/browserProject.test.ts";

async function testFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await testFiles(full)));
    else if (entry.name.endsWith(".test.ts")) out.push(full.split(path.sep).join("/"));
  }
  return out;
}

/** Comments don't launch or listen on anything (webSurface.test.ts names WebSurface.launch() in one; it uses a fake Page). */
function code(raw: string): string {
  return raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function launchesChromium(raw: string): boolean {
  const source = code(raw);
  if (/chromium\.launch\(|WebSurface\.launch\(|createWorkerTestEnv\(/.test(source)) return true;
  // Worker child processes from the shared spawner (fault.test.ts has its own local startWorker, for a
  // worker that refuses to start before it launches anything: not a browser).
  if (/from "(\.\.\/)+testing\/workerProcess\.js"/.test(source) && /startWorker\(|runFaultWorker\(/.test(source)) return true;
  const importsMockBank = /from "(\.\.\/)+mock-app\/app\.js"|from "\.\/app\.js"/.test(source);
  return importsMockBank && /runReplay\(|invokeCapability\(/.test(source);
}

/** Starts the mock bank on the fixed :4100: the shared listenBank(), or any listen on BANK_PORT / 4100 itself. */
function startsBankOnFixedPort(raw: string): boolean {
  const source = code(raw);
  return /\blistenBank\(/.test(source) || /\.listen\(\s*(BANK_PORT|4100)\b/.test(source);
}

interface ProjectTest {
  name?: string;
  include?: string[];
  maxWorkers?: number | string;
  sequence?: { groupOrder?: number };
}
const projects = ((config.test?.projects ?? []) as { test?: ProjectTest }[]).map((p) => p.test ?? {});
const project = (name: string) => projects.find((p) => p.name === name);

describe("the capped browser project and the slow project (vitest.browser-files.ts)", async () => {
  const all = (await Promise.all(ROOTS.map((r) => stat(r).then(() => testFiles(r), () => [])))).flat().sort();

  it("the three lists together are exactly the test files that launch Chromium", async () => {
    const launching: string[] = [];
    for (const file of all) {
      if (launchesChromium(await readFile(file, "utf8"))) launching.push(file);
    }
    expect([...BROWSER_TEST_FILES, ...SLOW_TEST_FILES, ...BANK_PORT_TEST_FILES].sort()).toEqual(launching);
  });

  it("no file is in two lists, and every slow or bank-port file is an integration (*.db.test.ts) file", () => {
    const lists = [BROWSER_TEST_FILES, SLOW_TEST_FILES, BANK_PORT_TEST_FILES];
    const listed = lists.flat();
    expect(listed.filter((f, i) => listed.indexOf(f) !== i)).toEqual([]);
    for (const f of [...SLOW_TEST_FILES, ...BANK_PORT_TEST_FILES]) expect(f).toMatch(/\.db\.test\.ts$/);
  });

  it("caps browser files below the unit/DB parallelism", () => {
    expect(BROWSER_TEST_WORKERS).toBeGreaterThanOrEqual(1);
    expect(BROWSER_TEST_WORKERS).toBeLessThanOrEqual(4);
  });
});

describe("the bank-port project (D78): the files that start the mock bank on :4100, one at a time", async () => {
  const all = (await Promise.all(ROOTS.map((r) => stat(r).then(() => testFiles(r), () => [])))).flat().sort();

  it("BANK_PORT_TEST_FILES is exactly the test files that start the bank on :4100", async () => {
    const binding: string[] = [];
    for (const file of all) {
      if (file === SELF) continue; // this file's detector fixtures below name listenBank() as strings
      if (startsBankOnFixedPort(await readFile(file, "utf8"))) binding.push(file);
    }
    expect(binding.length).toBeGreaterThan(0);
    expect([...BANK_PORT_TEST_FILES].sort()).toEqual(binding);
  });

  it("the detector sees listenBank() and a direct listen on the port, and ignores comments and ephemeral ports", () => {
    expect(startsBankOnFixedPort("bank = await listenBank();")).toBe(true);
    expect(startsBankOnFixedPort("server.listen(BANK_PORT, () => resolve());")).toBe(true);
    expect(startsBankOnFixedPort("server.listen(4100, done);")).toBe(true);
    expect(startsBankOnFixedPort("// bank = await listenBank();")).toBe(false);
    expect(startsBankOnFixedPort("server.listen(0, '127.0.0.1', resolve);")).toBe(false);
    expect(startsBankOnFixedPort("await listenOnSafePort(server);")).toBe(false);
    expect(startsBankOnFixedPort("server.listen(41000, done);")).toBe(false);
  });

  it("vitest.config.ts runs them in their own project, one file at a time, in a group after every other", () => {
    const bankPort = project("bank-port");
    expect(bankPort?.include).toEqual(BANK_PORT_TEST_FILES);
    expect(bankPort?.maxWorkers).toBe(1);
    const order = bankPort?.sequence?.groupOrder ?? -1;
    for (const other of projects.filter((p) => p.name !== "bank-port")) {
      expect(other.sequence?.groupOrder ?? 0, `${other.name}'s groupOrder`).toBeLessThan(order);
    }
  });
});
