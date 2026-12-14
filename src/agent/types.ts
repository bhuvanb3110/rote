// Internal recording shapes for the discovery loop. These are NOT the artifact schema —
// they're what accumulates turn by turn before compile.ts promotes them into a Capability.
import type Anthropic from "@anthropic-ai/sdk";
import type { Action, Capability, Checkpoint, ElementDescriptor } from "../artifact/index.js";

export interface RecordedStep {
  id: string;
  intent: string;
  actionKind: Action["kind"];
  url?: string;
  timeoutMs?: number;
  target?: ElementDescriptor;
  rawValue?: { value: string; redact: boolean };
  checkpoint?: Checkpoint;
  risk: "safe" | "risky";
}

export interface RecordedOutput {
  name: string;
  value: string;
  producedByStepId: string;
}

export interface DiscoveryTranscript {
  goalId: string;
  goalName: string;
  goalDescription: string;
  entryUrl: string;
  model: string;
  steps: RecordedStep[];
  outputs: RecordedOutput[];
  successCondition: Checkpoint;
  transcriptRef: string;
  tokenUsage: { inputTokens: number; outputTokens: number };
}

/** The login discovery is given up front: written into its system prompt, and masked out of every screenshot (D87). */
export interface DiscoveryCredentials {
  username: string;
  password: string;
}

/**
 * The one model call discovery makes, so a test can script the model's turns. The Anthropic SDK client fits it; the
 * CLI never passes one.
 */
export interface DiscoveryModelClient {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export interface DiscoveryOptions {
  goal: string;
  entryUrl: string;
  headless?: boolean;
  model?: string;
  maxSteps?: number;
  timeoutMs?: number;
  evidenceBaseDir?: string;
  artifactsDir?: string;
  /** Defaults to DEFAULT_DISCOVERY_CREDENTIALS (the mock bank's login). */
  credentials?: DiscoveryCredentials;
  /** Replaces the Anthropic client (tests); then ANTHROPIC_API_KEY is not needed. */
  client?: DiscoveryModelClient;
}

export type DiscoveryOutcome =
  | { status: "success"; capability: Capability; capabilityPath: string; evidenceDir: string; steps: number }
  | { status: "needs_human"; reason: string; evidenceDir: string; steps: number }
  | { status: "failure"; reason: string; evidenceDir: string; steps: number };
