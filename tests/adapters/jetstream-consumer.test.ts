import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JetStreamConsumer, MARKETS_CONSUMER } from "../../src/adapters/nats/jetstream-consumer.js";
import { FakeNats } from "../support/fake-nats.js";
import { RecordingLogger } from "../support/fakes.js";
import { ownPorts } from "../support/ports.js";

// Which failures count as the broker refusing a consumer, against a stand-in for the broker; tests/integration has a
// real one.

// How long these take is up to a busy machine; only a test that hangs gets this far.
const PATIENT = { timeout: 15_000, interval: 5 };
vi.setConfig({ testTimeout: 40_000 });

const REFUSED = { code: 400, err_code: 10_148, description: "consumer already exists" };

describe("the consumer the broker refuses", () => {
  let own: Awaited<ReturnType<typeof ownPorts>>;
  let broker: FakeNats;
  let logger: RecordingLogger;
  let consumer: JetStreamConsumer;
  let handled: number;

  beforeAll(async () => {
    own = await ownPorts();
  });
  afterAll(() => own.release());
  beforeEach(() => {
    broker = new FakeNats(own.ports[0] as number);
    broker.addStream("MARKETS");
    logger = new RecordingLogger();
    handled = 0;
  });
  afterEach(async () => {
    await consumer.stop();
    await broker.down();
  });

  function consume(url: string): void {
    consumer = new JetStreamConsumer({
      url,
      spec: MARKETS_CONSUMER,
      handle: () => Promise.resolve({ kind: "ack" as const }).finally(() => handled++),
      logger,
      reconnectDelayMs: 5,
    });
    consumer.start();
  }
  const publish = () => broker.publish("MARKETS", "chance.markets.MarketOpened.x", {});
  const eventually = (expectations: () => void) => vi.waitFor(expectations, PATIENT);
  const warnings = () => logger.messages("warn");
  const moreWarnings = async () => {
    const before = warnings().length;
    await eventually(() => expect(warnings().length).toBeGreaterThan(before + 2));
  };

  it("is untried until the first attempt has ended, also one that found no broker", async () => {
    broker = new FakeNats(own.ports[0] as number);
    consume(broker.url);
    expect(consumer.untried()).toBe(true);

    await eventually(() => expect(consumer.untried()).toBe(false));
    expect(consumer.refused()).toBe(false);
  });

  it("is tried once the broker has taken it", async () => {
    consume(await broker.up());
    await eventually(() => expect(consumer.isConsuming()).toBe(true));
    expect(consumer.untried()).toBe(false);
  });

  it("says so until the broker takes it", async () => {
    broker.creationError = REFUSED;
    consume(await broker.up());
    await eventually(() => expect(consumer.refused()).toBe(true));

    broker.creationError = null;
    await eventually(() => expect(consumer.refused()).toBe(false));
    expect(consumer.isConsuming()).toBe(true);
  });

  it("does not call it a refusal when the broker is away or busy, or the stream is missing", async () => {
    broker = new FakeNats(own.ports[0] as number);
    consume(broker.url);
    await moreWarnings();
    expect(consumer.refused()).toBe(false);

    // There, without the stream.
    await broker.up();
    await eventually(() => expect(warnings()).toContain("The MARKETS stream does not exist yet; trying again"));
    expect(consumer.refused()).toBe(false);

    broker.creationError = { code: 503, err_code: 10_008, description: "JetStream system temporarily unavailable" };
    broker.addStream("MARKETS");
    await eventually(() => expect(warnings()).toContain("The MARKETS consumer failed; trying again"));
    await moreWarnings();
    expect(consumer.refused()).toBe(false);
  });

  it("does not call it a refusal once it has read", async () => {
    consume(await broker.up());
    await eventually(() => expect(consumer.isConsuming()).toBe(true));
    publish();
    await eventually(() => expect(handled).toBe(1));

    // Refused as a client, it gives up its connection and sets the consumer up anew.
    await broker.down();
    broker.refusing = true;
    broker.creationError = REFUSED;
    await broker.up();
    await moreWarnings();
    let asked = 0;
    broker.onRequest = (subject) => void (asked += subject.includes("CREATE.MARKETS") ? 1 : 0);
    broker.refusing = false;
    await eventually(() => expect(asked).toBeGreaterThan(2));
    expect(consumer.refused()).toBe(false);
  });
});
