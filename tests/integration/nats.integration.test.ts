import { createConnection, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { GenericContainer, Wait } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { JetStreamConsumer, MARKETS_CONSUMER, TRADING_CONSUMER } from "../../src/adapters/nats/jetstream-consumer.js";
import type { ConsumerSpec, JetStreamConsumerOptions } from "../../src/adapters/nats/jetstream-consumer.js";
import type { HandleResult } from "../../src/adapters/nats/message-handlers.js";
import { RecordingLogger, TENANT_A } from "../support/fakes.js";

// Needs a running Docker daemon: `npm run test:integration`. The streams belong to markets and trading, so each test
// creates the ones it needs as their publishers would.

const DURABLE = "market-maker";
const GIVEN_UP = "An event failed too many deliveries and is given up; the periodic check quotes its market";
const OPENED = `chance.markets.MarketOpened.${TENANT_A}`;

let container: StartedTestContainer;
let server: { host: string; port: number };
let url: string;
let connection: NatsConnection;
let manager: JetStreamManager;
let publisher: JetStreamClient;

beforeAll(async () => {
  container = await new GenericContainer("nats:2.15.2-alpine")
    .withCommand(["--jetstream"])
    .withExposedPorts(4222)
    .withWaitStrategy(Wait.forLogMessage(/Server is ready/))
    .start();
  server = { host: container.getHost(), port: container.getMappedPort(4222) };
  url = `nats://${server.host}:${String(server.port)}`;
  connection = await connect({ servers: url, waitOnFirstConnect: true });
  manager = await jetstreamManager(connection);
  publisher = jetstream(connection);
});

afterAll(async () => {
  await connection?.drain().catch(() => undefined);
  await container?.stop();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("the condition did not hold in time");
    await sleep(20);
  }
}

const createStream = (spec: ConsumerSpec): Promise<unknown> =>
  manager.streams.add({ name: spec.stream, subjects: [`chance.${spec.stream.toLowerCase()}.>`] });

const publish = (body: string, subject = OPENED): Promise<unknown> => publisher.publish(subject, new TextEncoder().encode(body));

const consumerInfo = (spec: ConsumerSpec) => manager.consumers.info(spec.stream, DURABLE);

/** Nothing is left to deliver and everything delivered was acknowledged. */
const settled = (spec: ConsumerSpec) => async (): Promise<boolean> => {
  const { num_pending, num_ack_pending } = await consumerInfo(spec);
  return num_pending === 0 && num_ack_pending === 0;
};

/** Records the bodies it is given; a body can be held until it is released, or answered with a nak a number of times. */
class ScriptedHandler {
  readonly bodies: string[] = [];
  private readonly held = new Map<string, { promise: Promise<void>; release: () => void }>();
  private readonly failures = new Map<string, number>();

  hold(body: string): void {
    let release = (): void => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.held.set(body, { promise, release });
  }

  release(body: string): void {
    this.held.get(body)?.release();
  }

  releaseAll(): void {
    for (const { release } of this.held.values()) release();
  }

  fail(body: string, times: number): void {
    this.failures.set(body, times);
  }

  readonly handle = async (data: Uint8Array): Promise<HandleResult> => {
    const body = new TextDecoder().decode(data);
    this.bodies.push(body);
    await this.held.get(body)?.promise;
    const left = this.failures.get(body) ?? 0;
    if (left === 0) return { kind: "ack" };
    this.failures.set(body, left - 1);
    return { kind: "nak", reason: "trading is down" };
  };
}

/** A TCP relay to the broker that a test can cut and restore. */
async function startRelay() {
  const sockets = new Set<Socket>();
  let open = true;
  const relay = createServer((client) => {
    if (!open) {
      client.destroy();
      return;
    }
    const upstream = createConnection(server);
    const destroy = (): void => {
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", destroy);
      socket.on("close", destroy);
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const cut = (): void => {
    open = false;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };
  return {
    url: `nats://127.0.0.1:${String((relay.address() as AddressInfo).port)}`,
    cut,
    restore: (): void => {
      open = true;
    },
    close: async (): Promise<void> => {
      cut();
      await new Promise((resolve) => relay.close(resolve));
    },
  };
}

describe("JetStreamConsumer", () => {
  let handler: ScriptedHandler;
  let logger: RecordingLogger;
  let started: JetStreamConsumer[];

  beforeEach(async () => {
    // Deleting a stream deletes its consumers, so every test begins without either.
    for await (const stream of manager.streams.list()) await manager.streams.delete(stream.config.name);
    handler = new ScriptedHandler();
    logger = new RecordingLogger();
    started = [];
  });

  afterEach(async () => {
    // stop() waits for the message in hand, also in a test that failed while holding it.
    handler.releaseAll();
    await Promise.all(started.map((consumer) => consumer.stop()));
  });

  const start = (spec: ConsumerSpec, options: Partial<JetStreamConsumerOptions> = {}): JetStreamConsumer => {
    const consumer = new JetStreamConsumer({ url, spec, handle: handler.handle, logger, nakDelayMs: 50, reconnectDelayMs: 50, ...options });
    started.push(consumer);
    consumer.start();
    return consumer;
  };

  /** Waits for the n-th time a consumer began to consume: a new durable consumer only gets what is published later. */
  const consuming = (times = 1, timeoutMs?: number): Promise<void> =>
    waitUntil(() => logger.messages("info").filter((message) => message === "Consuming events").length >= times, timeoutMs);

  describe("the durable consumer", () => {
    it.each([MARKETS_CONSUMER, TRADING_CONSUMER])("is created on $stream with explicit acks and new events only", async (spec) => {
      await createStream(spec);

      start(spec);
      await consuming();

      const { config } = await consumerInfo(spec);
      expect(config).toMatchObject({
        durable_name: DURABLE,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: DeliverPolicy.New,
        ack_wait: nanos(30_000),
        max_ack_pending: 10,
        max_deliver: -1,
      });
      expect(config.filter_subjects ?? [config.filter_subject]).toEqual(spec.filterSubjects);
    });

    it("is brought to these settings when it exists, and keeps its deliver policy", async () => {
      await createStream(MARKETS_CONSUMER);
      await manager.consumers.add(MARKETS_CONSUMER.stream, {
        durable_name: DURABLE,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: DeliverPolicy.All,
        filter_subject: "chance.markets.MarketOpened.*",
        ack_wait: nanos(5000),
        max_ack_pending: 100,
      });
      await publish("written before the bot started");

      start(MARKETS_CONSUMER);
      await waitUntil(() => handler.bodies.length === 1);

      const { config } = await consumerInfo(MARKETS_CONSUMER);
      expect(config).toMatchObject({ ack_wait: nanos(30_000), max_ack_pending: 10, deliver_policy: DeliverPolicy.All });
      expect(config.filter_subjects).toEqual(MARKETS_CONSUMER.filterSubjects);
      expect(handler.bodies).toEqual(["written before the bot started"]);
    });

    it("gets the events published after it was created, and only those of its filters", async () => {
      await createStream(MARKETS_CONSUMER);
      await publish("too early");

      start(MARKETS_CONSUMER);
      await consuming();
      await publish("another type", `chance.markets.MarketCreated.${TENANT_A}`);
      await publish("opened");
      await waitUntil(() => handler.bodies.length === 1);
      await waitUntil(settled(MARKETS_CONSUMER));

      expect(handler.bodies).toEqual(["opened"]);
    });
  });

  describe("a message", () => {
    it("is acknowledged only after its run", async () => {
      await createStream(MARKETS_CONSUMER);
      handler.hold("run");
      start(MARKETS_CONSUMER);
      await consuming();

      await publish("run");
      await waitUntil(() => handler.bodies.length === 1);

      expect(await consumerInfo(MARKETS_CONSUMER)).toMatchObject({ num_ack_pending: 1, ack_floor: { stream_seq: 0 } });
      handler.release("run");
      await waitUntil(settled(MARKETS_CONSUMER));
      expect((await consumerInfo(MARKETS_CONSUMER)).ack_floor.stream_seq).toBe(1);
    });

    it("is kept in progress past the ack wait, while the ones behind it stay on the broker", async () => {
      await createStream(MARKETS_CONSUMER);
      handler.hold("first");
      start(MARKETS_CONSUMER, { ackWaitMs: 1500, workingIntervalMs: 300 });
      await consuming();

      await publish("first");
      await waitUntil(() => handler.bodies.length === 1);
      // The broker hands an overdue message to whoever asks next, so another replica asks.
      const replica = await publisher.consumers.get(MARKETS_CONSUMER.stream, DURABLE);
      expect(await replica.next({ expires: 3000 })).toBeNull();
      await publish("second");
      await waitUntil(async () => (await consumerInfo(MARKETS_CONSUMER)).num_pending === 1);

      expect(await consumerInfo(MARKETS_CONSUMER)).toMatchObject({
        num_ack_pending: 1,
        num_pending: 1,
        num_redelivered: 0,
        delivered: { consumer_seq: 1 },
      });
      handler.release("first");
      await waitUntil(settled(MARKETS_CONSUMER));
      expect(handler.bodies).toEqual(["first", "second"]);
      expect((await consumerInfo(MARKETS_CONSUMER)).delivered.consumer_seq).toBe(2);
    });

    it("comes again after a failure and is acknowledged when its fifth delivery succeeds", async () => {
      await createStream(TRADING_CONSUMER);
      handler.fail("flaky", 4);
      start(TRADING_CONSUMER);
      await consuming();

      await publish("flaky", `chance.trading.TradeExecuted.${TENANT_A}`);
      await waitUntil(() => handler.bodies.length === 5);
      await waitUntil(settled(TRADING_CONSUMER));

      expect(logger.messages("error")).toEqual([]);
    });

    it("is given up and acknowledged when its fifth delivery fails too", async () => {
      await createStream(MARKETS_CONSUMER);
      handler.fail("poison", Number.POSITIVE_INFINITY);
      start(MARKETS_CONSUMER);
      await consuming();

      await publish("poison");
      await publish("next");
      await waitUntil(() => logger.messages("error").includes(GIVEN_UP));
      await waitUntil(settled(MARKETS_CONSUMER));
      await sleep(500);

      expect(handler.bodies.filter((body) => body === "poison")).toHaveLength(5);
      expect(handler.bodies).toContain("next");
      expect(logger.lines.find((line) => line.message === GIVEN_UP)?.fields).toMatchObject({ stream: "MARKETS", streamSequence: 1, deliveries: 5 });
    });

    it("in hand is finished and acknowledged before stop() returns", async () => {
      await createStream(MARKETS_CONSUMER);
      handler.hold("slow");
      const consumer = start(MARKETS_CONSUMER);
      await consuming();
      await publish("slow");
      await waitUntil(() => handler.bodies.length === 1);

      let stopped = false;
      const stopping = consumer.stop().then(() => {
        stopped = true;
      });
      await sleep(300);
      expect(stopped).toBe(false);
      handler.release("slow");
      await stopping;

      expect(consumer.isConsuming()).toBe(false);
      await waitUntil(settled(MARKETS_CONSUMER));
    });
  });

  describe("a failure of the broker", () => {
    it("waits for a stream that does not exist yet", async () => {
      const consumer = start(MARKETS_CONSUMER);
      await waitUntil(() => logger.messages("warn").includes("The MARKETS stream does not exist yet; trying again"));
      expect(consumer.isConsuming()).toBe(false);

      await createStream(MARKETS_CONSUMER);
      await consuming();
      await publish("late");
      await waitUntil(() => handler.bodies.length === 1);

      expect(consumer.isConsuming()).toBe(true);
    });

    // The server may tell a waiting pull only through missed heartbeats, hence the long waits.
    it.each([
      ["consumer", () => manager.consumers.delete(MARKETS_CONSUMER.stream, DURABLE)],
      [
        "stream",
        async () => {
          await manager.streams.delete(MARKETS_CONSUMER.stream);
          await createStream(MARKETS_CONSUMER);
        },
      ],
    ])("creates the consumer again when the %s is deleted", { timeout: 90_000 }, async (_what, remove) => {
      await createStream(MARKETS_CONSUMER);
      const consumer = start(MARKETS_CONSUMER);
      await consuming();

      await remove();
      await consuming(2, 60_000);
      await publish("after");
      await waitUntil(() => handler.bodies.length === 1);

      expect(consumer.isConsuming()).toBe(true);
      expect((await consumerInfo(MARKETS_CONSUMER)).config.deliver_policy).toBe(DeliverPolicy.New);
    });

    it("creates a consumer again that vanished while a message was in hand, for the events published from then on", async () => {
      await createStream(MARKETS_CONSUMER);
      handler.hold("in hand");
      const consumer = start(MARKETS_CONSUMER);
      await consuming();
      await publish("in hand");
      await waitUntil(() => handler.bodies.length === 1);

      // Gone before the next message is asked for, so nobody answers that request.
      await manager.consumers.delete(MARKETS_CONSUMER.stream, DURABLE);
      await publish("while there was none");
      handler.release("in hand");
      await consuming(2);
      await publish("after");
      await waitUntil(() => handler.bodies.includes("after"));
      await waitUntil(settled(MARKETS_CONSUMER));

      // The periodic check covers the market of the event between the two consumers.
      expect(handler.bodies).toEqual(["in hand", "after"]);
      expect(consumer.isConsuming()).toBe(true);
    });

    it("reports a lost connection and consumes again after the client reconnected", async () => {
      await createStream(MARKETS_CONSUMER);
      const relay = await startRelay();
      try {
        const consumer = start(MARKETS_CONSUMER, { url: relay.url });
        await consuming();

        relay.cut();
        await waitUntil(() => !consumer.isConsuming());
        relay.restore();
        await waitUntil(() => consumer.isConsuming(), 30_000);
        await publish("after the outage");
        await waitUntil(() => handler.bodies.length === 1, 30_000);

        expect(logger.messages("info")).toContain("Reconnected to NATS");
      } finally {
        handler.releaseAll();
        await Promise.all(started.map((consumer) => consumer.stop()));
        await relay.close();
      }
    });
  });
});
