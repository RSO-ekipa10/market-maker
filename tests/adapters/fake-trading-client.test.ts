import { describe, expect, it } from "vitest";
import { DEMO_MARKET_ID, DEMO_TENANT_ID, FakeTradingClient } from "../../src/adapters/fake/fake-trading-client.js";
import type { BotMarket } from "../../src/domain/book.js";
import { offerViolations } from "../../src/domain/offers.js";
import type { Offer } from "../../src/domain/offers.js";
import { computeOffers } from "../../src/domain/pricing.js";
import type { Side } from "../../src/domain/units.js";
import { TradingContractViolation, TradingUnavailable } from "../../src/usecases/errors.js";
import type { OpenMarketsPage } from "../../src/usecases/ports.js";
import type { BookOptions } from "../support/fakes.js";
import { MARKET_1, MARKET_2, SeededRandom, TENANT_A, TENANT_B, TestClock, bookOf, credits } from "../support/fakes.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const context = (correlationId = "c-1") => ({ correlationId });

const marketOf = (marketId: string, options: BookOptions = {}): BotMarket => bookOf({ marketId, ...options }).market;
const yes = (priceMicro: number, sharesMicro: number): Offer => ({ side: "YES", priceMicro, sharesMicro });
const no = (priceMicro: number, sharesMicro: number): Offer => ({ side: "NO", priceMicro, sharesMicro });

/** Accepted on the default market, which holds 5000 credits as pairs. */
const ACCEPTED = [yes(510_000, credits(100)), yes(520_000, credits(100)), no(510_000, credits(100))];

/** A fake with MARKET_1 open and funded; `limit` is trading's offers-per-side limit. */
function openFake(limit?: number) {
  const clock = new TestClock();
  const fake = new FakeTradingClient({ clock, ...(limit === undefined ? {} : { maxOffersPerSide: limit }) });
  fake.addMarket(marketOf(MARKET_1));
  const put = (offers: Offer[], marketId = MARKET_1, basedOnSequence = 0) => fake.replaceBotOrders(marketId, { basedOnSequence, offers }, context());
  return { clock, fake, put };
}

/** Market ids that sort after MARKET_1, in the order of n. */
function idOf(n: number): string {
  return `0192a4c0-5b10-7c2e-9d41-3f6e8a1b0b${n.toString(16).padStart(2, "0")}`;
}

describe("the list of open markets", () => {
  it("holds the open markets of every tenant, ordered by tenant, then market", async () => {
    const { fake } = openFake();
    fake.addMarket(marketOf(idOf(3), { tenantId: TENANT_B }));
    fake.addMarket(marketOf(idOf(2), { tenantId: TENANT_A }));
    fake.addMarket(marketOf(idOf(4), { tenantId: TENANT_B, status: "closed" }));
    fake.addMarket(marketOf(idOf(5), { tenantId: TENANT_A, status: "funded" }));

    const page = await fake.listOpenMarkets({ cursor: null, limit: 50 }, context("list-1"));

    expect(page.items.map(({ tenantId, marketId }) => [tenantId, marketId])).toEqual([
      [TENANT_A, MARKET_1],
      [TENANT_A, idOf(2)],
      [TENANT_B, idOf(3)],
    ]);
    expect(page.nextCursor).toBeNull();
    expect(fake.calls).toEqual([{ method: "list", marketId: null, correlationId: "list-1" }]);
  });

  it("walks through the pages by cursor and ends the last page without one", async () => {
    const { fake } = openFake();
    for (let n = 2; n <= 5; n += 1) fake.addMarket(marketOf(idOf(n), { tenantId: n % 2 === 0 ? TENANT_A : TENANT_B }));
    const all = (await fake.listOpenMarkets({ cursor: null, limit: 500 }, context())).items.map((item) => item.marketId);
    expect(all).toHaveLength(5);

    const sizes: number[] = [];
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const page: OpenMarketsPage = await fake.listOpenMarkets({ cursor, limit: 2 }, context());
      sizes.push(page.items.length);
      walked.push(...page.items.map((item) => item.marketId));
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(sizes).toEqual([2, 2, 1]);
    expect(walked).toEqual(all);
    // A page that takes exactly what is left does not point to an empty one.
    expect((await fake.listOpenMarkets({ cursor: null, limit: 5 }, context())).nextCursor).toBeNull();
  });

  it("hands out copies", async () => {
    const { fake } = openFake();
    const [market] = (await fake.listOpenMarkets({ cursor: null, limit: 10 }, context())).items;
    if (!market?.closeTime) throw new Error("expected an open market with a close time");
    market.status = "closed";
    market.closeTime.setUTCFullYear(1999);

    const [again] = (await fake.listOpenMarkets({ cursor: null, limit: 10 }, context())).items;
    expect(again?.status).toBe("open");
    expect(again?.closeTime?.getUTCFullYear()).toBe(2026);
  });

  it("rejects a limit outside 1..500 and a cursor it did not issue as outside the contract", async () => {
    const { fake } = openFake();
    for (const limit of [0, 501, 2.5]) await expect(fake.listOpenMarkets({ cursor: null, limit }, context())).rejects.toBeInstanceOf(TradingContractViolation);
    for (const cursor of ["", "bm90IGEgY3Vyc29y", Buffer.from("a/b/c").toString("base64url")]) {
      await expect(fake.listOpenMarkets({ cursor, limit: 10 }, context())).rejects.toBeInstanceOf(TradingContractViolation);
    }
  });
});

