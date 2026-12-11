import { describe, expect, it } from "vitest";
import { PROBLEM_DETAIL_MAX_LENGTH, parseBotBook, parseBotMarket, parseOpenMarketsPage, problemOf } from "../../src/adapters/trading/trading-bodies.js";
import { TradingContractViolation } from "../../src/usecases/errors.js";
import { MARKET_1, MARKET_2, TENANT_A, TENANT_B } from "../support/fakes.js";

const marketBody = (changes: Record<string, unknown> = {}) => ({
  marketId: MARKET_1,
  tenantId: TENANT_A,
  status: "open",
  version: 4,
  closeTime: "2026-12-05T08:00:00.000Z",
  startingPriceMicro: 700_000,
  fundingMicro: 3_000_000_000,
  tradeSequence: 9,
  ...changes,
});

const bookBody = (changes: Record<string, unknown> = {}) => ({
  market: marketBody(),
  holdings: { balanceMicro: 12, yesMicro: 3_000_000_000, noMicro: 4_000_000_000 },
  offers: [
    { side: "YES", priceMicro: 610_000, sharesMicro: 90_000_000 },
    { side: "NO", priceMicro: 410_000, sharesMicro: 80_000_000 },
  ],
  tradeSequence: 9,
  offersPricedOnSequence: 5,
  maxOffersPerSide: 10,
  ...changes,
});

/** The message of the violation a parser throws; fails the test when it accepts the body. */
function violationOf(parse: () => unknown): string {
  try {
    parse();
  } catch (error) {
    expect(error).toBeInstanceOf(TradingContractViolation);
    return (error as Error).message;
  }
  throw new Error("the body was accepted");
}

describe("parseBotMarket", () => {
  it("gives the domain value: the close time as a Date, ids in lower case", () => {
    const market = parseBotMarket(marketBody({ marketId: MARKET_1.toUpperCase() }));
    expect(market.marketId).toBe(MARKET_1);
    expect(market).toEqual({
      ...marketBody(),
      closeTime: new Date("2026-12-05T08:00:00.000Z"),
    });
  });

  it.each(["funded", "open", "closed", "resolved"])("accepts the status %s", (status) => {
    expect(parseBotMarket(marketBody({ status })).status).toBe(status);
  });

  it("accepts null for the close time, the starting price and the funding, and a close time with an offset", () => {
    expect(parseBotMarket(marketBody({ closeTime: null, startingPriceMicro: null, fundingMicro: null }))).toMatchObject({
      closeTime: null,
      startingPriceMicro: null,
      fundingMicro: null,
    });
    expect(parseBotMarket(marketBody({ closeTime: "2026-12-01T12:00:00+02:00" })).closeTime).toEqual(new Date("2026-12-01T10:00:00.000Z"));
  });

  it("ignores a field the contract does not know", () => {
    expect(parseBotMarket({ ...marketBody(), somethingNew: { nested: true } })).toEqual(parseBotMarket(marketBody()));
  });

  it.each([
    ["marketId", "not-a-uuid", "marketId is not a UUID"],
    ["tenantId", 7, "tenantId is not a UUID"],
    ["status", "paused", "status is not one of funded, open, closed, resolved"],
    ["version", -1, "version is outside 0.."],
    ["version", 1.5, "version is not a safe integer"],
    ["closeTime", "2026-12-01", "closeTime is not an RFC 3339 date-time with a zone"],
    ["closeTime", "2026-13-45T10:00:00Z", "closeTime is not a real date-time"],
    ["startingPriceMicro", 505_000, "startingPriceMicro is not a grid price"],
    ["startingPriceMicro", 1_000_000, "startingPriceMicro is not a grid price"],
    ["fundingMicro", 0, "fundingMicro is outside 1.."],
    ["tradeSequence", Number.MAX_SAFE_INTEGER + 2, "tradeSequence is not a safe integer"],
  ])("refuses %s = %j", (key, value, expected) => {
    expect(violationOf(() => parseBotMarket(marketBody({ [key]: value })))).toContain(expected);
  });

  it.each(["marketId", "tenantId", "status", "version", "closeTime", "startingPriceMicro", "fundingMicro", "tradeSequence"])("names %s when it is missing", (key) => {
    const { [key]: _left, ...rest } = marketBody() as Record<string, unknown>;
    expect(violationOf(() => parseBotMarket(rest))).toBe(`${key} is missing`);
  });

  it.each([[null], [[]], ["text"], [7]])("refuses %j as a market", (body) => {
    expect(violationOf(() => parseBotMarket(body))).toBe("the body is not a JSON object");
  });

  it("does not repeat the offending value", () => {
    expect(violationOf(() => parseBotMarket(marketBody({ status: "SECRET-VALUE" })))).not.toContain("SECRET-VALUE");
  });
});

