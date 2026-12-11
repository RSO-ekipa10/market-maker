import { DEFAULT_RUNTIME_SETTINGS } from "../../src/config.js";
import type { BotBook, BotMarket, Holdings } from "../../src/domain/book.js";
import { TRADING_DEFAULT_MAX_OFFERS_PER_SIDE } from "../../src/domain/offers.js";
import type { Offer } from "../../src/domain/offers.js";
import { MICROS_PER_UNIT } from "../../src/domain/units.js";
import type { Clock, Delay, Logger, QuotingSettings, QuotingSettingsSource, Random } from "../../src/usecases/ports.js";

export const EVENT_1 = "0192a4c0-5b10-7c2e-9d41-3f6e8a1b0e01";
export const MARKET_1 = "0192a4c0-5b10-7c2e-9d41-3f6e8a1b0a01";
export const MARKET_2 = "0192a4c0-5b10-7c2e-9d41-3f6e8a1b0a02";
export const TENANT_A = "0192a4c0-5b10-7c2e-9d41-3f6e8a1b0c0a";
export const TENANT_B = "0192a4c0-5b10-7c2e-9d41-3f6e8a1b0c0b";

/** A clock that only moves when a test says so. */
export class TestClock implements Clock {
  constructor(private time = new Date("2026-12-01T09:00:00.000Z")) {}

  now(): Date {
    return new Date(this.time);
  }

  advanceMs(ms: number): void {
    this.time = new Date(this.time.getTime() + ms);
  }
}

type Level = "debug" | "info" | "warn" | "error";

interface LogLine {
  level: Level;
  fields: object;
  message: string;
}

/** Keeps what was logged, in order, for assertions. */
export class RecordingLogger implements Logger {
  readonly lines: LogLine[] = [];

  debug = (fields: object, message: string): void => this.record("debug", fields, message);
  info = (fields: object, message: string): void => this.record("info", fields, message);
  warn = (fields: object, message: string): void => this.record("warn", fields, message);
  error = (fields: object, message: string): void => this.record("error", fields, message);

  /** Messages in logging order, optionally only those of one level. */
  messages(level?: Level): string[] {
    return this.lines.filter((line) => !level || line.level === level).map((line) => line.message);
  }

  private record(level: Level, fields: object, message: string): void {
    this.lines.push({ level, fields, message });
  }
}

/** A seeded generator (mulberry32): property tests draw the same books on every run. */
export class SeededRandom implements Random {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** A float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(this.state ^ (this.state >>> 15), this.state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  }

  /** An integer from min to max, both included. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
}

/** Whole credits as microcredits. */
export function credits(amount: number): number {
  return amount * MICROS_PER_UNIT;
}

export interface BookOptions {
  tenantId?: string;
  marketId?: string;
  status?: BotMarket["status"];
  tradeSequence?: number;
  /** Whole credits, 5000 unless given; null for a market whose funding call has not happened. */
  fundingCredits?: number | null;
  /** 500000 unless given; null before MarketOpened was processed. */
  startingPriceMicro?: number | null;
  closeTime?: Date | null;
  /** The funding as pairs and no credits unless given. */
  holdings?: Holdings;
  offers?: Offer[];
  offersPricedOnSequence?: number | null;
  /** Trading's current limit as the book reports it; 10, its default, unless given. */
  maxOffersPerSide?: number;
}

/** A book as trading answers right after the funding call and MarketOpened, except where the options differ. */
export function bookOf(options: BookOptions = {}): BotBook {
  const { tradeSequence = 0, offers = [], maxOffersPerSide = TRADING_DEFAULT_MAX_OFFERS_PER_SIDE } = options;
  const funding = options.fundingCredits === undefined ? 5000 : options.fundingCredits;
  const fundingMicro = funding === null ? null : credits(funding);
  const market: BotMarket = {
    marketId: options.marketId ?? MARKET_1,
    tenantId: options.tenantId ?? TENANT_A,
    version: 1,
    status: options.status ?? "open",
    tradeSequence,
    fundingMicro,
    startingPriceMicro: options.startingPriceMicro === undefined ? 500_000 : options.startingPriceMicro,
    closeTime: options.closeTime === undefined ? new Date("2026-12-01T10:00:00.000Z") : options.closeTime,
  };
  const pairs = fundingMicro ?? 0;
  return {
    market,
    holdings: options.holdings ?? { balanceMicro: 0, yesMicro: pairs, noMicro: pairs },
    offers,
    tradeSequence,
    offersPricedOnSequence: options.offersPricedOnSequence === undefined ? (offers.length > 0 ? tradeSequence : null) : options.offersPricedOnSequence,
    maxOffersPerSide,
  };
}

/** Quoting settings a test can change between runs, as the runtime configuration does. */
export class TestSettings implements QuotingSettingsSource {
  settings: QuotingSettings = { ...DEFAULT_RUNTIME_SETTINGS.quoting };

  current(): QuotingSettings {
    return { ...this.settings };
  }
}

/** Resolves every wait at once and keeps the list of them. */
export class InstantDelay implements Delay {
  readonly waits: number[] = [];

  async sleep(ms: number): Promise<void> {
    this.waits.push(ms);
    await Promise.resolve();
  }
}

/** Always the same number; 0.5 means no jitter. */
export class FixedRandom implements Random {
  constructor(readonly fixed = 0.5) {}

  next = (): number => this.fixed;
}
