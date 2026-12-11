// The use cases the adapters call. The class lives next to this file (quote-market.ts); callers depend on the interface
// only.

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
