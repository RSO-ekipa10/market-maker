import { randomUUID } from "node:crypto";
import type { Clock, Delay, Random } from "../usecases/ports.js";

// The real time, waits and chance behind the use cases' ports; tests bring their own (TestClock, InstantDelay,
// FixedRandom).

export const systemClock: Clock = { now: () => new Date() };

/** A plain timer. It keeps the process alive, so a run that sleeps between two attempts is not cut short by an idle loop. */
export const systemDelay: Delay = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Only the jitter of the retry waits draws from it. */
export const mathRandom: Random = { next: () => Math.random() };

/** One id per trigger, sent as X-Correlation-Id with every call the run makes. */
export const newCorrelationId = (): string => randomUUID();