describe("the bot's book", () => {
  it("is null for an unknown market, and for a known one it starts with the funding as pairs", async () => {
    const { fake } = openFake(7);

    expect(await fake.getBotBook(MARKET_2, context("unknown"))).toBeNull();
    expect(await fake.getBotBook(MARKET_1, context("known"))).toEqual({
      market: marketOf(MARKET_1),
      holdings: { balanceMicro: 0, yesMicro: credits(5000), noMicro: credits(5000) },
      offers: [],
      tradeSequence: 0,
      offersPricedOnSequence: null,
      maxOffersPerSide: 7,
    });
    expect(fake.book(MARKET_2)).toBeNull();
    expect(fake.calls.map(({ method, marketId, correlationId }) => [method, marketId, correlationId])).toEqual([
      ["book", MARKET_2, "unknown"],
      ["book", MARKET_1, "known"],
    ]);
  });

  it("is a copy of what the fake holds", async () => {
    const { fake, put } = openFake();
    await put(ACCEPTED);
    const book = fake.book(MARKET_1);
    if (!book) throw new Error("expected a book");
    book.offers.length = 0;
    book.holdings.yesMicro = 1;

    expect(fake.book(MARKET_1)?.offers).toHaveLength(3);
    expect(fake.book(MARKET_1)?.holdings.yesMicro).toBe(credits(5000));
  });

  it("takes other holdings from addMarket, which also starts a market over", async () => {
    const { fake, put } = openFake();
    await put(ACCEPTED);
    const holdings = { balanceMicro: credits(10), yesMicro: 0, noMicro: credits(3) };

    fake.addMarket(marketOf(MARKET_1), holdings);
    fake.addMarket(marketOf(MARKET_2, { fundingCredits: null }));

    expect(fake.book(MARKET_1)).toMatchObject({ holdings, offers: [], offersPricedOnSequence: null });
    expect(fake.book(MARKET_2)?.holdings).toEqual({ balanceMicro: 0, yesMicro: 0, noMicro: 0 });
  });
});

