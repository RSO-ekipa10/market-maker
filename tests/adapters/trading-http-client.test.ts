import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TokenUnavailable } from "../../src/adapters/trading/token-provider.js";
import type { AccessTokenSource } from "../../src/adapters/trading/token-provider.js";
import { parseBotBook, parseOpenMarketsPage } from "../../src/adapters/trading/trading-bodies.js";
import { TradingHttpClient } from "../../src/adapters/trading/trading-http-client.js";
import type { TradingPolicyConfig } from "../../src/config.js";
import type { Offer } from "../../src/domain/offers.js";
import { TradingContractViolation, TradingUnavailable } from "../../src/usecases/errors.js";
import type { CallContext } from "../../src/usecases/ports.js";
import { documentedStatuses, outgoing } from "../support/contracts.js";
import { MARKET_1, MARKET_2, RecordingLogger, TENANT_A } from "../support/fakes.js";

// The client against a scripted fetch (every status of the three endpoints, retries, the circuit, the token) and, at
// the end, against a real HTTP server (the wire format, redirects, timeouts, a refused connection).

const TOKEN = "service-token-abc";
const SENTINEL = "BODY-SENTINEL-must-not-appear";
const CONTEXT: CallContext = { correlationId: "corr-1" };
const POLICY: TradingPolicyConfig = { timeoutMs: 500, retries: 2, circuitFailures: 50, circuitHalfOpenMs: 10_000 };

const marketJson = (marketId = MARKET_1) => ({
  marketId,
  tenantId: TENANT_A,
  status: "open",
  version: 6,
  closeTime: "2026-12-20T18:30:00.000Z",
  startingPriceMicro: 400_000,
  fundingMicro: 2_500_000_000,
  tradeSequence: 11,
});
const BOOK_JSON = {
  market: marketJson(),
  holdings: { balanceMicro: 40, yesMicro: 2_500_000_000, noMicro: 1_900_000_000 },
  offers: [{ side: "YES", priceMicro: 420_000, sharesMicro: 60_000_000 }],
  tradeSequence: 11,
  offersPricedOnSequence: 9,
  maxOffersPerSide: 8,
};
const PAGE_JSON = { items: [marketJson(MARKET_1), marketJson(MARKET_2)], nextCursor: "after-market-2" };
const OFFERS: Offer[] = [
  { side: "YES", priceMicro: 420_000, sharesMicro: 60_000_000 },
  { side: "NO", priceMicro: 600_000, sharesMicro: 75_000_000 },
];
const REQUEST = { basedOnSequence: 11, offers: OFFERS };

// ---- A scripted fetch ----

/** What fetch was called with. */
interface Sent {
  method: string | undefined;
  url: string;
  redirect: RequestInit["redirect"];
  headers: Record<string, string>;
  body: string | undefined;
}

/** One scripted reply: a response, an Error that fetch rejects with, or a promise of a response. */
type Reply = (init: RequestInit) => Response | Error | Promise<Response>;

const jsonReply =
  (status: number, body: unknown, type = "application/json"): Reply =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": type } });
const problem = (status: number, code: string, extra: Record<string, unknown> = {}): Reply =>
  jsonReply(status, { type: `urn:chance:problem:${code.replaceAll("_", "-")}`, title: "Problem", status, detail: `detail of ${code}`, code, ...extra }, "application/problem+json");
const textReply =
  (status: number, body: string): Reply =>
  () =>
    new Response(body, { status });
const bareReply =
  (status: number, headers: Record<string, string> = {}): Reply =>
  () =>
    new Response(null, { status, headers });
const rejects =
  (error: Error = new TypeError("fetch failed")): Reply =>
  () =>
    error;
/** Never answers until the request is aborted, which is how a timeout looks. */
const hangs: Reply = (init) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
  });

/** Serves the replies in order and then the last one again, and records every request. */
function scripted(...replies: Reply[]) {
  const sent: Sent[] = [];
  const fetchStub = ((url: string, init: RequestInit = {}) => {
    sent.push({ method: init.method, url, redirect: init.redirect, headers: init.headers as Record<string, string>, body: init.body as string | undefined });
    const reply = replies[Math.min(sent.length, replies.length) - 1];
    if (reply === undefined) return Promise.reject(new Error("no reply scripted"));
    const made = reply(init);
    return made instanceof Error ? Promise.reject(made) : Promise.resolve(made);
  }) as typeof fetch;
  return { fetch: fetchStub, sent };
}

