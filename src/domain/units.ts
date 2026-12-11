// Quantities as trading's internal API carries them (ADR-055): exact integers in micro-units. 1 credit is 1 000 000
// microcredits, 1 share is 1 000 000 microshares, and a winning share pays 1 credit, so a pair (one YES and one NO
// microshare) is worth exactly 1 microcredit. A price is microcredits per share on a grid of 0.01 steps, 0.01 to 0.99.
// Products and roots are computed with BigInt (pricing.ts); only safe integers leave the domain.

export const MICROS_PER_UNIT = 1_000_000;

export const PRICE_STEP_MICRO = 10_000;
export const MIN_PRICE_MICRO = PRICE_STEP_MICRO;
export const MAX_PRICE_MICRO = MICROS_PER_UNIT - PRICE_STEP_MICRO;

export const SIDES = ["YES", "NO"] as const;
export type Side = (typeof SIDES)[number];

export function isSide(value: unknown): value is Side {
  return SIDES.some((side) => side === value);
}

export function otherSide(side: Side): Side {
  return side === "YES" ? "NO" : "YES";
}

/** A holding or an offer size: a safe integer, zero or more. */
export function isMicroQuantity(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A price trading accepts in an offer: a multiple of the step from 0.01 to 0.99. */
export function isPriceMicro(value: unknown): value is number {
  if (!isMicroQuantity(value)) return false;
  return value >= MIN_PRICE_MICRO && value <= MAX_PRICE_MICRO && value % PRICE_STEP_MICRO === 0;
}

/**
 * The lowest grid price that is not below `micro` (and not below 0.01). The result can pass 0.99: a caller that gets
 * there drops the level, because lowering it would sell under the price it computed.
 */
export function ceilToGrid(micro: number): number {
  return Math.ceil(Math.max(micro, MIN_PRICE_MICRO) / PRICE_STEP_MICRO) * PRICE_STEP_MICRO;
}
