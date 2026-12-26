import { Writable } from "node:stream";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROBLEM_CONTENT_TYPE, buildHealthApp } from "../../src/web/health-app.js";
import type { BrokerState, HealthChecks } from "../../src/web/health-app.js";

type LogRecord = Record<string, unknown>;

const PINO_WARN = 40;
const PINO_ERROR = 50;
const PROBES = ["/health/startup", "/health/ready", "/health/live"] as const;

/** Health checks whose answers the test sets, and whose calls it can count. */
class StubChecks implements HealthChecks {
  broker: BrokerState = "connected";
  draining = false;
  refused: string[] = [];
  untried: string[] = [];
  readonly untriedConsumers = (): string[] => this.untried;
  readonly refusedConsumers = (): string[] => this.refused;
  readonly brokerState = vi.fn((): BrokerState => this.broker);
  readonly isDraining = vi.fn((): boolean => this.draining);
}

const started: Array<{ close(): Promise<unknown> }> = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((app) => app.close()));
});

function setup() {
  const checks = new StubChecks();
  const logged: LogRecord[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logged.push(JSON.parse(chunk.toString("utf8")) as LogRecord);
      callback();
    },
  });
  const app = buildHealthApp({ logger: pino({ level: "info" }, sink), checks });
  started.push(app);
  const get = (url: string) => app.inject({ method: "GET", url });
  const logMessages = (level: number) => logged.filter((record) => record["level"] === level).map((record) => record["msg"]);
  return { app, checks, get, logged, logMessages };
}

function expectProblem(response: { statusCode: number; headers: Record<string, unknown> }, status: number): void {
  expect(response.statusCode).toBe(status);
  expect(String(response.headers["content-type"])).toContain(PROBLEM_CONTENT_TYPE);
}

describe("startup and liveness probes", () => {
  it.each(["/health/startup", "/health/live"])("%s answers up without consulting any check", async (url) => {
    const { checks, get } = setup();
    checks.broker = "disconnected";
    checks.draining = true;

    const response = await get(url);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "up" });
    expect(checks.brokerState).not.toHaveBeenCalled();
    expect(checks.isDraining).not.toHaveBeenCalled();
  });
});

describe("readiness probe", () => {
  it.each<BrokerState>(["connected", "disconnected", "not_configured"])("is 200 with the broker %s", async (broker) => {
    const { checks, get } = setup();
    checks.broker = broker;

    const response = await get("/health/ready");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "up", broker });
  });

  it("follows the broker state from one probe to the next", async () => {
    const { checks, get } = setup();
    const seen: unknown[] = [];
    for (const broker of ["connected", "disconnected", "connected"] as const) {
      checks.broker = broker;
      seen.push((await get("/health/ready")).json<{ broker: string }>().broker);
    }
    expect(seen).toEqual(["connected", "disconnected", "connected"]);
  });

  it("is a 503 problem while the broker refuses a consumer, by its stream, and liveness stays up", async () => {
    const { checks, get } = setup();
    checks.refused = ["MARKETS", "TRADING"];

    const response = await get("/health/ready");

    expectProblem(response, 503);
    expect(response.json()).toMatchObject({ code: "not_ready", detail: "The broker refuses the consumers of MARKETS, TRADING" });
    expect((await get("/health/live")).statusCode).toBe(200);
  });

  it("is a 503 problem until the first attempt of every consumer has ended", async () => {
    const { checks, get } = setup();
    checks.untried = ["TRADING"];

    const response = await get("/health/ready");

    expectProblem(response, 503);
    expect(response.json()).toMatchObject({ code: "not_ready", detail: "The consumers of TRADING have not been tried yet" });
    checks.untried = [];
    expect((await get("/health/ready")).statusCode).toBe(200);
  });

  it("turns into a 503 problem once draining, and leaves the broker alone", async () => {
    const { checks, get } = setup();
    expect((await get("/health/ready")).statusCode).toBe(200);
    checks.brokerState.mockClear();
    checks.draining = true;

    const response = await get("/health/ready?probe=kubelet");

    expectProblem(response, 503);
    expect(response.json()).toEqual({
      type: "urn:chance:problem:shutting-down",
      title: "Service Unavailable",
      status: 503,
      detail: "The service is shutting down",
      instance: "/health/ready",
      code: "shutting_down",
    });
    expect(checks.brokerState).not.toHaveBeenCalled();
  });

  it("falls back to disconnected and warns when the broker state throws", async () => {
    const { checks, get, logMessages } = setup();
    checks.brokerState.mockImplementationOnce(() => {
      throw new Error("state unavailable");
    });

    const response = await get("/health/ready");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "up", broker: "disconnected" });
    expect(logMessages(PINO_WARN)).toEqual(["The broker state could not be read"]);
  });
});

describe("requests outside the probes", () => {
  it.each(["/", "/health", "/health/", "/health/other", "/metrics", "/health/ready/extra"])("GET %s is a 404 problem", async (url) => {
    const { get } = setup();

    const response = await get(url);

    expectProblem(response, 404);
    expect(response.json()).toMatchObject({ type: "urn:chance:problem:not-found", title: "Not Found", status: 404, code: "not_found", instance: url });
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "HEAD"] as const)("%s is not served on any probe path", async (method) => {
    const { app } = setup();
    const statuses = await Promise.all(PROBES.map(async (url) => (await app.inject({ method, url })).statusCode));
    expect(statuses).toEqual([404, 404, 404]);
  });

  it("reports a malformed URL as a 400 problem instead of Fastify's default body", async () => {
    const { get } = setup();

    const response = await get("/health/%zz");

    expectProblem(response, 400);
    expect(response.json()).toMatchObject({ status: 400, code: "bad_request", detail: "The request URL is invalid" });
  });

  it("hides the cause of an unexpected failure behind a fixed 500 problem and logs it", async () => {
    const { checks, get, logMessages } = setup();
    checks.isDraining.mockImplementationOnce(() => {
      throw new Error("secret detail of the failure");
    });

    const response = await get("/health/ready");

    expectProblem(response, 500);
    expect(response.json()).toMatchObject({ status: 500, code: "internal_error", detail: "The service failed to handle the request" });
    expect(response.body).not.toContain("secret detail");
    expect(logMessages(PINO_ERROR)).toContain("Unhandled error");
  });
});

describe("request logging", () => {
  it("stays silent for successful probes", async () => {
    const { get, logged } = setup();
    for (let round = 0; round < 3; round += 1) await Promise.all(PROBES.map(get));
    expect(logged).toEqual([]);
  });

  it("writes entries for other paths", async () => {
    const { get, logged } = setup();
    await get("/somewhere-else");
    expect(logged).not.toHaveLength(0);
  });
});