function tokenSource(token = TOKEN) {
  return { token: vi.fn(() => Promise.resolve(token)), invalidate: vi.fn<() => void>() };
}

/** `tokens` in the result is the spy of the default source; pass another source to replace it. */
function clientFor(replies: Reply[], policy: Partial<TradingPolicyConfig> = {}, source?: AccessTokenSource) {
  const { fetch, sent } = scripted(...replies);
  const logger = new RecordingLogger();
  const tokens = tokenSource();
  const client = new TradingHttpClient({ baseUrl: "http://trading.test:8081", tokens: source ?? tokens, policy: { ...POLICY, ...policy }, logger, fetch, retryInitialDelayMs: 1, retryMaxDelayMs: 5 });
  return { client, sent, logger, tokens };
}

type Client = TradingHttpClient;
const listPage = (client: Client) => client.listOpenMarkets({ cursor: null, limit: 100 }, CONTEXT);
const readBook = (client: Client) => client.getBotBook(MARKET_1, CONTEXT);
const replace = (client: Client) => client.replaceBotOrders(MARKET_1, REQUEST, CONTEXT);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a promise rejects with; undefined when it resolves. */
const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

/** Expectations on a call, as values, so that a table can hold them. */
type Expectation = (call: Promise<unknown>) => Promise<void>;
const resolvesTo =
  (expected: unknown): Expectation =>
  async (call) => {
    expect(await call).toEqual(expected);
  };
const unavailable =
  (scope: "service" | "call"): Expectation =>
  async (call) => {
    const error = await failureOf(call);
    expect(error).toBeInstanceOf(TradingUnavailable);
    expect((error as TradingUnavailable).scope).toBe(scope);
  };
const violation: Expectation = async (call) => {
  expect(await failureOf(call)).toBeInstanceOf(TradingContractViolation);
};

// ---- Every status of the contract, then what is outside it ----

type Row = [status: number, reply: Reply, expectation: Expectation];

/** The rows every call shares: trading turns the client away, or is busy. */
const TURNED_AWAY_ROWS: Row[] = [
  [401, problem(401, "unauthorized"), unavailable("service")],
  [403, problem(403, "forbidden"), unavailable("service")],
];
/** Requests trading's server refuses before it reads them. The bot never sends one, so it would be a defect. */
const URI_TOO_LONG_ROW: Row = [414, problem(414, "uri_too_long"), violation];
const BUSY_ROW: Row = [503, problem(503, "concurrent_update"), unavailable("call")];

const LIST_ROWS: Row[] = [
  [200, jsonReply(200, PAGE_JSON), resolvesTo(parseOpenMarketsPage(PAGE_JSON))],
  [400, problem(400, "validation_failed"), violation],
  ...TURNED_AWAY_ROWS,
  BUSY_ROW,
];
const BOOK_ROWS: Row[] = [
  [200, jsonReply(200, BOOK_JSON), resolvesTo(parseBotBook(BOOK_JSON))],
  [400, problem(400, "validation_failed"), violation],
  [404, problem(404, "not_found"), resolvesTo(null)],
  ...TURNED_AWAY_ROWS,
  URI_TOO_LONG_ROW,
  BUSY_ROW,
];
const PUT_ROWS: Row[] = [
  [200, jsonReply(200, BOOK_JSON), resolvesTo({ kind: "replaced", book: parseBotBook(BOOK_JSON) })],
  [400, problem(400, "crossed_offers"), resolvesTo({ kind: "refused", status: 400, code: "crossed_offers", detail: "detail of crossed_offers" })],
  [404, problem(404, "not_found"), resolvesTo({ kind: "not_found" })],
  [409, problem(409, "stale_sequence", { tradeSequence: 9 }), resolvesTo({ kind: "stale_sequence", tradeSequence: 9 })],
  ...TURNED_AWAY_ROWS,
  [413, problem(413, "payload_too_large"), violation],
  URI_TOO_LONG_ROW,
  [415, problem(415, "unsupported_media_type"), violation],
  BUSY_ROW,
];

/** Answers the contract does not list, for any of the three calls. */
const UNLISTED: Array<[string, Reply, "call" | "violation"]> = [
  ["408", problem(408, "request_timeout"), "call"],
  ["429", problem(429, "too_many_requests"), "call"],
  ["500 with text", textReply(500, "boom"), "call"],
  ["502 with html", textReply(502, "<html>Bad Gateway</html>"), "call"],
  ["504 without a body", bareReply(504), "call"],
  ["204", bareReply(204), "violation"],
  ["301", bareReply(301, { location: "http://elsewhere.test/" }), "violation"],
  ["302", bareReply(302, { location: "http://elsewhere.test/" }), "violation"],
  ["304", bareReply(304), "violation"],
  ["418", problem(418, "teapot"), "violation"],
  ["422", problem(422, "unprocessable"), "violation"],
];

