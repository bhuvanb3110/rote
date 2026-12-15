// Evidence capture + redaction: credentials/tokens/full PII never land in artifacts, logs, or
// screenshots. See recorder.ts for the JSONL run log and screenshot writer.
export * from "./recorder.js";
export * from "./runs.js";
