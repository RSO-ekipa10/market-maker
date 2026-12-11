import type { Logger, QuotingSettingsSource } from "../usecases/ports.js";
import type { RecheckOpenMarketsUseCase, RecheckSummary } from "../usecases/use-cases.js";

type TimerHandle = NodeJS.Timeout | number;

/** The two timer functions, replaceable so that a test decides when a wait ends. */
export interface Timers {
  set: (fn: () => void, ms: number) => TimerHandle;
  clear: (handle: TimerHandle) => void;
}

const SYSTEM_TIMERS: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => {
    clearTimeout(handle);
  },
};

export interface RecheckSchedulerOptions {
  logger: Logger;
  /** One id per run; it goes out as X-Correlation-Id with every call of that run. */
  newCorrelationId: () => string;
  recheck: RecheckOpenMarketsUseCase;
  /** Read again before every wait, so a new RECHECK_INTERVAL_MS applies from the next wait on (ADR-037). */
  settings: QuotingSettingsSource;
  /** The system's unless given. */
  timers?: Timers;
}

/** The wait between two runs: its timer, and the way to end it before the timer does. */
interface Pause {
  handle: TimerHandle;
  end: () => void;
}

/**
 * Runs the periodic check of the open markets (ADR-041): one at once on start (the start-up check), then the next
 * RECHECK_INTERVAL_MS after the previous one ended. The wait starts when a run ends, not on a fixed beat, so a slow check
 * never overlaps the next one. A run that throws is logged and the loop goes on. The timer does not keep the process
 * alive; the HTTP server does. `stop()` ends the wait, and the run in progress at its next market.
 */
export class RecheckScheduler {
  private readonly timers: Timers;
  private loop: Promise<void> | null = null;
  private running: Promise<RecheckSummary | null> | null = null;
  private pause: Pause | null = null;
  private stopped = false;

  constructor(private readonly options: RecheckSchedulerOptions) {
    this.timers = options.timers ?? SYSTEM_TIMERS;
  }

  /** Begins the loop and returns at once; a second call, or one after `stop()`, does nothing. */
  start(): void {
    if (this.loop || this.stopped) return;
    this.loop = this.keepChecking();
  }

  /**
   * A check now, outside the rhythm of the loop. Null when one is already in progress, after `stop()`, and when the run
   * threw (that is logged); the summary otherwise.
   */
  runNow(): Promise<RecheckSummary | null> {
    if (this.stopped || this.running) return Promise.resolve(null);
    const run = this.check();
    this.running = run;
    void run.finally(() => {
      if (this.running === run) this.running = null;
    });
    return run;
  }

  /** No run starts after this; resolves once the loop has ended and the run in progress has ended at its next market. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pause) {
      this.timers.clear(this.pause.handle);
      this.pause.end();
      this.pause = null;
    }
    await this.loop;
    await this.running;
  }

  private async keepChecking(): Promise<void> {
    while (!this.stopped) {
      await this.runNow();
      if (this.stopped) return;
      await this.waitInterval(this.options.settings.current().recheckIntervalMs);
    }
  }

  private waitInterval(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const handle = this.timers.set(() => {
        this.pause = null;
        resolve();
      }, ms);
      // The tests may hand back a plain number, which has no unref.
      if (typeof handle === "object") handle.unref();
      this.pause = { handle, end: resolve };
    });
  }

  /** One run, with its summary logged. It never rejects: a run that throws is logged and answers null. */
  private async check(): Promise<RecheckSummary | null> {
    const { recheck, logger, newCorrelationId } = this.options;
    const correlationId = newCorrelationId();
    try {
      const summary = await recheck.execute({ correlationId, shouldStop: () => this.stopped });
      logger[summary.failed + summary.refused > 0 ? "warn" : "info"]({ correlationId, ...summary }, "Periodic check of the open markets ended");
      return summary;
    } catch (error) {
      logger.error({ correlationId, err: error }, "Periodic check of the open markets failed; the next one is scheduled");
      return null;
    }
  }
}
