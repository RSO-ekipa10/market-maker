import { describe, expect, it } from "vitest";
import { FakeTradingClient } from "../../src/adapters/fake/fake-trading-client.js";
import type { BotBook } from "../../src/domain/book.js";
import type { Offer } from "../../src/domain/offers.js";
import { computeOffers } from "../../src/domain/pricing.js";
import { TradingContractViolation, TradingUnavailable } from "../../src/usecases/errors.js";
import type { CallContext, OpenMarketsPage, Random, ReplaceOffersRequest, ReplaceResult, TradingClient } from "../../src/usecases/ports.js";
import { QuoteMarket } from "../../src/usecases/quote-market.js";
import { STALE_RETRY_ATTEMPTS } from "../../src/usecases/support.js";
import type { QuoteMarketInput } from "../../src/usecases/use-cases.js";
import type { BookOptions } from "../support/fakes.js";
import { FixedRandom, InstantDelay, MARKET_1, MARKET_2, RecordingLogger, TENANT_A, TENANT_B, TestClock, TestSettings, bookOf, credits } from "../support/fakes.js";

const DEFAULT_LADDER = { spreadMicro: 20_000, levels: 3 };

/** A promise the test settles by hand. */
function gate() {
  const handles = {} as { open: () => void; fail: (error: Error) => void };
  const promise = new Promise<void>((resolve, reject) => Object.assign(handles, { open: resolve, fail: reject }));
  return { promise, ...handles };
}

/** Lets every promise chain that needs no timer run until it waits on something. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Sits in front of a trading client: notes what the use case does, and can hold or interrupt it. */
class Tap implements TradingClient {
  readonly events: string[] = [];
  readonly requests: ReplaceOffersRequest[] = [];
  readonly contexts: CallContext[] = [];
  /** The next PUT does not go on until this settles. */
  holdNextReplace: Promise<void> | null = null;
  /** Runs once, right after the next read answered: whatever happens in trading between the read and the PUT. */
  afterNextRead: (() => void) | null = null;

  constructor(private readonly inner: TradingClient) {}

  listOpenMarkets(page: { cursor: string | null; limit: number }, context: CallContext): Promise<OpenMarketsPage> {
    return this.inner.listOpenMarkets(page, context);
  }

  async getBotBook(marketId: string, context: CallContext): Promise<BotBook | null> {
    this.events.push("get");
    this.contexts.push(context);
    const book = await this.inner.getBotBook(marketId, context);
    const hook = this.afterNextRead;
    this.afterNextRead = null;
    hook?.();
    return book;
  }

  async replaceBotOrders(marketId: string, request: ReplaceOffersRequest, context: CallContext): Promise<ReplaceResult> {
    this.events.push("put");
    this.requests.push(request);
    this.contexts.push(context);
    const hold = this.holdNextReplace;
    this.holdNextReplace = null;
    if (hold) await hold;
    const result = await this.inner.replaceBotOrders(marketId, request, context);
    this.events.push("done");
    return result;
  }
}

/** Answers from lists: reads and PUT results in order, the last of each repeating. */
class Scripted implements TradingClient {
  readonly requests: ReplaceOffersRequest[] = [];
  private reads = 0;
  private puts = 0;

  constructor(
    private readonly books: Array<BotBook | null>,
    private readonly results: ReplaceResult[] = [],
  ) {}

  listOpenMarkets(): Promise<OpenMarketsPage> {
    return Promise.reject(new Error("a quote run does not list markets"));
  }

  getBotBook(): Promise<BotBook | null> {
    const book = this.books[Math.min(this.reads, this.books.length - 1)] ?? null;
    this.reads += 1;
    return Promise.resolve(book);
  }

  replaceBotOrders(_marketId: string, request: ReplaceOffersRequest): Promise<ReplaceResult> {
    this.requests.push(request);
    const result = this.results[Math.min(this.puts, this.results.length - 1)];
    this.puts += 1;
    return result ? Promise.resolve(result) : Promise.reject(new Error("no PUT result was scripted"));
  }
}

/** Runs `onSleep` at every wait, to let something happen while the use case sleeps. */
class ReactiveDelay extends InstantDelay {
  onSleep: () => void = () => undefined;

  override sleep(ms: number): Promise<void> {
    this.onSleep();
    return super.sleep(ms);
  }
}

interface Options {
  /** Trading's limit of offers per side. */
  limit?: number;
  random?: Random;
  delay?: InstantDelay;
}

