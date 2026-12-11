import { DomainError } from "./errors.js";
import { TRADING_DEFAULT_MAX_OFFERS_PER_SIDE } from "./offers.js";
import { MAX_PRICE_MICRO, MICROS_PER_UNIT, PRICE_STEP_MICRO, ceilToGrid, isMicroQuantity, isPriceMicro } from "./units.js";
import type { Holdings } from "./book.js";
import type { Offer } from "./offers.js";
import type { Side } from "./units.js";

// Constant-product pricing (ADR-057). Everything here is a pure function of one book: the bot keeps no state, so the
// same book and settings always give the same offers.
//
// Pool. Credits count as pairs the account can still mint (trading mints a pair for 1 microcredit when a fill needs
// one), so the curve sees y = YES + credits and n = NO + credits. The starting price balances the pool: of the F pairs
// the funding call creates, the shares of the side that starts dearer, beyond what the price allows, are held back and
// never offered (they go back to the creator at settlement). The held-back amount follows from F and the starting price
// alone, so every book yields it again without memory.
//
// Reference price. YES costs n / (y + n) rounded half up to a microcredit, NO costs the rest of 1 credit. Selling YES
// takes y down and, as the payment arrives in credits, n up: YES gets dearer after a YES fill and cheaper after a NO fill.
//
// Ladder. A side's cheapest offer is its reference price plus half the spread, rounded up to the grid, and each level is
// a step dearer. Level i sells what the curve y x n = k sells while its own marginal price moves from reference + i
// steps to reference + (i + 1) steps, rounded down. A level above 0.99 is dropped, never clamped, and a side never
// offers more than its pool.
//
// Why the spread has a floor. Half the spread is at least one step, so level i costs at least the marginal price at
// the top of its segment, and one quote's levels together never sell below the quote's own curve. With fills of the
// YES ladder moving the pool by (a, b) and of the NO ladder by (d, e), y x n ends at or above (y+a+d)(n+b+e) = k + ae + db
// >= k, because a and e are not positive and b and d are not negative. A fill against offers left from earlier fills
// of the same quote can take y x n below the pool just before it, but never below the quote's k. Trading accepts a
// replacement only on the current trade sequence, so k never falls from quote to quote and a pair bought from the bot
// costs at least 1 credit in any order of fills and requotes. A narrower spread would price level 0 under the top of its
// segment, and alternating YES and NO buys across requotes would then get pairs below 1 credit.
//
// The list is never crossed: cheapest YES + cheapest NO is at least 1 credit + 2 steps. At the edges a side runs out of
// levels: it has an offer only while ceilToGrid(reference + half) <= 0.99, so with the default spread nothing is offered
// of YES at 0.99, and a single YES level at 0.98 (mirrored for NO).

/** What the curve sees. BigInt, because holdings plus credits can pass 2^53. */
export interface Pool {
  yesMicro: bigint;
  noMicro: bigint;
}

/** Funding shares that are never offered; at most one side is above 0. */
export interface HeldBack {
  yesMicro: number;
  noMicro: number;
}

export interface PricingInput {
  /** BotMarket.startingPriceMicro: the creator's YES price. */
  startingPriceMicro: number;
  /** BotMarket.fundingMicro. */
  fundingMicro: number;
  holdings: Holdings;
  /** BotBook.maxOffersPerSide: what trading accepts now. */
  maxOffersPerSide: number;
}

/** The runtime settings of the ladder. */
export interface PricingSettings {
  /** Offers per side at most, 1 to LEVELS_MAX; the book's maxOffersPerSide can lower it (`levelsQuoted`). */
  levels: number;
  /** Cheapest YES + cheapest NO - 1 credit, in microcredits: SPREAD_MICRO_MIN to SPREAD_MICRO_MAX. */
  spreadMicro: number;
}

/**
 * The most levels a setting may ask for: trading's default offer limit. It does not keep a list within trading's actual
 * limit; `levelsQuoted` does that with the limit read from the book.
 */
