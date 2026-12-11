import { describe, expect, it } from "vitest";
import { FakeTradingClient } from "../../src/adapters/fake/fake-trading-client.js";
import { TradingHttpClient } from "../../src/adapters/trading/trading-http-client.js";
import type { BotBook, BotMarket } from "../../src/domain/book.js";
import { TradingContractViolation, TradingUnavailable } from "../../src/usecases/errors.js";
import type { CallContext, OpenMarketsPage, ReplaceResult, TradingClient } from "../../src/usecases/ports.js";
import { QuoteMarket } from "../../src/usecases/quote-market.js";
import { RecheckOpenMarkets } from "../../src/usecases/recheck-open-markets.js";
import { LIST_PAGE_SIZE } from "../../src/usecases/support.js";
import type { QuoteMarketInput, QuoteMarketUseCase, QuoteOutcome, RecheckSummary } from "../../src/usecases/use-cases.js";
import { FixedRandom, InstantDelay, MARKET_1, MARKET_2, RecordingLogger, TENANT_A, TENANT_B, TestClock, TestSettings, bookOf } from "../support/fakes.js";

const QUOTED: QuoteOutcome = { kind: "quoted", tradeSequence: 0, offers: 6, attempts: 1 };

/** The id of the nth market; the list orders by it. */
const idOf = (n: number): string => `0192a4c0-5b10-7c2e-9d41-${String(n).padStart(12, "0")}`;

const marketsUpTo = (count: number): BotMarket[] =>
  Array.from({ length: count }, (_, index) => bookOf({ marketId: idOf(index + 1), tenantId: TENANT_A, tradeSequence: index }).market);

/** Trading's list with page size and cursor, and a failure on the list call of one's choice. */
class ListedMarkets implements TradingClient {
  readonly calls: Array<{ cursor: string | null; limit: number; correlationId: string }> = [];
  /** What the list call with this number (from 1) rejects with. */
  readonly failures = new Map<number, Error>();

  constructor(public markets: BotMarket[]) {}

  listOpenMarkets(page: { cursor: string | null; limit: number }, context: CallContext): Promise<OpenMarketsPage> {
    this.calls.push({ ...page, correlationId: context.correlationId });
    const failure = this.failures.get(this.calls.length);
    if (failure !== undefined) return Promise.reject(failure);
    const start = page.cursor === null ? 0 : Number(page.cursor);
    const end = start + page.limit;
    return Promise.resolve({ items: this.markets.slice(start, end), nextCursor: end < this.markets.length ? String(end) : null });
  }

  getBotBook(): Promise<BotBook | null> {
    return Promise.reject(new Error("the check only lists"));
  }

  replaceBotOrders(): Promise<ReplaceResult> {
    return Promise.reject(new Error("the check only lists"));
  }
}

/** A quote run that answers from a script instead of trading: by market, and by how often it was asked. */
class ScriptedQuote implements QuoteMarketUseCase {
  readonly inputs: QuoteMarketInput[] = [];
  readonly script = new Map<string, (attempt: number) => QuoteOutcome>();
  private readonly asks = new Map<string, number>();
  /** Runs before each answer, with the input. */
  beforeAnswer: (input: QuoteMarketInput) => void = () => undefined;

  execute(input: QuoteMarketInput): Promise<QuoteOutcome> {
    this.inputs.push(input);
    this.beforeAnswer(input);
    const attempt = (this.asks.get(input.marketId) ?? 0) + 1;
    this.asks.set(input.marketId, attempt);
    return new Promise((resolve) => {
      resolve(this.script.get(input.marketId)?.(attempt) ?? QUOTED);
    });
  }

  /** Market numbers, in the order they were asked for. */
  get asked(): number[] {
    return this.inputs.map((input) => Number(input.marketId.slice(-12)));
  }

  /** The asks since the last call to this, as market numbers. */
  askedSince(): number[] {
    const seen = this.asked;
    this.inputs.length = 0;
    return seen;
  }
}

function throwing(error: Error): () => never {
  return () => {
    throw error;
  };
}