/** A quote run against the in-memory trading: MARKET_1 of tenant A, open, 5000 credits at 0.50. */
function setup(options: Options = {}) {
  const clock = new TestClock();
  const fake = new FakeTradingClient({ clock, ...(options.limit === undefined ? {} : { maxOffersPerSide: options.limit }) });
  fake.addMarket(bookOf().market);
  const tap = new Tap(fake);
  const settings = new TestSettings();
  const delay = options.delay ?? new InstantDelay();
  const logger = new RecordingLogger();
  const quote = new QuoteMarket({ trading: tap, settings, clock, delay, random: options.random ?? new FixedRandom(), logger });
  const run = (changes: Partial<QuoteMarketInput> = {}) =>
    quote.execute({ marketId: MARKET_1, trigger: "trade_executed", tenantId: TENANT_A, knownSequence: null, correlationId: "run-1", ...changes });
  return { clock, fake, tap, settings, delay, logger, run };
}

/** A quote run against a scripted trading. */
function scripted(books: Array<BotBook | null>, results: ReplaceResult[] = []) {
  const trading = new Scripted(books, results);
  const clock = new TestClock();
  const settings = new TestSettings();
  const logger = new RecordingLogger();
  const delay = new InstantDelay();
  const quote = new QuoteMarket({ trading, settings, clock, delay, random: new FixedRandom(), logger });
  const run = () => quote.execute({ marketId: MARKET_1, trigger: "recheck", tenantId: TENANT_A, knownSequence: null, correlationId: "run-2" });
  return { trading, settings, logger, delay, clock, run };
}

/** What the use case computes for a book under the default settings. */
function ladderFor(book: BotBook, ladder = DEFAULT_LADDER): Offer[] {
  const { fundingMicro, startingPriceMicro } = book.market;
  if (fundingMicro === null || startingPriceMicro === null) throw new Error("expected a priced market");
  return computeOffers({ holdings: book.holdings, fundingMicro, startingPriceMicro, maxOffersPerSide: book.maxOffersPerSide }, ladder);
}

/** A book whose resting offers are already the ladder, priced on `pricedOn`. */
function restingBook(options: BookOptions, pricedOn: number): BotBook {
  const fresh = bookOf(options);
  return bookOf({ ...options, offers: ladderFor(fresh), offersPricedOnSequence: pricedOn });
}

describe("a quote run", () => {
  it("replaces the offers of a fresh market with the ladder, priced on the book's sequence", async () => {
    const { fake, tap, logger, run } = setup();

    const outcome = await run();

    expect(outcome).toEqual({ kind: "quoted", tradeSequence: 0, offers: 6, attempts: 1 });
    const book = fake.book(MARKET_1);
    expect(book?.offers).toHaveLength(6);
    expect(book?.offers.filter((offer) => offer.side === "YES").map((offer) => offer.priceMicro)).toEqual([510_000, 520_000, 530_000]);
    expect(book?.offers.filter((offer) => offer.side === "NO").map((offer) => offer.priceMicro)).toEqual([510_000, 520_000, 530_000]);
    expect(book?.offersPricedOnSequence).toBe(0);
    expect(tap.requests).toEqual([{ basedOnSequence: 0, offers: ladderFor(bookOf()) }]);
    expect(logger.lines.at(-1)).toMatchObject({ level: "info", message: "Replaced the resting offers", fields: { marketId: MARKET_1, trigger: "trade_executed", attempts: 1 } });
  });

  it("sends its correlation id with every call", async () => {
    const { tap, run } = setup();

    await run({ correlationId: "trace-7" });
    await run({ correlationId: "trace-8" });

    expect(tap.events).toEqual(["get", "put", "done", "get"]);
    expect(tap.contexts.map((context) => context.correlationId)).toEqual(["trace-7", "trace-7", "trace-8"]);
  });

  it("quotes no more levels than trading accepts, and more once it accepts more", async () => {
    const { fake, settings, run } = setup({ limit: 2 });
    settings.settings = { ...settings.settings, levels: 5 };

    expect(await run()).toMatchObject({ kind: "quoted", offers: 4 });
    fake.setMaxOffersPerSide(4);

    expect(await run()).toMatchObject({ kind: "quoted", offers: 8 });
  });

  it("does not send the list again when it is already resting", async () => {
    const { tap, run } = setup();
    await run();

    expect(await run()).toEqual({ kind: "unchanged", tradeSequence: 0 });
    expect(tap.requests).toHaveLength(1);
  });

  it("prices on the trade sequence after a trade, and not on the sequence the resting offers were priced on", async () => {
    const { fake, tap, run } = setup();
    await run();
    fake.trade(MARKET_1, "YES", credits(10));
    expect(fake.book(MARKET_1)).toMatchObject({ tradeSequence: 1, offersPricedOnSequence: 0 });

    const outcome = await run();

    expect(outcome).toMatchObject({ kind: "quoted", tradeSequence: 1, attempts: 1 });
    expect(tap.requests.at(-1)?.basedOnSequence).toBe(1);
    expect(fake.book(MARKET_1)?.offersPricedOnSequence).toBe(1);
  });

  it("sends a changed ladder: a wider spread replaces offers that are already resting", async () => {
    const { fake, settings, run } = setup();
    await run();

    settings.settings = { ...settings.settings, spreadMicro: 60_000 };

    expect(await run()).toMatchObject({ kind: "quoted", offers: 6 });
    expect(fake.book(MARKET_1)?.offers.find((offer) => offer.side === "YES")?.priceMicro).toBe(530_000);
  });

  it("reads the settings once, so every attempt of a run prices alike", async () => {
    const delay = new ReactiveDelay();
    const { fake, tap, settings, run } = setup({ delay });
    delay.onSleep = () => {
      settings.settings = { ...settings.settings, spreadMicro: 100_000 };
    };
    fake.failNext("stale");

    expect(await run()).toMatchObject({ kind: "quoted", attempts: 2 });
    expect(tap.requests).toHaveLength(2);
    expect(tap.requests[1]?.offers).toEqual(tap.requests[0]?.offers);
    // The next run does see the change.
    expect(await run()).toMatchObject({ kind: "quoted", attempts: 1 });
  });
});

