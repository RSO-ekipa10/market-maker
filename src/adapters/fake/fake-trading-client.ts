import type { BotBook, BotMarket, Holdings, MarketStatus } from "../../domain/book.js";
import { TRADING_DEFAULT_MAX_OFFERS_PER_SIDE, offerViolations, sortOffers } from "../../domain/offers.js";
import type { Offer } from "../../domain/offers.js";
import { MICROS_PER_UNIT } from "../../domain/units.js";
import type { Side } from "../../domain/units.js";
import { TradingContractViolation, TradingUnavailable } from "../../usecases/errors.js";
import type { CallContext, Clock, OpenMarketsPage, ReplaceOffersRequest, ReplaceResult, TradingClient } from "../../usecases/ports.js";

// Trading's internal API for the bot, in memory (contracts/outgoing/trading-bot.openapi.yaml). It backs the local mode
// (APP_ENV=local without TRADING_URL) and the use-case tests. Only what the three calls can observe is modelled: the
// market copy, the bot account's holdings, its resting offers and the trade sequence.

/** Fixed ids, so a log line of the local mode can be found by hand. */
export const DEMO_TENANT_ID = "00000000-0000-7000-8000-00000000d3a0";
export const DEMO_MARKET_ID = "00000000-0000-7000-8000-00000000d3a1";
const DEMO_FUNDING_MICRO = 5000 * MICROS_PER_UNIT;
const DEMO_STARTING_PRICE_MICRO = 600_000;
const DEMO_DAYS_TO_CLOSE = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
/** `limit` of a list call, as the contract bounds it. */
const LIST_LIMIT_MAX = 500;
/** Trading's runtime MAX_OFFERS_PER_SIDE stays within 1..50. */
const OFFER_LIMIT_MAX = 50;

export type CallMethod = "list" | "book" | "replace";

/** A call the fake received. Calls that failed, on purpose or not, are listed too. */
export interface RecordedCall {
  correlationId: string;
  method: CallMethod;
  /** Null for the list call. */
  marketId: string | null;
}

/**
 * What `failNext` queues. "unavailable" and "unavailable_service" throw TradingUnavailable (scope "call", "service"),
 * "contract" throws TradingContractViolation. "stale" makes a replacement answer 409 stale_sequence although no trade
 * happened, so the next attempt succeeds.
 */
export type InjectedFailure = "unavailable" | "unavailable_service" | "contract" | "stale";

/** Narrows which call takes a queued failure; without a field, any call does. */
export interface FailNextOptions {
  marketId?: string;
  method?: CallMethod;
}

export interface FakeTradingClientOptions {
  /** What every book reports and every replacement is held to; trading's default of 10 unless given. */
  maxOffersPerSide?: number;
  clock: Clock;
}

interface Account {
  market: BotMarket;
  holdings: Holdings;
  offers: Offer[];
  /** Null while no offer rests. */
  pricedOn: number | null;
}

interface QueuedFailure extends FailNextOptions {
  kind: InjectedFailure;
}

type KeyOfMarket = Pick<BotMarket, "tenantId" | "marketId">;

const cloneOffers = (offers: readonly Offer[]): Offer[] => offers.map((offer) => ({ ...offer }));
const cloneMarket = (market: BotMarket): BotMarket => ({ ...market, closeTime: market.closeTime && new Date(market.closeTime) });

function assertOfferLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > OFFER_LIMIT_MAX) throw new RangeError(`maxOffersPerSide must be an integer from 1 to ${OFFER_LIMIT_MAX}`);
}

/** What a buyer pays for one fill: the price times the shares, rounded up to a microcredit (ADR-055). */
function priceOfFill(sharesMicro: number, priceMicro: number): number {
  const unit = BigInt(MICROS_PER_UNIT);
  return Number((BigInt(sharesMicro) * BigInt(priceMicro) + unit - 1n) / unit);
}

/** The order of the open-markets list. */
function listOrder(a: KeyOfMarket, b: KeyOfMarket): number {
  const byTenant = a.tenantId === b.tenantId ? 0 : a.tenantId < b.tenantId ? -1 : 1;
  if (byTenant !== 0) return byTenant;
  return a.marketId === b.marketId ? 0 : a.marketId < b.marketId ? -1 : 1;
}

const cursorFor = (item: KeyOfMarket): string => Buffer.from(`${item.tenantId}/${item.marketId}`).toString("base64url");