describe("a replacement", () => {
  it("keeps the offers cheapest first, priced on the trade sequence, and an empty list cancels them", async () => {
    const { fake, put } = openFake();

    const result = await put([no(510_000, credits(100)), yes(520_000, credits(100)), yes(510_000, credits(100))]);

    expect(result.kind).toBe("replaced");
    const book = fake.book(MARKET_1);
    expect(book?.offers).toEqual(ACCEPTED);
    expect(book?.offersPricedOnSequence).toBe(0);
    if (result.kind === "replaced") expect(result.book).toEqual(book);

    await put([]);
    expect(fake.book(MARKET_1)).toMatchObject({ offers: [], offersPricedOnSequence: null });
  });

  it("answers not_found for an unknown market, and stale_sequence with the current sequence", async () => {
    const { fake, put } = openFake();

    expect(await put(ACCEPTED, MARKET_2)).toEqual({ kind: "not_found" });
    expect(await put(ACCEPTED, MARKET_1, 4)).toEqual({ kind: "stale_sequence", tradeSequence: 0 });
    expect(fake.book(MARKET_1)?.offers).toEqual([]);
  });

  it("answers market_not_open once closed, resolved, unfunded or at the close time, but takes a funded one", async () => {
    const { clock, fake, put } = openFake();
    fake.setStatus(MARKET_1, "closed");
    expect(await put(ACCEPTED)).toEqual({ kind: "market_not_open" });
    fake.setStatus(MARKET_1, "resolved");
    expect(await put(ACCEPTED)).toEqual({ kind: "market_not_open" });
    fake.addMarket(marketOf(MARKET_2, { fundingCredits: null }));
    expect(await put([], MARKET_2)).toEqual({ kind: "market_not_open" });

    fake.addMarket(marketOf(MARKET_1, { status: "funded" }));
    expect((await put(ACCEPTED)).kind).toBe("replaced");

    fake.addMarket(marketOf(MARKET_1, { closeTime: new Date(clock.now().getTime() + 1000) }));
    clock.advanceMs(999);
    expect((await put(ACCEPTED)).kind).toBe("replaced");
    clock.advanceMs(1);
    expect(await put(ACCEPTED)).toEqual({ kind: "market_not_open" });
  });

  it("checks the sequence before the status, and the status before the offers", async () => {
    const { fake, put } = openFake();
    fake.setStatus(MARKET_1, "closed");
    const broken = [yes(555_000, 1)];

    expect(await put(broken, MARKET_1, 9)).toEqual({ kind: "stale_sequence", tradeSequence: 0 });
    expect(await put(broken, MARKET_1, 0)).toEqual({ kind: "market_not_open" });
  });

  it("refuses with 400 validation_failed: off the grid, no size, a price twice, too many on a side", async () => {
    const { put } = openFake(2);
    const lists = [
      [yes(515_000, credits(1))],
      [yes(510_000, 0)],
      [yes(510_000, credits(1)), yes(510_000, credits(2))],
      [yes(510_000, credits(1)), yes(520_000, credits(1)), yes(530_000, credits(1))],
    ];

    for (const offers of lists) expect(await put(offers)).toMatchObject({ kind: "refused", status: 400, code: "validation_failed" });
    expect(await put(lists[3] ?? [])).toMatchObject({ detail: expect.stringContaining("more than 2") as string });
  });

  it("refuses with 400 crossed_offers when the cheapest pair costs under a credit, after the shape rules", async () => {
    const { put } = openFake();

    expect(await put([yes(400_000, credits(1)), no(500_000, credits(1))])).toMatchObject({ kind: "refused", status: 400, code: "crossed_offers" });
    expect((await put([yes(400_000, credits(1)), no(600_000, credits(1))])).kind).toBe("replaced");
    expect(await put([yes(405_000, credits(1)), no(500_000, credits(1))])).toMatchObject({ code: "validation_failed" });
  });

  it("refuses with 409 insufficient_holdings when a side offers more than shares plus credits, crossing first", async () => {
    const { fake, put } = openFake();
    fake.addMarket(marketOf(MARKET_1), { balanceMicro: credits(10), yesMicro: credits(40), noMicro: credits(50) });

    expect((await put([yes(510_000, credits(50)), no(510_000, credits(60))])).kind).toBe("replaced");
    expect(await put([yes(510_000, credits(51))])).toMatchObject({ kind: "refused", status: 409, code: "insufficient_holdings" });
    expect(await put([yes(400_000, credits(51)), no(500_000, credits(1))])).toMatchObject({ code: "crossed_offers" });
  });

  it("is held to the limit that setMaxOffersPerSide sets, which every book reports", async () => {
    const { fake, put } = openFake(2);
    const three = [yes(510_000, credits(1)), yes(520_000, credits(1)), yes(530_000, credits(1))];
    expect((await put(three)).kind).toBe("refused");

    fake.setMaxOffersPerSide(3);

    expect(fake.book(MARKET_1)?.maxOffersPerSide).toBe(3);
    expect((await put(three)).kind).toBe("replaced");
    for (const limit of [0, 51, 1.5]) expect(() => fake.setMaxOffersPerSide(limit)).toThrow(RangeError);
    expect(() => new FakeTradingClient({ clock: new TestClock(), maxOffersPerSide: 0 })).toThrow(RangeError);
  });
});

