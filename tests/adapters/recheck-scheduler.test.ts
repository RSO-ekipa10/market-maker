import { afterEach, describe, expect, it, vi } from "vitest";
import { RecheckScheduler } from "../../src/adapters/recheck-scheduler.js";
import type { RecheckInput, RecheckOpenMarketsUseCase, RecheckSummary } from "../../src/usecases/use-cases.js";
import { RecordingLogger, TestSettings } from "../support/fakes.js";

const summaryOf = (changes: Partial<RecheckSummary> = {}): RecheckSummary => ({
  completed: true,
  failure: null,
  disabled: false,
  markets: 3,
  failed: 0,
  quoted: 3,
  unchanged: 0,
  stopped: 0,
  notReady: 0,
  notFound: 0,
  contended: 0,
  refused: 0,
  ...changes,
});

/** Lets the promise chains that wait on nothing but each other run to their end. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A check that answers at once, or when the test lets it. */
class StubCheck implements RecheckOpenMarketsUseCase {
  readonly inputs: RecheckInput[] = [];
  /** The next answers, first in first out; a missing one is the plain summary. */
  readonly answers: Array<() => Promise<RecheckSummary>> = [];

  execute(input: RecheckInput): Promise<RecheckSummary> {
    this.inputs.push(input);
    return this.answers.shift()?.() ?? Promise.resolve(summaryOf());
  }

  /** The next check is held until `release` or `fail` is called. */
  hold(): { release: (summary?: RecheckSummary) => void; fail: (error: Error) => void } {
    const handles = {} as { resolve: (summary: RecheckSummary) => void; reject: (error: Error) => void };
    this.answers.push(() => new Promise((resolve, reject) => Object.assign(handles, { resolve, reject })));
    return { release: (summary = summaryOf()) => handles.resolve(summary), fail: (error) => handles.reject(error) };
  }
}

/** Timers that fire when the test says so. */
class ManualTimers {
  /** The wait asked for by each timer set, in order. */
  readonly waits: number[] = [];
  readonly cleared: number[] = [];
  private readonly armed = new Map<number, () => void>();
  private last = 0;

  readonly setTimer = (fn: () => void, ms: number): number => {
    this.last += 1;
    this.waits.push(ms);
    this.armed.set(this.last, fn);
    return this.last;
  };

  readonly clearTimer = (handle: number | NodeJS.Timeout): void => {
    this.cleared.push(Number(handle));
    this.armed.delete(Number(handle));
  };

  get pending(): number {
    return this.armed.size;
  }

  /** Fires the one timer that waits, as the clock would. */
  async fire(): Promise<void> {
    const [handle, fn] = [...this.armed.entries()][0] ?? [];
    if (handle === undefined || fn === undefined) throw new Error("no timer waits");
    this.armed.delete(handle);
    fn();
    await settle();
  }
}

function setup() {
  const check = new StubCheck();
  const timers = new ManualTimers();
  const settings = new TestSettings();
  const logger = new RecordingLogger();
  let issued = 0;
  const scheduler = new RecheckScheduler({
    recheck: check,
    settings,
    logger,
    newCorrelationId: () => `run-${(issued += 1)}`,
    timers: { set: timers.setTimer, clear: timers.clearTimer },
  });
  return { check, timers, settings, logger, scheduler };
}

describe("the loop", () => {
  it("checks at once on start and waits only after the run has ended", async () => {
    const { check, timers, scheduler } = setup();
    const held = check.hold();

    scheduler.start();
    await settle();

    expect(check.inputs.map((input) => input.correlationId)).toEqual(["run-1"]);
    expect(timers.waits).toEqual([]);

    held.release();
    await settle();

    expect(timers.waits).toEqual([30_000]);
    await scheduler.stop();
  });

  it("starts the next run when the timer fires, under a new correlation id", async () => {
    const { check, timers, scheduler } = setup();

    scheduler.start();
    await settle();
    await timers.fire();
    await timers.fire();

    expect(check.inputs.map((input) => input.correlationId)).toEqual(["run-1", "run-2", "run-3"]);
    expect(timers.waits).toHaveLength(3);
    await scheduler.stop();
  });

  it("reads the interval again before every wait", async () => {
    const { timers, settings, scheduler } = setup();

    scheduler.start();
    await settle();
    settings.settings = { ...settings.settings, recheckIntervalMs: 5000 };
    await timers.fire();
    settings.settings = { ...settings.settings, recheckIntervalMs: 90_000 };
    await timers.fire();

    expect(timers.waits).toEqual([30_000, 5000, 90_000]);
    await scheduler.stop();
  });

  it("runs one chain however often it is started", async () => {
    const { check, timers, scheduler } = setup();

    scheduler.start();
    scheduler.start();
    await settle();

    expect(check.inputs).toHaveLength(1);
    expect(timers.pending).toBe(1);
    await scheduler.stop();
  });

  it("goes on after a run that throws, and says so with the correlation id", async () => {
    const { check, timers, logger, scheduler } = setup();
    check.answers.push(() => Promise.reject(new Error("list broke")));

    scheduler.start();
    await settle();

    expect(logger.messages("error")).toEqual(["Periodic check of the open markets failed; the next one is scheduled"]);
    expect(logger.lines[0]?.fields).toMatchObject({ correlationId: "run-1", err: expect.objectContaining({ message: "list broke" }) });
    expect(timers.pending).toBe(1);

    await timers.fire();
    expect(check.inputs).toHaveLength(2);
    await scheduler.stop();
  });
});