describe("parseBotBook", () => {
  it("gives the domain value of a full book", () => {
    expect(parseBotBook(bookBody())).toEqual({
      market: parseBotMarket(marketBody()),
      holdings: { balanceMicro: 12, yesMicro: 3_000_000_000, noMicro: 4_000_000_000 },
      offers: [
        { side: "YES", priceMicro: 610_000, sharesMicro: 90_000_000 },
        { side: "NO", priceMicro: 410_000, sharesMicro: 80_000_000 },
      ],
      tradeSequence: 9,
      offersPricedOnSequence: 5,
      maxOffersPerSide: 10,
    });
  });

  it("accepts no offers, a null offersPricedOnSequence and the bounds of the limit", () => {
    expect(parseBotBook(bookBody({ offers: [], offersPricedOnSequence: null, maxOffersPerSide: 1 }))).toMatchObject({ offers: [], offersPricedOnSequence: null, maxOffersPerSide: 1 });
    expect(parseBotBook(bookBody({ maxOffersPerSide: 50 })).maxOffersPerSide).toBe(50);
  });

  it("keeps only the three fields of an offer, in the order they came", () => {
    const { offers } = parseBotBook(bookBody({ offers: [{ side: "NO", priceMicro: 20_000, sharesMicro: 1, extra: "x" }, { side: "YES", priceMicro: 990_000, sharesMicro: 2 }] }));
    expect(offers).toEqual([
      { side: "NO", priceMicro: 20_000, sharesMicro: 1 },
      { side: "YES", priceMicro: 990_000, sharesMicro: 2 },
    ]);
  });

  it.each([
    ["market", null, "market is not a JSON object"],
    ["market", marketBody({ status: "gone" }), "market.status is not one of"],
    ["holdings", { balanceMicro: 0, yesMicro: -1, noMicro: 0 }, "holdings.yesMicro is outside 0.."],
    ["holdings", { balanceMicro: 0, yesMicro: 0 }, "holdings.noMicro is missing"],
    ["offers", "none", "offers is not an array"],
    ["offers", [{ side: "MAYBE", priceMicro: 500_000, sharesMicro: 1 }], "offers[0].side is not YES or NO"],
    ["offers", [{ side: "YES", priceMicro: 500_000, sharesMicro: 1 }, { side: "YES", priceMicro: 505_000, sharesMicro: 1 }], "offers[1].priceMicro is not a grid price"],
    ["offers", [{ side: "YES", priceMicro: 500_000, sharesMicro: 0 }], "offers[0].sharesMicro is outside 1.."],
    ["offers", [{ side: "YES", priceMicro: 500_000 }], "offers[0].sharesMicro is missing"],
    ["offers", [null], "offers[0] is not a JSON object"],
    ["tradeSequence", "7", "tradeSequence is not a safe integer"],
    ["offersPricedOnSequence", -1, "offersPricedOnSequence is outside 0.."],
    ["maxOffersPerSide", 0, "maxOffersPerSide is outside 1..50"],
    ["maxOffersPerSide", 51, "maxOffersPerSide is outside 1..50"],
  ])("refuses %s when it is %j", (key, value, expected) => {
    expect(violationOf(() => parseBotBook(bookBody({ [key]: value })))).toContain(expected);
  });

  it.each(["market", "holdings", "offers", "tradeSequence", "offersPricedOnSequence", "maxOffersPerSide"])("names %s when it is missing", (key) => {
    const { [key]: _left, ...rest } = bookBody() as Record<string, unknown>;
    expect(violationOf(() => parseBotBook(rest))).toBe(`${key} is missing`);
  });

  it("refuses a body that is not an object", () => {
    expect(violationOf(() => parseBotBook([]))).toBe("the body is not a JSON object");
  });
});