describe.each([
  { name: "GET /v1/internal/markets", path: "/v1/internal/markets", method: "get", rows: LIST_ROWS, call: listPage },
  { name: "GET /v1/internal/markets/{marketId}/bot-book", path: "/v1/internal/markets/{marketId}/bot-book", method: "get", rows: BOOK_ROWS, call: readBook },
  { name: "PUT /v1/internal/markets/{marketId}/bot-orders", path: "/v1/internal/markets/{marketId}/bot-orders", method: "put", rows: PUT_ROWS, call: replace },
])("$name", ({ path, method, rows, call }) => {
  it("is handled for exactly the statuses the contract documents", () => {
    expect([...new Set(rows.map(([status]) => status))].sort()).toEqual(documentedStatuses(outgoing, path, method).sort());
  });

  it.each(rows)("handles %i as the contract says", async (_status, reply, expectation) => {
    await expectation(call(clientFor([reply], { retries: 0 }).client));
  });

  it.each(UNLISTED)("handles %s as trading being unavailable or as a violation", async (_name, reply, outcome) => {
    await (outcome === "call" ? unavailable("call") : violation)(call(clientFor([reply], { retries: 0 }).client));
  });

  it("makes a violation of a 200 whose body is not JSON, or does not fit, and quotes none of it", async () => {
    for (const reply of [textReply(200, `not json ${SENTINEL}`), jsonReply(200, { unexpected: SENTINEL }), jsonReply(200, [])]) {
      const error = await failureOf(call(clientFor([reply], { retries: 0 }).client));
      expect(error).toBeInstanceOf(TradingContractViolation);
      expect((error as Error).message).not.toContain(SENTINEL);
    }
  });
});

it("takes a 404 on the list as a violation, since that path always exists", async () => {
  await violation(listPage(clientFor([problem(404, "not_found")]).client));
});

describe("the other 409 and 400 answers of the PUT", () => {
  it("reads a stale_sequence with its trade sequence, and without one", async () => {
    await resolvesTo({ kind: "stale_sequence", tradeSequence: 12 })(replace(clientFor([problem(409, "stale_sequence", { tradeSequence: 12 })]).client));
    await resolvesTo({ kind: "stale_sequence", tradeSequence: null })(replace(clientFor([problem(409, "stale_sequence")]).client));
  });

  it("reads market_not_open", async () => {
    await resolvesTo({ kind: "market_not_open" })(replace(clientFor([problem(409, "market_not_open", { marketStatus: "closed" })]).client));
  });

  it("refuses insufficient_holdings, with trading's code and detail", async () => {
    const { client } = clientFor([problem(409, "insufficient_holdings", { side: "YES", offeredMicro: 5, availableMicro: 4 })]);
    await resolvesTo({ kind: "refused", status: 409, code: "insufficient_holdings", detail: "detail of insufficient_holdings" })(replace(client));
  });

  it.each([
    ["a code nobody knows", problem(409, "something_new")],
    ["no code", jsonReply(409, { title: "Conflict", status: 409 })],
    ["a body that is not JSON", textReply(409, "<html>conflict</html>")],
    ["a code that is no plain word", jsonReply(409, { code: `Weird Code ${SENTINEL}`, status: 409 })],
  ])("makes a violation of a 409 with %s, and quotes none of it", async (_name, reply) => {
    const error = await failureOf(replace(clientFor([reply]).client));
    expect(error).toBeInstanceOf(TradingContractViolation);
    expect((error as Error).message).not.toContain(SENTINEL);
  });

  it.each([
    ["a problem body", problem(400, "validation_failed", { errors: [{ field: "offers", message: "too many" }] }), "validation_failed", "detail of validation_failed"],
    ["a body that is not JSON", textReply(400, "Bad Request"), null, "trading answered 400"],
    ["a title only", jsonReply(400, { title: "Bad Request", status: 400 }), null, "Bad Request"],
  ])("refuses a 400 with %s", async (_name, reply, code, detail) => {
    await resolvesTo({ kind: "refused", status: 400, code, detail })(replace(clientFor([reply]).client));
  });

  it("keeps the detail short, and sends only once", async () => {
    const { client, sent } = clientFor([jsonReply(400, { code: "validation_failed", detail: "d".repeat(2000) })]);
    const result = await replace(client);
    expect(result).toMatchObject({ kind: "refused", code: "validation_failed" });
    expect((result as { detail: string }).detail).toHaveLength(200);
    expect(sent).toHaveLength(1);
  });
});

