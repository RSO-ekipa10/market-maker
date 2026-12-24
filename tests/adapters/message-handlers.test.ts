import { describe, expect, it } from "vitest";
import { handleMarketMessage, settleMessage } from "../../src/adapters/nats/message-handlers.js";
import type { HandleResult, SettleableMessage } from "../../src/adapters/nats/message-handlers.js";
import type { MarketNotice } from "../../src/domain/consumed.js";
import { TradingUnavailable } from "../../src/usecases/errors.js";
import type { EventOutcome, ReactToMarketEventUseCase } from "../../src/usecases/use-cases.js";
import { EVENT_1, MARKET_1, RecordingLogger, TENANT_A } from "../support/fakes.js";

const OPENED = {
  specversion: "1.0",
  id: EVENT_1,
  type: "si.chance.markets.MarketOpened.v1",
  subject: `market/${MARKET_1}`,
  tenantid: TENANT_A,
  data: { question: "not for the log" },
};

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

/** A reaction that ends as the test says and notes what it was asked. */
function reacting(end: EventOutcome | Error) {
  const notices: MarketNotice[] = [];
  const react: ReactToMarketEventUseCase = {
    execute: (notice) => {
      notices.push(notice);
      return end instanceof Error ? Promise.reject(end) : Promise.resolve(end);
    },
  };
  return { react, notices };
}

describe("handleMarketMessage", () => {
  it.each<EventOutcome>([
    { kind: "quoted", tradeSequence: 0, offers: 6, attempts: 1 },
    { kind: "unchanged", tradeSequence: 0 },
    { kind: "stopped", reason: "resolved" },
    { kind: "contended", attempts: 5 },
    { kind: "refused", status: 400, code: "validation_failed", detail: "bad" },
    { kind: "not_found" },
    { kind: "disabled" },
    { kind: "before_start" },
    { kind: "market_ended" },
  ])("acknowledges an event that ends as $kind", async (outcome) => {
    const { react, notices } = reacting(outcome);

    await expect(handleMarketMessage(bytes(OPENED), react, new RecordingLogger())).resolves.toEqual({ kind: "ack" });

    expect(notices).toMatchObject([{ kind: "market_opened", marketId: MARKET_1 }]);
  });

  it("asks for another delivery while the market cannot be quoted yet", async () => {
    const { react } = reacting({ kind: "not_ready", reason: "no_starting_price" });

    await expect(handleMarketMessage(bytes(OPENED), react, new RecordingLogger())).resolves.toEqual({ kind: "nak", reason: "no_starting_price" });
  });

  it("asks for another delivery when the run fails, and logs the error", async () => {
    const logger = new RecordingLogger();
    const error = new TradingUnavailable("trading cannot answer");

    const result = await handleMarketMessage(bytes(OPENED), reacting(error).react, logger);

    expect(result).toEqual({ kind: "nak", reason: "TradingUnavailable" });
    expect(logger.lines).toMatchObject([{ level: "warn", fields: { marketId: MARKET_1, eventId: EVENT_1, err: error } }]);
    expect(JSON.stringify(logger.lines)).not.toContain("not for the log");
  });

  it.each([
    ["no JSON", "{not json", "warn"],
    ["empty", "", "warn"],
    ["no CloudEvent", { hello: "world" }, "warn"],
    ["of a type that cannot be turned into a string", { ...OPENED, type: { toString: 1 } }, "warn"],
    ["of another type", { ...OPENED, type: "si.chance.trading.MarketSettled.v1" }, "info"],
  ])("acknowledges a message that is %s and makes no run", async (_what, body, level) => {
    const logger = new RecordingLogger();
    const { react, notices } = reacting({ kind: "market_ended" });

    await expect(handleMarketMessage(bytes(body), react, logger)).resolves.toEqual({ kind: "ack" });

    expect(notices).toEqual([]);
    expect(logger.lines.map((line) => line.level)).toEqual([level]);
    expect(JSON.stringify(logger.lines)).not.toContain("not for the log");
  });
});

/** A message that notes how it was settled. */
function messageOf(deliveryCount: number) {
  const settled: string[] = [];
  const message: SettleableMessage = {
    subject: `chance.markets.MarketOpened.${TENANT_A}`,
    seq: 12,
    info: { deliveryCount },
    ack: () => void settled.push("ack"),
    nak: (millis) => void settled.push(`nak ${millis}`),
  };
  return { message, settled };
}

describe("settleMessage", () => {
  const failed: HandleResult = { kind: "nak", reason: "TradingUnavailable" };
  const options = (logger = new RecordingLogger()) => ({ logger, stream: "MARKETS", giveUpAfter: 5, nakDelayMs: 5000 });

  it("acknowledges an ack", () => {
    const { message, settled } = messageOf(9);

    expect(settleMessage(message, { kind: "ack" }, options())).toBe("acked");
    expect(settled).toEqual(["ack"]);
  });

  it.each([1, 4])("asks for delivery %s again after the delay", (deliveries) => {
    const { message, settled } = messageOf(deliveries);

    expect(settleMessage(message, failed, options())).toBe("naked");
    expect(settled).toEqual(["nak 5000"]);
  });

  it.each([5, 6])("gives a failing message up at delivery %s, with an error", (deliveries) => {
    const logger = new RecordingLogger();
    const { message, settled } = messageOf(deliveries);

    expect(settleMessage(message, failed, options(logger))).toBe("given_up");
    expect(settled).toEqual(["ack"]);
    expect(logger.lines).toMatchObject([{ level: "error", fields: { stream: "MARKETS", streamSequence: 12, deliveries, reason: "TradingUnavailable" } }]);
  });
});
