import { AckPolicy, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { ConsumerMessages, JetStreamManager, JsMsg } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Logger } from "../../usecases/ports.js";
import { processInTrace } from "../tracing/consumed.js";
import type { Handling } from "../tracing/consumed.js";
import { settleMessage } from "./message-handlers.js";
import type { HandleResult } from "./message-handlers.js";

/** One durable consumer of another service's stream. */
export interface ConsumerSpec {
  stream: string;
  filterSubjects: string[];
}

export const MARKETS_CONSUMER: ConsumerSpec = {
  stream: "MARKETS",
  filterSubjects: ["chance.markets.MarketOpened.*", "chance.markets.MarketClosed.*", "chance.markets.MarketResolved.*"],
};

export const TRADING_CONSUMER: ConsumerSpec = { stream: "TRADING", filterSubjects: ["chance.trading.TradeExecuted.*"] };

/** The broker keeps the position of each consumer under this name, across restarts. */
const DURABLE_NAME = "market-maker";
const MAX_ACK_PENDING = 10;
/** After this many deliveries a failing event is given up; the periodic check quotes its market anyway. */
const GIVE_UP_AFTER_DELIVERIES = 5;
const CONNECT_TIMEOUT_MS = 5000;

export interface JetStreamConsumerOptions {
  logger: Logger;
  url: string;
  spec: ConsumerSpec;
  /** Applies one message body; "ack" only after the work it asks for has ended. */
  handle: (data: Uint8Array, handling: Handling) => Promise<HandleResult>;
  /** How long the broker waits for an ack before it delivers again. Default 30 s. */
  ackWaitMs?: number;
  /** How often the broker hears that a message is still in progress. Default 10 s; well under the ack wait. */
  workingIntervalMs?: number;
  /** Delay of the next delivery after a failure. Default 5 s. */
  nakDelayMs?: number;
  /** Wait before setting up again after a failure, or while the stream does not exist yet. Default 5 s. */
  reconnectDelayMs?: number;
}

const apiCodeOf = (error: unknown): number | null => (error instanceof JetStreamApiError ? error.apiError().err_code : null);

/** The broker is there and does not take what this version asks for. With a 5xx it is only busy or still starting. */
const isRefusal = (error: unknown): boolean =>
  error instanceof JetStreamApiError && error.apiError().err_code !== JetStreamApiCodes.StreamNotFound && error.apiError().code < 500;

/**
 * The trace that a message names; null without one, and with two, of which neither is sure. The client reads the headers
 * only when they are asked for, and throws over a block it cannot read: such a message is handled like one without.
 */
