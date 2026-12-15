// The committed observability configuration (docs/history/plans/step-13c.md section 3, D70): docker-compose.yml's three
// services, observability/jaeger, observability/prometheus and observability/grafana. Read as text (no YAML parser is
// added for a test), checked against the metric catalogue in src/telemetry/names.ts so a renamed metric breaks the
// dashboard's test, not the demo.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { API_GAUGES, COUNTERS, HISTOGRAMS, RECORDING_RULES, UP_DOWN } from "../../src/telemetry/names.js";
import { envExampleCredentials, filesUnder, scanFilesForCredentials } from "./evidenceRedaction.js";

/** A committed text file with LF endings (a Windows checkout with core.autocrlf=true has CRLF). */
const text = async (file: string): Promise<string> => (await readFile(file, "utf8")).replace(/\r\n/g, "\n");

const compose = await text("docker-compose.yml");
const dashboard = JSON.parse(await text("observability/grafana/dashboards/fleet.json")) as {
  uid: string;
  editable: boolean;
  panels: Array<{ title: string; type: string; datasource: { uid: string }; targets: Array<{ expr: string; datasource: { uid: string } }> }>;
};

/** One top-level service's block of docker-compose.yml (two-space indent), up to the next service or top-level key. */
function service(name: string): string {
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z][a-z0-9_-]*:\\n|\\n[a-z]|$)`).exec(compose);
  expect(m, `docker-compose.yml has a ${name} service`).not.toBeNull();
  return `\n${m![1]!}`;
}

const OBSERVABILITY = { jaeger: "jaegertracing/jaeger", prometheus: "prom/prometheus", grafana: "grafana/grafana" } as const;

describe("docker-compose.yml: the observability services", () => {
  it("each image is pinned by version AND digest (name:version@sha256:<64 hex>), with a memory limit and no restart", () => {
    for (const [svc, repo] of Object.entries(OBSERVABILITY)) {
      const block = service(svc);
      expect(block, svc).toMatch(new RegExp(`\\n    image: ${repo.replace("/", "\\/")}:v?\\d+\\.\\d+\\.\\d+@sha256:[0-9a-f]{64}\\n`));
      expect(block, svc).toMatch(/\n    mem_limit: \d+m\n/);
      expect(block, svc).toMatch(/\n    restart: "no"\n/);
    }
  });

  it("the limits fit the 8 GB laptop's Docker VM: 4 workers + the three services under its 3 920 MiB", () => {
    const limit = (svc: string) => Number(/\n    mem_limit: (\d+)m\n/.exec(service(svc))?.[1]);
    const total = 4 * limit("worker") + Object.keys(OBSERVABILITY).reduce((n, svc) => n + limit(svc), 0);
    expect(total).toBeLessThanOrEqual(3920);
  });

  it("every published port is on 127.0.0.1 (local demo only), and OTLP is not published", () => {
    for (const svc of Object.keys(OBSERVABILITY)) {
      const ports = [...service(svc).matchAll(/\n      - "([^"]+)"/g)].map((m) => m[1]!).filter((p) => /^\S*:\d+:\d+$|^\d+:\d+$/.test(p));
      expect(ports.length, `${svc} publishes a UI`).toBeGreaterThan(0);
      for (const p of ports) expect(p, svc).toMatch(/^127\.0\.0\.1:\d+:\d+$/);
    }
    expect(service("jaeger")).not.toMatch(/4318:4318/);
  });

  it("no fleet service depends on the stack (rule 5: startup never depends on it)", () => {
    for (const svc of ["postgres", "bank", "api", "worker"]) {
      const deps = /\n    depends_on:\n((?:      .*\n)+)/.exec(service(svc))?.[1] ?? "";
      for (const o of Object.keys(OBSERVABILITY)) expect(deps, `${svc} depends on ${o}`).not.toContain(o);
    }
  });

  it("Grafana: anonymous Viewer, no login form, no basic auth, no admin user, nothing phoning home", () => {
    const g = service("grafana");
    for (const [key, value] of Object.entries({
      GF_AUTH_ANONYMOUS_ENABLED: '"true"',
      GF_AUTH_ANONYMOUS_ORG_ROLE: "Viewer",
      GF_AUTH_DISABLE_LOGIN_FORM: '"true"',
      GF_AUTH_BASIC_ENABLED: '"false"',
      GF_SECURITY_DISABLE_INITIAL_ADMIN_CREATION: '"true"',
      GF_USERS_ALLOW_SIGN_UP: '"false"',
      GF_PLUGINS_PREINSTALL_DISABLED: '"true"',
      GF_ANALYTICS_REPORTING_ENABLED: '"false"',
    })) {
      expect(g, key).toContain(`\n      ${key}: ${value}\n`);
    }
    expect(g).not.toMatch(/GF_SECURITY_ADMIN_PASSWORD|GF_SECURITY_ADMIN_USER/);
    expect(g).toContain("./observability/grafana/provisioning:/etc/grafana/provisioning:ro");
    expect(g).toContain("./observability/grafana/dashboards:/var/lib/grafana/dashboards:ro");
  });

  it("the endpoints agree: the workers' OTLP endpoint is Jaeger's receiver, Prometheus scrapes ROTE_METRICS_PORT and the API's port", async () => {
    const jaeger = await text("observability/jaeger/config.yaml");
    const prom = await text("observability/prometheus/prometheus.yml");
    expect(service("worker")).toContain("OTEL_EXPORTER_OTLP_ENDPOINT: http://jaeger:4318");
    expect(service("api")).toContain("OTEL_EXPORTER_OTLP_ENDPOINT: http://jaeger:4318");
    expect(jaeger).toMatch(/otlp:\n\s+protocols:\n\s+http:\n\s+endpoint: 0\.0\.0\.0:4318/);
    expect(jaeger).toMatch(/max_traces: \d+/);
    const metricsPort = /ROTE_METRICS_PORT: "(\d+)"/.exec(service("worker"))![1];
    expect(prom).toMatch(new RegExp(`job_name: worker\\n\\s+dns_sd_configs:\\n\\s+- names: \\[worker\\]\\n\\s+type: A\\n\\s+port: ${metricsPort}\\n`));
    expect(service("api")).toMatch(/"--port", "8080", "--queue", "--metrics"/);
    expect(prom).toMatch(/job_name: api\n\s+static_configs:\n\s+- targets: \["api:8080"\]/);
  });

  it("the recording rule is names.ts's rote_workers_alive, over the worker job's `up`", async () => {
    const rules = await text("observability/prometheus/rules.yml");
    expect(Object.keys(RECORDING_RULES)).toEqual(["rote_workers_alive"]);
    expect(rules).toMatch(/- record: rote_workers_alive\n\s+expr: sum\(up\{job="worker"\}\) or vector\(0\)\n/);
  });
});

describe("the dashboard (observability/grafana/dashboards/fleet.json)", () => {
  const exprs = dashboard.panels.flatMap((p) => p.targets.map((t) => ({ panel: p.title, expr: t.expr })));

  it("is provisioned, read-only, on the provisioned datasource's uid", async () => {
    const ds = await text("observability/grafana/provisioning/datasources/prometheus.yml");
    const uid = /\n    uid: (\S+)\n/.exec(ds)![1];
    expect(uid).toBe("rote-prometheus");
    expect(dashboard.uid).toBe("rote-fleet");
    expect(dashboard.editable).toBe(false);
    for (const p of dashboard.panels) {
      expect(p.datasource.uid, p.title).toBe(uid);
      for (const t of p.targets) expect(t.datasource.uid, p.title).toBe(uid);
    }
  });

  it("every query names only metrics the fleet exports (names.ts) or Prometheus's own `up`", () => {
    const known = new Set<string>([
      ...Object.keys(COUNTERS),
      ...Object.keys(UP_DOWN),
      ...Object.keys(API_GAUGES),
      ...Object.keys(RECORDING_RULES),
      ...Object.keys(HISTOGRAMS).flatMap((h) => [`${h}_bucket`, `${h}_count`, `${h}_sum`]),
      "up",
    ]);
    const functions = new Set(["sum", "by", "rate", "increase", "histogram_quantile", "or", "vector", "count", "le", "job"]);
    for (const { panel, expr } of exprs) {
      const metrics = [...expr.replace(/"[^"]*"/g, "").replace(/\{[^}]*\}/g, "").replace(/\[[^\]]*\]/g, "").matchAll(/\b([a-z_][a-z0-9_]*)\b/g)]
        .map((m) => m[1]!)
        .filter((w) => !functions.has(w) && !/^(outcome|tenant|result|kind|capability)$/.test(w));
      expect(metrics.length, `${panel}: ${expr}`).toBeGreaterThan(0);
      for (const m of metrics) expect(known.has(m), `${panel}: "${m}" in ${expr}`).toBe(true);
    }
  });

  it("has the brief's panels and the reviewer's (step-13.md section 6; the 13c instruction)", () => {
    const titles = dashboard.panels.map((p) => p.title);
    const panel = (re: RegExp) => {
      const found = dashboard.panels.filter((p) => re.test(p.title));
      expect(found, `a panel titled ${re}; got ${titles.join(" | ")}`).toHaveLength(1);
      return found[0]!.targets.map((t) => t.expr).join("\n");
    };
    expect(panel(/^Jobs per minute/)).toContain("rote_jobs_completed_total");
    expect(panel(/p95/)).toMatch(/histogram_quantile\(0\.95, .*rote_job_duration_seconds_bucket/);
    expect(panel(/^Queue depth per bank/)).toContain("rote_queue_depth");
    expect(panel(/^Workers alive/)).toContain("rote_workers_alive");
    expect(panel(/^Recoveries by result and kind/)).toMatch(/sum by \(result, kind\) \(increase\(rote_recoveries_total/);
    expect(panel(/^Breaker state/)).toContain("rote_breaker_state");
    // Step 14 (plan section 7): the breaker panels.
    expect(dashboard.panels.find((p) => p.title === "Breaker state")!.type).toBe("state-timeline");
    // The bands must read closed / half-open / open: with color mode "thresholds" and mergeValues, Grafana's timeline
    // rebuilds the mappings from the thresholds and labels the bands "< 1" and "2+" (seen in the first demo screenshot).
    const state = JSON.stringify(dashboard.panels.find((p) => p.title === "Breaker state"));
    expect(state).not.toContain('"mode":"thresholds"}');
    for (const text of ['"text":"closed"', '"text":"half-open"', '"text":"open"']) expect(state).toContain(text);
    const failures = panel(/^Breaker: consecutive failures and rolling confidence/);
    expect(failures).toContain("rote_breaker_consecutive_failures");
    expect(failures).toContain("rote_breaker_rolling_confidence");
    expect(panel(/^Jobs held by an open breaker/)).toContain("rote_breaker_held_jobs");
    expect(panel(/^Breaker opens/)).toMatch(/increase\(rote_breaker_opens_total\[/);
    // No leftover "until Day 4" text anywhere on the dashboard.
    expect(JSON.stringify(dashboard)).not.toMatch(/Day 4/);
    expect(panel(/^Crash budget in use/)).toContain("rote_jobs_crashes_sum");
    expect(panel(/^Duplicates detected/)).toContain("rote_duplicates_detected_total");
    expect(panel(/^Illegal transitions/)).toContain("rote_illegal_transitions_total");
    expect(panel(/^Reconciles abandoned/)).toContain("rote_reconcile_abandoned_total");
    expect(panel(/^Telemetry drops and errors/)).toContain("rote_telemetry_errors_total");
  });

  it("counters are read through rate/increase (a killed worker's counter resets), never raw", () => {
    for (const { panel, expr } of exprs) {
      for (const m of expr.matchAll(/\b(rote_[a-z_]+_total)\b/g)) {
        expect(expr, `${panel}: ${m[1]} read raw`).toMatch(new RegExp(`(rate|increase)\\(${m[1]}\\[`));
      }
    }
  });
});

describe("no credential anywhere in the observability configuration", () => {
  it("no .env.example ROTE_CRED_* value in observability/ or docker-compose.yml (whole tokens, as the evidence gate)", async () => {
    const credentials = await envExampleCredentials();
    expect(Object.keys(credentials).length).toBeGreaterThan(0);
    const files = [...(await filesUnder("observability")), "docker-compose.yml"];
    expect(files.length).toBeGreaterThanOrEqual(7);
    expect(await scanFilesForCredentials(files, credentials)).toEqual([]);
  });
});
