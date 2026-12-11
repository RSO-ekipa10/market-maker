import { MARKET_STATUSES } from "../../domain/book.js";
import type { BotBook, BotMarket, Holdings, MarketStatus } from "../../domain/book.js";
import type { Offer } from "../../domain/offers.js";
import { isPriceMicro, isSide } from "../../domain/units.js";
import { TradingContractViolation } from "../../usecases/errors.js";
import type { OpenMarketsPage } from "../../usecases/ports.js";

// Trading's answers, read strictly against contracts/outgoing/trading-bot.openapi.yaml. A violation names the field and
// what is wrong with it, never the value: it lands in logs and in a nak, and a body can hold anything. Fields the
// contract does not know are ignored, so a new optional field at trading cannot stop the bot. Ids are lower-cased, as
// the event reader does it, so the market of an event and the market of a book compare equal.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** RFC 3339 date-time with a zone, what `format: date-time` means. */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

/** Trading's MAX_OFFERS_PER_SIDE is 1..50, and so is the field that reports it. */
const MAX_OFFERS_PER_SIDE_BOUND = 50;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function fail(path: string, problem: string): never {
  throw new TradingContractViolation(`${path === "" ? "the body" : path} ${problem}`);
}

/** The fields of one JSON object, read by name; `path` leads the messages ("market", "offers[2]", "" for the root). */
class Fields {
  private constructor(
    private readonly object: Record<string, unknown>,
    private readonly path: string,
  ) {}

  static of(value: unknown, path: string): Fields {
    return isRecord(value) ? new Fields(value, path) : fail(path, "is not a JSON object");
  }

  where(key: string): string {
    return this.path === "" ? key : `${this.path}.${key}`;
  }

  /** The raw value; a missing key is reported as missing whatever type it would have had. */
  get(key: string): unknown {
    return Object.hasOwn(this.object, key) ? this.object[key] : fail(this.where(key), "is missing");
  }

  child(key: string): Fields {
    return Fields.of(this.get(key), this.where(key));
  }

  uuid(key: string): string {
    const value = this.get(key);
    return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : fail(this.where(key), "is not a UUID");
  }

  integer(key: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
    const value = this.get(key);
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return fail(this.where(key), "is not a safe integer");
    return value >= min && value <= max ? value : fail(this.where(key), `is outside ${min}..${max}`);
  }

  /** The value, or null where the contract allows null. */
  orNull<T>(key: string, read: (value: unknown) => T): T | null {
    const value = this.get(key);
    return value === null ? null : read(value);
  }

  array(key: string): unknown[] {
    const value = this.get(key);
    return Array.isArray(value) ? value : fail(this.where(key), "is not an array");
  }
}

function dateTime(value: unknown, path: string): Date {
  if (typeof value !== "string" || !DATE_TIME.test(value)) return fail(path, "is not an RFC 3339 date-time with a zone");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fail(path, "is not a real date-time") : date;
}

function marketStatus(value: unknown, path: string): MarketStatus {
  return MARKET_STATUSES.find((status) => status === value) ?? fail(path, `is not one of ${MARKET_STATUSES.join(", ")}`);
}

function readMarket(fields: Fields): BotMarket {
  return {
    marketId: fields.uuid("marketId"),
    tenantId: fields.uuid("tenantId"),
    status: marketStatus(fields.get("status"), fields.where("status")),
    version: fields.integer("version", 0),
    closeTime: fields.orNull("closeTime", (value) => dateTime(value, fields.where("closeTime"))),
    startingPriceMicro: fields.orNull("startingPriceMicro", (value) =>
      isPriceMicro(value) ? value : fail(fields.where("startingPriceMicro"), "is not a grid price (10000..990000, a multiple of 10000) or null"),
    ),
    fundingMicro: fields.orNull("fundingMicro", () => fields.integer("fundingMicro", 1)),
    tradeSequence: fields.integer("tradeSequence", 0),
  };
}

function readHoldings(fields: Fields): Holdings {
  return { balanceMicro: fields.integer("balanceMicro", 0), yesMicro: fields.integer("yesMicro", 0), noMicro: fields.integer("noMicro", 0) };
}

function readOffer(fields: Fields): Offer {
  const side = fields.get("side");
  if (!isSide(side)) return fail(fields.where("side"), "is not YES or NO");
  const priceMicro = fields.get("priceMicro");
  if (!isPriceMicro(priceMicro)) return fail(fields.where("priceMicro"), "is not a grid price (10000..990000, a multiple of 10000)");
  return { side, priceMicro, sharesMicro: fields.integer("sharesMicro", 1) };
}

/** One BotMarket, as a list item. */
export function parseBotMarket(value: unknown): BotMarket {
  return readMarket(Fields.of(value, ""));
}

/** The answer of GET bot-book and of a successful PUT bot-orders. */
export function parseBotBook(value: unknown): BotBook {
  const root = Fields.of(value, "");
  return {
    market: readMarket(root.child("market")),
    holdings: readHoldings(root.child("holdings")),
    offers: root.array("offers").map((offer, index) => readOffer(Fields.of(offer, `offers[${index}]`))),
    tradeSequence: root.integer("tradeSequence", 0),
    offersPricedOnSequence: root.orNull("offersPricedOnSequence", () => root.integer("offersPricedOnSequence", 0)),
    maxOffersPerSide: root.integer("maxOffersPerSide", 1, MAX_OFFERS_PER_SIDE_BOUND),
  };
}

/** One page of GET /v1/internal/markets. */
export function parseOpenMarketsPage(value: unknown): OpenMarketsPage {
  const root = Fields.of(value, "");
  const items = root.array("items").map((item, index) => readMarket(Fields.of(item, `items[${index}]`)));
  const nextCursor = root.orNull("nextCursor", (cursor) => (typeof cursor === "string" && cursor !== "" ? cursor : fail("nextCursor", "is not a non-empty string or null")));
  return { items, nextCursor };
}

/** What a problem body (RFC 9457) gives the client; a part is null when it is missing or not usable. */
export interface ProblemInfo {
  /** The stable `code`: lower-case words joined by underscores. */
  code: string | null;
  /** `detail`, else `title`, cut to PROBLEM_DETAIL_MAX_LENGTH because it goes into logs. */
  detail: string | null;
  /** `tradeSequence` of a 409 stale_sequence. */
  tradeSequence: number | null;
}

export const PROBLEM_DETAIL_MAX_LENGTH = 200;
/** A longer text is not a problem body of trading, so it is not even parsed. */
const PROBLEM_TEXT_MAX_LENGTH = 8192;
const PROBLEM_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** The problem details in the text of an error answer. Text that is no problem body gives nulls, never an error. */
export function problemOf(text: string): ProblemInfo {
  const nothing: ProblemInfo = { code: null, detail: null, tradeSequence: null };
  if (text.length > PROBLEM_TEXT_MAX_LENGTH) return nothing;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return nothing;
  }
  if (!isRecord(body)) return nothing;
  const { code, detail, title, tradeSequence } = body;
  const sentence = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value.slice(0, PROBLEM_DETAIL_MAX_LENGTH) : null);
  return {
    code: typeof code === "string" && PROBLEM_CODE.test(code) ? code : null,
    detail: sentence(detail) ?? sentence(title),
    tradeSequence: typeof tradeSequence === "number" && Number.isSafeInteger(tradeSequence) && tradeSequence >= 0 ? tradeSequence : null,
  };
}
