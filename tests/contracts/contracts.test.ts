import { describe, expect, it } from "vitest";
import { MARKET_1, RecordingLogger, SeededRandom, credits } from "../support/fakes.js";
import { TradingContractViolation } from "../../src/usecases/errors.js";
import type { OpenMarketsPage } from "../../src/usecases/ports.js";
import { computeOffers } from "../../src/domain/pricing.js";
import type { BotBook, BotMarket } from "../../src/domain/book.js";
import { TradingHttpClient } from "../../src/adapters/trading/trading-http-client.js";
import { parseBotBook, parseOpenMarketsPage, problemOf } from "../../src/adapters/trading/trading-bodies.js";
import { COPY_SOURCES, EXTERNAL_COPIES, copyBytes, copyHash, deref, operationDiffs, operationsOf, outgoing, readmeHashes, readmeText, samplesOfSchema, schemaDiffs, schemaErrorsIn, sha256, sourceOfCopy, tradingInternal } from "../support/contracts.js";
import { botBookErrors, botMarketPageErrors, offerErrors, replaceRequestErrors } from "../support/contracts.js";
import { consumedEvents, marketsEvents, tradingEvents } from "../support/contracts.js";
import { CONSUMED_TYPES, readMarketNotice } from "../../src/domain/consumed.js";
import type { Doc } from "../support/contracts.js";

// The bot's contract against the copy of trading's file, and the client's code against both. The copies come from
// contracts/external, so nothing here needs a sibling repository; only the drift check does, and it is skipped without one.

const BOT_OPERATIONS = [
  { path: "/v1/internal/markets", method: "get", operationId: "listOpenMarkets" },
  { path: "/v1/internal/markets/{marketId}/bot-book", method: "get", operationId: "getBotBook" },
  { path: "/v1/internal/markets/{marketId}/bot-orders", method: "put", operationId: "replaceBotOrders" },
];
const SERVICE_UNAVAILABLE = "ServiceUnavailable";
const SCHEMAS_IN_USE = ["Side", "BotMarket", "BotMarketPage", "Offer", "BotBook", "ReplaceBotOrdersRequest", "Problem"];

describe("the copies of other services' contracts", () => {
  it("match the hashes in the README, one row for each copy", () => {
    const recorded = readmeHashes();
    expect(Object.keys(recorded).sort()).toEqual([...EXTERNAL_COPIES].sort());
    for (const name of EXTERNAL_COPIES) expect(copyHash(name), `external/${name}`).toBe(recorded[name]);
  });

  it("would notice a changed copy or a changed hash", () => {
    const recorded = readmeHashes();
    for (const name of EXTERNAL_COPIES) {
      expect(sha256(Buffer.concat([copyBytes(name), Buffer.from("\n")])), `${name} plus a byte`).not.toBe(recorded[name]);

      const wrong = (recorded[name] ?? "").replace(/^./, (digit) => (digit === "0" ? "1" : "0"));
      const edited = readmeHashes(readmeText().replace(recorded[name] ?? "", wrong));
      expect(edited[name], `${name}: the README row is found`).toBe(wrong);
      expect(copyHash(name), `${name} against an edited hash`).not.toBe(edited[name]);
    }
  });

  // Needs the sibling repository next to this one, so it shows as skipped where this repository is built alone.
  for (const name of EXTERNAL_COPIES) {
    const source = sourceOfCopy(name);
    it.skipIf(source === null)(`${name} is the file in the sibling repository`, () => {
      expect(sha256(source as Buffer), `${name} differs from ${COPY_SOURCES[name]}: copy it again and update the hash`).toBe(copyHash(name));
    });
  }

  it("trading's internal file is OpenAPI 3.1", () => {
    expect(tradingInternal["openapi"]).toMatch(/^3\.1\./);
  });
});

