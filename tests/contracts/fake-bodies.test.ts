import { describe, expect, it } from "vitest";
import { DEMO_MARKET_ID, FakeTradingClient } from "../../src/adapters/fake/fake-trading-client.js";
import { parseBotBook, parseOpenMarketsPage } from "../../src/adapters/trading/trading-bodies.js";
import type { BotBook, BotMarket } from "../../src/domain/book.js";
import type { Offer } from "../../src/domain/offers.js";
import { computeOffers } from "../../src/domain/pricing.js";
import type { OpenMarketsPage } from "../../src/usecases/ports.js";
import { botBookErrors, botMarketPageErrors, replaceRequestErrors } from "../support/contracts.js";
import { MARKET_1, MARKET_2, TENANT_A, TENANT_B, TestClock, credits } from "../support/fakes.js";

// What the fake trading client hands out has to be something the real client would take from trading: the strict
// parsers accept it and it validates against trading's own contract. Dates go through ISO strings first, as on the wire.

const context = { correlationId: "bodies" };
const clock = new TestClock();

const onTheWire = (market: BotMarket) => ({ ...market, closeTime: market.closeTime?.toISOString() ?? null });
const bookBody = (book: BotBook) => ({ ...book, market: onTheWire(book.market) });
const pageBody = (page: OpenMarketsPage) => ({ ...page, items: page.items.map(onTheWire) });

function checkedBook(book: BotBook | null): BotBook {
  if (!book) throw new Error("expected a book");
  const body = bookBody(book);
  expect(botBookErrors(body)).toEqual([]);
  expect(bookBody(parseBotBook(body))).toEqual(body);
  return book;
}

function checkedPage(page: OpenMarketsPage): OpenMarketsPage {
  const body = pageBody(page);
  expect(botMarketPageErrors(body)).toEqual([]);
  expect(pageBody(parseOpenMarketsPage(body))).toEqual(body);
  return page;
}

/** What the bot would send for this book, and proof that trading's contract accepts the body. */
function quoteOf(book: BotBook): { basedOnSequence: number; offers: Offer[] } {
  const { fundingMicro, startingPriceMicro } = book.market;
  if (fundingMicro === null || startingPriceMicro === null) throw new Error("expected a priced market");
  const offers = computeOffers({ holdings: book.holdings, fundingMicro, startingPriceMicro, maxOffersPerSide: book.maxOffersPerSide }, { spreadMicro: 20_000, levels: 3 });
  const request = { basedOnSequence: book.tradeSequence, offers };
  expect(replaceRequestErrors(request)).toEqual([]);
  return request;
}

describe("the bodies of the fake trading client", () => {
  it("are valid for the demo market: the list page, and the book before any offer", async () => {
    const fake = FakeTradingClient.withDemoMarket(clock);

    const page = checkedPage(await fake.listOpenMarkets({ cursor: null, limit: 100 }, context));
    const book = checkedBook(await fake.getBotBook(DEMO_MARKET_ID, context));

    expect(page.items.map((item) => item.marketId)).toEqual([DEMO_MARKET_ID]);
    expect(book).toMatchObject({ offers: [], offersPricedOnSequence: null });
  });

  it("stay valid through a replacement, a trade and a requote", async () => {
    const fake = FakeTradingClient.withDemoMarket(clock);
    const first = checkedBook(fake.book(DEMO_MARKET_ID));

    const request = quoteOf(first);
    expect(request.offers.length).toBeGreaterThan(0);
    const replaced = await fake.replaceBotOrders(DEMO_MARKET_ID, request, context);
    const resting = checkedBook(fake.book(DEMO_MARKET_ID));
    expect(resting.offersPricedOnSequence).toBe(first.tradeSequence);
    if (replaced.kind !== "replaced") throw new Error(`expected replaced, got ${replaced.kind}`);
    expect(bookBody(replaced.book)).toEqual(bookBody(resting));

    fake.trade(DEMO_MARKET_ID, "YES", credits(1));
    const traded = checkedBook(fake.book(DEMO_MARKET_ID));
    expect(traded).toMatchObject({ tradeSequence: first.tradeSequence + 1, offersPricedOnSequence: first.tradeSequence });

    const again = await fake.replaceBotOrders(DEMO_MARKET_ID, quoteOf(traded), context);
    expect(again.kind).toBe("replaced");
    expect(checkedBook(fake.book(DEMO_MARKET_ID)).offersPricedOnSequence).toBe(traded.tradeSequence);
  });

  it("are valid for markets of two tenants in every status, and for pages cut short", async () => {
    const fake = new FakeTradingClient({ clock });
    const ids = [MARKET_1, MARKET_2, "018f3c1e-7a00-7000-8000-000000000103", "018f3c1e-7a00-7000-8000-000000000104"];
    const market = (marketId: string, tenantId: string, status: BotMarket["status"], startingPriceMicro: number | null): BotMarket => ({
      marketId,
      tenantId,
      status,
      version: 3,
      tradeSequence: 0,
      fundingMicro: credits(2000),
      startingPriceMicro,
      closeTime: status === "open" ? new Date(clock.now().getTime() + 86_400_000) : null,
    });
    fake.addMarket(market(ids[0] ?? "", TENANT_A, "open", 500_000));
    fake.addMarket(market(ids[1] ?? "", TENANT_B, "open", 990_000));
    fake.addMarket(market(ids[2] ?? "", TENANT_A, "funded", null));
    fake.addMarket(market(ids[3] ?? "", TENANT_B, "closed", 400_000));

    const listed: string[] = [];
    for (let cursor: string | null = null; ; ) {
      const page: OpenMarketsPage = checkedPage(await fake.listOpenMarkets({ cursor, limit: 1 }, context));
      listed.push(...page.items.map((item) => item.marketId));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    expect(listed).toEqual([MARKET_1, MARKET_2]);
    for (const id of ids) checkedBook(await fake.getBotBook(id, context));
  });
});
