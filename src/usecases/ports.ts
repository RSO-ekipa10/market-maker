import type { BotBook, BotMarket } from "../domain/book.js";
import type { Offer } from "../domain/offers.js";
import type { PricingSettings } from "../domain/pricing.js";
import type { QuoteOutcome } from "./use-cases.js";

// Ports: what the inner layers need from the outside, as interfaces. The adapters implement them, src/main.ts wires
// them, the tests replace them with fakes.

/** pino's logger fits this shape. Never log a secret or a token. */
export interface Logger {
  debug(fields: object, message: string): void;
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

export interface Clock {
  now(): Date;
}

/** Waits between two attempts. A test resolves it at once and notes the wait. */
export type Delay = { sleep: (ms: number) => Promise<void> };

/** A number in [0, 1). Only the jitter of a wait draws from it. */
export type Random = { next: () => number };

/** The settings that may change while the bot runs: read at the start of every quote run, and the interval before every wait. */
export interface QuotingSettings extends PricingSettings {
  /** The kill switch. Off, the bot makes no call to trading; the offers already resting stay and keep filling. */
  enabled: boolean;
  /** The pause between the end of one check of all open markets and the start of the next. */
  recheckIntervalMs: number;
}

export type QuotingSettingsSource = { current: () => QuotingSettings };

/** Goes out with every call to trading as X-Correlation-Id, so that trading's logs tie the call to what triggered it. */
export type CallContext = { correlationId: string };

/** One page of GET /v1/internal/markets?status=open: every tenant, ordered by tenant id, then market id. */
export type OpenMarketsPage = {
  items: BotMarket[];
  /** Null on the last page. */
  nextCursor: string | null;
};

/** Body of PUT /v1/internal/markets/{marketId}/bot-orders. */
export type ReplaceOffersRequest = {
  offers: Offer[];
  /** The `tradeSequence` of the book the offers were priced on; not its `offersPricedOnSequence`. */
  basedOnSequence: number;
};

/** What trading answered to a replacement, for every status the contract defines except the ones that are thrown. */
export type ReplaceResult =
  /** 200: the book after the replacement. */
  | { kind: "replaced"; book: BotBook }
  /** 409 stale_sequence: a trade came in since the book was read. `tradeSequence` is the current one, when trading sent it. */
  | { kind: "stale_sequence"; tradeSequence: number | null }
  /** 409 market_not_open: closed, resolved, unfunded or past its close time. Stop quoting it. */
  | { kind: "market_not_open" }
  /** 404: trading has no such market. */
  | { kind: "not_found" }
  /**
   * 400 (validation_failed, crossed_offers) or 409 insufficient_holdings. The bot checked the list against the same
   * rules before sending, so this is a defect on one side, and sending the same list again would change nothing.
   */
  | { kind: "refused"; status: number; code: string | null; detail: string };

/**
 * trading's internal API for the bot (contracts/outgoing/trading-bot.openapi.yaml), called with the service token of the
 * client `market-maker`. Each call throws TradingUnavailable (usecases/errors.ts) when trading cannot answer now: network
 * error, timeout, 408, 429, 5xx, open circuit, no token, or 401/403, which an operator has to fix. It throws
 * TradingContractViolation for anything outside the contract. The adapter retries the two reads only; the PUT goes out
 * once per call, and the use case reads the book again before it decides anew.
 */
export interface TradingClient {
  listOpenMarkets: (page: { cursor: string | null; limit: number }, context: CallContext) => Promise<OpenMarketsPage>;
  /** Resolves to null for a 404. */
  getBotBook: (marketId: string, context: CallContext) => Promise<BotBook | null>;
  replaceBotOrders: (marketId: string, request: ReplaceOffersRequest, context: CallContext) => Promise<ReplaceResult>;
}

/** Told once how each quote run of one market ended, `error` when it threw. */
export interface QuoteObserver {
  runEnded(outcome: QuoteOutcome | { kind: "error" }): void;
}

/** What a quote run needs. */
export interface QuoteDeps {
  logger: Logger;
  clock: Clock;
  trading: TradingClient;
  settings: QuotingSettingsSource;
  /** Pause and jitter of the wait after a stale answer. */
  delay: Delay;
  random: Random;
  /** Counts the runs; without it none are counted. */
  observer?: QuoteObserver;
}
