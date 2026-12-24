import { describe, expect, it } from "vitest";
import { readMarketNotice } from "../../src/domain/consumed.js";
import { EVENT_1, MARKET_1, TENANT_A } from "../support/fakes.js";

function eventOf(type: string, changes: Record<string, unknown> = {}) {
  return {
    specversion: "1.0",
    id: EVENT_1,
    type,
    subject: `market/${MARKET_1}`,
    time: "2026-12-01T09:00:00.000Z",
    tenantid: TENANT_A,
    correlationid: "req-1",
    data: { marketId: MARKET_1 },
    ...changes,
  };
}

const OPENED = "si.chance.markets.MarketOpened.v1";
const RESOLVED = "si.chance.markets.MarketResolved.v1";
const TRADE = "si.chance.trading.TradeExecuted.v1";

describe("readMarketNotice", () => {
  it.each([
    [OPENED, "market_opened"],
    ["si.chance.markets.MarketClosed.v1", "market_closed"],
    [RESOLVED, "market_resolved"],
    [TRADE, "trade_executed"],
  ])("reads %s as %s, from the envelope", (type, kind) => {
    expect(readMarketNotice(eventOf(type))).toEqual({
      kind,
      eventType: type,
      eventId: EVENT_1,
      tenantId: TENANT_A,
      marketId: MARKET_1,
      correlationId: "req-1",
      time: new Date("2026-12-01T09:00:00.000Z"),
      tradeSequence: null,
    });
  });

  it("takes the market from the subject, not from the data, and writes ids in lower case", () => {
    const notice = readMarketNotice(eventOf(OPENED, { id: EVENT_1.toUpperCase(), subject: `market/${MARKET_1.toUpperCase()}`, data: { marketId: "other" } }));

    expect(notice).toMatchObject({ eventId: EVENT_1, marketId: MARKET_1 });
  });

  it.each(["YES", "INVALID", "SOMETHING_NEW", undefined])("does not look at the outcome of a resolution (%s)", (outcome) => {
    expect(readMarketNotice(eventOf(RESOLVED, { data: { outcome } }))).toMatchObject({ kind: "market_resolved", marketId: MARKET_1 });
  });

  it("keeps a trade sequence for the log, whatever else the trade carries", () => {
    expect(readMarketNotice(eventOf(TRADE, { data: { tradeSequence: 7, kind: "something_new" } }))).toMatchObject({ tradeSequence: 7 });
    for (const data of [undefined, null, "7", { tradeSequence: "7" }, { tradeSequence: -1 }, { tradeSequence: 1.5 }]) {
      expect(readMarketNotice(eventOf(TRADE, { data })), JSON.stringify(data)).toMatchObject({ kind: "trade_executed", tradeSequence: null });
    }
  });

  it("reads a sale like a buy, so that it leads to a new quote", () => {
    const [buy, sale] = ["buy", "sale"].map((kind) => readMarketNotice(eventOf(TRADE, { data: { kind, tradeSequence: 8 } })));

    expect(sale).toMatchObject({ kind: "trade_executed", tradeSequence: 8 });
    expect(sale).toEqual(buy);
  });

  it("does without a correlation id and a readable time", () => {
    for (const time of [undefined, "yesterday", "2026-13-01T09:00:00Z", "2026-12-01", 5]) {
      expect(readMarketNotice(eventOf(OPENED, { time, correlationid: "" })), String(time)).toMatchObject({ time: null, correlationId: null });
    }
    expect(readMarketNotice(eventOf(OPENED, { time: "2026-12-01T10:00:00+01:00" }))).toMatchObject({ time: new Date("2026-12-01T09:00:00.000Z") });
  });

  it("drops a correlation id that does not belong into a log line", () => {
    for (const correlationid of ["a\u0000b", "two\nlines", "x".repeat(129), 7]) {
      expect(readMarketNotice(eventOf(OPENED, { correlationid })), String(correlationid)).toMatchObject({ kind: "market_opened", correlationId: null });
    }
    expect(readMarketNotice(eventOf(OPENED, { correlationid: "x".repeat(128) }))).toMatchObject({ correlationId: "x".repeat(128) });
  });

  it("marks another event type as such, cut short for the log", () => {
    expect(readMarketNotice(eventOf("si.chance.markets.ShareLinkCreated.v1"))).toEqual({
      kind: "ignored",
      eventId: EVENT_1,
      reason: "another event type: si.chance.markets.ShareLinkCreated.v1",
      otherType: true,
    });
    for (const type of ["si.chance.markets.MarketOpened.v2", "toString", "__proto__", "x".repeat(10_000)]) {
      const read = readMarketNotice(eventOf(type));
      expect(read, type.slice(0, 40)).toMatchObject({ kind: "ignored", otherType: true });
      expect(JSON.stringify(read).length).toBeLessThan(250);
    }
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["a string", "MarketOpened"],
    ["another specversion", eventOf(OPENED, { specversion: "0.3" })],
    // Turning this object into a string throws.
    ["a type that is an object", eventOf(OPENED, { type: { toString: 1 } })],
    ["no id", eventOf(OPENED, { id: undefined })],
    ["a tenant that is no UUID", eventOf(OPENED, { tenantid: "acme" })],
    ["a subject of something else", eventOf(OPENED, { subject: `withdrawal/${MARKET_1}` })],
    ["a market id that is no UUID", eventOf(OPENED, { subject: "market/1" })],
  ])("skips %s", (_what, body) => {
    expect(readMarketNotice(body)).toMatchObject({ kind: "ignored", otherType: false });
  });
});
