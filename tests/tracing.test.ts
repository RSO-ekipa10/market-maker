import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JetStreamConsumer, TRADING_CONSUMER } from "../src/adapters/nats/jetstream-consumer.js";
import type { JetStreamConsumerOptions } from "../src/adapters/nats/jetstream-consumer.js";
import { handleMarketMessage } from "../src/adapters/nats/message-handlers.js";
import { processInTrace } from "../src/adapters/tracing/consumed.js";
import { inSpan } from "../src/adapters/tracing/span.js";
import { startTracing } from "../src/adapters/tracing/tracing.js";
import type { Tracing } from "../src/adapters/tracing/tracing.js";
import { ClientCredentialsTokenProvider } from "../src/adapters/trading/token-provider.js";
import { TradingHttpClient } from "../src/adapters/trading/trading-http-client.js";
import { createLogger } from "../src/logger.js";
import { QuoteMarket } from "../src/usecases/quote-market.js";
import { ReactToMarketEvent } from "../src/usecases/react-to-market-event.js";
import { RecheckOpenMarkets } from "../src/usecases/recheck-open-markets.js";
import { FakeNats } from "./support/fake-nats.js";
import { FixedRandom, InstantDelay, MARKET_1, MARKET_2, RecordingLogger, TENANT_A, TestClock, TestSettings, bookOf } from "./support/fakes.js";
import { ownPorts } from "./support/ports.js";
import { startTraceStore } from "./support/traces.js";

// The bot wired the way src/main.ts wires it, between a stand-in for the broker and a small trading. Spans are read where
// they arrive.

const PATIENT = { timeout: 15_000, interval: 5 };
vi.setConfig({ testTimeout: 40_000 });

const PUBLISHER = "b7ad6b7169203331";
const traceId = (n: number): string => `0af7651916cd43dd8448eb211c8031${String(n).padStart(2, "0")}`;
const traceparent = (n: number): string => `00-${traceId(n)}-${PUBLISHER}-01`;
const eventId = (n: number): string => `0192a4c0-5b10-7c2e-9d41-${String(n).padStart(12, "0")}`;
const SUBJECT = `chance.trading.TradeExecuted.${TENANT_A}`;
const TYPE = "si.chance.trading.TradeExecuted.v1";
const trade = (n: number) => ({
  specversion: "1.0",
  id: eventId(n),
  type: TYPE,
  subject: `market/${MARKET_1}`,
  tenantid: TENANT_A,
  data: { tradeSequence: n, userId: "private-user" },
});