// ---- What goes out ----

describe("the requests", () => {
  it("list with status, limit and cursor, a bearer token, accept and the correlation id", async () => {
    const { client, sent } = clientFor([jsonReply(200, PAGE_JSON)]);
    await client.listOpenMarkets({ cursor: "a/b c", limit: 25 }, CONTEXT);
    await client.listOpenMarkets({ cursor: null, limit: 100 }, CONTEXT);

    expect(sent[0]).toMatchObject({ url: "http://trading.test:8081/v1/internal/markets?status=open&limit=25&cursor=a%2Fb+c", method: "GET", redirect: "manual" });
    expect(sent[0]?.headers).toEqual({ authorization: `Bearer ${TOKEN}`, accept: "application/json", "x-correlation-id": "corr-1" });
    expect(sent[0]?.body).toBeUndefined();
    expect(sent[1]?.url).toBe("http://trading.test:8081/v1/internal/markets?status=open&limit=100");
  });

  it("read a book by its market id, encoded in the path, and leave out the trailing slashes of the base URL", async () => {
    const { fetch, sent } = scripted(jsonReply(200, BOOK_JSON));
    const client = new TradingHttpClient({ baseUrl: "http://trading.test:8081//", tokens: tokenSource(), policy: POLICY, logger: new RecordingLogger(), fetch });
    await client.getBotBook("a/b?c", CONTEXT);
    expect(sent[0]?.url).toBe("http://trading.test:8081/v1/internal/markets/a%2Fb%3Fc/bot-book");
  });

  it("replace with a PUT of exactly basedOnSequence and the offers, as JSON", async () => {
    const { client, sent } = clientFor([jsonReply(200, BOOK_JSON)]);
    const offers = [{ side: "NO", priceMicro: 330_000, sharesMicro: 7, extra: "never sent" }] as unknown as Offer[];
    await client.replaceBotOrders(MARKET_1, { basedOnSequence: 4, offers }, CONTEXT);

    expect(sent[0]).toMatchObject({ url: `http://trading.test:8081/v1/internal/markets/${MARKET_1}/bot-orders`, method: "PUT", redirect: "manual" });
    expect(sent[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(sent[0]?.body ?? "")).toEqual({ basedOnSequence: 4, offers: [{ side: "NO", priceMicro: 330_000, sharesMicro: 7 }] });
  });

  it("send an empty list to cancel every offer", async () => {
    const { client, sent } = clientFor([jsonReply(200, BOOK_JSON)]);
    await client.replaceBotOrders(MARKET_1, { basedOnSequence: 0, offers: [] }, CONTEXT);
    expect(JSON.parse(sent[0]?.body ?? "")).toEqual({ basedOnSequence: 0, offers: [] });
  });

  it.each([
    ["a plain id", "event-1234:retry.2", "event-1234:retry.2"],
    ["characters trading would refuse", "a b/c\n", "a_b_c_"],
    ["more than 128 characters", "x".repeat(300), "x".repeat(128)],
  ])("carry the correlation id of %s as a header value trading accepts", async (_name, id, header) => {
    const { client, sent } = clientFor([jsonReply(200, BOOK_JSON)]);
    await client.getBotBook(MARKET_1, { correlationId: id });
    expect(sent[0]?.headers["x-correlation-id"]).toBe(header);
  });

  it("send no correlation header for an empty id", async () => {
    const { client, sent } = clientFor([jsonReply(200, BOOK_JSON)]);
    await client.getBotBook(MARKET_1, { correlationId: "" });
    expect(sent[0]?.headers).not.toHaveProperty("x-correlation-id");
  });
});

// ---- Retries ----

const TRANSIENT: Array<[string, Reply]> = [
  ["a network error", rejects()],
  ["a 500", textReply(500, "boom")],
  ["a 503", problem(503, "concurrent_update")],
  ["a 408", problem(408, "request_timeout")],
  ["a 429", problem(429, "too_many_requests")],
  ["a timeout", hangs],
];

describe("retries", () => {
  describe.each([
    { name: "a list", call: listPage, ok: jsonReply(200, PAGE_JSON) },
    { name: "a book", call: readBook, ok: jsonReply(200, BOOK_JSON) },
  ])("of $name", ({ call, ok }) => {
    it.each(TRANSIENT)("go on after %s and return the next answer", async (_name, failure) => {
      const { client, sent } = clientFor([failure, ok], { timeoutMs: 40 });
      await expect(call(client)).resolves.toBeDefined();
      expect(sent).toHaveLength(2);
    });

    it.each(TRANSIENT)("stop after the first attempt and the retries when %s does not go away", async (_name, failure) => {
      const { client, sent } = clientFor([failure], { timeoutMs: 40, retries: 2 });
      await unavailable("call")(call(client));
      expect(sent).toHaveLength(3);
    });

    it("make 1 + retries attempts, whatever retries is", async () => {
      for (const retries of [0, 3]) {
        const { client, sent } = clientFor([rejects()], { retries });
        await unavailable("call")(call(client));
        expect(sent).toHaveLength(1 + retries);
      }
    });

    it.each([
      ["a 400", problem(400, "validation_failed")],
      ["a 401", problem(401, "unauthorized")],
      ["a 403", problem(403, "forbidden")],
      ["a 418", problem(418, "teapot")],
      ["an answer that does not fit", jsonReply(200, { unexpected: true })],
    ])("do not follow %s", async (_name, reply) => {
      const { client, sent } = clientFor([reply, ok]);
      await failureOf(call(client));
      expect(sent).toHaveLength(1);
    });

    it("note in the debug log that an answer needed a retry", async () => {
      const { client, logger } = clientFor([rejects(), ok]);
      await call(client);
      expect(logger.lines.filter((line) => line.level === "debug")).toEqual([
        { level: "debug", fields: { operation: expect.any(String), correlationId: "corr-1", attempts: 2 }, message: "Trading answered after a retry" },
      ]);
    });
  });

  it.each(TRANSIENT)("never repeat a PUT after %s: it is sent once and the use case reads again", async (_name, failure) => {
    const { client, sent } = clientFor([failure, jsonReply(200, BOOK_JSON)], { timeoutMs: 40 });
    await unavailable("call")(replace(client));
    expect(sent).toHaveLength(1);
  });

  it("do not repeat a book that is answered with 404", async () => {
    const { client, sent } = clientFor([problem(404, "not_found")]);
    expect(await readBook(client)).toBeNull();
    expect(sent).toHaveLength(1);
  });
});

// ---- The circuit breaker ----

describe("the circuit breaker", () => {
  const OPENS_AFTER_THREE = { circuitFailures: 3, retries: 0, circuitHalfOpenMs: 60 };

  async function openCircuit(client: Client) {
    for (let failures = 0; failures < 3; failures += 1) await failureOf(readBook(client));
  }

  it("opens after circuitFailures failures in a row and then fails fast, without a request", async () => {
    const { client, sent, logger } = clientFor([rejects()], OPENS_AFTER_THREE);
    await openCircuit(client);
    expect(sent).toHaveLength(3);

    const error = await failureOf(readBook(client));
    expect(error).toBeInstanceOf(TradingUnavailable);
    expect(error).toMatchObject({ scope: "service", sent: false, message: "GET bot-book: circuit breaker to trading is open" });
    expect(sent).toHaveLength(3);
    expect(logger.messages("warn")).toEqual(["Circuit breaker to trading is open"]);
  });

  it("is one circuit for the reads and the PUT", async () => {
    const { client, sent } = clientFor([rejects()], OPENS_AFTER_THREE);
    await failureOf(listPage(client));
    await failureOf(readBook(client));
    await failureOf(replace(client));
    for (const call of [listPage, readBook, replace]) await unavailable("service")(call(client));
    expect(sent).toHaveLength(3);
  });

  it("opens in the middle of a run of retries, which then ends with scope service", async () => {
    const { client, sent } = clientFor([rejects()], { circuitFailures: 2, retries: 5 });
    const error = await failureOf(readBook(client));
    expect(error).toMatchObject({ scope: "service", message: "GET bot-book: circuit breaker to trading is open" });
    expect((error as TradingUnavailable).sent).toBeUndefined(); // two requests did go out
    expect(sent).toHaveLength(2);
  });

  it("counts failures in a row: an answer from trading in between starts the count again", async () => {
    const replies = [rejects(), rejects(), problem(404, "not_found"), rejects(), rejects()];
    const { client, sent } = clientFor(replies, { circuitFailures: 3, retries: 0 });
    for (let call = 0; call < 5; call += 1) await failureOf(readBook(client));
    expect(sent).toHaveLength(5); // never three failures in a row, so no call was turned away
    expect(await failureOf(readBook(client))).toMatchObject({ message: "GET bot-book: trading unreachable (network error)" });
    expect(await failureOf(readBook(client))).toMatchObject({ message: "GET bot-book: circuit breaker to trading is open" });
  });

  it("lets one call through after the wait, and closes when it works", async () => {
    const { client, sent, logger } = clientFor([rejects(), rejects(), rejects(), jsonReply(200, BOOK_JSON)], OPENS_AFTER_THREE);
    await openCircuit(client);
    await sleep(90);

    await expect(readBook(client)).resolves.toBeDefined();
    await expect(readBook(client)).resolves.toBeDefined();
    expect(sent).toHaveLength(5);
    expect(logger.messages("info")).toEqual(["Circuit breaker to trading is closed again"]);
  });

  it("opens again when the call after the wait fails", async () => {
    const { client, sent } = clientFor([rejects()], OPENS_AFTER_THREE);
    await openCircuit(client);
    await sleep(90);
    await unavailable("call")(readBook(client));
    await unavailable("service")(readBook(client));
    expect(sent).toHaveLength(4);
  });

  it.each([
    ["a 401", problem(401, "unauthorized")],
    ["a 403", problem(403, "forbidden")],
    ["a 400", problem(400, "validation_failed")],
    ["a 404", problem(404, "not_found")],
    ["a 409", problem(409, "stale_sequence")],
    ["a violation", jsonReply(200, { unexpected: true })],
  ])("is not opened by %s, which is an answer from trading", async (_name, reply) => {
    const { client, sent } = clientFor([reply], { circuitFailures: 2, retries: 0 });
    for (let call = 0; call < 6; call += 1) await failureOf(replace(client));
    expect(sent).toHaveLength(6);
  });

  it("reports sent: false for a call the open circuit turned away, and leaves it out for one that went out", async () => {
    const { client } = clientFor([rejects()], OPENS_AFTER_THREE);
    expect(((await failureOf(readBook(client))) as TradingUnavailable).sent).toBeUndefined();
    await failureOf(readBook(client));
    await failureOf(readBook(client));
    expect(await failureOf(replace(client))).toMatchObject({ sent: false, scope: "service" });
  });

  it("is not opened by a token that is slower than trading's time limit, which never reaches trading", async () => {
    const slow = (): Promise<string> => new Promise((_resolve, reject) => setTimeout(() => reject(new TokenUnavailable("The token endpoint did not answer in time")), 60));
    const token = vi.fn<() => Promise<string>>().mockImplementationOnce(slow).mockImplementationOnce(slow).mockResolvedValue(TOKEN);
    const { client, sent, logger } = clientFor([jsonReply(200, BOOK_JSON)], { timeoutMs: 20, circuitFailures: 2, retries: 0 }, { token });

    const first = await failureOf(readBook(client));
    await failureOf(replace(client));

    expect(first).toMatchObject({ scope: "service", sent: false, message: "GET bot-book: service token unavailable (The token endpoint did not answer in time)" });
    await expect(readBook(client)).resolves.toEqual(parseBotBook(BOOK_JSON));
    expect(sent).toHaveLength(1);
    expect(logger.messages("warn")).toEqual([]);
  });

  it("is not opened by failures to get a token, which never reach trading", async () => {
    const token = vi.fn<() => Promise<string>>();
    token.mockRejectedValueOnce(new TokenUnavailable("down")).mockRejectedValueOnce(new TokenUnavailable("down")).mockRejectedValueOnce(new TokenUnavailable("down")).mockResolvedValue(TOKEN);
    const { client, sent } = clientFor([jsonReply(200, BOOK_JSON)], { circuitFailures: 2, retries: 0 }, { token });
    for (let call = 0; call < 3; call += 1) await unavailable("service")(readBook(client));
    expect(sent).toHaveLength(0);
    await expect(readBook(client)).resolves.toBeDefined();
  });
});

// ---- The service token ----

describe("the service token", () => {
  it("is dropped after a 401, which is not repeated and has scope service; a 403 leaves it alone", async () => {
    const unauthorized = clientFor([problem(401, "unauthorized"), jsonReply(200, BOOK_JSON)]);
    await unavailable("service")(readBook(unauthorized.client));
    expect(unauthorized.sent).toHaveLength(1);
    expect(unauthorized.tokens.invalidate).toHaveBeenCalledTimes(1);
    expect(unauthorized.logger.messages("warn")).toEqual(["Trading rejected the service token"]);

    const forbidden = clientFor([problem(403, "forbidden")]);
    await unavailable("service")(readBook(forbidden.client));
    expect(forbidden.tokens.invalidate).not.toHaveBeenCalled();
    expect(forbidden.logger.messages("warn")).toEqual(["Trading does not accept the client"]);
  });

  it("works with a source that cannot be invalidated", async () => {
    const tokens: AccessTokenSource = { token: () => Promise.resolve(TOKEN) };
    await unavailable("service")(readBook(clientFor([problem(401, "unauthorized")], {}, tokens).client));
  });

  it("makes a missing token a failure of the whole service: nothing is sent or repeated, and the secret stays out", async () => {
    const token = vi.fn(() => Promise.reject<string>(new TokenUnavailable("The token endpoint answered 503")));
    const { client, sent } = clientFor([jsonReply(200, BOOK_JSON)], { retries: 3 }, { token });
    const error = await failureOf(readBook(client));
    expect(error).toMatchObject({ scope: "service", sent: false, message: "GET bot-book: service token unavailable (The token endpoint answered 503)" });
    expect(sent).toHaveLength(0);
    expect(token).toHaveBeenCalledTimes(1);
  });

  it("is not called untried when a request already went out and the token fails on the retry", async () => {
    const token = vi.fn<() => Promise<string>>();
    token.mockResolvedValueOnce(TOKEN).mockRejectedValue(new TokenUnavailable("down"));
    const { client } = clientFor([rejects()], { retries: 2 }, { token });
    const error = await failureOf(readBook(client));
    expect(error).toMatchObject({ scope: "service" });
    expect((error as TradingUnavailable).sent).toBeUndefined();
  });

  it("never shows in a log line or an error message, whatever went wrong", async () => {
    const replies: Reply[] = [
      rejects(new TypeError(`fetch failed ${TOKEN}`)),
      textReply(500, TOKEN),
      problem(401, "unauthorized", { detail: TOKEN }),
      problem(409, "weird", { detail: TOKEN }),
      jsonReply(200, { token: TOKEN }),
    ];
    for (const reply of replies) {
      const { client, logger } = clientFor([reply], { retries: 1 });
      for (const call of [listPage, readBook, replace]) {
        const error = await failureOf(call(client));
        expect(String((error as Error | undefined)?.message ?? "")).not.toContain(TOKEN);
      }
      expect(JSON.stringify(logger.lines)).not.toContain(TOKEN);
    }
  });

  it("takes a failure of the token source that is not TokenUnavailable for a defect, naming only its type", async () => {
    const token = vi.fn(() => Promise.reject<string>(new RangeError(`broken ${TOKEN}`)));
    const { client, sent } = clientFor([jsonReply(200, BOOK_JSON)], {}, { token });
    const error = await failureOf(readBook(client));
    expect(error).toBeInstanceOf(TradingContractViolation);
    expect((error as Error).message).toBe("GET bot-book: client defect (RangeError)");
    expect(sent).toHaveLength(0);
  });

  it("repeats a read whose answer breaks off while it is read", async () => {
    const cutOff: Reply = () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError("terminated"));
        },
      });
      return new Response(body, { status: 200 });
    };
    const { client, sent } = clientFor([cutOff, jsonReply(200, BOOK_JSON)]);
    await expect(readBook(client)).resolves.toMatchObject({ tradeSequence: 11 });
    expect(sent).toHaveLength(2);
  });

  it("is described by its failure: a refused connection by its code, a timeout as such", async () => {
    const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    expect(await failureOf(readBook(clientFor([rejects(refused)], { retries: 0 }).client))).toMatchObject({ message: "GET bot-book: trading unreachable (ECONNREFUSED)" });
    expect(await failureOf(readBook(clientFor([rejects()], { retries: 0 }).client))).toMatchObject({ message: "GET bot-book: trading unreachable (network error)" });
    expect(await failureOf(readBook(clientFor([hangs], { retries: 0, timeoutMs: 30 }).client))).toMatchObject({ message: "GET bot-book: trading timed out" });
  });
});

