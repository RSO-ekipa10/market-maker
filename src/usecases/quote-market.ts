import { quotingStateOf } from "../domain/book.js";
import type { BotBook } from "../domain/book.js";
import { DomainError } from "../domain/errors.js";
import { offerViolations, sameOffers } from "../domain/offers.js";
import type { Offer } from "../domain/offers.js";
import { computeOffers, referencePriceOf } from "../domain/pricing.js";
import type { PricingInput } from "../domain/pricing.js";
import type { QuoteDeps, QuotingSettings } from "./ports.js";
import { KeyedSerializer, STALE_RETRY_ATTEMPTS, staleRetryDelayMs } from "./support.js";
import type { QuoteMarketInput, QuoteMarketUseCase, QuoteOutcome } from "./use-cases.js";

/** What one attempt ends with when it does not end the run: trading said a trade came in since the read. */
const STALE = Symbol("stale");

/** The values every attempt of one run shares. */
interface Run {
  input: QuoteMarketInput;
  settings: QuotingSettings;
  context: { correlationId: string };
  /** Log fields that hold for the whole run; an attempt adds what it learned from the book. */
  base: Record<string, unknown>;
  tenantMismatchLogged: boolean;
}

/**
 * One quote run of one market (ADR-041). The bot keeps no copy of the book: a run reads it, computes the offers
 * (pricing.ts, ADR-057) and replaces the resting ones in one PUT priced on the book's trade sequence. A list equal to
 * the resting one is not sent, so a duplicate, late or reordered notice costs one read.
 *
 * A trade between the read and the PUT is answered 409 stale_sequence (a trade raises the sequence, a replacement does
 * not). The run then waits a growing, jittered time and reads again, up to STALE_RETRY_ATTEMPTS times, and ends as
 * "contended": every trade that caused a stale answer causes a run of its own, so nothing is lost.
 *
 * Runs of one market do not overlap (KeyedSerializer): two runs would read the same book and the second PUT would only
 * meet a stale sequence. The whole run, retries included, is one unit, so a notice that arrives while a run waits joins
 * the waiting run, which starts after the one in progress and so reads a book at least as new as the notice.
 */
export class QuoteMarket implements QuoteMarketUseCase {
  constructor(
    private readonly deps: QuoteDeps,
    private readonly serializer: KeyedSerializer<QuoteOutcome> = new KeyedSerializer(),
  ) {}

  execute(input: QuoteMarketInput): Promise<QuoteOutcome> {
    return this.serializer.run(input.marketId, () => this.observed(input));
  }

  /** Inside the serialized unit, so that callers who share a run are counted once. */
  private async observed(input: QuoteMarketInput): Promise<QuoteOutcome> {
    const outcome = await this.run(input).catch((error: unknown) => {
      this.deps.observer?.runEnded({ kind: "error" });
      throw error;
    });
    this.deps.observer?.runEnded(outcome);
    return outcome;
  }

  private async run(input: QuoteMarketInput): Promise<QuoteOutcome> {
    const { settings: source, logger, delay, random } = this.deps;
    // Read once, so every attempt of the run prices with the same settings.
    const settings = source.current();
    const base = { marketId: input.marketId, tenantId: input.tenantId, trigger: input.trigger, correlationId: input.correlationId };
    if (!settings.enabled) {
      logger.debug(base, "Quoting is switched off");
      return { kind: "disabled" };
    }

    const run: Run = { input, settings, base, context: { correlationId: input.correlationId }, tenantMismatchLogged: false };
    for (let attempt = 1; attempt <= STALE_RETRY_ATTEMPTS; attempt += 1) {
      const result = await this.attempt(run, attempt);
      if (result !== STALE) return result;
      // No wait after the last attempt: the run ends right away.
      if (attempt < STALE_RETRY_ATTEMPTS) await delay.sleep(staleRetryDelayMs(attempt, random));
    }
    logger.warn({ ...base, attempts: STALE_RETRY_ATTEMPTS }, "Gave up after repeated stale trade sequences");
    return { kind: "contended", attempts: STALE_RETRY_ATTEMPTS };
  }

