import { MICROS_PER_UNIT, SIDES, isMicroQuantity, isPriceMicro } from "./units.js";
import type { Side } from "./units.js";
import type { Holdings } from "./book.js";

// The list the bot sends in one replacement (PUT bot-orders) and the rules trading checks it against. The bot applies
// the same rules before sending, so a list that trading refuses points at a defect on one of the two sides.

/** A resting limit order of the bot: it sells `sharesMicro` of `side` at `priceMicro` per share. */
export interface Offer {
  side: Side;
  priceMicro: number;
  sharesMicro: number;
}

/**
 * Trading's default for MAX_OFFERS_PER_SIDE (1 to 50 at runtime). Nothing relies on it to stay within the limit, since
 * every book carries the current value; it only caps how many levels the bot may be configured to quote.
 */
export const TRADING_DEFAULT_MAX_OFFERS_PER_SIDE = 10;

/** The order lists are sent and compared in: YES before NO, cheapest first within a side. */
export function sortOffers(offers: readonly Offer[]): Offer[] {
  const rank = (side: Side): number => SIDES.indexOf(side);
  return [...offers].sort((a, b) => rank(a.side) - rank(b.side) || a.priceMicro - b.priceMicro);
}

/** Whether two lists hold the same offers, whatever their order. */
export function sameOffers(a: readonly Offer[], b: readonly Offer[]): boolean {
  if (a.length !== b.length) return false;
  const second = sortOffers(b);
  return sortOffers(a).every((offer, i) => {
    const twin = second[i];
    return twin?.side === offer.side && twin.priceMicro === offer.priceMicro && twin.sharesMicro === offer.sharesMicro;
  });
}

/** Microshares on offer per side. BigInt: the sum of safe integers can pass 2^53. */
export function offeredBySide(offers: readonly Offer[]): Record<Side, bigint> {
  const totals: Record<Side, bigint> = { YES: 0n, NO: 0n };
  for (const { side, sharesMicro } of offers) totals[side] += BigInt(sharesMicro);
  return totals;
}

/** The lowest price offered on a side; null when the side has no offer. */
export function bestPriceMicro(offers: readonly Offer[], side: Side): number | null {
  const prices = offers.filter((offer) => offer.side === side).map((offer) => offer.priceMicro);
  return prices.length === 0 ? null : Math.min(...prices);
}

/** Each offer on its own: a grid price and a positive safe size. */
function offerShapeProblems(offers: readonly Offer[]): string[] {
  const problems: string[] = [];
  for (const { side, priceMicro, sharesMicro } of offers) {
    if (!isPriceMicro(priceMicro)) problems.push(`${side} price ${String(priceMicro)} is off the grid or outside 10000..990000`);
    if (!isMicroQuantity(sharesMicro) || sharesMicro === 0) problems.push(`${side} offer at ${priceMicro} has no positive safe size`);
  }
  return problems;
}

/** Per side: at most `maxPerSide` offers and no price twice. */
function sideCountProblems(offers: readonly Offer[], maxPerSide: number): string[] {
  const problems: string[] = [];
  for (const side of SIDES) {
    const prices = offers.filter((offer) => offer.side === side).map((offer) => offer.priceMicro);
    const duplicates = new Set(prices.filter((price, i) => prices.indexOf(price) !== i));
    for (const price of duplicates) problems.push(`${side} has two offers at ${price}`);
    if (prices.length > maxPerSide) problems.push(`${side} has ${prices.length} offers, more than ${maxPerSide}`);
  }
  return problems;
}

/** The cheapest pair of one YES and one NO offer must cost one credit or more. */
function crossingProblems(offers: readonly Offer[]): string[] {
  const yes = bestPriceMicro(offers, "YES");
  const no = bestPriceMicro(offers, "NO");
  if (yes === null || no === null || yes + no >= MICROS_PER_UNIT) return [];
  return [`crossed: cheapest YES ${yes} + cheapest NO ${no} < 1000000`];
}

/** Backing: a side may offer at most what the account holds of it plus its credits, which can each become a pair. */
function backingProblems(offers: readonly Offer[], holdings: Holdings): string[] {
  // A size that is no integer is already reported by the shape rule and cannot be summed.
  const offered = offeredBySide(offers.filter((offer) => isMicroQuantity(offer.sharesMicro)));
  const credits = BigInt(holdings.balanceMicro);
  const problems: string[] = [];
  for (const side of SIDES) {
    const deliverable = BigInt(side === "YES" ? holdings.yesMicro : holdings.noMicro) + credits;
    if (offered[side] > deliverable) problems.push(`${side} offers ${offered[side]} microshares, more than the ${deliverable} the bot account can deliver`);
  }
  return problems;
}

/**
 * Every rule of PUT bot-orders that `offers` breaks, as readable lines; empty means trading accepts the list. The rules:
 * grid prices from 0.01 to 0.99, positive safe sizes, one offer per side and price, at most `maxPerSide` per side, no
 * crossing, and backing by the account.
 */
export function offerViolations(offers: readonly Offer[], holdings: Holdings, maxPerSide: number): string[] {
  return [
    ...offerShapeProblems(offers),
    ...sideCountProblems(offers, maxPerSide),
    ...crossingProblems(offers),
    ...backingProblems(offers, holdings),
  ];
}
