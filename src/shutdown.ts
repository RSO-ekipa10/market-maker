import type { Logger } from "./usecases/ports.js";

/** Upper bound for closing the server; it starts counting once the drain delay is over. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ShutdownOptions {
  /** Terminates the process (process.exit in production). */
  exit: (code: number) => void;
  logger: Logger;
  /** Grace period between draining and closing (SHUTDOWN_DELAY_MS). */
  delayMs: number;
  /** Deadline for the whole sequence after `delayMs`; exceeding it exits with 1. Defaults to SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** The actions a shutdown performs, in this order; main.ts passes the real ones, tests pass recorders. */
export interface ShutdownSteps {
  /** From here on readiness answers 503. */
  drain: () => void;
  /** Stops both event consumers: the message in hand is finished and settled, the rest stay on their streams. */
  stopConsumers: () => Promise<void>;
  /** No new periodic check; resolves once the one in progress has ended at its next market, so no call to trading is left open. */
  stopRecheck: () => Promise<void>;
  /** Stops reading the runtime file, so no settings change while the server closes. */
  stopRuntimeConfig: () => Promise<void>;
  /** Stops accepting connections and waits for open ones, the metrics listener after the server. */
  closeServer: () => Promise<void>;
  /** Sends the last traces, for a limited time; after everything else, which still adds to them. */
  sendTraces: () => Promise<void>;
}

type SignalName = "SIGTERM" | "SIGINT";

const SIGNALS: readonly SignalName[] = ["SIGTERM", "SIGINT"];

/**
 * Hooks `shutdown` to SIGTERM and SIGINT. Listeners are permanent on purpose: once the last one is gone, Node's default
 * handler would kill the process on a repeated signal while the first shutdown is still running.
 */
export function registerShutdownSignals(
  shutdown: (signal: string) => Promise<void>,
  target: { on(signal: SignalName, listener: () => void): unknown } = process,
): void {
  for (const signal of SIGNALS) {
    target.on(signal, () => {
      void shutdown(signal);
    });
  }
}

/** What a process gives the signals to, while the listeners may still be taken away again. */
export interface StartingSignalSource {
  on(signal: SignalName, listener: () => void): unknown;
  off(signal: SignalName, listener: () => void): unknown;
}

/**
 * Until there is a shutdown to run: a signal ends the process at once. Node is process 1 in the container, and the kernel
 * drops a signal that process 1 has no listener for, so a stop during a long start lasted until the SIGKILL. Returns
 * what takes the listeners away again.
 */
export function exitWhileStarting(source: StartingSignalSource, logger: Logger, exit: (code: number) => void): () => void {
  const stop = (signal: string): void => {
    logger.info({ signal }, "Stopped before the start was over");
    exit(0);
  };
  const listeners = SIGNALS.map((signal) => ({ signal, listener: () => stop(signal) }));
  for (const { signal, listener } of listeners) source.on(signal, listener);
  return () => {
    for (const { signal, listener } of listeners) source.off(signal, listener);
  };
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Builds the shutdown routine: drain, pause for `delayMs`, stop the consumers, the periodic check and the runtime file
 * watcher, close the server, send the last traces, exit 0. A watchdog armed at the drain exits with 1 if all that outlasts
 * `delayMs + timeoutMs`; it is unref'd so it cannot hold the process open. A step that throws also exits with 1. Calls
 * after the first are no-ops.
 */
export function createShutdown(steps: ShutdownSteps, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const deadlineMs = delayMs + (options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS);
  let running = false;

  return async (signal) => {
    if (running) return;
    running = true;

    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");

    const watchdog = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, deadlineMs);
    watchdog.unref();

    let code = 0;
    try {
      if (delayMs > 0) await pause(delayMs);
      for (const stop of [steps.stopConsumers, steps.stopRecheck, steps.stopRuntimeConfig, steps.closeServer, steps.sendTraces]) await stop();
      logger.info({}, "Stopped");
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      code = 1;
    }
    clearTimeout(watchdog);
    exit(code);
  };
}