export const LEVELS_MAX = TRADING_DEFAULT_MAX_OFFERS_PER_SIDE;
/** The widest spread (0.20): beyond it the bot stops being a market. */
export const SPREAD_MICRO_MAX = 200_000;
/** The lowest spread: two steps (0.02), so half of it is a whole step. See the header for why it must not go lower. */
export const SPREAD_MICRO_MIN = 2 * PRICE_STEP_MICRO;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MICRO = BigInt(MICROS_PER_UNIT);

/** floor(sqrt(n)), exact, for n >= 0. */
export function isqrtFloor(n: bigint): bigint {
  if (n < 0n) throw new DomainError("invalid_input", "The square root of a negative number");
  if (n < 2n) return n;
  // 2^ceil(bits / 2) is above the root; Newton's iteration then falls monotonically onto it.
  let guess = 1n << BigInt((n.toString(2).length + 1) >> 1);
  while (true) {
    const better = (guess + n / guess) >> 1n;
    if (better >= guess) return guess;
    guess = better;
  }
}

/** ceil(sqrt(n)), exact, for n >= 0. */
export function isqrtCeil(n: bigint): bigint {
  const floor = isqrtFloor(n);
  return floor * floor < n ? floor + 1n : floor;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** a / b to the nearest integer, halves up; a >= 0 and b > 0. */
const roundDiv = (a: bigint, b: bigint): bigint => (2n * a + b) / (2n * b);

function requireFunding(fundingMicro: number, startingPriceMicro: number): void {
  if (!isMicroQuantity(fundingMicro) || fundingMicro === 0) {
    throw new DomainError("invalid_input", "fundingMicro must be a positive safe integer", "fundingMicro");
  }
  if (!isPriceMicro(startingPriceMicro)) {
    throw new DomainError("invalid_input", "startingPriceMicro must be a grid price from 10000 to 990000", "startingPriceMicro");
  }
}

/**
 * What a funding F keeps out of the pool at the starting price p0. Above 0.5 the pool keeps F (1 - p0) / p0 YES against
 * all F NO; below 0.5 it keeps F p0 / (1 - p0) NO against all F YES; at 0.5 nothing is held back. The kept part is
 * rounded to the nearest microshare, which puts the pool's price within half a microcredit of p0 for any funding from 1
 * credit, so the reference price (rounded to a microcredit) starts at p0 exactly.
 */
export function heldBackOf(fundingMicro: number, startingPriceMicro: number): HeldBack {
  requireFunding(fundingMicro, startingPriceMicro);
  const funding = BigInt(fundingMicro);
  const p0 = BigInt(startingPriceMicro);
  if (2n * p0 === MICRO) return { yesMicro: 0, noMicro: 0 };
  if (2n * p0 > MICRO) return { yesMicro: Number(funding - roundDiv(funding * (MICRO - p0), p0)), noMicro: 0 };
  return { yesMicro: 0, noMicro: Number(funding - roundDiv(funding * p0, MICRO - p0)) };
}

/** Holdings plus credits minus what is held back, floored at 0 per side. */
export function poolOf(holdings: Holdings, heldBack: HeldBack): Pool {
  for (const field of ["balanceMicro", "yesMicro", "noMicro"] as const) {
    if (!isMicroQuantity(holdings[field])) {
      throw new DomainError("invalid_input", `holdings.${field} must be a non-negative safe integer`, `holdings.${field}`);
    }
  }
  const credits = BigInt(holdings.balanceMicro);
  const available = (held: number, kept: number): bigint => {
    const net = BigInt(held) + credits - BigInt(kept);
    return net > 0n ? net : 0n;
  };
  return { yesMicro: available(holdings.yesMicro, heldBack.yesMicro), noMicro: available(holdings.noMicro, heldBack.noMicro) };
}

/** The YES price n / (y + n) in microcredits, half up; null when a side of the pool is empty, as there is no curve then. */
export function referencePriceMicro(pool: Pool): number | null {
  const { yesMicro, noMicro } = pool;
  if (yesMicro <= 0n || noMicro <= 0n) return null;
  return Number(roundDiv(noMicro * MICRO, yesMicro + noMicro));
}

/** The YES reference price of a book, for logs and tests; null when the pool is empty. */
export function referencePriceOf(input: PricingInput): number | null {
  const { holdings, fundingMicro, startingPriceMicro } = input;
  return referencePriceMicro(poolOf(holdings, heldBackOf(fundingMicro, startingPriceMicro)));
}

export function requirePricingSettings(settings: PricingSettings): void {
  const { spreadMicro, levels } = settings;
  const spreadOk = Number.isSafeInteger(spreadMicro) && spreadMicro >= SPREAD_MICRO_MIN && spreadMicro <= SPREAD_MICRO_MAX;
  if (!spreadOk) {
    throw new DomainError("invalid_input", `spreadMicro must be an integer from ${SPREAD_MICRO_MIN} to ${SPREAD_MICRO_MAX}`, "spreadMicro");
  }
  if (!Number.isSafeInteger(levels) || levels < 1 || levels > LEVELS_MAX) {
    throw new DomainError("invalid_input", `levels must be an integer from 1 to ${LEVELS_MAX}`, "levels");
  }
}

/**
 * The levels per side to quote: the smaller of the setting and trading's limit as the book reports it, so a list never
 * has more offers on a side than trading accepts, even when the limit was changed since the last run.
 */
export function levelsQuoted(settings: PricingSettings, maxOffersPerSide: number): number {
  requirePricingSettings(settings);
  if (!Number.isSafeInteger(maxOffersPerSide) || maxOffersPerSide < 1) {
    throw new DomainError("invalid_input", "maxOffersPerSide must be a positive integer", "maxOffersPerSide");
  }
  return Math.min(settings.levels, maxOffersPerSide);
}

/**
 * The offers of one side: `own` is the pool of the side sold, `other` that of the opposite side, `referenceMicro` the
 * price of the side sold. Along y x n = k a sale at marginal price c leaves own(c) = sqrt(k (1 - c) / c) and
 * other(c) = sqrt(k c / (1 - c)); the shares sold between two prices are the fall of `own` plus the rise of `other`
 * (the payment, minted into pairs). own(c) rounds up and other(c) down, so a level never holds more than the curve
 * gives. The settings are checked again here because a spread under the floor would price level 0 below the curve.
 */
export function sideLadder(side: Side, own: bigint, other: bigint, referenceMicro: number, settings: PricingSettings): Offer[] {
  requirePricingSettings(settings);
  if (own <= 0n || other <= 0n) return [];

  const k = own * other;
  const firstPrice = ceilToGrid(referenceMicro + Math.ceil(settings.spreadMicro / 2));
  const offers: Offer[] = [];
  let unsold = own < MAX_SAFE ? own : MAX_SAFE;
  let from = { own, other };

  for (let level = 0; level < settings.levels && unsold > 0n; level += 1) {
    const priceMicro = firstPrice + level * PRICE_STEP_MICRO;
    if (priceMicro > MAX_PRICE_MICRO) break;
    // Half the spread is at least a step, so the top of the segment is at most this level's price, hence at most 0.99.
    const c = BigInt(referenceMicro + (level + 1) * PRICE_STEP_MICRO);
    const to = {
      own: isqrtCeil(ceilDiv(k * (MICRO - c), c)),
      other: isqrtFloor((k * c) / (MICRO - c)),
    };
    const curveShares = from.own - to.own + (to.other - from.other);
    const shares = curveShares < unsold ? curveShares : unsold;
    if (shares > 0n) {
      offers.push({ side, priceMicro, sharesMicro: Number(shares) });
      unsold -= shares;
    }
    from = to;
  }
  return offers;
}

/**
 * The offers for one book: YES by ascending price, then NO, at most min(levels, maxOffersPerSide) per side. Empty when a
 * side of the pool is empty. Throws DomainError only for input outside trading's contract or for settings out of range.
 */
export function computeOffers(input: PricingInput, settings: PricingSettings): Offer[] {
  const levels = levelsQuoted(settings, input.maxOffersPerSide);
  const pool = poolOf(input.holdings, heldBackOf(input.fundingMicro, input.startingPriceMicro));
  const yesPrice = referencePriceMicro(pool);
  if (yesPrice === null) return [];
  const quoted = { ...settings, levels };
  return [
    ...sideLadder("YES", pool.yesMicro, pool.noMicro, yesPrice, quoted),
    ...sideLadder("NO", pool.noMicro, pool.yesMicro, MICROS_PER_UNIT - yesPrice, quoted),
  ];
}
