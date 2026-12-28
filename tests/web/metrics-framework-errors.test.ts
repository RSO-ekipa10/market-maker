import { pino } from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { buildHealthApp } from "../../src/web/health-app.js";
import { samplesOf } from "../support/metrics.js";

const started: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((app) => app.close()));
});

describe("an answer given before any route matches", () => {
  it("is counted and timed as unmatched and of no tenant: a broken percent-encoding", async () => {
    const metrics = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    const checks = { brokerState: () => "connected" as const, untriedConsumers: () => [], refusedConsumers: () => [], isDraining: () => false };
    const app = buildHealthApp({ logger: pino({ level: "silent" }), checks, metrics });
    started.push(app);

    expect((await app.inject("/health/%zz")).statusCode).toBe(400);

    const labels = { method: "GET", route: "unmatched", status_code: "400" };
    expect(await samplesOf(metrics.registry, "http_requests_total")).toEqual([{ labels: { ...labels, tenant: "none" }, value: 1 }]);
    expect(await samplesOf(metrics.registry, "http_request_duration_seconds")).toContainEqual(expect.objectContaining({ labels: { ...labels, le: "+Inf" }, value: 1 }));
  });
});
