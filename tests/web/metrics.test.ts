import { readFileSync } from "node:fs";
import { pino } from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { buildHealthApp } from "../../src/web/health-app.js";
import { samplesOf } from "../support/metrics.js";

const started: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((app) => app.close()));
});

function setup() {
  const metrics = createMetrics({ tenantOf: () => null, version: "c0ffee" });
  const checks = { brokerState: () => "connected" as const, untriedConsumers: () => [], refusedConsumers: () => [], isDraining: () => false };
  const app = buildHealthApp({ logger: pino({ level: "silent" }), checks, metrics });
  started.push(app);
  const counted = async () => (await samplesOf(metrics.registry, "http_requests_total")).map(({ labels }) => labels);
  return { app, counted };
}

const labels = (route: string, status: string) => ({ method: "GET", route, status_code: status, tenant: "none" });

describe("the metrics of the probes' application", () => {
  it("count each probe under its own route", async () => {
    const { app, counted } = setup();

    for (const probe of ["startup", "ready", "live"]) await app.inject(`/health/${probe}`);

    expect(await counted()).toEqual([labels("/health/startup", "200"), labels("/health/ready", "200"), labels("/health/live", "200")]);
  });

  it("do not serve /metrics there, and count it and any other path as unmatched, never by URL", async () => {
    const { app, counted } = setup();

    const response = await app.inject("/metrics");
    await app.inject("/markets/41");

    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("http_requests_total");
    expect(await counted()).toEqual([labels("unmatched", "404")]);
  });
});

// No test starts src/main.ts, which listens on ports and ends the process, so what only it decides about the metrics
// is read from its text.
describe("the metrics in src/main.ts", () => {
  const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

  it("name no tenant, reach the application and count the quote runs on the same registry", () => {
    expect(main).toContain("createMetrics({ tenantOf: () => null, version: config.version });");
    expect(main).toContain("observer: createQuoteMetrics(metrics.registry)");
    expect(main).toContain("buildHealthApp({ logger: log, metrics, ");
  });

  it("are served on METRICS_PORT before the probes' port listens, and closed after it", () => {
    const listener = main.indexOf("startMetricsServer(metrics.registry, { port: config.metricsPort })");
    expect(listener).toBeGreaterThan(-1);
    expect(listener).toBeLessThan(main.indexOf("server.listen("));
    expect(main).toContain("await server.close(); await metricsServer.close();");
  });
});
