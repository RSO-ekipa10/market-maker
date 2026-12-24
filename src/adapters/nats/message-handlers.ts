import { readMarketNotice } from "../../domain/consumed.js";
import type { Logger } from "../../usecases/ports.js";
import type { EventOutcome, ReactToMarketEventUseCase } from "../../usecases/use-cases.js";

// What a consumer does with one message, without any NATS type, so that the rules are tested on their own. The bot keeps
// no inbox and nothing is lost by giving an event up: the periodic check quotes every open market again.

/** Acknowledge the message, or ask the broker to deliver it again later. */
export type HandleResult = { kind: "ack" } | { kind: "nak"; reason: string };

const ACK: HandleResult = { kind: "ack" };

function parseJson(data: Uint8Array): { body: unknown } | null {
  try {
    return { body: JSON.parse(new TextDecoder().decode(data)) as unknown };
  } catch {
    return null;
  }
}

/**
 * Handles one message body of the MARKETS or TRADING stream. A message the bot cannot use is logged and acknowledged,
 * since another delivery would change nothing. A run that failed, or a market that cannot be quoted yet, asks for
 * another delivery; every other outcome is final. The body is never logged.
 */
export async function handleMarketMessage(data: Uint8Array, react: ReactToMarketEventUseCase, logger: Logger): Promise<HandleResult> {
  const parsed = parseJson(data);
  if (parsed === null) {
    logger.warn({ bytes: data.byteLength }, "A message is not JSON; it is acknowledged and skipped");
    return ACK;
  }
  const notice = readMarketNotice(parsed.body);
  if (notice.kind === "ignored") {
    const { eventId, reason, otherType } = notice;
    logger[otherType ? "info" : "warn"]({ eventId, reason }, "A message is not an event the bot can use; it is acknowledged and skipped");
    return ACK;
  }

  const { marketId, tenantId, eventId, eventType, correlationId, tradeSequence } = notice;
  const fields = { marketId, tenantId, eventId, eventType, correlationId, tradeSequence };
  let outcome: EventOutcome;
  try {
    outcome = await react.execute(notice);
  } catch (error) {
    logger.warn({ ...fields, err: error }, "A market event could not be processed; it will be delivered again");
    return { kind: "nak", reason: error instanceof Error ? error.name : "unknown" };
  }
  // A backlog after an outage is long and says nothing.
  logger[outcome.kind === "before_start" ? "debug" : "info"]({ ...fields, outcome: outcome.kind }, "A market event was handled");
  // trading has not recorded the funding or the starting price yet; a little later it may have.
  return outcome.kind === "not_ready" ? { kind: "nak", reason: outcome.reason } : ACK;
}

/** What settleMessage needs of a JetStream message; a `JsMsg` fits. */
export interface SettleableMessage {
  subject: string;
  /** The stream sequence. */
  seq: number;
  info: { deliveryCount: number };
  ack(): void;
  nak(millis?: number): void;
}

export interface SettleOptions {
  logger: Logger;
  /** MARKETS or TRADING, for the log. */
  stream: string;
  /** The delivery number at which a failing message is given up. */
  giveUpAfter: number;
  nakDelayMs: number;
}

/**
 * Carries out a handler's result. A nak asks for another delivery after `nakDelayMs`, unless this was delivery
 * `giveUpAfter` or later: then the message is logged and acknowledged, so one event is not retried for ever.
 */
export function settleMessage(message: SettleableMessage, result: HandleResult, options: SettleOptions): "acked" | "naked" | "given_up" {
  if (result.kind === "ack") {
    message.ack();
    return "acked";
  }
  const { logger, stream, giveUpAfter, nakDelayMs } = options;
  const deliveries = message.info.deliveryCount;
  if (deliveries < giveUpAfter) {
    message.nak(nakDelayMs);
    return "naked";
  }
  logger.error(
    { stream, streamSequence: message.seq, subject: message.subject, deliveries, reason: result.reason },
    "An event failed too many deliveries and is given up; the periodic check quotes its market",
  );
  message.ack();
  return "given_up";
}
