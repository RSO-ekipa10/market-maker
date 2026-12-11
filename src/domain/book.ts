import type { Offer } from "./offers.js";

// The bot's view of one market as trading's internal API answers it (bot-book of the outgoing contract). Nothing here is
// kept between runs (ADR-041): each quote run reads a new book, so these types describe one answer.

/** The bot account's balances in trading's ledger. */
export interface Holdings {
  yesMicro: number;
  noMicro: number;
  balanceMicro: number;
}

export const MARKET_STATUSES = ["funded", "open", "closed", "resolved"] as const;
export type MarketStatus = (typeof MARKET_STATUSES)[number];

export interface BotMarket {
  tenantId: string;
  marketId: string;
  version: number;
  status: MarketStatus;
  tradeSequence: number;
  /** Microcredits the bot account was funded with (the pairs it received); null before the funding call. */
  fundingMicro: number | null;
  /** The creator's YES price in microcredits per share; null until trading has processed MarketOpened. */
  startingPriceMicro: number | null;
  /** Null until trading has processed MarketOpened. */
  closeTime: Date | null;
}

export interface BotBook {
  market: BotMarket;
  holdings: Holdings;
  /** The resting offers, in no particular order. */
  offers: Offer[];
  /**
   * What trading accepts per side right now (its runtime MAX_OFFERS_PER_SIDE, 1 to 50). A replacement above it is
   * refused with 400, so the bot never quotes more levels than this.
   */
  maxOffersPerSide: number;
  /** `basedOnSequence` of the next replacement. */
  tradeSequence: number;
  /** The sequence the resting offers were priced on, null without offers. Informational: a fill does not change it. */
  offersPricedOnSequence: number | null;
}

export type QuotingState =
  | { kind: "quote"; fundingMicro: number; startingPriceMicro: number; maxOffersPerSide: number }
  | { kind: "stopped"; reason: "closed" | "resolved" | "past_close_time" }
  // Not priceable yet; a later event or the periodic check tries again.
  | { kind: "not_ready"; reason: "no_starting_price" | "not_funded" };

/**
 * Decides from the book alone whether the bot quotes now. Trading cancels the offers of a closed, resolved or
 * past-close market itself and answers 409 market_not_open to a new list, so those are stopped. A funded copy is quoted
 * as soon as it has a starting price: its offers rest until the market opens.
 */
export function quotingStateOf(book: BotBook, now: Date): QuotingState {
  const { market, maxOffersPerSide } = book;
  if (market.status === "closed" || market.status === "resolved") return { kind: "stopped", reason: market.status };
  if (market.closeTime !== null && market.closeTime.getTime() <= now.getTime()) return { kind: "stopped", reason: "past_close_time" };
  const { fundingMicro, startingPriceMicro } = market;
  if (fundingMicro === null) return { kind: "not_ready", reason: "not_funded" };
  if (startingPriceMicro === null) return { kind: "not_ready", reason: "no_starting_price" };
  return { kind: "quote", fundingMicro, startingPriceMicro, maxOffersPerSide };
}
