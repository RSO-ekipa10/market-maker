import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownSteps } from "../src/shutdown.js";
import { RecordingLogger } from "./support/fakes.js";

function recordingSteps(overrides: Partial<ShutdownSteps> = {}) {
  const calls: string[] = [];
  const steps: ShutdownSteps = {
    drain: () => {
      calls.push("drain");
    },
    closeServer: () => {
      calls.push("closeServer");
      return Promise.resolve();
    },
    ...overrides,
  };
  return { calls, steps };
}

describe("createShutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains first, waits the delay, closes the server and exits with 0", async () => {
    const { calls, steps } = recordingSteps();
    const exit = vi.fn();
    const shutdown = createShutdown(steps, { logger: new RecordingLogger(), delayMs: 1000, exit });
    const done = shutdown("SIGTERM");
    expect(calls).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toEqual(["drain", "closeServer"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("logs the signal and the end of the shutdown", async () => {
    const logger = new RecordingLogger();
    const { steps } = recordingSteps();
    await createShutdown(steps, { logger, delayMs: 0, exit: vi.fn() })("SIGINT");
    expect(logger.lines[0]).toMatchObject({ level: "info", fields: { signal: "SIGINT", delayMs: 0 } });
    expect(logger.messages("info")).toContain("Stopped");
  });

  it("ignores a second signal", async () => {
    const { calls, steps } = recordingSteps();
    const exit = vi.fn();
    const shutdown = createShutdown(steps, { logger: new RecordingLogger(), delayMs: 0, exit });
    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);
    expect(calls).toEqual(["drain", "closeServer"]);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits with 1 when the close fails, and logs why", async () => {
    const { steps } = recordingSteps({ closeServer: () => Promise.reject(new Error("stuck")) });
    const exit = vi.fn();
    const logger = new RecordingLogger();
    await createShutdown(steps, { logger, delayMs: 0, exit })("SIGTERM");
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logger.messages("error")).toEqual(["Shutdown failed"]);
  });

  it("exits with 1 when the close takes longer than the timeout, counted after the delay", async () => {
    const { steps } = recordingSteps({ closeServer: () => new Promise<void>(() => undefined) });
    const exit = vi.fn();
    void createShutdown(steps, { logger: new RecordingLogger(), delayMs: 500, exit })("SIGTERM");
    await vi.advanceTimersByTimeAsync(500 + SHUTDOWN_TIMEOUT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("takes the timeout from the options", async () => {
    const { steps } = recordingSteps({ closeServer: () => new Promise<void>(() => undefined) });
    const exit = vi.fn();
    void createShutdown(steps, { logger: new RecordingLogger(), delayMs: 0, timeoutMs: 50, exit })("SIGTERM");
    await vi.advanceTimersByTimeAsync(50);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("registerShutdownSignals", () => {
  it("runs the shutdown on SIGTERM and SIGINT and keeps listening", () => {
    const target = new EventEmitter();
    const shutdown = vi.fn(() => Promise.resolve());
    registerShutdownSignals(shutdown, target);
    target.emit("SIGTERM");
    target.emit("SIGINT");
    expect(shutdown).toHaveBeenCalledWith("SIGTERM");
    expect(shutdown).toHaveBeenCalledWith("SIGINT");
    expect(target.listenerCount("SIGTERM")).toBe(1);
    expect(target.listenerCount("SIGINT")).toBe(1);
  });
});
