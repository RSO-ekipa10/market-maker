import type { Logger } from "./usecases/ports.js";

/** The most the close may take, counted after the drain delay. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** What a shutdown does. The composition root supplies the real steps, the tests fakes. */
export interface ShutdownSteps {
  /** Readiness answers 503 from now on. */
  drain(): void;
  /** Closes the HTTP server. */
  closeServer(): Promise<void>;
}

export interface ShutdownOptions {
  logger: Logger;
  /** How long the service keeps working after readiness turned 503 (SHUTDOWN_DELAY_MS). */
  delayMs: number;
  /** Hard limit for the close; when it passes, the process exits with 1. Default SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Ends the process; process.exit in production. */
  exit: (code: number) => void;
}

/**
 * Runs `shutdown` on SIGTERM and SIGINT. The listeners stay registered (`on`, not `once`): with none left, a second
 * signal would end the process at once, before the first shutdown is done.
 */
export function registerShutdownSignals(
  shutdown: (signal: string) => Promise<void>,
  target: { on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown } = process,
): void {
  target.on("SIGTERM", () => void shutdown("SIGTERM"));
  target.on("SIGINT", () => void shutdown("SIGINT"));
}

/**
 * Graceful shutdown: drain (readiness 503), wait `delayMs`, close the server, exit 0. A timer started with the drain
 * exits with 1 when this takes longer than `delayMs` plus `timeoutMs`; it does not keep the process alive. A failing
 * step exits with 1. A second signal changes nothing.
 */
export function createShutdown(steps: ShutdownSteps, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let started = false;

  return async (signal) => {
    if (started) return;
    started = true;
    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    const hardExit = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, delayMs + timeoutMs);
    hardExit.unref();
    try {
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      await steps.closeServer();
      logger.info({}, "Stopped");
      clearTimeout(hardExit);
      exit(0);
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      clearTimeout(hardExit);
      exit(1);
    }
  };
}
