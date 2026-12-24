import { describe, expect, it } from "vitest";
import { FakeTradingClient } from "../../src/adapters/fake/fake-trading-client.js";
import type { MarketNotice, NoticeKind } from "../../src/domain/consumed.js";
import { TradingUnavailable } from "../../src/usecases/errors.js";
import { QuoteMarket } from "../../src/usecases/quote-market.js";
import { ReactToMarketEvent } from "../../src/usecases/react-to-market-event.js";
import { EVENT_BEFORE_START_MARGIN_MS } from "../../src/usecases/support.js";
import { EVENT_1, FixedRandom, InstantDelay, MARKET_1, RecordingLogger, TENANT_A, TestClock, TestSettings, bookOf } from "../support/fakes.js";

const STARTED_AT = new Date("2026-12-01T09:00:00.000Z");

/** The reaction over the real quote run, with one open market at trading. */
function arrange() {
  const clock = new TestClock(STARTED_AT);
  const trading = new FakeTradingClient({ clock });
  trading.addMarket(bookOf().market);
  const quote = new QuoteMarket({ trading, settings: new TestSettings(), clock, delay: new InstantDelay(), random: new FixedRandom(), logger: new RecordingLogger() });
  return { trading, react: new ReactToMarketEvent(quote, STARTED_AT) };
}

function noticeOf(kind: NoticeKind, changes: Partial<MarketNotice> = {}): MarketNotice {
  return {
    kind,
    eventType: "si.chance.markets.MarketOpened.v1",
    eventId: EVENT_1,
    tenantId: TENANT_A,
    marketId: MARKET_1,
    correlationId: "req-1",
    time: STARTED_AT,
    tradeSequence: null,
    ...changes,
  };
}

const beforeStart = (ms: number): Date => new Date(STARTED_AT.getTime() - ms);

describe("ReactToMarketEvent", () => {
  it.each(["market_opened", "trade_executed"] as const)("quotes the market on %s, under the event's correlation id", async (kind) => {
    const { trading, react } = arrange();

    await expect(react.execute(noticeOf(kind))).resolves.toMatchObject({ kind: "quoted" });

    expect(trading.book(MARKET_1)?.offers.length).toBeGreaterThan(0);
    expect(trading.calls.map((call) => call.correlationId)).toEqual(["req-1", "req-1"]);
  });

  it("uses the event id where the event has no correlation id", async () => {
    const { trading, react } = arrange();

    await react.execute(noticeOf("market_opened", { correlationId: null }));

    expect(trading.calls[0]?.correlationId).toBe(EVENT_1);
  });

  it("changes nothing when the same event comes again", async () => {
    const { react } = arrange();
    await react.execute(noticeOf("market_opened"));

    await expect(react.execute(noticeOf("market_opened"))).resolves.toMatchObject({ kind: "unchanged" });
  });

  it.each(["market_closed", "market_resolved"] as const)("makes no call on %s", async (kind) => {
    const { trading, react } = arrange();

    await expect(react.execute(noticeOf(kind))).resolves.toEqual({ kind: "market_ended" });

    expect(trading.calls).toEqual([]);
  });

  it("passes over an event written before the process started", async () => {
    const { trading, react } = arrange();

    await expect(react.execute(noticeOf("trade_executed", { time: beforeStart(EVENT_BEFORE_START_MARGIN_MS + 1) }))).resolves.toEqual({ kind: "before_start" });

    expect(trading.calls).toEqual([]);
  });

  it.each([
    ["written within the margin before the start", beforeStart(EVENT_BEFORE_START_MARGIN_MS)],
    ["without a time", null],
  ])("quotes for an event %s", async (_what, time) => {
    const { react } = arrange();

    await expect(react.execute(noticeOf("market_opened", { time }))).resolves.toMatchObject({ kind: "quoted" });
  });

  it("lets a failure of trading through", async () => {
    const { trading, react } = arrange();
    trading.failNext("unavailable");

    await expect(react.execute(noticeOf("market_opened"))).rejects.toBeInstanceOf(TradingUnavailable);
  });
});
