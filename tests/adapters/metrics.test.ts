import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import type { Registry } from "prom-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMetrics, startMetricsServer } from "../../src/adapters/metrics/metrics.js";
import type { MetricsOptions } from "../../src/adapters/metrics/metrics.js";
import { samplesOf } from "../support/metrics.js";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function listening(registry: Registry): Promise<string> {
  const server = await startMetricsServer(registry, { port: 0, host: "127.0.0.1" });
  closers.push(() => server.close());
  return `http://127.0.0.1:${server.port}`;
}

/** The counted requests of an application that answers one GET, with `tenantOf` naming the tenant. */
async function countedWith(tenantOf: MetricsOptions["tenantOf"]) {
  const metrics = createMetrics({ tenantOf, version: "c0ffee" });
  const app = Fastify({ logger: false });
  closers.push(() => app.close());
  metrics.attach(app);
  app.get("/things/:id", () => ({ ok: true }));
  await app.inject("/things/41");
  return samplesOf(metrics.registry, "http_requests_total");
}

describe("the request metrics", () => {
  const counted = { method: "GET", route: "/things/:id", status_code: "200" };

  it("name the route by its template and the tenant by what tenantOf says", async () => {
    expect(await countedWith(() => "tenant-a")).toEqual([{ labels: { ...counted, tenant: "tenant-a" }, value: 1 }]);
  });

  it("count a request as of no tenant when the tenant cannot be told", async () => {
    const thrown = () => {
      throw new Error("no token was read");
    };
    for (const tenantOf of [thrown, () => "", () => null, () => undefined]) {
      expect(await countedWith(tenantOf)).toEqual([{ labels: { ...counted, tenant: "none" }, value: 1 }]);
    }
  });
});

describe("the database pool gauges", () => {
  it("show the pool as it is at the moment of the scrape", async () => {
    const pool = { totalCount: 3, idleCount: 2, waitingCount: 0 };
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee", pool });
    pool.idleCount = 0;
    pool.waitingCount = 4;

    expect(await samplesOf(registry, "db_pool_connections")).toEqual([
      { labels: { state: "total" }, value: 3 },
      { labels: { state: "idle" }, value: 0 },
    ]);
    expect(await samplesOf(registry, "db_pool_waiting_clients")).toEqual([{ labels: {}, value: 4 }]);
  });

  it("are left out without a database", () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });

    expect(registry.getSingleMetric("db_pool_connections")).toBeUndefined();
  });
});

describe("the metrics listener", () => {
  it("serves the registry at GET /metrics, a query string and the process metrics included", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    const base = await listening(registry);

    const response = await fetch(`${base}/metrics?format=text`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(registry.contentType);
    expect(await response.text()).toContain("# TYPE process_cpu_seconds_total counter");
  });

  it("answers nothing but GET on that path", async () => {
    const base = await listening(createMetrics({ tenantOf: () => null, version: "c0ffee" }).registry);

    expect((await fetch(`${base}/health/ready`)).status).toBe(404);
    const posted = await fetch(`${base}/metrics`, { method: "POST" });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET");
  });

  it("answers 500 without the reason when the metrics cannot be collected", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    vi.spyOn(registry, "metrics").mockRejectedValue(new Error("the collector broke"));
    const base = await listening(registry);

    const response = await fetch(`${base}/metrics`);

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("the collector broke");
  });

  it("fails to start on a port that is taken, and frees its port when closed", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    const first = await startMetricsServer(registry, { port: 0, host: "127.0.0.1" });

    await expect(startMetricsServer(registry, { port: first.port, host: "127.0.0.1" })).rejects.toThrow("EADDRINUSE");
    await first.close();

    const second = await startMetricsServer(registry, { port: first.port, host: "127.0.0.1" });
    closers.push(() => second.close());
    expect(second.port).toBe(first.port);
  });
});

describe("the running version", () => {
  it("is said by service_info before the first request", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });

    expect(await samplesOf(registry, "service_info")).toEqual([{ labels: { version: "c0ffee" }, value: 1 }]);
  });
});

describe("a request whose client hung up", () => {
  it("is counted once, as 499, though its handler still answers", async () => {
    const metrics = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    const app = Fastify({ logger: false });
    closers.push(() => app.close());
    metrics.attach(app);
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrived = (): void => {};
    const started = new Promise<void>((resolve) => (arrived = resolve));
    app.get("/slow", async () => {
      arrived();
      await gate;
      return { ok: true };
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("GET /slow HTTP/1.1\r\nHost: x\r\n\r\n");
    await started;
    socket.destroy();

    const counted = [{ labels: { method: "GET", route: "/slow", status_code: "499", tenant: "none" }, value: 1 }];
    await vi.waitFor(async () => expect(await samplesOf(metrics.registry, "http_requests_total")).toEqual(counted));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await samplesOf(metrics.registry, "http_requests_total")).toEqual(counted);
  });
});