function traceparentOf(message: JsMsg): string | null {
  try {
    const [traceparent, ...others] = message.headers?.values("traceparent") ?? [];
    return others.length === 0 ? (traceparent ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * A durable pull consumer of a stream of another service, created or brought to these settings on every connect. A new
 * one starts at the events published from then on: what came before is covered by the check of all open markets. An
 * existing one goes on where it stopped.
 *
 * The bot starts and runs without it: a stream that is not there yet (its publisher may start later), a refused
 * connection or a failed consumer is logged and tried again. Messages are handled one at a time and pulled one at a
 * time, so none waits in the client while its ack wait runs out. stop() finishes the message in hand.
 */
export class JetStreamConsumer {
  private nc: NatsConnection | null = null;
  private loop: Promise<void> | null = null;
  private stopping = false;
  private messages: ConsumerMessages | null = null;
  private wakeUp: (() => void) | null = null;
  /** Between a "disconnect" and a "reconnect" of the connection; the client reconnects by itself. */
  private linkDown = false;
  private outcome: "read" | "refused" | "failed" | null = null;

  constructor(private readonly options: JetStreamConsumerOptions) {}

  get stream(): string {
    return this.options.spec.stream;
  }

  /** Whether the first attempt to read has yet to end: until then nobody knows that the broker does not refuse it. */
  untried(): boolean {
    return this.outcome === null;
  }

  /**
   * Whether the broker has refused it since the start and it has not read once: a fault of this version, which must not
   * pass for one that works. Once it has read, this stays false, whatever comes later.
   */
  refused(): boolean {
    return this.outcome === "refused";
  }

  /** Returns at once and never throws. */
  start(): void {
    if (this.loop) return;
    this.stopping = false;
    this.loop = this.keepConsuming();
  }

  /** Waits for the message in progress, then closes the connection. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wakeUp?.();
    this.messages?.stop();
    await this.loop;
    this.loop = null;
    const { nc } = this;
    this.nc = null;
    if (nc && !nc.isClosed()) await nc.drain().catch(() => undefined);
  }

  /** True while the broker is reachable and messages are being consumed; readiness reports it. */
  isConsuming(): boolean {
    return this.messages !== null && !this.linkDown && this.nc !== null && !this.nc.isClosed();
  }

  private async keepConsuming(): Promise<void> {
    const { logger, spec } = this.options;
    const fields = { stream: spec.stream, durable: DURABLE_NAME };
    let failures = 0;
    while (!this.stopping) {
      try {
        await this.consumeOnce(() => {
          failures = 0;
          this.outcome = "read";
        });
        if (!this.stopping) logger.warn(fields, `The ${spec.stream} consumer ended; trying again`);
      } catch (error) {
        failures += 1;
        if (isRefusal(error) && this.outcome !== "read") this.outcome = "refused";
        else this.outcome ??= "failed";
        const what = apiCodeOf(error) === JetStreamApiCodes.StreamNotFound ? `The ${spec.stream} stream does not exist yet` : `The ${spec.stream} consumer failed`;
        logger.warn({ ...fields, attempt: failures, err: error }, `${what}; trying again`);
      }
      if (!this.stopping) await this.pause(this.options.reconnectDelayMs ?? 5000);
    }
  }

  /** Sets the consumer up, then handles messages until the iteration ends or stop() is called. */
  private async consumeOnce(consuming: () => void): Promise<void> {
    const { logger, spec } = this.options;
    const nc = await this.connection();
    await this.ensureConsumer(await jetstreamManager(nc));
    const consumer = await jetstream(nc).consumers.get(spec.stream, DURABLE_NAME);
    // By default consume() waits silently for a deleted consumer or stream to come back, and nothing would create it
    // again. With abort_on_missing_resource the iteration ends and the next round does.
    const messages = await consumer.consume({ max_messages: 1, abort_on_missing_resource: true });
    this.messages = messages;
    void this.endWhenNobodyAnswers(messages);
    // stop() may have run during the setup, when there was nothing to stop yet.
    if (this.stopping) messages.stop();
    consuming();
    logger.info({ stream: spec.stream, durable: DURABLE_NAME, filters: spec.filterSubjects }, "Consuming events");
    try {
      for await (const message of messages) {
        // The quote run, the log lines and the acknowledgement all belong to the trace that the message names.
        await processInTrace({ subject: message.subject, traceparent: traceparentOf(message) }, (handling) => this.process(message, handling));
      }
    } finally {
      this.messages = null;
    }
  }

  /**
   * A consumer that vanished while a message was handled is not there for the next request. The client then asks again at
   * once and for ever, and each answer passes for a sign of life; so the reading ends here and the loop makes it again.
   */
  private async endWhenNobodyAnswers(messages: ConsumerMessages): Promise<void> {
    for await (const { type } of messages.status()) {
      if (type === "no_responders") messages.stop(new Error("Nobody answers for the consumer; it is gone"));
    }
  }

  private async process(message: JsMsg, handling: Handling): Promise<void> {
    const { handle, logger, spec } = this.options;
    // A quote run with retries can outlast the ack wait. A publish on a lost connection is dropped, not thrown.
    const working = setInterval(() => {
      if (!this.nc?.isClosed()) message.working();
    }, this.options.workingIntervalMs ?? 10_000);
    try {
      const result = await handle(message.data, handling);
      settleMessage(message, result, { logger, stream: spec.stream, giveUpAfter: GIVE_UP_AFTER_DELIVERIES, nakDelayMs: this.options.nakDelayMs ?? 5000 });
    } finally {
      clearInterval(working);
    }
  }

  private async connection(): Promise<NatsConnection> {
    if (this.nc && !this.nc.isClosed()) return this.nc;
    const { url, spec } = this.options;
    const nc = await connect({ servers: url, name: `market-maker-${spec.stream.toLowerCase()}`, timeout: CONNECT_TIMEOUT_MS, maxReconnectAttempts: -1 });
    this.nc = nc;
    this.linkDown = false;
    void this.watchLink(nc);
    return nc;
  }

  /** Ends when the connection is closed. */
  private async watchLink(nc: NatsConnection): Promise<void> {
    const { logger, spec } = this.options;
    for await (const { type } of nc.status()) {
      if (type === "disconnect") {
        this.linkDown = true;
        logger.warn({ stream: spec.stream }, "The connection to NATS was lost; reconnecting");
      } else if (type === "reconnect") {
        this.linkDown = false;
        logger.info({ stream: spec.stream }, "Reconnected to NATS");
      }
    }
  }

  private async ensureConsumer(manager: JetStreamManager): Promise<void> {
    const { stream, filterSubjects } = this.options.spec;
    // The broker refuses filter_subject and filter_subjects together, and an update merges into what is stored, so the
    // key that is not used is set to undefined explicitly.
    const filter =
      filterSubjects.length === 1
        ? { filter_subject: filterSubjects[0], filter_subjects: undefined }
        : { filter_subject: undefined, filter_subjects: filterSubjects };
    const settings = { ack_wait: nanos(this.options.ackWaitMs ?? 30_000), max_ack_pending: MAX_ACK_PENDING, max_deliver: -1, ...filter };
    try {
      await manager.consumers.info(stream, DURABLE_NAME);
    } catch (error) {
      // A missing stream throws here as well; the loop logs it and tries again.
      if (apiCodeOf(error) !== JetStreamApiCodes.ConsumerNotFound) throw error;
      await manager.consumers.add(stream, { ...settings, durable_name: DURABLE_NAME, ack_policy: AckPolicy.Explicit, deliver_policy: DeliverPolicy.New });
      return;
    }
    await manager.consumers.update(stream, DURABLE_NAME, settings);
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        this.wakeUp = null;
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.wakeUp = end;
    });
  }
}
