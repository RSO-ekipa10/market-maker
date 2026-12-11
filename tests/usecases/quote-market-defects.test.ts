import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeTradingClient } from "../../src/adapters/fake/fake-trading-client.js";
import type { Offer } from "../../src/domain/offers.js";
import * as pricing from "../../src/domain/pricing.js";
import { QuoteMarket } from "../../src/usecases/quote-market.js";
import { FixedRandom, InstantDelay, MARKET_1, RecordingLogger, TestClock, TestSettings, bookOf, credits } from "../support/fakes.js";

// The real pricing never produces such a list (its own tests show that), so the pre-send check is reached only with a
// stand-in for computeOffers.
vi.mock("../../src/domain/pricing.js", async (importOriginal) => {
  const real = await importOriginal<typeof pricing>();
  return { ...real, computeOffers: vi.fn(real.computeOffers) };
});

const yes = (priceMicro: number, shares: number): Offer => ({ side: "YES", priceMicro, sharesMicro: credits(shares) });
const no = (priceMicro: number, shares: number): Offer => ({ side: "NO", priceMicro, sharesMicro: credits(shares) });

let trading: FakeTradingClient;
let logger: RecordingLogger;

function setUp(maxOffersPerSide = 10): QuoteMarket {
  const clock = new TestClock();
  trading = new FakeTradingClient({ clock, maxOffersPerSide });
  trading.addMarket(bookOf().market);
  logger = new RecordingLogger();
  return new QuoteMarket({ trading, logger, clock, settings: new TestSettings(), delay: new InstantDelay(), random: new FixedRandom() });
}

const quoteOnce = (quote: QuoteMarket) =>
  quote.execute({ correlationId: "c-defect", marketId: MARKET_1, tenantId: null, trigger: "recheck", knownSequence: null });

beforeEach(() => {
  vi.mocked(pricing.computeOffers).mockClear();
});

describe("the check of a computed list before it is sent", () => {
  const cases: { name: string; offers: Offer[]; limit: number; mentions: string }[] = [
    { name: "a YES offer below a NO offer it crosses", offers: [no(500_000, 1), yes(400_000, 1)], limit: 10, mentions: "crossed" },
    { name: "more shares than the account can deliver", offers: [yes(510_000, 6000)], limit: 10, mentions: "can deliver" },
    { name: "two offers on a side limited to one", offers: [yes(520_000, 1), yes(510_000, 1)], limit: 1, mentions: "more than 1" },
    { name: "a price between two cents", offers: [yes(515_000, 1)], limit: 10, mentions: "off the grid" },
  ];

  for (const { name, offers, limit, mentions } of cases) {
    it(`keeps ${name} in the bot and logs it as an error`, async () => {
      const quote = setUp(limit);
      vi.mocked(pricing.computeOffers).mockReturnValueOnce(offers);

      const outcome = await quoteOnce(quote);

      expect(outcome).toEqual({ kind: "refused", status: 0, code: "invariant_violated", detail: expect.stringContaining(mentions) as string });
      expect(trading.calls.map((call) => call.method)).toEqual(["book"]);
      expect(trading.book(MARKET_1)?.offers).toEqual([]);
      const last = logger.lines.at(-1);
      expect(last?.level).toBe("error");
      expect(last?.fields).toMatchObject({ marketId: MARKET_1, offers: offers.length });
    });
  }

  it("lets an error that is not a DomainError out of the run", async () => {
    const quote = setUp();
    vi.mocked(pricing.computeOffers).mockImplementationOnce(() => {
      throw new RangeError("a bug in the pricing");
    });

    await expect(quoteOnce(quote)).rejects.toBeInstanceOf(RangeError);
    expect(trading.calls.map((call) => call.method)).toEqual(["book"]);
  });

  it("sends the list once the real pricing is back", async () => {
    const quote = setUp();

    const outcome = await quoteOnce(quote);

    expect(outcome).toMatchObject({ kind: "quoted", attempts: 1 });
    expect(trading.book(MARKET_1)?.offers.length).toBeGreaterThan(0);
  });
});
