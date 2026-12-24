import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { FakeTradingClient } from "../../src/adapters/fake/fake-trading-client.js";
import { createQuoteMetrics } from "../../src/adapters/metrics/quote-metrics.js";
import { TradingUnavailable } from "../../src/usecases/errors.js";
import type { ReplaceResult } from "../../src/usecases/ports.js";
import { QuoteMarket } from "../../src/usecases/quote-market.js";
import { FixedRandom, InstantDelay, MARKET_1, MARKET_2, RecordingLogger, TENANT_A, TestClock, TestSettings, bookOf } from "../support/fakes.js";
import { samplesOf } from "../support/metrics.js";

const input = (marketId: string) => ({ marketId, tenantId: TENANT_A, trigger: "market_opened" as const, knownSequence: null, correlationId: "req-1" });

/** The real quote run over an in-memory trading with one open market, counted on a registry of its own. */
function arrange() {
  const clock = new TestClock(new Date("2026-12-01T09:00:00.000Z"));
  const trading = new FakeTradingClient({ clock });
  trading.addMarket(bookOf().market);
  const registry = new Registry();
  const settings = new TestSettings();
  const quote = new QuoteMarket({ trading, settings, clock, delay: new InstantDelay(), random: new FixedRandom(), logger: new RecordingLogger(), observer: createQuoteMetrics(registry) });
  const run = (marketId = MARKET_1) => quote.execute(input(marketId));
  /** The outcomes above 0. */
  const runs = async () => {
    const samples = await samplesOf(registry, "market_maker_quote_runs_total");
    return Object.fromEntries(samples.filter(({ value }) => value > 0).map(({ labels, value }) => [String(labels["outcome"]), value]));
  };
  const refusedPuts = async () => (await samplesOf(registry, "market_maker_refused_puts_total"))[0]?.value;
  return { trading, registry, settings, run, runs, refusedPuts };
}

describe("the quote-run counters", () => {
  it("start with every outcome at 0", async () => {
    const { registry, refusedPuts } = arrange();

    const samples = await samplesOf(registry, "market_maker_quote_runs_total");

    expect(samples.map(({ labels }) => labels["outcome"]).sort()).toEqual(
      ["contended", "disabled", "error", "not_found", "not_ready", "quoted", "refused", "stopped", "unchanged"],
    );
    expect(samples.every(({ value }) => value === 0)).toBe(true);
    expect(await refusedPuts()).toBe(0);
  });

  it("count each run under how it ended", async () => {
    const { settings, run, runs } = arrange();

    await run();
    await run();
    await run(MARKET_2);
    settings.settings = { ...settings.settings, enabled: false };
    await run();

    expect(await runs()).toEqual({ quoted: 1, unchanged: 1, not_found: 1, disabled: 1 });
  });

  it("count a run that gave up on stale sequences once, not once per attempt", async () => {
    const { trading, run, runs } = arrange();
    for (let i = 0; i < 10; i += 1) trading.failNext("stale");

    await run();

    expect(await runs()).toEqual({ contended: 1 });
  });

  it("count a run that threw as error, and pass the error on", async () => {
    const { trading, run, runs } = arrange();
    trading.failNext("unavailable", { method: "book" });

    await expect(run()).rejects.toThrow(TradingUnavailable);

    expect(await runs()).toEqual({ error: 1 });
  });

  it("count the callers who share one waiting run as one run", async () => {
    const { run, runs } = arrange();

    // The first is in progress, the other two share the run that waits for it.
    await Promise.all([run(), run(), run()]);

    expect(await runs()).toEqual({ quoted: 1, unchanged: 1 });
  });

  it("count a refusal by trading as a refused PUT, but not a list the bot held back", async () => {
    const { trading, settings, run, runs, refusedPuts } = arrange();
    const refusal: ReplaceResult = { kind: "refused", status: 409, code: "insufficient_holdings", detail: "no" };
    trading.replaceBotOrders = () => Promise.resolve(refusal);

    await run();
    // A spread below the floor is refused by the pricing, before anything is sent.
    settings.settings = { ...settings.settings, spreadMicro: 1 };
    await run();

    expect(await runs()).toEqual({ refused: 2 });
    expect(await refusedPuts()).toBe(1);
  });
});