describe("a trade", () => {
  it("fills from the cheapest offer up, raises the trade sequence and leaves the priced-on sequence", async () => {
    const { fake, put } = openFake();
    await put(ACCEPTED);

    fake.trade(MARKET_1, "YES", credits(150));

    // 100 shares at 0.51 and 50 at 0.52 cost 51 + 26 credits.
    expect(fake.book(MARKET_1)).toMatchObject({
      holdings: { balanceMicro: credits(77), yesMicro: credits(4850), noMicro: credits(5000) },
      offers: [yes(520_000, credits(50)), no(510_000, credits(100))],
      tradeSequence: 1,
      offersPricedOnSequence: 0,
      market: { tradeSequence: 1 },
    });
  });

  it("charges every fill rounded up to a microcredit", async () => {
    const { fake, put } = openFake();
    await put(ACCEPTED);

    fake.trade(MARKET_1, "YES", 3);

    // 3 microshares at 0.51 are 1.53 microcredits.
    expect(fake.book(MARKET_1)?.holdings.balanceMicro).toBe(2);
  });

  it("makes the pairs the bot lacks out of its credits", async () => {
    const { fake, put } = openFake();
    fake.addMarket(marketOf(MARKET_1), { balanceMicro: credits(100), yesMicro: credits(10), noMicro: credits(10) });
    await put([yes(500_000, credits(20)), no(500_000, credits(20))]);

    fake.trade(MARKET_1, "YES", credits(15));

    // 7.5 credits come in; the 5 shares beyond the 10 held cost 5 credits as new pairs.
    expect(fake.book(MARKET_1)?.holdings).toEqual({ balanceMicro: credits(102.5), yesMicro: 0, noMicro: credits(15) });
  });

  it("drops a level that is bought up, and forgets the priced-on sequence when nothing rests", async () => {
    const { fake, put } = openFake();
    await put([yes(510_000, credits(10)), no(510_000, credits(10))]);

    fake.trade(MARKET_1, "YES", credits(10));
    expect(fake.book(MARKET_1)?.offers).toEqual([no(510_000, credits(10))]);
    fake.trade(MARKET_1, "NO", credits(10));

    expect(fake.book(MARKET_1)).toMatchObject({ offers: [], offersPricedOnSequence: null, tradeSequence: 2 });
  });

  it("throws a plain Error for what a test should not ask: unknown or closed market, no shares, more than offered", async () => {
    const { fake, put } = openFake();
    await put(ACCEPTED);

    expect(() => fake.trade(MARKET_2, "YES", 1)).toThrow("knows no market");
    expect(() => fake.trade(MARKET_1, "YES", 0)).toThrow("positive");
    expect(() => fake.trade(MARKET_1, "NO", credits(101))).toThrow("cannot fill");
    fake.setStatus(MARKET_1, "closed");
    expect(() => fake.trade(MARKET_1, "YES", 1)).toThrow("closed");
  });

  it("leaves a backed, uncrossed book over random sessions of quotes and fills", async () => {
    const random = new SeededRandom(7);
    for (let session = 0; session < 20; session += 1) {
      const { fake, put } = openFake();
      const startingPriceMicro = random.int(5, 95) * 10_000;
      fake.addMarket(marketOf(MARKET_1, { startingPriceMicro, fundingCredits: random.int(100, 5000) }));
      for (let round = 0; round < 10; round += 1) {
        const book = fake.book(MARKET_1);
        if (!book || book.market.fundingMicro === null) throw new Error("expected a funded book");
        const input = { holdings: book.holdings, fundingMicro: book.market.fundingMicro, startingPriceMicro, maxOffersPerSide: book.maxOffersPerSide };
        expect((await put(computeOffers(input, { spreadMicro: 20_000, levels: 3 }), MARKET_1, book.tradeSequence)).kind).toBe("replaced");

        const side: Side = random.next() < 0.5 ? "YES" : "NO";
        const resting = fake.book(MARKET_1)?.offers.filter((offer) => offer.side === side) ?? [];
        const available = resting.reduce((sum, offer) => sum + offer.sharesMicro, 0);
        if (available === 0) continue;
        fake.trade(MARKET_1, side, random.int(1, available));

        const after = fake.book(MARKET_1);
        if (!after) throw new Error("expected a book");
        expect(offerViolations(after.offers, after.holdings, after.maxOffersPerSide)).toEqual([]);
      }
    }
  });
});

describe("statuses", () => {
  it("cancels the offers of a market that closes or resolves, and not of one that opens", async () => {
    const { fake, put } = openFake();
    fake.addMarket(marketOf(MARKET_1, { status: "funded" }));
    await put(ACCEPTED);

    fake.setStatus(MARKET_1, "open");
    expect(fake.book(MARKET_1)).toMatchObject({ offers: ACCEPTED, market: { status: "open", version: 2 } });
    fake.setStatus(MARKET_1, "resolved");

    expect(fake.book(MARKET_1)).toMatchObject({ offers: [], offersPricedOnSequence: null });
    expect(() => fake.setStatus(MARKET_2, "closed")).toThrow("knows no market");
  });
});