describe("a list that equals what rests", () => {
  const options: BookOptions = { tradeSequence: 3 };

  it("is sent again when it was priced on an older sequence, and not when it was priced on the current one", async () => {
    const stale = scripted([restingBook(options, 2)], [{ kind: "replaced", book: bookOf() }]);
    expect(await stale.run()).toMatchObject({ kind: "quoted", tradeSequence: 3 });
    expect(stale.trading.requests).toHaveLength(1);

    const current = scripted([restingBook(options, 3)]);
    expect(await current.run()).toEqual({ kind: "unchanged", tradeSequence: 3 });
    expect(current.trading.requests).toEqual([]);
  });

  it("leaves an empty book alone when the pool is empty, and cancels what rests then", async () => {
    const empty = { balanceMicro: 0, yesMicro: 0, noMicro: 0 };
    const nothing = scripted([bookOf({ holdings: empty })]);
    expect(await nothing.run()).toEqual({ kind: "unchanged", tradeSequence: 0 });
    expect(nothing.trading.requests).toEqual([]);

    const resting = [{ side: "YES", priceMicro: 510_000, sharesMicro: credits(1) } as const];
    const cancel = scripted([bookOf({ holdings: empty, offers: resting })], [{ kind: "replaced", book: bookOf() }]);
    expect(await cancel.run()).toMatchObject({ kind: "quoted", offers: 0 });
    expect(cancel.trading.requests).toEqual([{ basedOnSequence: 0, offers: [] }]);
  });
});