function readCursor(cursor: string): KeyOfMarket {
  const [tenantId, marketId, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split("/");
  if (!tenantId || !marketId || rest.length > 0) throw new TradingContractViolation("The cursor is not one this server issued");
  return { tenantId, marketId };
}

/** Trading's refusal of a list, from the lines `offerViolations` gives: bad shape first, then crossing, then backing. */
function refusalFor(problems: readonly string[]): { status: number; code: string; detail: string } {
  const isBacking = (line: string): boolean => line.includes("can deliver");
  const isCrossing = (line: string): boolean => line.startsWith("crossed:");
  const invalid = problems.filter((line) => !isBacking(line) && !isCrossing(line));
  if (invalid.length > 0) return { status: 400, code: "validation_failed", detail: invalid.join("; ") };
  const crossing = problems.filter(isCrossing);
  if (crossing.length > 0) return { status: 400, code: "crossed_offers", detail: crossing.join("; ") };
  return { status: 409, code: "insufficient_holdings", detail: problems.join("; ") };
}

export class FakeTradingClient implements TradingClient {
  /** Every call in order, for assertions about what was asked and how often. */
  readonly calls: RecordedCall[] = [];

  private readonly clock: Clock;
  private offerLimit: number;
  private readonly accounts = new Map<string, Account>();
  private readonly queued: QueuedFailure[] = [];
  private readonly brokenReads = new Map<string, "unavailable" | "contract">();

  constructor({ clock, maxOffersPerSide = TRADING_DEFAULT_MAX_OFFERS_PER_SIDE }: FakeTradingClientOptions) {
    assertOfferLimit(maxOffersPerSide);
    this.clock = clock;
    this.offerLimit = maxOffersPerSide;
  }

  /** The local mode: one open market of a demo tenant, 5000 credits at 0.60, closing 30 days after the clock. */
  static withDemoMarket(clock: Clock): FakeTradingClient {
    const fake = new FakeTradingClient({ clock });
    fake.addMarket({
      tenantId: DEMO_TENANT_ID,
      marketId: DEMO_MARKET_ID,
      version: 1,
      status: "open",
      tradeSequence: 0,
      fundingMicro: DEMO_FUNDING_MICRO,
      startingPriceMicro: DEMO_STARTING_PRICE_MICRO,
      closeTime: new Date(clock.now().getTime() + DEMO_DAYS_TO_CLOSE * DAY_MS),
    });
    return fake;
  }

  /**
   * Stores a market under its id, replacing one that is there, and drops its offers. Without `holdings` the account
   * holds what the funding call leaves: the funding as pairs and no credits.
   */
  addMarket(market: BotMarket, holdings?: Holdings): void {
    const pairs = market.fundingMicro ?? 0;
    this.accounts.set(market.marketId, {
      market: cloneMarket(market),
      holdings: { ...(holdings ?? { balanceMicro: 0, yesMicro: pairs, noMicro: pairs }) },
      offers: [],
      pricedOn: null,
    });
  }

  /** The book as GET bot-book answers now, as a copy; null for an unknown market. */
  book(marketId: string): BotBook | null {
    const account = this.accounts.get(marketId);
    return account ? this.bookOf(account) : null;
  }

  /**
   * A trader buys `sharesMicro` of `side`, filled from the cheapest offer up. The payment goes to the bot's credits, a
   * side that runs short of shares gets pairs made from credits, and the offers shrink. The trade sequence rises, but
   * the sequence the offers were priced on does not: a fill leaves the prices as they were. A test that asks for the
   * impossible (market not open, more than is offered) gets a plain Error.
   */
  trade(marketId: string, side: Side, sharesMicro: number): void {
    const account = this.account(marketId);
    if (account.market.status !== "open") throw new Error(`The market ${marketId} is ${account.market.status}, not open`);
    if (!Number.isSafeInteger(sharesMicro) || sharesMicro < 1) throw new Error("A trade needs a positive safe number of microshares");

    const taken = new Map<Offer, number>();
    let missing = sharesMicro;
    let payment = 0;
    for (const offer of sortOffers(account.offers)) {
      if (offer.side !== side || missing === 0) continue;
      const part = Math.min(offer.sharesMicro, missing);
      taken.set(offer, part);
      payment += priceOfFill(part, offer.priceMicro);
      missing -= part;
    }
    if (missing > 0) throw new Error(`The offers of ${side} cannot fill ${sharesMicro} microshares`);

    const [own, other] = side === "YES" ? (["yesMicro", "noMicro"] as const) : (["noMicro", "yesMicro"] as const);
    const holdings = account.holdings;
    // Each pair costs one microcredit and adds one share to both sides. A replacement that passed the backing check
    // leaves enough credits for them.
    const newPairs = Math.max(0, sharesMicro - holdings[own]);
    holdings.balanceMicro += payment - newPairs;
    holdings[own] += newPairs - sharesMicro;
    holdings[other] += newPairs;

    account.offers = account.offers.flatMap((offer) => {
      const left = offer.sharesMicro - (taken.get(offer) ?? 0);
      return left > 0 ? [{ ...offer, sharesMicro: left }] : [];
    });
    if (account.offers.length === 0) account.pricedOn = null;
    account.market.tradeSequence += 1;
  }

  /** A market event as trading applies it. Closing or resolving cancels the offers, as trading does itself. */
  setStatus(marketId: string, status: MarketStatus): void {
    const account = this.account(marketId);
    account.market.status = status;
    account.market.version += 1;
    if (status === "closed" || status === "resolved") {
      account.offers = [];
      account.pricedOn = null;
    }
  }

  /** Trading's runtime limit changes: the next book reports it and the next replacement is held to it. */
  setMaxOffersPerSide(limit: number): void {
    assertOfferLimit(limit);
    this.offerLimit = limit;
  }

  /** The next call that `options` fit fails as `kind` says. Failures queue up; each call takes the first one that fits. */
  failNext(kind: InjectedFailure, options: FailNextOptions = {}): void {
    this.queued.push({ kind, ...options });
  }

  /** Every read of this market's book fails as `kind` says, until it is called again with null. */
  failMarket(marketId: string, kind: "unavailable" | "contract" | null): void {
    if (kind === null) this.brokenReads.delete(marketId);
    else this.brokenReads.set(marketId, kind);
  }

  listOpenMarkets(page: { cursor: string | null; limit: number }, context: CallContext): Promise<OpenMarketsPage> {
    return this.reply(() => {
      this.enter("list", null, context);
      if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > LIST_LIMIT_MAX) throw new TradingContractViolation(`limit must be an integer from 1 to ${LIST_LIMIT_MAX}`);
      const after = page.cursor === null ? null : readCursor(page.cursor);
      const rest = [...this.accounts.values()]
        .map(({ market }) => market)
        .filter((market) => market.status === "open" && (after === null || listOrder(market, after) > 0))
        .sort(listOrder);
      const items = rest.slice(0, page.limit).map(cloneMarket);
      const last = items.at(-1);
      // A next page exists only when something is left after this one, so the last page never points to an empty one.
      return { items, nextCursor: last && rest.length > items.length ? cursorFor(last) : null };
    });
  }

  getBotBook(marketId: string, context: CallContext): Promise<BotBook | null> {
    return this.reply(() => {
      this.enter("book", marketId, context);
      const broken = this.brokenReads.get(marketId);
      if (broken === "unavailable") throw new TradingUnavailable(`fake: trading cannot answer for ${marketId}`);
      if (broken === "contract") throw new TradingContractViolation(`fake: an answer outside the contract for ${marketId}`);
      return this.book(marketId);
    });
  }

  replaceBotOrders(marketId: string, request: ReplaceOffersRequest, context: CallContext): Promise<ReplaceResult> {
    return this.reply((): ReplaceResult => {
      const { stale } = this.enter("replace", marketId, context);
      const account = this.accounts.get(marketId);
      if (!account) return { kind: "not_found" };
      const { market, holdings } = account;
      if (stale || request.basedOnSequence !== market.tradeSequence) return { kind: "stale_sequence", tradeSequence: market.tradeSequence };
      const takesOffers = market.status === "funded" || market.status === "open";
      const pastClose = market.closeTime !== null && market.closeTime.getTime() <= this.clock.now().getTime();
      if (!takesOffers || market.fundingMicro === null || pastClose) return { kind: "market_not_open" };
      const problems = offerViolations(request.offers, holdings, this.offerLimit);
      if (problems.length > 0) return { kind: "refused", ...refusalFor(problems) };
      account.offers = cloneOffers(sortOffers(request.offers));
      account.pricedOn = account.offers.length > 0 ? market.tradeSequence : null;
      return { kind: "replaced", book: this.bookOf(account) };
    });
  }

  /** Notes the call, then lets the first queued failure that fits it happen. `stale` is the one that is not thrown. */
  private enter(method: CallMethod, marketId: string | null, context: CallContext): { stale: boolean } {
    this.calls.push({ method, marketId, correlationId: context.correlationId });
    const at = this.queued.findIndex(
      (failure) =>
        (failure.method ?? method) === method && (failure.marketId ?? marketId) === marketId && (failure.kind !== "stale" || method === "replace"),
    );
    if (at < 0) return { stale: false };
    const [failure] = this.queued.splice(at, 1);
    switch (failure?.kind) {
      case "unavailable":
        throw new TradingUnavailable("fake: trading cannot answer");
      case "unavailable_service":
        throw new TradingUnavailable("fake: trading cannot answer any call", { scope: "service" });
      case "contract":
        throw new TradingContractViolation("fake: an answer outside the contract");
      default:
        return { stale: failure?.kind === "stale" };
    }
  }

  /** A failure reaches the caller as a rejected promise, the way a network client's would. */
  private reply<T>(work: () => T): Promise<T> {
    return new Promise((resolve) => {
      resolve(work());
    });
  }

  private account(marketId: string): Account {
    const account = this.accounts.get(marketId);
    if (!account) throw new Error(`The fake knows no market ${marketId}`);
    return account;
  }

  private bookOf(account: Account): BotBook {
    return {
      market: cloneMarket(account.market),
      holdings: { ...account.holdings },
      offers: cloneOffers(account.offers),
      maxOffersPerSide: this.offerLimit,
      tradeSequence: account.market.tradeSequence,
      offersPricedOnSequence: account.pricedOn,
    };
  }
}