describe("injected failures", () => {
  it("fail the next call as asked, once, and the failed call is recorded", async () => {
    const { fake, put } = openFake();

    fake.failNext("unavailable");
    await expect(fake.getBotBook(MARKET_1, context())).rejects.toMatchObject({ name: "TradingUnavailable", scope: "call" });
    expect(await fake.getBotBook(MARKET_1, context())).not.toBeNull();

    fake.failNext("unavailable_service");
    await expect(fake.listOpenMarkets({ cursor: null, limit: 1 }, context())).rejects.toMatchObject({ name: "TradingUnavailable", scope: "service" });

    fake.failNext("contract");
    await expect(put([])).rejects.toBeInstanceOf(TradingContractViolation);
    expect((await put([])).kind).toBe("replaced");
    expect(fake.calls.map((call) => call.method)).toEqual(["book", "book", "list", "replace", "replace"]);
  });

  it("make a replacement answer stale_sequence without a trade, and wait for one", async () => {
    const { fake, put } = openFake();
    fake.failNext("stale");

    expect(await fake.getBotBook(MARKET_1, context())).not.toBeNull();
    expect(await put(ACCEPTED)).toEqual({ kind: "stale_sequence", tradeSequence: 0 });
    expect((await put(ACCEPTED)).kind).toBe("replaced");

    // The queued answer is used up by the call, even where the market is unknown.
    fake.failNext("stale");
    expect(await put(ACCEPTED, MARKET_2)).toEqual({ kind: "not_found" });
    expect((await put(ACCEPTED)).kind).toBe("replaced");
  });

  it("can be limited to a method or a market, and queue up", async () => {
    const { fake, put } = openFake();
    fake.addMarket(marketOf(MARKET_2));
    fake.failNext("unavailable", { method: "replace" });
    fake.failNext("contract", { marketId: MARKET_2 });

    expect(await fake.getBotBook(MARKET_1, context())).not.toBeNull();
    await expect(fake.getBotBook(MARKET_2, context())).rejects.toBeInstanceOf(TradingContractViolation);
    await expect(put([])).rejects.toBeInstanceOf(TradingUnavailable);

    fake.failNext("unavailable");
    fake.failNext("contract");
    await expect(fake.getBotBook(MARKET_1, context())).rejects.toBeInstanceOf(TradingUnavailable);
    await expect(fake.getBotBook(MARKET_1, context())).rejects.toBeInstanceOf(TradingContractViolation);
    expect(await fake.getBotBook(MARKET_1, context())).not.toBeNull();
  });

  it("can break every read of one market until cleared, and leave its replacements alone", async () => {
    const { fake, put } = openFake();

    fake.failMarket(MARKET_1, "unavailable");
    await expect(fake.getBotBook(MARKET_1, context())).rejects.toBeInstanceOf(TradingUnavailable);
    await expect(fake.getBotBook(MARKET_1, context())).rejects.toBeInstanceOf(TradingUnavailable);
    expect((await put(ACCEPTED)).kind).toBe("replaced");

    fake.failMarket(MARKET_1, "contract");
    await expect(fake.getBotBook(MARKET_1, context())).rejects.toBeInstanceOf(TradingContractViolation);
    fake.failMarket(MARKET_1, null);
    expect(await fake.getBotBook(MARKET_1, context())).not.toBeNull();
  });
});

describe("the demo market", () => {
  it("is one open market of a demo tenant: 5000 credits at 0.60, closing 30 days after the clock", async () => {
    const clock = new TestClock();
    const fake = FakeTradingClient.withDemoMarket(clock);

    const page = await fake.listOpenMarkets({ cursor: null, limit: 10 }, context());

    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      tenantId: DEMO_TENANT_ID,
      marketId: DEMO_MARKET_ID,
      status: "open",
      startingPriceMicro: 600_000,
      fundingMicro: credits(5000),
      tradeSequence: 0,
    });
    expect(page.items[0]?.closeTime?.getTime()).toBe(clock.now().getTime() + 30 * DAY_MS);
    expect((await fake.getBotBook(DEMO_MARKET_ID, context()))?.holdings).toEqual({ balanceMicro: 0, yesMicro: credits(5000), noMicro: credits(5000) });
  });
});