describe("409 stale_sequence", () => {
  it("reads again after each stale answer and waits longer each time", async () => {
    const { fake, tap, delay, run } = setup();
    fake.failNext("stale");
    fake.failNext("stale");

    expect(await run()).toMatchObject({ kind: "quoted", attempts: 3 });
    expect(tap.events.filter((event) => event === "get")).toHaveLength(3);
    expect(tap.requests).toHaveLength(3);
    expect(delay.waits).toEqual([100, 200]);
  });

  it("jitters the wait between half and one and a half times the base", async () => {
    const low = setup({ random: new FixedRandom(0) });
    low.fake.failNext("stale");
    await low.run();
    const high = setup({ random: new FixedRandom(0.999) });
    high.fake.failNext("stale");
    await high.run();

    expect(low.delay.waits).toEqual([50]);
    expect(high.delay.waits).toEqual([149]);
  });

  it("recovers from a trade that happens between the read and the PUT", async () => {
    const { fake, tap, settings, run } = setup();
    await run();
    // Something to send, so the trade lands between the read and the PUT.
    settings.settings = { ...settings.settings, spreadMicro: 60_000 };
    tap.afterNextRead = () => {
      fake.trade(MARKET_1, "NO", credits(5));
    };

    const outcome = await run();

    expect(outcome).toMatchObject({ kind: "quoted", attempts: 2, tradeSequence: 1 });
    expect(tap.requests.map((request) => request.basedOnSequence)).toEqual([0, 0, 1]);
  });

  it("gives up as contended after five stale answers, and does not wait after the last", async () => {
    const { fake, tap, delay, logger, run } = setup();
    for (let i = 0; i < STALE_RETRY_ATTEMPTS; i += 1) fake.failNext("stale");

    const outcome = await run();

    expect(outcome).toEqual({ kind: "contended", attempts: STALE_RETRY_ATTEMPTS });
    expect(tap.requests).toHaveLength(STALE_RETRY_ATTEMPTS);
    expect(delay.waits).toEqual([100, 200, 300, 400]);
    expect(logger.lines.at(-1)).toMatchObject({ level: "warn", message: "Gave up after repeated stale trade sequences" });
    expect(fake.book(MARKET_1)?.offers).toEqual([]);
  });

  it("ends as stopped when the market closed while the run waited", async () => {
    const delay = new ReactiveDelay();
    const { fake, tap, run } = setup({ delay });
    delay.onSleep = () => fake.setStatus(MARKET_1, "closed");
    fake.failNext("stale");

    expect(await run()).toEqual({ kind: "stopped", reason: "closed" });
    expect(tap.requests).toHaveLength(1);
  });
});

describe("a market that is not quoted", () => {
  it.each(["closed", "resolved"] as const)("is stopped without a PUT when it is %s", async (status) => {
    const { fake, tap, run } = setup();
    fake.setStatus(MARKET_1, status);

    expect(await run()).toEqual({ kind: "stopped", reason: status });
    expect(tap.requests).toEqual([]);
  });

  it("is stopped without a PUT from its close time on", async () => {
    const { clock, tap, run } = setup();
    clock.advanceMs(60 * 60 * 1000);

    expect(await run()).toEqual({ kind: "stopped", reason: "past_close_time" });
    expect(tap.requests).toEqual([]);
  });

  it("is stopped when trading answers market_not_open", async () => {
    const { run, logger } = scripted([bookOf()], [{ kind: "market_not_open" }]);

    expect(await run()).toEqual({ kind: "stopped", reason: "market_not_open" });
    expect(logger.messages("info")).toEqual(["Market is no longer quoted"]);
  });

  it("is not found when trading has no such market, on the read and on the PUT", async () => {
    const onRead = setup();
    expect(await onRead.run({ marketId: MARKET_2 })).toEqual({ kind: "not_found" });
    expect(onRead.tap.requests).toEqual([]);

    const onPut = scripted([bookOf()], [{ kind: "not_found" }]);
    expect(await onPut.run()).toEqual({ kind: "not_found" });
    expect(onPut.logger.messages("warn")).toEqual(["Trading has no such market"]);
  });

  it("is not ready without a starting price or without funding", async () => {
    const noPrice = setup();
    noPrice.fake.addMarket(bookOf({ startingPriceMicro: null, status: "funded" }).market);
    expect(await noPrice.run()).toEqual({ kind: "not_ready", reason: "no_starting_price" });

    const noFunding = setup();
    noFunding.fake.addMarket(bookOf({ fundingCredits: null }).market);
    expect(await noFunding.run()).toEqual({ kind: "not_ready", reason: "not_funded" });
    expect(noPrice.tap.requests).toEqual([]);
    expect(noFunding.tap.requests).toEqual([]);
  });

  it("is quoted while it is only funded, once it has a starting price", async () => {
    const { fake, run } = setup();
    fake.addMarket(bookOf({ status: "funded" }).market);

    expect(await run()).toMatchObject({ kind: "quoted" });
    expect(fake.book(MARKET_1)?.offers).toHaveLength(6);
  });

  it("makes no call while quoting is switched off, and quotes again when it is switched on", async () => {
    const { fake, tap, settings, logger, run } = setup();
    settings.settings = { ...settings.settings, enabled: false };

    expect(await run()).toEqual({ kind: "disabled" });
    expect(fake.calls).toEqual([]);
    expect(logger.messages("debug")).toEqual(["Quoting is switched off"]);

    settings.settings = { ...settings.settings, enabled: true };
    expect(await run()).toMatchObject({ kind: "quoted" });
    expect(tap.requests).toHaveLength(1);
  });
});