// ---- A real HTTP server ----

describe("against a real HTTP server", () => {
  /** A request as the server saw it. */
  interface Seen {
    method: string | undefined;
    url: string | undefined;
    headers: IncomingHttpHeaders;
    body: string;
  }
  type Responder = (request: Seen, respond: (status: number, body: unknown, headers?: Record<string, string>) => void) => void;

  /** A server on a free local port that records what it receives and answers as `responder` says. */
  class LocalServer {
    readonly seen: Seen[] = [];
    private readonly http: Server;

    constructor(responder: Responder) {
      this.http = createServer((req, res) => {
        const parts: Buffer[] = [];
        req.on("data", (part: Buffer) => parts.push(part));
        req.on("end", () => {
          const request: Seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts).toString("utf8") };
          this.seen.push(request);
          responder(request, (status, body, headers = {}) => {
            res.writeHead(status, { "content-type": "application/json", ...headers });
            res.end(typeof body === "string" ? body : JSON.stringify(body));
          });
        });
      });
    }

    async start(): Promise<this> {
      await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve));
      running.push(this);
      return this;
    }

    get url(): string {
      return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
    }

    async stop(): Promise<void> {
      this.http.closeAllConnections();
      await new Promise<void>((resolve) => this.http.close(() => resolve()));
    }
  }

  const running: LocalServer[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((server) => server.stop()));
  });
  const serve = (responder: Responder) => new LocalServer(responder).start();

  const clientOf = (baseUrl: string, policy: Partial<TradingPolicyConfig> = {}) =>
    new TradingHttpClient({ baseUrl, tokens: tokenSource(), policy: { ...POLICY, ...policy }, logger: new RecordingLogger(), retryInitialDelayMs: 1, retryMaxDelayMs: 5 });

  it("receives the documented requests and its answers are read", async () => {
    const server = await serve((request, respond) => respond(200, request.method === "PUT" ? BOOK_JSON : PAGE_JSON));
    const client = clientOf(server.url);

    expect(await client.listOpenMarkets({ cursor: "c1", limit: 25 }, CONTEXT)).toEqual(parseOpenMarketsPage(PAGE_JSON));
    expect(await client.replaceBotOrders(MARKET_1, REQUEST, CONTEXT)).toMatchObject({ kind: "replaced" });

    const [read, write] = server.seen;
    expect(server.seen).toHaveLength(2);
    expect(read).toMatchObject({ method: "GET", url: "/v1/internal/markets?status=open&limit=25&cursor=c1" });
    expect(read?.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, accept: "application/json", "x-correlation-id": "corr-1" });
    expect(write).toMatchObject({ method: "PUT", url: `/v1/internal/markets/${MARKET_1}/bot-orders` });
    expect(write?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(write?.body ?? "")).toEqual({ basedOnSequence: 11, offers: OFFERS });
  });

  it("does not follow a redirect: the token goes nowhere else, and the answer is a violation", async () => {
    const elsewhere = await serve((_request, respond) => respond(200, BOOK_JSON));
    const trading = await serve((_request, respond) => respond(302, "", { location: `${elsewhere.url}/v1/internal/markets/${MARKET_1}/bot-book` }));
    const client = clientOf(trading.url);

    for (const call of [readBook, listPage, replace]) await violation(call(client));
    expect(trading.seen.length).toBeGreaterThanOrEqual(3);
    expect(elsewhere.seen).toHaveLength(0);
  });

  it("gives up on a server that is too slow, repeating a read and not a PUT", async () => {
    const slow = await serve((_request, respond) => void setTimeout(() => respond(200, BOOK_JSON), 250));
    const client = clientOf(slow.url, { timeoutMs: 60, retries: 1 });

    await unavailable("call")(readBook(client));
    expect(slow.seen).toHaveLength(2);
    await unavailable("call")(replace(client));
    expect(slow.seen).toHaveLength(3);
  });

  it("reports a refused connection as trading being unavailable, with the error code", async () => {
    const gone = await serve((_request, respond) => respond(200, BOOK_JSON));
    const url = gone.url;
    await gone.stop();

    const error = await failureOf(clientOf(url, { retries: 0 }).getBotBook(MARKET_1, CONTEXT));
    expect(error).toBeInstanceOf(TradingUnavailable);
    expect((error as TradingUnavailable).scope).toBe("call");
    expect((error as Error).message).toBe("GET bot-book: trading unreachable (ECONNREFUSED)");
  });

  it("reads a 404 on a book as null", async () => {
    const server = await serve((_request, respond) => respond(404, { type: "urn:chance:problem:not-found", title: "Not Found", status: 404, code: "not_found" }));
    expect(await clientOf(server.url).getBotBook(MARKET_2, CONTEXT)).toBeNull();
  });
});
