// The events the bot consumes, read as notifications (ADR-041). Every quote run reads the bot's book from trading again,
// so only CloudEvent attributes matter here and no business field of `data` decides anything. The one field of `data`
// read is TradeExecuted's trade sequence, for the log. Unknown fields are ignored. The publishers' schemas are copied to
// contracts/external.

const NOTICE_TYPES = {
  "si.chance.markets.MarketOpened.v1": "market_opened",
  "si.chance.markets.MarketClosed.v1": "market_closed",
  "si.chance.markets.MarketResolved.v1": "market_resolved",
  "si.chance.trading.TradeExecuted.v1": "trade_executed",
} as const;

export type NoticeType = keyof typeof NOTICE_TYPES;
export type NoticeKind = (typeof NOTICE_TYPES)[NoticeType];

export const CONSUMED_TYPES = Object.keys(NOTICE_TYPES) as NoticeType[];

/** One consumed event, reduced to what the bot uses. Ids are lower case. */
export interface MarketNotice {
  kind: NoticeKind;
  eventType: NoticeType;
  eventId: string;
  tenantId: string;
  marketId: string;
  correlationId: string | null;
  /** When the publisher wrote it; null when the event carries no date-time, and then it never counts as old. */
  time: Date | null;
  /** TradeExecuted's `data.tradeSequence`, only for the log. */
  tradeSequence: number | null;
}

/** A message the bot does nothing with. */
export interface IgnoredMessage {
  kind: "ignored";
  eventId: string | null;
  reason: string;
  /** True for a well-formed CloudEvent of a type the bot does not act on, which is nothing to warn about. */
  otherType: boolean;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MARKET_SUBJECT = /^market\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;
/** It goes into every log line of the event and its quote run, so anything longer or stranger counts as missing. */
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** A type is another service's string and goes into the log. */
const LOGGED_TYPE_LENGTH = 100;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNoticeType = (value: string): value is NoticeType => Object.hasOwn(NOTICE_TYPES, value);
const uuidOf = (value: unknown): string | null => (typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null);

function timeOf(value: unknown): Date | null {
  if (typeof value !== "string" || !DATE_TIME.test(value)) return null;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time;
}

function tradeSequenceOf(data: unknown): number | null {
  const sequence = isObject(data) ? data["tradeSequence"] : undefined;
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null;
}

/** Reads a parsed message body of the MARKETS or TRADING stream. It never throws, whatever the body holds. */
export function readMarketNotice(body: unknown): MarketNotice | IgnoredMessage {
  const eventId = isObject(body) ? uuidOf(body["id"]) : null;
  const ignored = (reason: string, otherType = false): IgnoredMessage => ({ kind: "ignored", eventId, reason, otherType });

  if (!isObject(body) || body["specversion"] !== "1.0") return ignored("not a CloudEvent 1.0");
  const type = body["type"];
  if (typeof type !== "string") return ignored("the type is missing or not a string");
  if (!isNoticeType(type)) return ignored(`another event type: ${type.slice(0, LOGGED_TYPE_LENGTH)}`, true);
  if (eventId === null) return ignored("the id is missing or not a UUID");
  const tenantId = uuidOf(body["tenantid"]);
  if (tenantId === null) return ignored("the tenantid is missing or not a UUID");
  const subject = body["subject"];
  const marketId = typeof subject === "string" ? MARKET_SUBJECT.exec(subject)?.[1]?.toLowerCase() : undefined;
  if (marketId === undefined) return ignored("the subject is not market/<marketId>");

  const kind = NOTICE_TYPES[type];
  const correlationId = body["correlationid"];
  return {
    kind,
    eventType: type,
    eventId,
    tenantId,
    marketId,
    correlationId: typeof correlationId === "string" && CORRELATION_ID.test(correlationId) ? correlationId : null,
    time: timeOf(body["time"]),
    tradeSequence: kind === "trade_executed" ? tradeSequenceOf(body["data"]) : null,
  };
}