describe("a refusal", () => {
  it.each([
    [400, "validation_failed"],
    [400, "crossed_offers"],
    [409, "insufficient_holdings"],
  ] as const)("by trading with %i %s ends the run, and is not sent again", async (status, code) => {
    const { trading, run, logger } = scripted([bookOf()], [{ kind: "refused", status, code, detail: "no" }]);

    expect(await run()).toEqual({ kind: "refused", status, code, detail: "no" });
    expect(trading.requests).toHaveLength(1);
    expect(logger.lines.at(-1)).toMatchObject({ level: "error", message: "Trading refused the list", fields: { status, code } });
  });

  it("is also what a book that cannot be priced gets: nothing is sent, and the next market can go on", async () => {
    const { trading, settings, logger, run } = scripted([bookOf()]);
    settings.settings = { ...settings.settings, spreadMicro: 10 };

    expect(await run()).toMatchObject({ kind: "refused", status: 0, code: "invalid_input" });
    expect(trading.requests).toEqual([]);
    expect(logger.lines.at(-1)).toMatchObject({ level: "error", message: "Could not compute the offers" });
  });
});

describe("the tenant", () => {
  it("is logged once, with the book's tenant, when the notice names another", async () => {
    const { fake, logger, run } = setup();
    fake.addMarket(bookOf({ tenantId: TENANT_B }).market);
    fake.failNext("stale");

    expect(await run({ tenantId: TENANT_A })).toMatchObject({ kind: "quoted", attempts: 2 });

    const warnings = logger.lines.filter((line) => line.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ fields: { tenantId: TENANT_B, eventTenantId: TENANT_A } });
  });

  it("is not a reason to warn when the notice names none or the same one", async () => {
    const { logger, run } = setup();

    await run({ tenantId: null });
    await run({ tenantId: TENANT_A });

    expect(logger.messages("warn")).toEqual([]);
  });
});

describe("a failure of trading", () => {
  it("is passed on, whatever the call, and the next run starts clean", async () => {
    const { fake, tap, run } = setup();
    fake.failNext("unavailable", { method: "book" });
    await expect(run()).rejects.toBeInstanceOf(TradingUnavailable);
    fake.failNext("contract", { method: "replace" });
    await expect(run()).rejects.toBeInstanceOf(TradingContractViolation);

    expect(await run()).toMatchObject({ kind: "quoted", attempts: 1 });
    expect(tap.requests).toHaveLength(2);
  });
});

describe("two notices for one market", () => {
  it("never overlap: the second run reads after the first run's PUT and finds nothing to send", async () => {
    const { tap, run } = setup();
    const hold = gate();
    tap.holdNextReplace = hold.promise;

    const first = run();
    await settle();
    const second = run();
    await settle();
    expect(tap.events).toEqual(["get", "put"]);

    hold.open();

    expect(await first).toMatchObject({ kind: "quoted" });
    expect(await second).toEqual({ kind: "unchanged", tradeSequence: 0 });
    expect(tap.events).toEqual(["get", "put", "done", "get"]);
  });

  it("share one waiting run when more come while a run is in progress", async () => {
    const { tap, run } = setup();
    const hold = gate();
    tap.holdNextReplace = hold.promise;

    const first = run();
    await settle();
    const second = run();
    const third = run();
    hold.open();

    expect(third).toBe(second);
    expect(await first).toMatchObject({ kind: "quoted" });
    expect(await second).toEqual({ kind: "unchanged", tradeSequence: 0 });
    expect(tap.events.filter((event) => event === "get")).toHaveLength(2);
  });

  it("do not hold up another market", async () => {
    const { fake, tap, run } = setup();
    fake.addMarket(bookOf({ marketId: MARKET_2 }).market);
    const hold = gate();
    tap.holdNextReplace = hold.promise;

    const first = run();
    await settle();
    const other = await run({ marketId: MARKET_2 });

    expect(other).toMatchObject({ kind: "quoted" });
    hold.open();
    expect(await first).toMatchObject({ kind: "quoted" });
  });

  it("do not pass the failure of the run in progress on to the run that waits", async () => {
    const { tap, run } = setup();
    const hold = gate();
    tap.holdNextReplace = hold.promise;

    const first = run();
    await settle();
    const second = run();
    hold.fail(new TradingUnavailable("trading went away"));

    await expect(first).rejects.toBeInstanceOf(TradingUnavailable);
    expect(await second).toMatchObject({ kind: "quoted" });
  });
});
