// The Playwright pin (D28, Step 12c amendment): the Dockerfile's PLAYWRIGHT_VERSION and the lockfile agree. The
// digest pins (D82): the Dockerfile's PLAYWRIGHT_DIGEST in both stages, and one postgres digest everywhere.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PLAYWRIGHT_FROM,
  checkDockerfileFroms,
  checkPlaywrightPin,
  checkPostgresPins,
  dockerfilePlaywrightDigest,
  dockerfilePlaywrightVersion,
  lockfilePlaywrightVersions,
  playwrightBaseImage,
  postgresImageRefs,
} from "./playwrightPin.js";

const lockWith = (playwright?: string, core?: string) => ({
  lockfileVersion: 3,
  packages: {
    "": { name: "rote" },
    ...(playwright ? { "node_modules/playwright": { version: playwright } } : {}),
    ...(core ? { "node_modules/playwright-core": { version: core } } : {}),
  },
});

describe("dockerfilePlaywrightVersion", () => {
  it("reads the ARG's default, before FROM, with CRLF endings and a repeated bare ARG in a later stage", () => {
    const text = "# comment\r\nARG PLAYWRIGHT_VERSION=1.65.1\r\n\r\nFROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS build\r\nFROM x\r\nARG PLAYWRIGHT_VERSION\r\n";
    expect(dockerfilePlaywrightVersion(text)).toBe("1.65.1");
  });

  it("refuses a Dockerfile without the ARG, an ARG with no default, conflicting defaults, or a range", () => {
    expect(() => dockerfilePlaywrightVersion("FROM node:22\n")).toThrow(/no ARG PLAYWRIGHT_VERSION/);
    expect(() => dockerfilePlaywrightVersion("ARG PLAYWRIGHT_VERSION\nFROM x\n")).toThrow(/has no default/);
    expect(() => dockerfilePlaywrightVersion("ARG PLAYWRIGHT_VERSION=1.65.1\nARG PLAYWRIGHT_VERSION=1.62.1\n")).toThrow(/conflicting defaults: 1.65.1, 1.62.1/);
    expect(() => dockerfilePlaywrightVersion("ARG PLAYWRIGHT_VERSION=^1.65.1\n")).toThrow(/not an exact x.y.z/);
  });

  it("ignores a commented-out ARG and other ARGs whose name only starts the same", () => {
    expect(() => dockerfilePlaywrightVersion("# ARG PLAYWRIGHT_VERSION=1.0.0\nARG PLAYWRIGHT_VERSION_OLD=1.0.0\n")).toThrow(/no ARG PLAYWRIGHT_VERSION/);
  });
});

describe("checkPlaywrightPin", () => {
  it("passes when playwright, playwright-core and the Dockerfile agree", () => {
    expect(checkPlaywrightPin("1.65.1", lockfilePlaywrightVersions(lockWith("1.65.1", "1.65.1")))).toEqual([]);
  });

  it("names each side that differs, in either direction", () => {
    expect(checkPlaywrightPin("1.62.1", lockfilePlaywrightVersions(lockWith("1.65.1", "1.65.1")))).toEqual([
      "package-lock.json has playwright 1.65.1, the Dockerfile's PLAYWRIGHT_VERSION is 1.62.1",
      "package-lock.json has playwright-core 1.65.1, the Dockerfile's PLAYWRIGHT_VERSION is 1.62.1",
    ]);
    expect(checkPlaywrightPin("1.65.1", lockfilePlaywrightVersions(lockWith("1.65.1", "1.62.1")))).toEqual([
      "package-lock.json has playwright-core 1.62.1, the Dockerfile's PLAYWRIGHT_VERSION is 1.65.1",
    ]);
  });

  it("reports a lockfile without the packages, and refuses one with no packages map", () => {
    expect(checkPlaywrightPin("1.65.1", lockfilePlaywrightVersions(lockWith()))).toEqual([
      "package-lock.json has no node_modules/playwright",
      "package-lock.json has no node_modules/playwright-core",
    ]);
    expect(() => lockfilePlaywrightVersions({ lockfileVersion: 1, dependencies: {} })).toThrow(/no `packages` map/);
  });
});

const DIGEST = `sha256:${"ab".repeat(32)}`;
const OTHER = `sha256:${"cd".repeat(32)}`;

describe("dockerfilePlaywrightDigest (D82)", () => {
  it("reads the ARG's default", () => {
    expect(dockerfilePlaywrightDigest(`ARG PLAYWRIGHT_VERSION=1.65.1\r\nARG PLAYWRIGHT_DIGEST=${DIGEST}\r\nFROM x\r\n`)).toBe(DIGEST);
  });

  it("refuses none, no default, conflicting defaults, a tag in place of a digest, upper case or a short digest", () => {
    expect(() => dockerfilePlaywrightDigest("ARG PLAYWRIGHT_VERSION=1.65.1\n")).toThrow(/no ARG PLAYWRIGHT_DIGEST/);
    expect(() => dockerfilePlaywrightDigest("ARG PLAYWRIGHT_DIGEST\n")).toThrow(/has no default/);
    expect(() => dockerfilePlaywrightDigest(`ARG PLAYWRIGHT_DIGEST=${DIGEST}\nARG PLAYWRIGHT_DIGEST=${OTHER}\n`)).toThrow(/conflicting defaults/);
    for (const bad of ["v1.65.1-noble", DIGEST.toUpperCase(), DIGEST.slice(0, -2)]) {
      expect(() => dockerfilePlaywrightDigest(`ARG PLAYWRIGHT_DIGEST=${bad}\n`), bad).toThrow(/is not sha256:<64 lower-case hex>/);
    }
  });
});

