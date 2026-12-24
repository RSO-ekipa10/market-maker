import type { MarketNotice } from "../domain/consumed.js";

// The use cases the adapters call. The classes live next to this file (quote-market.ts, recheck-open-markets.ts,
// react-to-market-event.ts); callers depend on the interfaces only.

/** What started a quote run; logged with its outcome. */
export type QuoteTrigger = "recheck" | "trade_executed" | "market_opened";

export interface QuoteMarketInput {
  correlationId: string;
  marketId: string;
  trigger: QuoteTrigger;
  /** The tenant the trigger names, or null. Only logged: trading takes the tenant from the market. */
  tenantId: string | null;
  /** The trade sequence the trigger knows of, or null. Only logged: the run prices on the sequence of the book it reads. */
  knownSequence: number | null;
}

/** Why a market is not quoted any more. */
export type StopReason = "market_not_open" | "past_close_time" | "resolved" | "closed";

/** Why a market cannot be quoted yet: MarketOpened is not processed (no starting price), or the funding has not come. */
export type NotReadyReason = "no_starting_price" | "not_funded";

/** How one quote run ended. Every failure of trading itself is thrown, not an outcome (usecases/errors.ts). */
export type QuoteOutcome =
  /** The kill switch is off; no call was made. */
  | { kind: "disabled" }
  /** Trading refused the list, or the bot's own check of it failed first (`status` 0, nothing sent). */
  | { kind: "refused"; status: number; code: string | null; detail: string }
  /** Trading knows no such market (404 on the read or the replacement). */
  | { kind: "not_found" }
  | { kind: "not_ready"; reason: NotReadyReason }
  | { kind: "stopped"; reason: StopReason }
  /** Every attempt met 409 stale_sequence, because trades kept coming. */
  | { kind: "contended"; attempts: number }
  /** The resting offers equal the computed ones and are priced on the current sequence, so nothing was sent. */
  | { kind: "unchanged"; tradeSequence: number }
  /** One replacement went through, priced on `tradeSequence`; `attempts` counts the replacements sent. */
  | { kind: "quoted"; tradeSequence: number; offers: number; attempts: number };

export interface QuoteMarketUseCase {
  /**
   * Reads the book, computes the offers and replaces the resting ones in one PUT, reading again after a 409
   * stale_sequence. Runs of one market never overlap in the process: a call that comes while a run of its market waits
   * shares that waiting run and its outcome.
   */
  execute(input: QuoteMarketInput): Promise<QuoteOutcome>;
}

export interface RecheckInput {
  correlationId: string;
  /** Asked between two markets: true ends the run there (shutdown). */
  shouldStop?: () => boolean;
}

/** What one check counted; the scheduler logs it, at warn when `failed` or `refused` is above 0. */
export interface RecheckSummary {
  /** False when the run ended before the end of the list: trading failed as a whole, or a shutdown asked it to stop. */
  completed: boolean;
  /** Why the run ended early, or null. */
  failure: string | null;
  /** The kill switch was off, at the start or during the run: no further call was made. */
  disabled: boolean;
  /** Markets whose quote run was started, whatever its outcome; the counts below add up to this one. */
  markets: number;
  /** Markets whose quote run threw a failure of trading that did not end the check; the run went on. */
  failed: number;
  quoted: number;
  unchanged: number;
  stopped: number;
  notReady: number;
  notFound: number;
  contended: number;
  refused: number;
}

export interface RecheckOpenMarketsUseCase {
  /**
   * Lists every open market of every tenant, page by page, and runs a quote run for each (trigger "recheck"). A market
   * whose run fails on its own is counted and passed over. The run ends early when the list call fails, when trading is
   * unavailable as a whole (scope "service") or on `shouldStop`; the next run then goes on at the market after the one
   * reached (at that market itself when its call never went out) and wraps round to the front of the list.
   */
  execute(input: RecheckInput): Promise<RecheckSummary>;
}

/** How the reaction to one event ended. */
export type EventOutcome =
  | QuoteOutcome
  /** Written before the process started; no call was made. */
  | { kind: "before_start" }
  /** MarketClosed or MarketResolved: there is nothing to quote and no call was made. */
  | { kind: "market_ended" };

export interface ReactToMarketEventUseCase {
  /** Quotes the market of an opening or a trade. A failure of trading is thrown, as by the quote run. */
  execute(notice: MarketNotice): Promise<EventOutcome>;
}
