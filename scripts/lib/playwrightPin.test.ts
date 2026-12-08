// The Playwright pin (D28, Step 12c amendment): the Dockerfile's PLAYWRIGHT_VERSION and the lockfile agree.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkPlaywrightPin, dockerfilePlaywrightVersion, lockfilePlaywrightVersions, playwrightBaseImage } from "./playwrightPin.js";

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

describe("this repo", () => {
  it("its Dockerfile and package-lock.json pin the same Playwright", () => {
    const dockerfileVersion = dockerfilePlaywrightVersion(readFileSync("Dockerfile", "utf8"));
    const lock = lockfilePlaywrightVersions(JSON.parse(readFileSync("package-lock.json", "utf8")));
    expect(checkPlaywrightPin(dockerfileVersion, lock)).toEqual([]);
    expect(readFileSync("Dockerfile", "utf8")).toContain("FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble");
    expect(playwrightBaseImage(dockerfileVersion)).toBe(`mcr.microsoft.com/playwright:v${lock.playwright}-noble`);
  });
});
