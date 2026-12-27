import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, exitWhileStarting, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownOptions, ShutdownSteps } from "../src/shutdown.js";
import { RecordingLogger } from "./support/fakes.js";

const NEVER_SETTLES = (): Promise<void> => new Promise<void>(() => undefined);

/** A shutdown wired to steps that note their order, with the logger and exit spy exposed. `replaced` swaps single steps. */
function arrange(options: Partial<Omit<ShutdownOptions, "logger" | "exit">> = {}, replaced: Partial<ShutdownSteps> = {}) {
  const order: string[] = [];
  const noting = (name: string) => () => {
    order.push(name);
    return Promise.resolve();
  };
  const steps: ShutdownSteps = {
    drain: () => void order.push("drain"),
    stopConsumers: noting("stopConsumers"),
    stopRecheck: noting("stopRecheck"),
    stopRuntimeConfig: noting("stopRuntimeConfig"),
    closeServer: noting("closeServer"),
    sendTraces: noting("sendTraces"),
    ...replaced,
  };
  const logger = new RecordingLogger();
  const exit = vi.fn<(code: number) => void>();
  const shutdown = createShutdown(steps, { logger, delayMs: 0, exit, ...options });
  return { shutdown, order, logger, exit };
}

describe("createShutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains at once, closes only after the delay, then exits cleanly", async () => {
    const { shutdown, order, exit } = arrange({ delayMs: 1000 });

    const finished = shutdown("SIGTERM");
    expect(order).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(order).toEqual(["drain"]);

    await vi.advanceTimersByTimeAsync(1);
    await finished;
    expect(order).toEqual(["drain", "stopConsumers", "stopRecheck", "stopRuntimeConfig", "closeServer", "sendTraces"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("logs which signal started it and that it stopped", async () => {
    const { shutdown, logger } = arrange();

    await shutdown("SIGINT");

    expect(logger.lines[0]).toMatchObject({ level: "info", fields: { signal: "SIGINT", delayMs: 0 } });
    expect(logger.messages("info")).toContain("Stopped");
  });

  it("does nothing for a signal that arrives while it is running", async () => {
    const { shutdown, order, exit } = arrange();

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(order).toEqual(["drain", "stopConsumers", "stopRecheck", "stopRuntimeConfig", "closeServer", "sendTraces"]);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits 1 and logs the failure when closing the server rejects", async () => {
    const { shutdown, exit, logger } = arrange({}, { closeServer: () => Promise.reject(new Error("stuck")) });

    await shutdown("SIGTERM");

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logger.messages("error")).toEqual(["Shutdown failed"]);
  });

  it("exits 1 without going on when stopping the consumers fails", async () => {
    const { shutdown, order, exit } = arrange({}, { stopConsumers: () => Promise.reject(new Error("no connection")) });

    await shutdown("SIGTERM");

    expect(order).toEqual(["drain"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("exits 1 without closing the server when stopping the periodic check fails", async () => {
    const { shutdown, order, exit } = arrange({}, { stopRecheck: () => Promise.reject(new Error("run stuck")) });

    await shutdown("SIGTERM");

    expect(order).toEqual(["drain", "stopConsumers"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("exits 1 without closing the server when stopping the runtime watcher fails", async () => {
    const { shutdown, order, exit } = arrange({}, { stopRuntimeConfig: () => Promise.reject(new Error("no timer")) });

    await shutdown("SIGTERM");

    expect(order).toEqual(["drain", "stopConsumers", "stopRecheck"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("gives up with exit 1 once the default timeout has passed since the delay ended", async () => {
    const { shutdown, exit } = arrange({ delayMs: 500 }, { stopRecheck: NEVER_SETTLES });

    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(500 + SHUTDOWN_TIMEOUT_MS - 1);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("honours a custom timeout", async () => {
    const { shutdown, exit, logger } = arrange({ timeoutMs: 50 }, { closeServer: NEVER_SETTLES });

    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(50);

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logger.messages("error")).toEqual(["Shutdown took too long; exiting"]);
  });

  it("disarms the watchdog after a clean stop", async () => {
    const { shutdown, exit } = arrange({ delayMs: 10 });

    const finished = shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(10);
    await finished;
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS * 2);

    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });
});

describe("registerShutdownSignals", () => {
  it("forwards SIGTERM and SIGINT by name, without removing its listeners", () => {
    const process = new EventEmitter();
    const shutdown = vi.fn((_signal: string) => Promise.resolve());

    registerShutdownSignals(shutdown, process);
    process.emit("SIGTERM");
    process.emit("SIGINT");
    process.emit("SIGTERM");

    expect(shutdown.mock.calls.map(([signal]) => signal)).toEqual(["SIGTERM", "SIGINT", "SIGTERM"]);
    expect(process.listenerCount("SIGTERM")).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(1);
  });
});

describe("exitWhileStarting", () => {
  it.each(["SIGTERM", "SIGINT"])("ends the process at once on %s", (signal) => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    exitWhileStarting(signals, new RecordingLogger(), exit);

    signals.emit(signal);

    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("leaves the signals to the shutdown once the service has started", () => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    const shutdown = vi.fn(() => Promise.resolve());

    const started = exitWhileStarting(signals, new RecordingLogger(), exit);
    registerShutdownSignals(shutdown, signals);
    started();
    signals.emit("SIGTERM");

    expect(exit).not.toHaveBeenCalled();
    expect(shutdown.mock.calls).toEqual([["SIGTERM"]]);
    expect([signals.listenerCount("SIGTERM"), signals.listenerCount("SIGINT")]).toEqual([1, 1]);
  });
});
