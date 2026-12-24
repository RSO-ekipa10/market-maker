import type { MarketNotice } from "../domain/consumed.js";
import { EVENT_BEFORE_START_MARGIN_MS } from "./support.js";
import type { EventOutcome, QuoteMarketUseCase, ReactToMarketEventUseCase } from "./use-cases.js";

/**
 * What one consumed event leads to (ADR-041). MarketOpened and TradeExecuted start a quote run, which reads the book
 * from trading, so a repeated, late or reordered event costs one read and decides nothing. MarketClosed and
 * MarketResolved need no call: trading cancels the offers itself and no longer lists the market as open.
 *
 * A durable consumer that was away delivers what it missed. Events older than the process are passed over, because the
 * periodic check quotes every open market at start.
 */
export class ReactToMarketEvent implements ReactToMarketEventUseCase {
  private readonly oldestMs: number;

  constructor(
    private readonly quote: QuoteMarketUseCase,
    startedAt: Date,
  ) {
    this.oldestMs = startedAt.getTime() - EVENT_BEFORE_START_MARGIN_MS;
  }

  async execute(notice: MarketNotice): Promise<EventOutcome> {
    const { kind, marketId, tenantId, eventId, correlationId, time, tradeSequence } = notice;
    if (kind === "market_closed" || kind === "market_resolved") return { kind: "market_ended" };
    if (time !== null && time.getTime() < this.oldestMs) return { kind: "before_start" };
    return this.quote.execute({ marketId, tenantId, trigger: kind, knownSequence: tradeSequence, correlationId: correlationId ?? eventId });
  }
}
