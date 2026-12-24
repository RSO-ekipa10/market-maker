import type { Random } from "./ports.js";

// Constants and helpers the use cases share. Fixed values rather than settings: changing one is a code change with
// its tests.

/** Attempts of one quote run while trading keeps answering 409 stale_sequence. */
export const STALE_RETRY_ATTEMPTS = 5;
/** The wait after attempt `n` is this times `n` times a factor from 0.5 to 1.5, so concurrent bots drift apart. */
export const STALE_RETRY_BASE_DELAY_MS = 100;
/** Markets per page of the periodic check: trading's default; its maximum is 500. */
export const LIST_PAGE_SIZE = 100;
/**
 * An event written this long before the process started needs no quote run: the start-up check reads every open book
 * anyway. The margin covers clocks that differ between the publisher and the bot.
 */
export const EVENT_BEFORE_START_MARGIN_MS = 60_000;

/** The wait before attempt `attempt + 1`; `attempt` counts from 1. */
export function staleRetryDelayMs(attempt: number, random: Random): number {
  return Math.floor(STALE_RETRY_BASE_DELAY_MS * attempt * (0.5 + random.next()));
}

const ignore = (): undefined => undefined;

/**
 * Runs the work of one key at a time. A second call while a run is in progress queues one run behind it; every call that
 * comes while that run waits gets the same run and result, and its work is the first caller's. Since the queued run
 * starts after the one in progress, it reads at least as much as any caller that joined it. The failure of a run goes to
 * its own callers only.
 *
 * Inside one process only. It is enough because the bot runs as one replica: a replacement does not change the trade
 * sequence, so two writers on one market would both be accepted and overwrite each other.
 */
export class KeyedSerializer<T> {
  private readonly inProgress = new Map<string, Promise<T>>();
  private readonly queued = new Map<string, Promise<T>>();

  run(key: string, work: () => Promise<T>): Promise<T> {
    const waiting = this.queued.get(key);
    if (waiting) return waiting;
    const current = this.inProgress.get(key);
    if (!current) return this.launch(key, work);

    const turn = current.then(ignore, ignore).then(() => {
      this.queued.delete(key);
      return this.launch(key, work);
    });
    this.queued.set(key, turn);
    return turn;
  }

  /** How many keys have a run in progress. */
  get activeKeys(): number {
    return this.inProgress.size;
  }

  private launch(key: string, work: () => Promise<T>): Promise<T> {
    // A work function that throws before it returns a promise fails the run like any other.
    const started = new Promise<T>((resolve) => {
      resolve(work());
    });
    const release = (): void => {
      if (this.inProgress.get(key) === started) this.inProgress.delete(key);
    };
    started.then(release, release);
    this.inProgress.set(key, started);
    return started;
  }
}