describe("contracts/outgoing/trading-bot.openapi.yaml", () => {
  it("is OpenAPI 3.1 with a bearer scheme and the three operations, and every reference resolves", () => {
    expect(outgoing["openapi"]).toMatch(/^3\.1\./);
    expect(outgoing["components"].securitySchemes.serviceToken).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
    expect(outgoing["security"]).toEqual([{ serviceToken: [] }]);

    const byId = (list: Array<{ operationId: string }>) => [...list].sort((a, b) => a.operationId.localeCompare(b.operationId));
    const found = operationsOf(outgoing).map(({ method, path, operation }) => ({ path, method, operationId: operation["operationId"] as string }));
    expect(byId(found)).toEqual(byId(BOT_OPERATIONS));

    const refs = [...JSON.stringify(outgoing).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(refs.length).toBeGreaterThan(10);
    for (const ref of refs) expect(deref(outgoing, { $ref: `#/${ref}` }), ref).toBeDefined();
  });

  it("answers every error status with problem+json, and 503 with a Retry-After header, on every operation", () => {
    const unavailableResponse = outgoing["components"].responses[SERVICE_UNAVAILABLE];
    expect(unavailableResponse.headers["Retry-After"].schema.type).toBe("integer");
    for (const { method, path, operation } of operationsOf(outgoing)) {
      const where = `${method} ${path}`;
      expect(operation["responses"]["503"], where).toEqual({ $ref: `#/components/responses/${SERVICE_UNAVAILABLE}` });
      const errors = Object.entries(operation["responses"] as Record<string, Doc>).filter(([status]) => Number(status) >= 400);
      expect(errors.length, where).toBeGreaterThanOrEqual(4);
      for (const [status, response] of errors) {
        expect(Object.keys(deref(outgoing, response)["content"]), `${where} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });

  it("names trading's internal port as its server", () => {
    expect(outgoing["servers"].map((server: Doc) => server["url"])).toEqual(["http://trading:8081"]);
  });

  it.each(BOT_OPERATIONS)("has $operationId as trading's file has it: parameters, request body, statuses and schemas", ({ path, method }) => {
    expect(operationDiffs(outgoing, tradingInternal, path, method)).toEqual([]);
  });

  it.each(SCHEMAS_IN_USE)("has the schema %s as trading's file has it, as far as the bot names fields", (name) => {
    const ref = { $ref: `#/components/schemas/${name}` };
    expect(outgoing["components"].schemas[name], `${name} in the bot's file`).toBeDefined();
    expect(tradingInternal["components"].schemas[name], `${name} in trading's file`).toBeDefined();
    expect(schemaDiffs(outgoing, ref, tradingInternal, ref, name)).toEqual([]);
  });

  it("finds a difference where trading's file differs", () => {
    const edited = (change: (copy: Doc) => void): Doc => {
      const copy = structuredClone(tradingInternal);
      change(copy);
      return copy;
    };
    const book = { $ref: "#/components/schemas/BotBook" };
    const bookAgainst = (other: Doc) => schemaDiffs(outgoing, book, other, book, "BotBook");
    const schemas = (copy: Doc) => copy["components"].schemas as Doc;

    expect(bookAgainst(edited((copy) => (schemas(copy)["BotBook"].properties.maxOffersPerSide.maximum = 100)))).toEqual([
      "BotBook.maxOffersPerSide: maximum is 50 for the bot and 100 at trading",
    ]);
    expect(bookAgainst(edited((copy) => delete schemas(copy)["BotBook"].properties.maxOffersPerSide))).toEqual(["BotBook.maxOffersPerSide: not in trading's schema"]);
    expect(bookAgainst(edited((copy) => (schemas(copy)["BotBook"].required = ["market"])))).toContain("BotBook.maxOffersPerSide: required by the bot, not required at trading");
    expect(bookAgainst(edited((copy) => (schemas(copy)["MarketStatus"].enum = ["open"])))).toEqual([expect.stringContaining("BotBook.market.status: enum")]);

    const putPath = "/v1/internal/markets/{marketId}/bot-orders";
    const put = (copy: Doc) => copy["paths"][putPath].put as Doc;
    const putAgainst = (change: (copy: Doc) => void) => operationDiffs(outgoing, edited(change), putPath, "put");
    expect(putAgainst((copy) => delete put(copy)["responses"]["409"])).toEqual([expect.stringContaining("statuses")]);
    expect(putAgainst((copy) => (put(copy)["operationId"] = "other"))).toEqual([expect.stringContaining("operationId")]);
    expect(putAgainst((copy) => delete put(copy)["requestBody"])).toEqual([expect.stringContaining("no request body")]);
    expect(operationDiffs(outgoing, edited((copy) => delete copy["paths"]["/v1/internal/markets"]), "/v1/internal/markets", "get")).toEqual(["GET /v1/internal/markets: not in trading's file"]);
  });
});

// ---- What the client reads ----

const asJson = (market: BotMarket) => ({ ...market, closeTime: market.closeTime === null ? null : market.closeTime.toISOString() });
const bookAsJson = (book: BotBook) => ({ ...book, market: asJson(book.market) });
const pageAsJson = (page: OpenMarketsPage) => ({ ...page, items: page.items.map(asJson) });

describe.each([
  { file: "trading's internal file", doc: tradingInternal },
  { file: "the bot's file", doc: outgoing },
])("the answers in $file", ({ doc }) => {
  const books = samplesOfSchema(doc, "BotBook");
  const pages = samplesOfSchema(doc, "BotMarketPage");

  it("have samples from the schemas, and each one is valid", () => {
    expect(books.length).toBeGreaterThan(15);
    expect(pages.length).toBeGreaterThan(8);
    for (const sample of books) expect(schemaErrorsIn(doc, "BotBook", sample)).toEqual([]);
    for (const sample of pages) expect(schemaErrorsIn(doc, "BotMarketPage", sample)).toEqual([]);
  });

  it("are read by the parsers without losing a field", () => {
    for (const sample of books) expect(bookAsJson(parseBotBook(sample))).toEqual(sample);
    for (const sample of pages) expect(pageAsJson(parseOpenMarketsPage(sample))).toEqual(sample);
  });

  it("are refused when a required field is missing, at the top and in the market", () => {
    const requiredOf = (name: string): string[] => deref(doc, doc["components"].schemas[name])["required"];
    const [book, page] = [books[0] as Record<string, any>, pages[0] as Record<string, unknown>];
    const without = (object: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

    for (const key of requiredOf("BotBook")) expect(() => parseBotBook(without(book, key)), `BotBook without ${key}`).toThrow(TradingContractViolation);
    for (const key of requiredOf("BotMarket")) {
      expect(() => parseBotBook({ ...book, market: without(book["market"], key) }), `BotMarket without ${key}`).toThrow(TradingContractViolation);
    }
    for (const key of requiredOf("BotMarketPage")) expect(() => parseOpenMarketsPage(without(page, key)), `BotMarketPage without ${key}`).toThrow(TradingContractViolation);
  });

  it("have problem bodies that problemOf reads: code, detail or title, and the trade sequence", () => {
    const problems = samplesOfSchema(doc, "Problem") as Array<Record<string, unknown>>;
    expect(problems.length).toBeGreaterThan(3);
    for (const sample of problems) {
      expect(schemaErrorsIn(doc, "Problem", sample)).toEqual([]);
      expect(problemOf(JSON.stringify(sample))).toEqual({
        code: sample["code"] ?? null,
        detail: sample["detail"] ?? sample["title"] ?? null,
        tradeSequence: sample["tradeSequence"] ?? null,
      });
    }
  });
});

// ---- What the client sends ----

/** Offer lists from the pricing for random books over the whole range of fundings, prices, holdings, spreads and limits. */
function randomLists(count: number) {
  const random = new SeededRandom(20_261_211);
  return Array.from({ length: count }, () => {
    const fundingMicro = credits(random.int(1, 100_000));
    const holdings = { balanceMicro: random.int(0, fundingMicro), yesMicro: random.int(0, 2 * fundingMicro), noMicro: random.int(0, 2 * fundingMicro) };
    const book = { holdings, fundingMicro, startingPriceMicro: random.int(1, 99) * 10_000, maxOffersPerSide: random.int(1, 50) };
    return computeOffers(book, { spreadMicro: random.int(2, 20) * 10_000, levels: random.int(1, 10) });
  });
}

describe("what the bot sends", () => {
  const lists = randomLists(250);

  it("is made of offers of the contract, in both files", () => {
    expect(lists.some((offers) => offers.length > 0)).toBe(true);
    for (const offer of lists.flat()) {
      expect(offerErrors(offer), JSON.stringify(offer)).toEqual([]);
      expect(schemaErrorsIn(outgoing, "Offer", offer), JSON.stringify(offer)).toEqual([]);
    }
  });

  it("is a request body of the contract: every PUT the client makes validates against ReplaceBotOrdersRequest", async () => {
    const bodies: unknown[] = [];
    const reply = JSON.stringify(samplesOfSchema(tradingInternal, "BotBook")[0]);
    const fetchStub = ((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return Promise.resolve(new Response(reply, { status: 200, headers: { "content-type": "application/json" } }));
    }) as unknown as typeof fetch;
    const client = new TradingHttpClient({
      baseUrl: "http://trading.test:8081",
      tokens: { token: () => Promise.resolve("service-token") },
      policy: { timeoutMs: 1000, retries: 0, circuitFailures: 5, circuitHalfOpenMs: 10_000 },
      logger: new RecordingLogger(),
      fetch: fetchStub,
    });

    for (const [index, offers] of [[], ...lists].entries()) {
      await client.replaceBotOrders(MARKET_1, { basedOnSequence: index * 7, offers }, { correlationId: "corr" });
    }
    expect(bodies).toHaveLength(lists.length + 1);
    for (const body of bodies) {
      expect(replaceRequestErrors(body), JSON.stringify(body)).toEqual([]);
      expect(schemaErrorsIn(outgoing, "ReplaceBotOrdersRequest", body)).toEqual([]);
    }
  });

  it("is judged by validators that refuse what breaks the contract", () => {
    const good = { side: "YES", priceMicro: 520_000, sharesMicro: 1 };
    expect(offerErrors(good)).toEqual([]);
    for (const bad of [{ priceMicro: 525_000 }, { side: "MAYBE" }, { sharesMicro: 0 }, { note: "extra field" }]) {
      expect(offerErrors({ ...good, ...bad }), JSON.stringify(bad)).not.toEqual([]);
    }
    expect(replaceRequestErrors({ basedOnSequence: 1, offers: [] })).toEqual([]);
    for (const bad of [{ basedOnSequence: 1, offers: [], extra: true }, { basedOnSequence: -1, offers: [] }, { offers: [] }]) {
      expect(replaceRequestErrors(bad), JSON.stringify(bad)).not.toEqual([]);
    }
    expect(botBookErrors({})).not.toEqual([]);
    expect(botMarketPageErrors({ items: [] })).not.toEqual([]);
  });
});

// ---- What the bot consumes ----

const CONSUMED_MESSAGES = [
  { name: "MarketOpened", channel: "marketOpened", publisher: marketsEvents, publisherChannel: "marketOpened" },
  { name: "MarketClosed", channel: "marketClosed", publisher: marketsEvents, publisherChannel: "marketClosed" },
  { name: "MarketResolved", channel: "marketResolved", publisher: marketsEvents, publisherChannel: "marketResolved" },
  { name: "TradeExecuted", channel: "tradeExecuted", publisher: tradingEvents, publisherChannel: "tradeExecuted" },
];

describe("contracts/asyncapi.yaml", () => {
  const examplesOf = (name: string) => (consumedEvents["components"].messages[name].examples as Array<{ payload: Record<string, any> }>).map((example) => example.payload);
  const exampleOf = (name: string) => examplesOf(name)[0] as Record<string, any>;

  it("lists the types the code reads, one message each", () => {
    expect(Object.keys(consumedEvents["channels"]).sort()).toEqual(CONSUMED_MESSAGES.map((message) => message.channel).sort());
    expect([...consumedEvents["components"].schemas.ConsumedEvent.properties.type.enum].sort()).toEqual([...CONSUMED_TYPES].sort());
    expect(CONSUMED_MESSAGES.map(({ name }) => exampleOf(name)["type"]).sort()).toEqual([...CONSUMED_TYPES].sort());
  });

  describe.each(CONSUMED_MESSAGES)("$name", ({ name, channel, publisher, publisherChannel }) => {
    it("is read on the subject the publisher writes to", () => {
      expect(consumedEvents["channels"][channel].address).toBe(publisher["channels"][publisherChannel].address.replace("{event}", name));
    });

    it("has examples the publisher's schema and the bot's accept, and the code reads", () => {
      for (const example of examplesOf(name)) {
        expect(schemaErrorsIn(publisher, `${name}Event`, example)).toEqual([]);
        expect(schemaErrorsIn(consumedEvents, "ConsumedEvent", example)).toEqual([]);
        expect(readMarketNotice(example)).toMatchObject({
          eventType: example["type"],
          eventId: example["id"],
          tenantId: example["tenantid"],
          marketId: example["data"].marketId,
          correlationId: example["correlationid"],
          time: new Date(example["time"] as string),
          tradeSequence: example["data"].tradeSequence ?? null,
        });
      }
    });

    it("is skipped without any attribute the bot requires, and the publisher sends each of them", () => {
      const required = consumedEvents["components"].schemas.ConsumedEvent.required as string[];
      const sent = publisher["components"].schemas.CloudEventEnvelope.required as string[];

      expect(sent).toEqual(expect.arrayContaining(required));
      for (const attribute of required) {
        const { [attribute]: _left, ...rest } = exampleOf(name);
        expect(readMarketNotice(rest), attribute).toMatchObject({ kind: "ignored" });
      }
    });
  });
});