describe("runNow", () => {
  it("answers the summary of the run it made", async () => {
    const { check, scheduler } = setup();
    check.answers.push(() => Promise.resolve(summaryOf({ markets: 9, quoted: 4, unchanged: 5 })));

    expect(await scheduler.runNow()).toMatchObject({ markets: 9, quoted: 4, unchanged: 5 });
  });

  it("starts nothing while a run is in progress, and does not move the timer", async () => {
    const { check, timers, scheduler } = setup();
    const held = check.hold();

    const first = scheduler.runNow();
    expect(await scheduler.runNow()).toBeNull();
    expect(check.inputs).toHaveLength(1);

    held.release();
    await first;
    expect(timers.waits).toEqual([]);
  });

  it("is not disturbed by a timer that fires during a run asked for by hand: no second run, and the next wait follows", async () => {
    const { check, timers, scheduler } = setup();
    scheduler.start();
    await settle();
    const held = check.hold();
    const byHand = scheduler.runNow();

    await timers.fire();

    expect(check.inputs).toHaveLength(2);
    expect(timers.pending).toBe(1);

    held.release();
    await byHand;
    await scheduler.stop();
  });

  it("answers null when the run threw", async () => {
    const { check, scheduler } = setup();
    check.answers.push(() => Promise.reject(new Error("broke")));

    expect(await scheduler.runNow()).toBeNull();
  });
});

describe("stop", () => {
  it("tells the run in progress to stop, waits for it and starts no other", async () => {
    const { check, timers, scheduler } = setup();
    const held = check.hold();
    scheduler.start();
    await settle();
    expect(check.inputs[0]?.shouldStop?.()).toBe(false);

    let stopped = false;
    const stopping = scheduler.stop().then(() => {
      stopped = true;
    });
    await settle();

    expect(check.inputs[0]?.shouldStop?.()).toBe(true);
    expect(stopped).toBe(false);

    held.release(summaryOf({ completed: false, failure: "stopped" }));
    await stopping;

    expect(timers.waits).toEqual([]);
    expect(check.inputs).toHaveLength(1);
  });

  it("clears the timer that waits between two runs, and the loop ends", async () => {
    const { check, timers, scheduler } = setup();
    scheduler.start();
    await settle();
    expect(timers.pending).toBe(1);

    await scheduler.stop();

    expect(timers.cleared).toEqual([1]);
    expect(timers.pending).toBe(0);
    expect(check.inputs).toHaveLength(1);
  });

  it("leaves nothing to start or run afterwards", async () => {
    const { check, scheduler } = setup();

    await scheduler.stop();
    scheduler.start();

    expect(await scheduler.runNow()).toBeNull();
    expect(check.inputs).toHaveLength(0);
  });

  it("resolves also when the run it waits for failed, and logs that failure", async () => {
    const { check, logger, scheduler } = setup();
    const held = check.hold();
    scheduler.start();
    await settle();

    const stopping = scheduler.stop();
    held.fail(new Error("list broke"));
    await stopping;

    expect(logger.messages("error")).toEqual(["Periodic check of the open markets failed; the next one is scheduled"]);
  });
});

describe("the log line of a run", () => {
  it("is info with the counts and the correlation id when nothing failed", async () => {
    const { logger, scheduler } = setup();

    await scheduler.runNow();

    expect(logger.lines).toEqual([
      { level: "info", fields: { correlationId: "run-1", ...summaryOf() }, message: "Periodic check of the open markets ended" },
    ]);
  });

  it.each([{ failed: 1 }, { refused: 2 }])("is warn when %o", async (counts) => {
    const { check, logger, scheduler } = setup();
    check.answers.push(() => Promise.resolve(summaryOf(counts)));

    await scheduler.runNow();

    expect(logger.lines.map((line) => line.level)).toEqual(["warn"]);
  });

  it("stays info for a run that ended early, was stopped or was switched off", async () => {
    const { check, logger, scheduler } = setup();
    check.answers.push(
      () => Promise.resolve(summaryOf({ completed: false, failure: "TradingUnavailable: down" })),
      () => Promise.resolve(summaryOf({ disabled: true, markets: 0, quoted: 0 })),
    );

    await scheduler.runNow();
    await scheduler.runNow();

    expect(logger.lines.map((line) => line.level)).toEqual(["info", "info"]);
  });
});

describe("the timers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("do not keep the process alive: an object handle is unref'd, a plain number is left alone", async () => {
    const handle = { unref: vi.fn() };
    const scheduler = new RecheckScheduler({
      recheck: new StubCheck(),
      settings: new TestSettings(),
      logger: new RecordingLogger(),
      newCorrelationId: () => "id",
      timers: { set: () => handle as unknown as NodeJS.Timeout, clear: () => undefined },
    });

    scheduler.start();
    await settle();
    await scheduler.stop();

    expect(handle.unref).toHaveBeenCalledTimes(1);

    const plain = setup();
    plain.scheduler.start();
    await settle();
    expect(plain.timers.pending).toBe(1);
    await plain.scheduler.stop();
  });

  it("are setTimeout and clearTimeout by default, set to the interval of the settings", async () => {
    vi.useFakeTimers();
    const check = new StubCheck();
    const settings = new TestSettings();
    settings.settings = { ...settings.settings, recheckIntervalMs: 6000 };
    const scheduler = new RecheckScheduler({ recheck: check, settings, logger: new RecordingLogger(), newCorrelationId: () => "id" });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(5999);
    expect(check.inputs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check.inputs).toHaveLength(2);

    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check.inputs).toHaveLength(2);
  });
});