describe("checkDockerfileFroms (D82)", () => {
  it("passes when every stage is the Playwright image by version and digest", () => {
    expect(checkDockerfileFroms(`ARG PLAYWRIGHT_DIGEST=${DIGEST}\nFROM ${PLAYWRIGHT_FROM} AS build\nRUN x\nFROM ${PLAYWRIGHT_FROM}\n`)).toEqual([]);
  });

  it("names each stage that drops the digest or uses another image, and a Dockerfile with no FROM", () => {
    expect(checkDockerfileFroms("FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS build\nFROM node:26\n")).toEqual([
      `Dockerfile line 1: FROM mcr.microsoft.com/playwright:v\${PLAYWRIGHT_VERSION}-noble is not ${PLAYWRIGHT_FROM}`,
      `Dockerfile line 2: FROM node:26 is not ${PLAYWRIGHT_FROM}`,
    ]);
    expect(checkDockerfileFroms("RUN x\n")).toEqual(["Dockerfile: no FROM line"]);
  });
});

describe("postgres pins (D82)", () => {
  const yaml = (image: string) => `services:\n  postgres:\n    image: ${image}\n    env:\n      A: b\n`;

  it("finds every postgres image reference, with or without quotes, a registry prefix or a trailing comment", () => {
    expect(postgresImageRefs("a.yml", `${yaml(`postgres:17@${DIGEST} # pinned`)}  other:\n    image: grafana/grafana:13\n    image: "docker.io/library/postgres:16"\n`)).toEqual([
      { file: "a.yml", line: 3, image: `postgres:17@${DIGEST}` },
      { file: "a.yml", line: 8, image: "docker.io/library/postgres:16" },
    ]);
  });

  it("passes when every reference is the same postgres:<major>@digest", () => {
    const refs = [...postgresImageRefs("a.yml", yaml(`postgres:17@${DIGEST}`)), ...postgresImageRefs("b.yml", yaml(`postgres:17@${DIGEST}`))];
    expect(checkPostgresPins(refs)).toEqual({ pin: `postgres:17@${DIGEST}`, problems: [] });
  });

  it("names a reference by tag only, a registry-prefixed one, two pins that disagree, and none at all", () => {
    const refs = [
      ...postgresImageRefs("a.yml", yaml("postgres:17")),
      ...postgresImageRefs("b.yml", yaml(`postgres:17@${DIGEST}`)),
      ...postgresImageRefs("c.yml", yaml(`postgres:17@${OTHER}`)),
      ...postgresImageRefs("d.yml", yaml(`docker.io/library/postgres:17@${DIGEST}`)),
    ];
    const { pin, problems } = checkPostgresPins(refs);
    expect(pin).toBeUndefined();
    expect(problems).toEqual([
      "a.yml:3: postgres:17 is not postgres:<major>@sha256:<64 hex>",
      `d.yml:3: docker.io/library/postgres:17@${DIGEST} is not postgres:<major>@sha256:<64 hex>`,
      `the postgres pins disagree: postgres:17@${DIGEST}, postgres:17@${OTHER}`,
    ]);
    expect(checkPostgresPins([])).toEqual({ pin: undefined, problems: ["no postgres image reference found"] });
  });
});

describe("this repo", () => {
  it("its Dockerfile and package-lock.json pin the same Playwright, by version and digest", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const dockerfileVersion = dockerfilePlaywrightVersion(dockerfile);
    const lock = lockfilePlaywrightVersions(JSON.parse(readFileSync("package-lock.json", "utf8")));
    expect(checkPlaywrightPin(dockerfileVersion, lock)).toEqual([]);
    expect(dockerfilePlaywrightDigest(dockerfile)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(checkDockerfileFroms(dockerfile)).toEqual([]);
    expect(playwrightBaseImage(dockerfileVersion)).toBe(`mcr.microsoft.com/playwright:v${lock.playwright}-noble`);
  });

  it("docker-compose.yml and every workflow pin one and the same postgres digest", () => {
    const files = ["docker-compose.yml", ...readdirSync(".github/workflows").filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`)];
    const refs = files.flatMap((f) => postgresImageRefs(f, readFileSync(f, "utf8")));
    expect(new Set(refs.map((r) => r.file))).toEqual(new Set(["docker-compose.yml", ".github/workflows/ci.yml", ".github/workflows/crash-matrix-telemetry-dead.yml"]));
    expect(checkPostgresPins(refs).problems).toEqual([]);
  });
});