function setup(count: number) {
  const listed = new ListedMarkets(marketsUpTo(count));
  const quote = new ScriptedQuote();
  const settings = new TestSettings();
  const logger = new RecordingLogger();
  const recheck = new RecheckOpenMarkets({ trading: listed, settings, quote, logger });
  const run = (input: Partial<{ correlationId: string; shouldStop: () => boolean }> = {}): Promise<RecheckSummary> =>
    recheck.execute({ correlationId: "check-1", ...input });
  return { listed, quote, settings, logger, run };
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("listing and counting", () => {
  it("quotes every market of every page in list order, under one correlation id", async () => {
    const { listed, quote, run } = setup(LIST_PAGE_SIZE * 2 + 50);

    const summary = await run({ correlationId: "check-7" });

    expect(quote.asked).toEqual(range(1, 250));
    expect(summary).toMatchObject({ completed: true, disabled: false, markets: 250, quoted: 250, failed: 0, failure: null });
    expect(listed.calls.map(({ cursor, limit }) => [cursor, limit])).toEqual([
      [null, LIST_PAGE_SIZE],
      [String(LIST_PAGE_SIZE), LIST_PAGE_SIZE],
      [String(LIST_PAGE_SIZE * 2), LIST_PAGE_SIZE],
    ]);
    expect(new Set(listed.calls.map((call) => call.correlationId))).toEqual(new Set(["check-7"]));
    expect(new Set(quote.inputs.map((input) => input.correlationId))).toEqual(new Set(["check-7"]));
  });

  it("hands the tenant and the trade sequence of the list to each quote run", async () => {
    const { listed, quote, run } = setup(0);
    listed.markets = [
      bookOf({ marketId: MARKET_1, tenantId: TENANT_A, tradeSequence: 4 }).market,
      bookOf({ marketId: MARKET_2, tenantId: TENANT_B, tradeSequence: 9 }).market,
    ];

    await run();

    expect(quote.inputs).toEqual([
      { correlationId: "check-1", marketId: MARKET_1, trigger: "recheck", tenantId: TENANT_A, knownSequence: 4 },
      { correlationId: "check-1", marketId: MARKET_2, trigger: "recheck", tenantId: TENANT_B, knownSequence: 9 },
    ]);
  });

  it("completes at once when no market is open", async () => {
    const { listed, run } = setup(0);

    expect(await run()).toMatchObject({ completed: true, markets: 0 });
    expect(listed.calls).toHaveLength(1);
  });

  it("counts each kind of outcome under its own name", async () => {
    const { quote, run } = setup(8);
    const outcomes: QuoteOutcome[] = [
      QUOTED,
      QUOTED,
      { kind: "unchanged", tradeSequence: 2 },
      { kind: "stopped", reason: "closed" },
      { kind: "not_ready", reason: "not_funded" },
      { kind: "not_found" },
      { kind: "contended", attempts: 5 },
      { kind: "refused", status: 400, code: "validation_failed", detail: "no" },
    ];
    outcomes.forEach((outcome, index) => quote.script.set(idOf(index + 1), () => outcome));

    expect(await run()).toMatchObject({
      markets: 8,
      quoted: 2,
      unchanged: 1,
      stopped: 1,
      notReady: 1,
      notFound: 1,
      contended: 1,
      refused: 1,
      failed: 0,
    });
  });

  it("makes no call while quoting is switched off", async () => {
    const { listed, quote, settings, run } = setup(3);
    settings.settings.enabled = false;

    const summary = await run();

    expect(summary).toMatchObject({ disabled: true, markets: 0, completed: true });
    expect(listed.calls).toHaveLength(0);
    expect(quote.inputs).toHaveLength(0);
  });

  it("stops listing when the switch goes off during the run, and the next run starts at the front", async () => {
    const { listed, quote, run } = setup(LIST_PAGE_SIZE + 20);
    quote.script.set(idOf(4), () => ({ kind: "disabled" }));

    const first = await run();

    expect(first).toMatchObject({ disabled: true, markets: 3, quoted: 3 });
    expect(quote.askedSince()).toEqual([1, 2, 3, 4]);
    expect(listed.calls).toHaveLength(1);

    await run();
    expect(quote.asked.slice(0, 3)).toEqual([1, 2, 3]);
  });
});

describe("a market that fails", () => {
  it("is counted and logged while the others are quoted, and the run completes", async () => {
    const { quote, logger, run } = setup(5);
    quote.script.set(idOf(2), throwing(new TradingUnavailable("timed out")));
    quote.script.set(idOf(4), throwing(new TradingContractViolation("a body outside the contract")));

    const summary = await run();

    expect(quote.asked).toEqual([1, 2, 3, 4, 5]);
    expect(summary).toMatchObject({ completed: true, markets: 5, quoted: 3, failed: 2 });
    expect(logger.messages("warn")).toEqual(["Recheck of one market failed: trading is unavailable for the call"]);
    expect(logger.messages("error")).toEqual(["Recheck of one market failed: trading answered outside its contract"]);
    expect(logger.lines.find((line) => line.level === "warn")?.fields).toMatchObject({
      marketId: idOf(2),
      tenantId: TENANT_A,
      correlationId: "check-1",
      errorName: "TradingUnavailable",
      errorMessage: "timed out",
    });
  });

  it("does not move the next run, even when it is the first market of a page that keeps failing", async () => {
    const { quote, run } = setup(LIST_PAGE_SIZE + 2);
    quote.script.set(idOf(LIST_PAGE_SIZE), throwing(new TradingUnavailable("down")));
    quote.script.set(idOf(LIST_PAGE_SIZE + 1), throwing(new TradingUnavailable("down")));

    for (let turn = 0; turn < 2; turn += 1) {
      expect(await run()).toMatchObject({ completed: true, failed: 2, quoted: LIST_PAGE_SIZE });
      expect(quote.askedSince()).toEqual(range(1, LIST_PAGE_SIZE + 2));
    }
  });

  it("is rethrown when it is not a failure of trading, and the next run still starts at the front", async () => {
    const { quote, run } = setup(4);
    quote.script.set(idOf(3), throwing(new TypeError("a defect")));

    await expect(run()).rejects.toThrow("a defect");
    quote.script.delete(idOf(3));
    quote.askedSince();

    await run();
    expect(quote.asked).toEqual([1, 2, 3, 4]);
  });
});

describe("trading ends a run", () => {
  it("makes the next run start after the market reached, then wrap to the markets in front of it", async () => {
    const { quote, logger, run } = setup(6);
    quote.script.set(idOf(3), (attempt) => {
      if (attempt === 1) throw new TradingUnavailable("no token for anything", { scope: "service" });
      return QUOTED;
    });

    const first = await run();

    expect(quote.askedSince()).toEqual([1, 2, 3]);
    expect(first).toMatchObject({ completed: false, markets: 2, quoted: 2, failure: "TradingUnavailable: no token for anything" });
    expect(logger.messages("warn")).toEqual(["Recheck ended early"]);
    expect(logger.lines[0]?.fields).toMatchObject({ resumeAt: 3, correlationId: "check-1" });

    const second = await run();

    expect(quote.askedSince()).toEqual([4, 5, 6, 1, 2, 3]);
    expect(second).toMatchObject({ completed: true, markets: 6 });
    await run();
    expect(quote.askedSince()).toEqual(range(1, 6));
  });

  it("makes the next run start at the market itself when its call never went out", async () => {
    const { quote, run } = setup(5);
    const untried = (attempt: number): QuoteOutcome => {
      if (attempt === 1) throw new TradingUnavailable("circuit open", { scope: "service", sent: false });
      return QUOTED;
    };
    quote.script.set(idOf(3), untried);

    await run();
    quote.askedSince();
    await run();

    expect(quote.asked).toEqual([3, 4, 5, 1, 2]);
  });

  it("keeps going from the failure on the second page, listing the first page again only for the wrapped walk", async () => {
    const { listed, quote, run } = setup(LIST_PAGE_SIZE * 2 + 50);
    const failing = LIST_PAGE_SIZE + 50;
    quote.script.set(idOf(failing), (attempt) => {
      if (attempt === 1) throw new TradingUnavailable("down", { scope: "service" });
      return QUOTED;
    });

    await run();
    quote.askedSince();
    listed.calls.length = 0;
    await run();

    expect(quote.asked).toEqual([...range(failing + 1, 250), ...range(1, failing)]);
    // First walk: pages 1 to 3, the wrapped one stops on page 2 as soon as it reaches the failure.
    expect(listed.calls.map((call) => call.cursor)).toEqual([null, String(LIST_PAGE_SIZE), String(LIST_PAGE_SIZE * 2), null, String(LIST_PAGE_SIZE)]);
  });

  it("goes on at the same place when the next run fails there again, so the markets in front are never starved", async () => {
    const { quote, run } = setup(5);
    quote.script.set(idOf(3), throwing(new TradingUnavailable("down", { scope: "service" })));

    await run();
    expect(quote.askedSince()).toEqual([1, 2, 3]);
    await run();
    expect(quote.askedSince()).toEqual([4, 5, 1, 2, 3]);
    await run();
    expect(quote.askedSince()).toEqual([4, 5, 1, 2, 3]);
  });

  it("quotes only what is left when the list shrank below the resume position", async () => {
    const { listed, quote, run } = setup(6);
    quote.script.set(idOf(5), (attempt) => {
      if (attempt === 1) throw new TradingUnavailable("down", { scope: "service" });
      return QUOTED;
    });
    await run();
    quote.askedSince();
    listed.markets = listed.markets.slice(0, 3);

    expect(await run()).toMatchObject({ completed: true, markets: 3 });
    expect(quote.askedSince()).toEqual([1, 2, 3]);
    await run();
    expect(quote.asked).toEqual([1, 2, 3]);
  });

  it("ends the run when the first list call fails, whatever was thrown, and the next one starts from the front", async () => {
    const { listed, quote, run } = setup(3);
    // Not an Error, which a client could in principle reject with.
    listed.failures.set(1, "refused" as unknown as Error);

    const first = await run();

    expect(first).toMatchObject({ completed: false, markets: 0, failure: "something that is not an Error was thrown" });
    expect(first.failure).not.toContain("refused");
    expect(await run()).toMatchObject({ completed: true, markets: 3 });
    expect(quote.asked).toEqual([1, 2, 3]);
  });

  it("goes on after the market before a failed page, not from the start", async () => {
    const { listed, quote, run } = setup(LIST_PAGE_SIZE + 3);
    listed.failures.set(2, new TradingUnavailable("no answer"));

    const first = await run();

    expect(first).toMatchObject({ completed: false, markets: LIST_PAGE_SIZE, failure: "TradingUnavailable: no answer" });
    quote.askedSince();
    await run();
    expect(quote.asked).toEqual([...range(LIST_PAGE_SIZE + 1, LIST_PAGE_SIZE + 3), ...range(1, LIST_PAGE_SIZE)]);
  });
});

describe("shutdown", () => {
  it("ends the run between two markets and leaves the resume position alone", async () => {
    const { quote, run } = setup(5);
    let stop = false;
    quote.beforeAnswer = (input) => {
      stop = input.marketId === idOf(2);
    };

    const summary = await run({ shouldStop: () => stop });

    expect(summary).toMatchObject({ completed: false, markets: 2, failure: "stopped" });
    quote.askedSince();
    await run();
    expect(quote.asked).toEqual(range(1, 5));
  });

  it("keeps the position trading set when a later run is stopped", async () => {
    const { quote, run } = setup(5);
    quote.script.set(idOf(2), throwing(new TradingUnavailable("down", { scope: "service" })));
    await run();
    quote.script.clear();
    quote.askedSince();

    await run({ shouldStop: () => true });
    expect(quote.asked).toEqual([]);
    await run();
    expect(quote.asked).toEqual([3, 4, 5, 1, 2]);
  });

  it("does not list at all when told to stop beforehand", async () => {
    const { listed, run } = setup(3);

    expect(await run({ shouldStop: () => true })).toMatchObject({ completed: false, markets: 0, failure: "stopped" });
    expect(listed.calls).toHaveLength(0);
  });
});

describe("with the real quote run over the in-memory trading", () => {
  function realSetup() {
    const clock = new TestClock();
    const fake = new FakeTradingClient({ clock });
    const settings = new TestSettings();
    const logger = new RecordingLogger();
    const quote = new QuoteMarket({ trading: fake, settings, clock, delay: new InstantDelay(), random: new FixedRandom(), logger });
    const recheck = new RecheckOpenMarkets({ trading: fake, settings, quote, logger });
    return { fake, settings, recheck, run: () => recheck.execute({ correlationId: "check-9" }) };
  }

  it("quotes the markets of two tenants once and then leaves them alone", async () => {
    const { fake, run } = realSetup();
    fake.addMarket(bookOf({ marketId: MARKET_1, tenantId: TENANT_A }).market);
    fake.addMarket(bookOf({ marketId: MARKET_2, tenantId: TENANT_B }).market);

    expect(await run()).toMatchObject({ markets: 2, quoted: 2 });
    expect(fake.book(MARKET_1)?.offers.length).toBeGreaterThan(0);
    expect(await run()).toMatchObject({ markets: 2, quoted: 0, unchanged: 2 });
  });

  it("skips a closed market, counts one that has no starting price and quotes again after a settings change", async () => {
    const { fake, settings, run } = realSetup();
    fake.addMarket(bookOf({ marketId: MARKET_1 }).market);
    fake.addMarket(bookOf({ marketId: MARKET_2, startingPriceMicro: null }).market);
    fake.addMarket(bookOf({ marketId: idOf(3), status: "closed" }).market);

    expect(await run()).toMatchObject({ markets: 2, quoted: 1, notReady: 1 });

    settings.settings = { ...settings.settings, levels: 2 };
    expect(await run()).toMatchObject({ quoted: 1, notReady: 1 });
    expect(fake.book(MARKET_1)?.offers).toHaveLength(4);
  });

  it("quotes the markets a failed run had not reached, in the next run", async () => {
    const { fake, run } = realSetup();
    fake.addMarket(bookOf({ marketId: MARKET_1 }).market);
    fake.addMarket(bookOf({ marketId: MARKET_2 }).market);
    fake.failNext("unavailable_service", { marketId: MARKET_1, method: "book" });

    const first = await run();

    expect(first).toMatchObject({ completed: false, markets: 0 });
    expect(fake.book(MARKET_2)?.offers).toHaveLength(0);
    expect(await run()).toMatchObject({ completed: true, quoted: 2 });
  });
});

describe("over the real trading client and its circuit breaker", () => {
  const COUNT = 12;
  const BROKEN = 6;
  const ids = Array.from({ length: COUNT }, (_, index) => idOf(index + 1));

  const marketJson = (marketId: string) => ({
    marketId,
    tenantId: TENANT_A,
    status: "open",
    version: 2,
    closeTime: "2026-12-20T18:30:00.000Z",
    startingPriceMicro: 500_000,
    fundingMicro: 2_000_000_000,
    tradeSequence: 3,
  });
  const bookJson = (marketId: string) => ({
    market: marketJson(marketId),
    holdings: { balanceMicro: 0, yesMicro: 2_000_000_000, noMicro: 2_000_000_000 },
    offers: [],
    tradeSequence: 3,
    offersPricedOnSequence: null,
    maxOffersPerSide: 10,
  });
  const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /** Trading as a fetch stub that lists all markets and answers every read of the broken one with 503. */
  function wired(policy: { retries: number; circuitFailures: number }) {
    const read = new Set<string>();
    const stub = ((input: string, init: RequestInit = {}) => {
      const target = /\/markets\/([^/]+)\/bot-(book|orders)$/.exec(new URL(input).pathname);
      if (target === null) return Promise.resolve(ok({ items: ids.map(marketJson), nextCursor: null }));
      const marketId = decodeURIComponent(target[1] ?? "");
      if (marketId === ids[BROKEN - 1]) return Promise.resolve(new Response("unavailable", { status: 503 }));
      if (init.method === "GET") read.add(marketId);
      return Promise.resolve(ok(bookJson(marketId)));
    }) as typeof fetch;
    const logger = new RecordingLogger();
    const trading = new TradingHttpClient({
      baseUrl: "http://trading.test:8081",
      tokens: { token: () => Promise.resolve("service-token") },
      policy: { ...policy, timeoutMs: 500, circuitHalfOpenMs: 30 },
      logger,
      fetch: stub,
      retryInitialDelayMs: 1,
      retryMaxDelayMs: 5,
    });
    const settings = new TestSettings();
    const quote = new QuoteMarket({ trading, settings, clock: new TestClock(), delay: new InstantDelay(), random: new FixedRandom(), logger });
    const recheck = new RecheckOpenMarkets({ trading, settings, quote, logger });
    return { read, run: () => recheck.execute({ correlationId: "check-5" }) };
  }

  it("reaches the market behind a failing one when that failure opens the circuit, within two runs", async () => {
    const { read, run } = wired({ retries: 1, circuitFailures: 2 });

    const first = await run();

    // The second attempt at the broken market opens the circuit, so the next market is turned away without a request.
    expect(first).toMatchObject({ completed: false, failed: 1, markets: BROKEN });
    expect(first.failure).toContain("circuit");
    expect(read.has(ids[BROKEN] ?? "")).toBe(false);

    await pause(60);
    await run();

    for (const id of ids.filter((candidate) => candidate !== ids[BROKEN - 1])) expect(read.has(id), id).toBe(true);
  });

  it("reaches every healthy market within three runs with the circuit settings of the chart as well", async () => {
    const { read, run } = wired({ retries: 2, circuitFailures: 5 });

    for (let round = 0; round < 3; round += 1) {
      await run();
      await pause(60);
    }

    for (const id of ids.filter((candidate) => candidate !== ids[BROKEN - 1])) expect(read.has(id), id).toBe(true);
  });
});
