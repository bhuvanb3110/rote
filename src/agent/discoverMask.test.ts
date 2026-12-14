// Discovery masks the credentials it is given out of every screenshot, from the first (D87; the reviewer's answer 2
// on Step 16). The model is scripted (DiscoveryOptions.client), so no API key and no network: it logs in to the mock
// bank and escalates. The screenshots are decoded in Chromium and their mask-coloured pixels counted (D81's colour).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import app from "../../mock-app/app.js";
import { listenOnSafePort } from "../testing/listen.js";
import { countColour } from "../testing/pngPixels.js";
import { SCREENSHOT_MASK_RGB } from "../surface/screenshotMask.js";
import { DEFAULT_DISCOVERY_CREDENTIALS, discoveryMaskValues, runDiscovery } from "./discover.js";
import type { DiscoveryCredentials, DiscoveryModelClient } from "./types.js";

let server: Server;
let baseUrl: string;
let browser: Browser;

beforeAll(async () => {
  server = createServer(app);
  await listenOnSafePort(server);
  baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const USER_ID = { describedAs: "User ID field", strategies: [{ kind: "labelText", labelText: "User ID", confidence: 0.9 }] };
const PASSWORD = { describedAs: "Password field", strategies: [{ kind: "labelText", labelText: "Password", confidence: 0.9 }] };
const LOG_IN = { describedAs: "Log In button", strategies: [{ kind: "roleName", role: "button", name: "Log In", confidence: 0.9 }] };

/** A model that types `typed` into the login form, logs in, then escalates; it keeps every image it was sent. */
function scriptedModel(typed: DiscoveryCredentials): { client: DiscoveryModelClient; imagesSent: Buffer[] } {
  const turns: Array<{ name: string; input: Record<string, unknown> }> = [
    { name: "type", input: { target: USER_ID, value: typed.username, intent: "enter the user id" } },
    { name: "type", input: { target: PASSWORD, value: typed.password, redact: true, intent: "enter the password" } },
    { name: "click", input: { target: LOG_IN, intent: "log in" } },
    { name: "escalate", input: { reason: "scripted test: stop after the home page" } },
  ];
  const imagesSent: Buffer[] = [];
  let turn = 0;
  const client: DiscoveryModelClient = {
    messages: {
      async create(params) {
        const last = params.messages[params.messages.length - 1]!;
        for (const block of Array.isArray(last.content) ? last.content : []) {
          if (block.type === "image" && block.source.type === "base64") imagesSent.push(Buffer.from(block.source.data, "base64"));
        }
        const next = turns[turn];
        if (!next) throw new Error("the scripted model ran out of turns");
        turn += 1;
        return {
          id: `msg_${turn}`,
          type: "message",
          role: "assistant",
          model: "scripted",
          content: [{ type: "tool_use", id: `toolu_${turn}`, name: next.name, input: next.input }],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        } as unknown as Anthropic.Message;
      },
    },
  };
  return { client, imagesSent };
}

async function discoverWith(credentials: DiscoveryCredentials, typed: DiscoveryCredentials) {
  const evidenceBaseDir = await mkdtemp(path.join(tmpdir(), "rote-discover-mask-"));
  try {
    const { client, imagesSent } = scriptedModel(typed);
    const outcome = await runDiscovery({
      goal: "look up member 10001 and read their current savings balance",
      entryUrl: baseUrl,
      headless: true,
      evidenceBaseDir,
      artifactsDir: path.join(evidenceBaseDir, "artifacts"),
      credentials,
      client,
    });
    const dir = outcome.evidenceDir;
    const shots = (await readdir(dir)).filter((f) => f.endsWith(".png")).sort();
    const pngs = await Promise.all(shots.map((f) => readFile(path.join(dir, f))));
    const masked = await Promise.all(pngs.map(async (png) => (await countColour(browser, png, SCREENSHOT_MASK_RGB)).matching));
    const log = await readFile(path.join(dir, "run.jsonl"), "utf8");
    return { outcome, shots, pngs, masked, log, imagesSent };
  } finally {
    await rm(evidenceBaseDir, { recursive: true, force: true });
  }
}

describe("discovery masks the credentials it is given (D87)", () => {
  it("the mask values are both credentials, the defaults being the mock bank's login", () => {
    expect(discoveryMaskValues({ username: "u-1", password: "p-1" })).toEqual(["u-1", "p-1"]);
    expect(DEFAULT_DISCOVERY_CREDENTIALS).toEqual({ username: "operator", password: "operator" });
  });

  it("every screenshot that shows a credential carries the mask colour, and the model is sent the masked image", async () => {
    const run = await discoverWith(DEFAULT_DISCOVERY_CREDENTIALS, DEFAULT_DISCOVERY_CREDENTIALS);
    expect(run.outcome.status).toBe("needs_human");
    // 1 the empty login form, 2 the User ID typed, 3 both fields typed, 4 the home page ("Signed in as operator").
    expect(run.shots).toEqual(["step-001.png", "step-002.png", "step-003.png", "step-004.png"]);
    expect(run.masked[0], JSON.stringify(run.masked)).toBe(0);
    expect(run.masked.slice(1).every((n) => n > 0), JSON.stringify(run.masked)).toBe(true);
    // The images the model saw are the recorded (masked) screenshots, byte for byte.
    expect(run.imagesSent).toHaveLength(4);
    run.imagesSent.forEach((img, i) => expect(img.equals(run.pngs[i]!), `image ${i + 1}`).toBe(true));
    // No screenshot needed the fail-closed solid image.
    expect(run.log).not.toContain("screenshotFullMasks");
  }, 60_000);

  it("values the page never shows mask nothing: the masks come from the credentials, not from the form", async () => {
    const run = await discoverWith({ username: "not-on-this-page", password: "nor-this-one" }, DEFAULT_DISCOVERY_CREDENTIALS);
    expect(run.shots).toHaveLength(4);
    expect(run.masked, JSON.stringify(run.masked)).toEqual([0, 0, 0, 0]);
  }, 60_000);
});