/** Trading's internal port. The offers of its markets are out of date, so that every quote run ends in a PUT. */
async function startTrading() {
  const asked: { method: string | undefined; traceparent: string | undefined }[] = [];
  let held: Promise<void> = Promise.resolve();
  let status = 200;
  let open: string[] = [];
  const answer = async (request: IncomingMessage): Promise<unknown> => {
    asked.push({ method: request.method, traceparent: request.headers["traceparent"] as string | undefined });
    await held;
    const books = open.map((marketId) => bookOf({ marketId, tenantId: TENANT_A }));
    return request.url?.includes("?") ? { items: books.map(({ market }) => market), nextCursor: null } : bookOf({ marketId: MARKET_1, tenantId: TENANT_A });
  };
  const server = createServer((request, response) => {
    request.resume();
    void answer(request).then((body) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    asked,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    respond: (next: number) => void (status = next),
    lists: (...marketIds: string[]) => void (open = marketIds),
    /** Every answer waits until the returned function is called. */
    hold(): () => void {
      let release = (): void => undefined;
      held = new Promise((resolve) => (release = resolve));
      return release;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

let own: Awaited<ReturnType<typeof ownPorts>>;
let store: Awaited<ReturnType<typeof startTraceStore>>;
let trading: Awaited<ReturnType<typeof startTrading>>;
let broker: FakeNats;
let tracing: Tracing;
let lines: Record<string, unknown>[];
let quote: QuoteMarket;
let recheck: RecheckOpenMarkets;
let consumer: JetStreamConsumer;
let received: number;

beforeAll(async () => {
  own = await ownPorts();
});
afterAll(() => own.release());
beforeEach(async () => {
  [store, trading] = await Promise.all([startTraceStore(), startTrading()]);
  tracing = await startTracing({ service: "market-maker", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
  lines = [];
  const sink = new Writable({ write: (chunk: Buffer, _encoding, done) => (lines.push(JSON.parse(chunk.toString("utf8")) as Record<string, unknown>), done()) });
  const logger = createLogger("info", sink);
  const client = new TradingHttpClient({
    baseUrl: trading.url,
    tokens: { token: () => Promise.resolve("private-token") },
    policy: { timeoutMs: 5000, retries: 0, circuitFailures: 50, circuitHalfOpenMs: 10_000 },
    logger,
  });
  quote = new QuoteMarket({ trading: client, settings: new TestSettings(), clock: new TestClock(), delay: new InstantDelay(), random: new FixedRandom(0.5), logger });
  recheck = new RecheckOpenMarkets({ trading: client, settings: new TestSettings(), quote, logger, inTrace: (work) => inSpan("recheck", {}, work) });
  const react = new ReactToMarketEvent(quote, new Date(0));
  broker = new FakeNats(own.ports[0] as number);
  broker.addStream("TRADING");
  received = 0;
  const handle: JetStreamConsumerOptions["handle"] = (data, handling) => {
    const result = handleMarketMessage(data, react, logger, handling);
    received += 1;
    return result;
  };
  consumer = new JetStreamConsumer({ url: await broker.up(), spec: TRADING_CONSUMER, handle, logger });
  consumer.start();
  await vi.waitFor(() => expect(consumer.isConsuming()).toBe(true), PATIENT);
});
afterEach(async () => {
  await consumer.stop();
  await broker.down();
  await tracing.stop();
  await Promise.all([store.close(), trading.close()]);
});

const publish = (n: number, headers: Record<string, string> = { traceparent: traceparent(n) }) => broker.publish("TRADING", SUBJECT, trade(n), headers);
/** The first delivery has its verdict. A message that was given back comes again at once, so there may be more by then. */
const settled = () => vi.waitFor(() => expect(broker.verdicts).not.toEqual([]), PATIENT);

describe("the trace of an event", () => {
  it("goes through the bot on to trading, and every log line about the event names it", async () => {
    publish(1);
    await settled();
    await tracing.stop();

    const [read, replace, handled] = store.spans();
    expect(handled).toMatchObject({ name: `process ${TYPE}`, kind: "consumer", traceId: traceId(1), parentSpanId: PUBLISHER, failed: false });
    expect(handled?.attributes).toMatchObject({ "messaging.destination.name": SUBJECT, "messaging.message.id": eventId(1) });
    expect([read, replace].map((span) => [span?.name, span?.traceId, span?.parentSpanId])).toEqual([
      ["GET 127.0.0.1", traceId(1), handled?.spanId],
      ["PUT 127.0.0.1", traceId(1), handled?.spanId],
    ]);
    expect(trading.asked).toEqual([
      { method: "GET", traceparent: `00-${traceId(1)}-${read?.spanId}-01` },
      { method: "PUT", traceparent: `00-${traceId(1)}-${replace?.spanId}-01` },
    ]);
    const about = lines.filter(({ eventId: id, marketId }) => id !== undefined || marketId !== undefined);
    expect(about.map(({ msg, trace_id }) => [msg, trace_id])).toEqual([
      ["Replaced the resting offers", traceId(1)],
      ["A market event was handled", traceId(1)],
    ]);
    expect(store.raw()).not.toMatch(/private|v1\/internal/);
    expect(store.raw()).not.toContain(MARKET_1);
  });

  it("has a failed span for a delivery that is given back", async () => {
    trading.respond(503);
    publish(1);
    await settled();
    await consumer.stop();
    await tracing.stop();

    const handled = store.spans().find(({ kind }) => kind === "consumer");
    expect(broker.verdicts[0]).toMatchObject({ kind: "-NAK" });
    expect(handled).toMatchObject({ traceId: traceId(1), failed: true, attributes: { "error.type": "trading_unavailable" } });
  });

  it.each([
    ["no header", {}],
    ["one that is no trace", { traceparent: "00-private-1-01" }],
    ["two of them", { [`traceparent: ${traceparent(1)}\r\ntraceparent`]: traceparent(2) }],
  ])("is left out with %s, and the market is quoted all the same", async (_what, headers) => {
    publish(3, headers);
    await settled();
    await tracing.stop();

    expect(broker.verdicts[0]).toMatchObject({ kind: "+ACK" });
    expect(trading.asked.map(({ method, traceparent: sent }) => [method, sent])).toEqual([
      ["GET", undefined],
      ["PUT", undefined],
    ]);
    expect(store.spans()).toEqual([]);
  });

  it("has the run that several notices share when it was the first of them to wait", async () => {
    const notice = { marketId: MARKET_1, tenantId: TENANT_A, trigger: "recheck", knownSequence: null } as const;
    const release = trading.hold();
    const running = quote.execute({ ...notice, correlationId: "running" });
    await vi.waitFor(() => expect(trading.asked).toHaveLength(1), PATIENT);
    publish(1);
    await vi.waitFor(() => expect(received).toBe(1), PATIENT);
    const joined = processInTrace({ subject: SUBJECT, traceparent: traceparent(2) }, () => quote.execute({ ...notice, correlationId: "joined" }));
    release();
    await Promise.all([running, joined]);
    await settled();

    // The first two calls are those of the run in progress, which was in no trace.
    expect(trading.asked.map(({ traceparent: sent }) => sent?.slice(3, 35))).toEqual([undefined, undefined, traceId(1), traceId(1)]);
  });
});

describe("a request for a token", () => {
  const provider = () => new ClientCredentialsTokenProvider({ tokenUrl: `${trading.url}/private-realm/token`, clientId: "private-client", clientSecret: "private-secret" }); // hooks:allow test value

  it("is a span of the trace that waits for it, and the identity provider hears nothing of the trace", async () => {
    trading.respond(503);
    await expect(inSpan("work", {}, () => provider().token())).rejects.toThrow("answered 503");
    await tracing.stop();

    const [request, work] = store.spans();
    expect(store.spans()).toHaveLength(2);
    expect(request).toMatchObject({ name: "token request", kind: "internal", parentSpanId: work?.spanId, failed: true, attributes: { "error.type": "TokenUnavailable" } });
    expect(trading.asked).toEqual([{ method: "POST", traceparent: undefined }]);
    expect(store.raw()).not.toContain("private");
  });

  it("starts no trace of its own", async () => {
    trading.respond(503);
    await expect(provider().token()).rejects.toThrow("answered 503");
    await tracing.stop();

    expect(trading.asked).toHaveLength(1);
    expect(store.spans()).toEqual([]);
  });
});

describe("the trace of a check of the open markets", () => {
  const check = () => recheck.execute({ correlationId: "check-1" });

  it("is one of its own for all the markets it finds, and each log line of their runs names it", async () => {
    trading.lists(MARKET_1, MARKET_2);
    expect(await check()).toMatchObject({ markets: 2, quoted: 2 });
    expect(await check()).toMatchObject({ markets: 2, quoted: 2 });
    await tracing.stop();

    const checks = store.spans().filter(({ name }) => name === "recheck");
    expect(checks.map(({ parentSpanId, failed }) => [parentSpanId, failed])).toEqual([
      [null, false],
      [null, false],
    ]);
    const traces = checks.map((span) => span.traceId);
    expect(new Set(traces).size).toBe(2);
    const sent = trading.asked.map(({ method, traceparent: header }) => [method, header?.slice(3, 35)]);
    const quoted = (trace: string | undefined) => ["GET", "PUT", "GET", "PUT"].map((method) => [method, trace]);
    // The listing comes before the trace: only its answer says whether there is anything to do.
    expect(sent).toEqual([["GET", undefined], ...quoted(traces[0]), ["GET", undefined], ...quoted(traces[1])]);
    const runs = lines.filter(({ marketId }) => marketId !== undefined);
    expect(runs.map(({ trace_id }) => trace_id)).toEqual([traces[0], traces[0], traces[1], traces[1]]);
  });

  it("is not made when no market is open, or when trading does not answer", async () => {
    expect(await check()).toMatchObject({ completed: true, markets: 0 });
    trading.respond(503);
    expect(await check()).toMatchObject({ completed: false, markets: 0 });
    await tracing.stop();

    expect(trading.asked).toHaveLength(2);
    expect(store.spans()).toEqual([]);
  });
});