  /** One read of the book and, if the offers differ, one PUT. */
  private async attempt(run: Run, attempt: number): Promise<QuoteOutcome | typeof STALE> {
    const { trading, clock, logger } = this.deps;
    const { input, settings, context } = run;

    const book = await trading.getBotBook(input.marketId, context);
    if (book === null) {
      logger.warn(run.base, "Trading has no such market");
      return { kind: "not_found" };
    }
    const fields = { ...run.base, tenantId: book.market.tenantId, tradeSequence: book.tradeSequence };
    // Trading takes the tenant from the market and not from the notice: a difference deserves a line, not a stop.
    if (!run.tenantMismatchLogged && input.tenantId !== null && input.tenantId !== book.market.tenantId) {
      run.tenantMismatchLogged = true;
      logger.warn({ ...fields, eventTenantId: input.tenantId }, "The book is of another tenant than the notice names; trading decides");
    }

    const state = quotingStateOf(book, clock.now());
    if (state.kind === "stopped") {
      logger.info({ ...fields, reason: state.reason }, "Market is no longer quoted");
      return state;
    }
    if (state.kind === "not_ready") {
      logger.info({ ...fields, reason: state.reason }, "Market cannot be quoted yet");
      return state;
    }

    let priced: { offers: Offer[]; referencePriceMicro: number | null };
    try {
      priced = priceBook(book, state, settings);
    } catch (error) {
      // Settings are range-checked at load, so only a book trading should not send gets here. Kept to this market, so a
      // pass over many markets goes on with the rest.
      if (!(error instanceof DomainError)) throw error;
      logger.error({ ...fields, code: error.code, detail: error.message }, "Could not compute the offers");
      return { kind: "refused", status: 0, code: error.code, detail: error.message };
    }
    const { offers, referencePriceMicro } = priced;

    // Trading's own rules, applied before sending: a list that breaks one is a defect of the pricing, never sent.
    const violations = offerViolations(offers, book.holdings, book.maxOffersPerSide);
    if (violations.length > 0) {
      const detail = violations.join("; ");
      logger.error({ ...fields, referencePriceMicro, offers: offers.length, detail }, "The computed list breaks trading's rules and was not sent");
      return { kind: "refused", status: 0, code: "invariant_violated", detail };
    }

    // No offers rest, so there is no sequence they were priced on: an empty list equals an empty book. Any other equal
    // list is sent again when it is priced on an older sequence, so the book carries the current one.
    const upToDate = offers.length === 0 || book.offersPricedOnSequence === book.tradeSequence;
    if (upToDate && sameOffers(offers, book.offers)) {
      logger.debug({ ...fields, referencePriceMicro, offers: book.offers.length }, "Resting offers are already right");
      return { kind: "unchanged", tradeSequence: book.tradeSequence };
    }

    // On the book's trade sequence, not offersPricedOnSequence: a fill leaves that one as it was.
    const result = await trading.replaceBotOrders(input.marketId, { basedOnSequence: book.tradeSequence, offers }, context);
    if (result.kind === "replaced") {
      logger.info({ ...fields, referencePriceMicro, offers: offers.length, attempts: attempt }, "Replaced the resting offers");
      return { kind: "quoted", tradeSequence: book.tradeSequence, offers: offers.length, attempts: attempt };
    }
    if (result.kind === "stale_sequence") {
      logger.debug({ ...fields, attempt, currentSequence: result.tradeSequence }, "A trade came in after the read");
      return STALE;
    }
    if (result.kind === "refused") {
      const { status, code, detail } = result;
      logger.error({ ...fields, status, code, detail }, "Trading refused the list");
      return { kind: "refused", status, code, detail };
    }
    if (result.kind === "not_found") {
      logger.warn(fields, "Trading has no such market");
      return { kind: "not_found" };
    }
    logger.info({ ...fields, reason: result.kind }, "Market is no longer quoted");
    return { kind: "stopped", reason: result.kind };
  }
}

/** The ladder for a book, with the price it is built around (for the log). Throws DomainError for what pricing refuses. */
function priceBook(
  book: BotBook,
  market: Pick<PricingInput, "fundingMicro" | "startingPriceMicro" | "maxOffersPerSide">,
  settings: QuotingSettings,
): { offers: Offer[]; referencePriceMicro: number | null } {
  const { fundingMicro, startingPriceMicro, maxOffersPerSide } = market;
  const input: PricingInput = { holdings: book.holdings, fundingMicro, startingPriceMicro, maxOffersPerSide };
  return { offers: computeOffers(input, settings), referencePriceMicro: referencePriceOf(input) };
}