describe("parseOpenMarketsPage", () => {
  const second = marketBody({ marketId: MARKET_2, tenantId: TENANT_B, status: "funded", startingPriceMicro: null });

  it("gives the markets in order with the cursor", () => {
    const page = parseOpenMarketsPage({ items: [marketBody(), second], nextCursor: "after-2" });
    expect(page.nextCursor).toBe("after-2");
    expect(page.items.map((market) => market.marketId)).toEqual([MARKET_1, MARKET_2]);
    expect(page.items[1]).toMatchObject({ tenantId: TENANT_B, status: "funded", startingPriceMicro: null });
  });

  it("accepts the empty last page", () => {
    expect(parseOpenMarketsPage({ items: [], nextCursor: null })).toEqual({ items: [], nextCursor: null });
  });

  it.each([
    [{ nextCursor: null }, "items is missing"],
    [{ items: {}, nextCursor: null }, "items is not an array"],
    [{ items: [] }, "nextCursor is missing"],
    [{ items: [], nextCursor: "" }, "nextCursor is not a non-empty string or null"],
    [{ items: [], nextCursor: 5 }, "nextCursor is not a non-empty string or null"],
    [{ items: [marketBody(), { ...marketBody(), version: "x" }], nextCursor: null }, "items[1].version is not a safe integer"],
    [{ items: [7], nextCursor: null }, "items[0] is not a JSON object"],
    [null, "the body is not a JSON object"],
  ])("refuses %j", (body, expected) => {
    expect(violationOf(() => parseOpenMarketsPage(body))).toBe(expected);
  });
});

describe("problemOf", () => {
  it("reads code, detail and trade sequence", () => {
    expect(problemOf(JSON.stringify({ type: "urn:x", title: "Conflict", status: 409, detail: "A trade came in", code: "stale_sequence", tradeSequence: 12 }))).toEqual({
      code: "stale_sequence",
      detail: "A trade came in",
      tradeSequence: 12,
    });
  });

  it("takes the title when there is no detail, and nulls for a part that is missing or of another type", () => {
    expect(problemOf(JSON.stringify({ title: "Bad Request" }))).toEqual({ code: null, detail: "Bad Request", tradeSequence: null });
    expect(problemOf(JSON.stringify({ detail: "", title: "Fallback", code: 4, tradeSequence: "9" }))).toEqual({ code: null, detail: "Fallback", tradeSequence: null });
    expect(problemOf(JSON.stringify({ tradeSequence: -1 })).tradeSequence).toBeNull();
    expect(problemOf(JSON.stringify({ tradeSequence: 1.5 })).tradeSequence).toBeNull();
  });

  it.each(["stale_sequence", "a", "code_2"])("keeps the code %s", (code) => {
    expect(problemOf(JSON.stringify({ code })).code).toBe(code);
  });

  it.each(["Stale", "two words", "9lives", "dash-ed", "", "x".repeat(65)])("drops the code %j, which is no plain word", (code) => {
    expect(problemOf(JSON.stringify({ code })).code).toBeNull();
  });

  it("cuts a long detail", () => {
    expect(problemOf(JSON.stringify({ detail: "d".repeat(PROBLEM_DETAIL_MAX_LENGTH + 500) })).detail).toHaveLength(PROBLEM_DETAIL_MAX_LENGTH);
  });

  it.each([[""], ["<html>Bad Gateway</html>"], ["[1, 2]"], ["null"], ["7"], [JSON.stringify({ detail: "x".repeat(9000) })]])("gives nulls for text that is no problem body: %.30s", (text) => {
    expect(problemOf(text)).toEqual({ code: null, detail: null, tradeSequence: null });
  });
});
