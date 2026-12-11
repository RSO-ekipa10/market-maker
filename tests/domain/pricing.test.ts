import { describe, expect, it } from "vitest";
import {
  LEVELS_MAX,
  SPREAD_MICRO_MAX,
  SPREAD_MICRO_MIN,
  computeOffers,
  heldBackOf,
  isqrtCeil,
  isqrtFloor,
  levelsQuoted,
  poolOf,
  referencePriceMicro,
  referencePriceOf,
  sideLadder,
} from "../../src/domain/pricing.js";
import type { PricingInput, PricingSettings } from "../../src/domain/pricing.js";
import { TRADING_DEFAULT_MAX_OFFERS_PER_SIDE, bestPriceMicro, offerViolations, offeredBySide, sortOffers } from "../../src/domain/offers.js";
import type { Offer } from "../../src/domain/offers.js";
import { MAX_PRICE_MICRO, MICROS_PER_UNIT, MIN_PRICE_MICRO, PRICE_STEP_MICRO, SIDES, ceilToGrid } from "../../src/domain/units.js";
import type { Side } from "../../src/domain/units.js";
import { DomainError } from "../../src/domain/errors.js";
import type { Holdings } from "../../src/domain/book.js";
import { SeededRandom, credits } from "../support/fakes.js";

const DEFAULT_SETTINGS: PricingSettings = { spreadMicro: 20_000, levels: 3 };
const TIGHTEST: PricingSettings = { spreadMicro: SPREAD_MICRO_MIN, levels: 3 };
const GRID = Array.from({ length: 99 }, (_, i) => MIN_PRICE_MICRO + i * PRICE_STEP_MICRO);

// A model of how trading books a fill, to drive the bot's lists through sessions.

/** What a buyer pays for `shares` at `price`: rounded up to a microcredit (ADR-055). */
const payFor = (shares: number, price: number): number => Number((BigInt(shares) * BigInt(price) + 999_999n) / 1_000_000n);

interface Taken {
  offer: Offer;
  shares: number;
  cost: number;
}

/**
 * Trading's purchase of exactly `budget` microcredits on one side: the cheapest offers whole while the budget covers
 * them, then floor(rest x 10^6 / price) shares of the next. Null when the offers cannot absorb the budget.
 */
function buyWithBudget(offers: readonly Offer[], side: Side, budget: number): Taken[] | null {
  const taken: Taken[] = [];
  let left = budget;
  for (const offer of sortOffers(offers)) {
    if (offer.side !== side || left === 0) continue;
    const wholeCost = payFor(offer.sharesMicro, offer.priceMicro);
    const whole = wholeCost <= left;
    const shares = whole ? offer.sharesMicro : Number((BigInt(left) * 1_000_000n) / BigInt(offer.priceMicro));
    if (shares === 0) break;
    const cost = whole ? wholeCost : payFor(shares, offer.priceMicro);
    taken.push({ offer, shares, cost });
    left -= cost;
  }
  return left === 0 ? taken : null;
}

/** The account after a buyer takes `shares` of `offer`: it is paid, and mints the pairs it lacks from credits. */
function settle(account: Holdings, offer: Offer, shares: number): Holdings {
  const paid = account.balanceMicro + payFor(shares, offer.priceMicro);
  const stock = offer.side === "YES" ? account.yesMicro : account.noMicro;
  const minted = Math.max(0, shares - stock);
  const next = {
    balanceMicro: paid - minted,
    yesMicro: account.yesMicro + minted,
    noMicro: account.noMicro + minted,
  };
  if (offer.side === "YES") next.yesMicro -= shares;
  else next.noMicro -= shares;
  return next;
}

const costOfSide = (offers: readonly Offer[], side: Side): number =>
  offers.filter((offer) => offer.side === side).reduce((sum, offer) => sum + payFor(offer.sharesMicro, offer.priceMicro), 0);

/** y x n of the pool the curve sees. */
function curveProduct(book: PricingInput): bigint {
  const pool = poolOf(book.holdings, heldBackOf(book.fundingMicro, book.startingPriceMicro));
  return pool.yesMicro * pool.noMicro;
}

const gridPrice = (random: SeededRandom): number => GRID[random.int(0, GRID.length - 1)]!;

/** Right after the funding call: the funding as pairs, no credits. */
function freshBook(fundingCredits: number, startingPriceMicro: number): PricingInput {
  const fundingMicro = credits(fundingCredits);
  return {
    fundingMicro,
    startingPriceMicro,
    maxOffersPerSide: TRADING_DEFAULT_MAX_OFFERS_PER_SIDE,
    holdings: { balanceMicro: 0, yesMicro: fundingMicro, noMicro: fundingMicro },
  };
}

/** Any holdings, not only those a session reaches. */
function arbitraryBook(random: SeededRandom, maxOffersPerSide = TRADING_DEFAULT_MAX_OFFERS_PER_SIDE): PricingInput {
  return {
    fundingMicro: credits(random.int(1, 1_000_000)),
    startingPriceMicro: gridPrice(random),
    maxOffersPerSide,
    holdings: { balanceMicro: random.int(0, 2 ** 40), yesMicro: random.int(0, 2 ** 42), noMicro: random.int(0, 2 ** 42) },
  };
}

const eitherBook = (random: SeededRandom): PricingInput =>
  random.next() < 0.5 ? freshBook(random.int(1, 1_000_000), gridPrice(random)) : arbitraryBook(random);

function randomSettings(random: SeededRandom): PricingSettings {
  // Often the narrowest spread: there level 0 costs exactly the top of its segment.
  const spreadMicro = random.next() < 1 / 3 ? SPREAD_MICRO_MIN : random.int(SPREAD_MICRO_MIN, SPREAD_MICRO_MAX);
  return { spreadMicro, levels: random.int(1, LEVELS_MAX) };
}

/** Every state of a session in which buyers take a random part of the cheapest offer of a random side. */
function playSession(random: SeededRandom, start: PricingInput, settings: PricingSettings, trades: number): PricingInput[] {
  const states = [start];
  for (let i = 0; i < trades; i += 1) {
    const book = states[states.length - 1]!;
    const side: Side = random.next() < 0.5 ? "YES" : "NO";
    const cheapest = sortOffers(computeOffers(book, settings)).find((offer) => offer.side === side);
    if (cheapest === undefined) continue;
    const shares = Math.max(1, Math.floor(cheapest.sharesMicro * random.next()));
    states.push({ ...book, holdings: settle(book.holdings, cheapest, shares) });
  }
  return states;
}

const onSide = (offers: readonly Offer[], side: Side): Offer[] => sortOffers(offers).filter((offer) => offer.side === side);

describe("integer square roots", () => {
  it("are exact at the small end", () => {
    expect([0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n].map(isqrtFloor)).toEqual([0n, 1n, 1n, 1n, 2n, 3n, 4n, 4n]);
    expect([0n, 1n, 2n, 4n, 15n, 16n, 17n].map(isqrtCeil)).toEqual([0n, 1n, 2n, 2n, 4n, 4n, 5n]);
  });

  it("bracket the true root of large numbers", () => {
    const random = new SeededRandom(7);
    for (let i = 0; i < 500; i += 1) {
      const n = BigInt(random.int(0, 2 ** 31)) * BigInt(random.int(0, 2 ** 31)) * BigInt(random.int(1, 2 ** 20));
      const floor = isqrtFloor(n);
      const ceil = isqrtCeil(n);
      expect(floor * floor).toBeLessThanOrEqual(n);
      expect((floor + 1n) * (floor + 1n)).toBeGreaterThan(n);
      expect(ceil * ceil).toBeGreaterThanOrEqual(n);
      expect(ceil - floor).toBeLessThanOrEqual(1n);
    }
    const square = 123_456_789_012_345_678_901n ** 2n;
    expect(isqrtFloor(square)).toBe(123_456_789_012_345_678_901n);
    expect(isqrtFloor(square - 1n)).toBe(123_456_789_012_345_678_900n);
  });

  it("refuse a negative number", () => {
    expect(() => isqrtFloor(-1n)).toThrow(DomainError);
    expect(() => isqrtCeil(-4n)).toThrow(DomainError);
  });
});

describe("the starting pool", () => {
  it("holds back the dearer side's surplus so the pool starts at the creator's price", () => {
    // 5000 credits at 0.70 keep 5000 x 0.3 / 0.7 = 2142.857143 YES in the pool, so 2857.142857 YES stay out.
    expect(heldBackOf(credits(5000), 700_000)).toEqual({ yesMicro: 2_857_142_857, noMicro: 0 });
    expect(heldBackOf(credits(5000), 300_000)).toEqual({ yesMicro: 0, noMicro: 2_857_142_857 });
    expect(heldBackOf(credits(5000), 500_000)).toEqual({ yesMicro: 0, noMicro: 0 });
  });

  it("makes the reference price equal the starting price, for every grid price and funding size", () => {
    for (const fundingCredits of [1, 7, 5000, 1_000_000]) {
      const mismatches = GRID.filter((p0) => referencePriceOf(freshBook(fundingCredits, p0)) !== p0);
      expect(mismatches, `funding ${fundingCredits}`).toEqual([]);
    }
  });

  it("puts the first offers half a spread from the starting price", () => {
    for (const p0 of GRID) {
      const offers = computeOffers(freshBook(5000, p0), DEFAULT_SETTINGS);
      const wantYes = ceilToGrid(p0 + 10_000);
      const wantNo = ceilToGrid(MICROS_PER_UNIT - p0 + 10_000);
      expect(bestPriceMicro(offers, "YES")).toBe(wantYes > MAX_PRICE_MICRO ? null : wantYes);
      expect(bestPriceMicro(offers, "NO")).toBe(wantNo > MAX_PRICE_MICRO ? null : wantNo);
    }
  });

  it("counts credits as pairs and never lets a side go below zero", () => {
    const heldBack = { yesMicro: 40, noMicro: 0 };
    expect(poolOf({ balanceMicro: 10, yesMicro: 100, noMicro: 5 }, heldBack)).toEqual({ yesMicro: 70n, noMicro: 15n });
    expect(poolOf({ balanceMicro: 0, yesMicro: 30, noMicro: 5 }, heldBack)).toEqual({ yesMicro: 0n, noMicro: 5n });
  });

  it("refuses input outside the contract", () => {
    expect(() => heldBackOf(0, 500_000)).toThrow(DomainError);
    expect(() => heldBackOf(credits(1), 505_000)).toThrow(DomainError);
    expect(() => heldBackOf(credits(1), 1_000_000)).toThrow(DomainError);
    expect(() => poolOf({ balanceMicro: 0, yesMicro: 1.5, noMicro: 0 }, { yesMicro: 0, noMicro: 0 })).toThrow(DomainError);
  });

  it("has no reference price when a side is empty", () => {
    expect(referencePriceMicro({ yesMicro: 0n, noMicro: 5n })).toBeNull();
    expect(referencePriceMicro({ yesMicro: 5n, noMicro: 0n })).toBeNull();
    expect(referencePriceMicro({ yesMicro: 1n, noMicro: 3n })).toBe(750_000);
    // 2 / 3 = 0.666666.. rounds up at the sixth place, 1 / 6 = 0.1666667 rounds up too.
    expect(referencePriceMicro({ yesMicro: 1n, noMicro: 2n })).toBe(666_667);
    expect(referencePriceMicro({ yesMicro: 5n, noMicro: 1n })).toBe(166_667);
  });
});

describe("computeOffers", () => {
  it("quotes a fresh 5000-credit market at 0.50 with three levels of about 200 shares a side", () => {
    const offers = computeOffers(freshBook(5000, 500_000), DEFAULT_SETTINGS);
    expect(offers.map(({ side, priceMicro }) => `${side}@${priceMicro}`)).toEqual([
      "YES@510000",
      "YES@520000",
      "YES@530000",
      "NO@510000",
      "NO@520000",
      "NO@530000",
    ]);
    for (const { sharesMicro } of offers) {
      expect(sharesMicro).toBeGreaterThan(credits(195));
      expect(sharesMicro).toBeLessThan(credits(205));
    }
  });

  it("is deterministic and lists YES before NO", () => {
    const book = freshBook(321, 430_000);
    const offers = computeOffers(book, DEFAULT_SETTINGS);
    expect(computeOffers(book, DEFAULT_SETTINGS)).toEqual(offers);
    expect(offers).toEqual(sortOffers(offers));
  });

  it("quotes the single level the settings ask for at the narrowest spread without crossing", () => {
    const offers = computeOffers(freshBook(5000, 500_000), { spreadMicro: SPREAD_MICRO_MIN, levels: 1 });
    expect(offers).toHaveLength(2);
    expect(bestPriceMicro(offers, "YES")! + bestPriceMicro(offers, "NO")!).toBe(MICROS_PER_UNIT + SPREAD_MICRO_MIN);
  });

  it("drops the levels above 0.99 near the ends instead of clamping them", () => {
    for (const fundingCredits of [1, 5000, 1_000_000]) {
      const quote = (p0: number, side: Side): number[] =>
        onSide(computeOffers(freshBook(fundingCredits, p0), DEFAULT_SETTINGS), side).map((offer) => offer.priceMicro);
      expect(quote(990_000, "YES")).toEqual([]);
      expect(quote(990_000, "NO")).toEqual([20_000, 30_000, 40_000]);
      expect(quote(980_000, "YES")).toEqual([MAX_PRICE_MICRO]);
      expect(quote(10_000, "NO")).toEqual([]);
      expect(quote(10_000, "YES")).toHaveLength(3);
      expect(quote(20_000, "NO")).toEqual([MAX_PRICE_MICRO]);
    }
  });

  it("offers nothing when a side of the pool is empty", () => {
    const book: PricingInput = { ...freshBook(10, 500_000), holdings: { balanceMicro: 0, yesMicro: 0, noMicro: credits(10) } };
    expect(computeOffers(book, DEFAULT_SETTINGS)).toEqual([]);
  });

  it("refuses settings outside their ranges", () => {
    const book = freshBook(10, 500_000);
    const bad: PricingSettings[] = [
      { spreadMicro: -1, levels: 3 },
      { spreadMicro: 0, levels: 3 },
      { spreadMicro: SPREAD_MICRO_MIN - 1, levels: 3 },
      { spreadMicro: SPREAD_MICRO_MAX + 1, levels: 3 },
      { spreadMicro: 25_000.5, levels: 3 },
      { spreadMicro: SPREAD_MICRO_MIN, levels: 0 },
      { spreadMicro: SPREAD_MICRO_MIN, levels: LEVELS_MAX + 1 },
      { spreadMicro: SPREAD_MICRO_MIN, levels: 2.5 },
    ];
    for (const settings of bad) expect(() => computeOffers(book, settings), JSON.stringify(settings)).toThrow(DomainError);
  });

  it("refuses holdings that are not safe non-negative integers", () => {
    for (const balanceMicro of [-1, 0.5, Number.NaN, 2 ** 53]) {
      const book: PricingInput = { ...freshBook(10, 500_000), holdings: { balanceMicro, yesMicro: 0, noMicro: 0 } };
      expect(() => computeOffers(book, DEFAULT_SETTINGS), String(balanceMicro)).toThrow(DomainError);
    }
  });

  it("checks the settings again in the ladder of a side, where a narrow spread would do harm", () => {
    expect(() => sideLadder("YES", 100n, 100n, 500_000, { spreadMicro: 10_000, levels: 3 })).toThrow(DomainError);
    expect(sideLadder("YES", 0n, 100n, 500_000, DEFAULT_SETTINGS)).toEqual([]);
    expect(sideLadder("NO", 100n, 0n, 500_000, DEFAULT_SETTINGS)).toEqual([]);
  });

  it("never offers more than a side's pool, even for tiny and for huge pools", () => {
    for (const side of [1n, 3n, 2n ** 60n]) {
      const offers = sideLadder("YES", side, 2n ** 61n, 400_000, { spreadMicro: SPREAD_MICRO_MIN, levels: LEVELS_MAX });
      const total = offers.reduce((sum, offer) => sum + BigInt(offer.sharesMicro), 0n);
      expect(total <= BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
      expect(total <= side).toBe(true);
    }
  });
});

describe("levels per side: the smaller of the setting and trading's limit", () => {
  const FIVE: PricingSettings = { spreadMicro: 20_000, levels: 5 };

  it("keeps the cheapest levels of the full ladder when the limit cuts it", () => {
    const book = freshBook(5000, 500_000);
    const full = computeOffers({ ...book, maxOffersPerSide: 10 }, FIVE);
    for (const side of SIDES) expect(onSide(full, side)).toHaveLength(5);
    for (const maxOffersPerSide of [1, 2, 3, 4, 5, 6, 10, 50]) {
      const offers = computeOffers({ ...book, maxOffersPerSide }, FIVE);
      for (const side of SIDES) {
        expect(onSide(offers, side), `${side} with limit ${maxOffersPerSide}`).toEqual(onSide(full, side).slice(0, Math.min(5, maxOffersPerSide)));
      }
    }
  });

  it("stays inside trading's limit even with the most levels set and a far lower limit", () => {
    const book = freshBook(5000, 500_000);
    const most: PricingSettings = { spreadMicro: 20_000, levels: LEVELS_MAX };
    for (const maxOffersPerSide of [1, 3, 9]) {
      const offers = computeOffers({ ...book, maxOffersPerSide }, most);
      expect(offerViolations(offers, book.holdings, maxOffersPerSide)).toEqual([]);
      for (const side of SIDES) expect(onSide(offers, side)).toHaveLength(maxOffersPerSide);
    }
    // The same list breaks a limit one lower, so the check above can fail.
    const three = computeOffers({ ...book, maxOffersPerSide: 3 }, most);
    expect(offerViolations(three, book.holdings, 2)).toEqual([expect.stringContaining("more than 2"), expect.stringContaining("more than 2")]);
  });

  it("changes nothing while the limit is at least the setting", () => {
    const book = freshBook(5000, 500_000);
    const reference = computeOffers(book, DEFAULT_SETTINGS);
    expect(reference).toHaveLength(2 * DEFAULT_SETTINGS.levels);
    for (const maxOffersPerSide of [DEFAULT_SETTINGS.levels, 10, 50]) {
      expect(computeOffers({ ...book, maxOffersPerSide }, DEFAULT_SETTINGS)).toEqual(reference);
    }
  });

  it("levelsQuoted takes the minimum and checks both numbers", () => {
    expect([levelsQuoted(DEFAULT_SETTINGS, 10), levelsQuoted({ spreadMicro: 20_000, levels: 10 }, 3), levelsQuoted({ spreadMicro: 20_000, levels: 4 }, 4)]).toEqual([3, 3, 4]);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => levelsQuoted(DEFAULT_SETTINGS, bad), String(bad)).toThrow(DomainError);
      expect(() => computeOffers({ ...freshBook(10, 500_000), maxOffersPerSide: bad }, DEFAULT_SETTINGS), String(bad)).toThrow(DomainError);
    }
    expect(() => levelsQuoted({ spreadMicro: 20_000, levels: 0 }, 5)).toThrow(DomainError);
  });

  it("gives lists that pass trading's rules at that limit, for random books, limits and settings", () => {
    const random = new SeededRandom(1111);
    for (let run = 0; run < 1000; run += 1) {
      const book = arbitraryBook(random, random.int(1, 12));
      const settings = randomSettings(random);
      const offers = computeOffers(book, settings);
      expect(offerViolations(offers, book.holdings, book.maxOffersPerSide)).toEqual([]);
      const allowed = Math.min(settings.levels, book.maxOffersPerSide);
      for (const side of SIDES) expect(onSide(offers, side).length).toBeLessThanOrEqual(allowed);
    }
  });
});

describe("properties over random books and sessions", () => {
  it("makes every list of a session valid, backed by the pool and never from the held-back shares", () => {
    const random = new SeededRandom(20261111);
    for (let run = 0; run < 150; run += 1) {
      const start = freshBook(random.int(1, 1_000_000), gridPrice(random));
      const settings = randomSettings(random);
      for (const book of playSession(random, start, settings, 25)) {
        const offers = computeOffers(book, settings);
        expect(offerViolations(offers, book.holdings, settings.levels)).toEqual([]);

        const heldBack = heldBackOf(book.fundingMicro, book.startingPriceMicro);
        const pool = poolOf(book.holdings, heldBack);
        const offered = offeredBySide(offers);
        expect(offered.YES).toBeLessThanOrEqual(pool.yesMicro);
        expect(offered.NO).toBeLessThanOrEqual(pool.noMicro);
        // What is held back stays in the account, in shares or in credits.
        expect(book.holdings.yesMicro + book.holdings.balanceMicro).toBeGreaterThanOrEqual(heldBack.yesMicro);
        expect(book.holdings.noMicro + book.holdings.balanceMicro).toBeGreaterThanOrEqual(heldBack.noMicro);

        const yesPrice = referencePriceMicro(pool)!;
        const half = Math.ceil(settings.spreadMicro / 2);
        for (const offer of offers) {
          const own = offer.side === "YES" ? yesPrice : MICROS_PER_UNIT - yesPrice;
          expect(offer.sharesMicro).toBeGreaterThan(0);
          expect(offer.priceMicro).toBeGreaterThanOrEqual(own + half);
        }
      }
    }
  });

  it("makes every list valid for arbitrary holdings as well", () => {
    const random = new SeededRandom(42);
    for (let run = 0; run < 2000; run += 1) {
      const book = arbitraryBook(random);
      const settings = randomSettings(random);
      const offers = computeOffers(book, settings);
      expect(offerViolations(offers, book.holdings, settings.levels)).toEqual([]);
    }
  });

  it("moves the price with the trade: a YES buy never lowers it and a NO buy never raises it", () => {
    const random = new SeededRandom(99);
    for (let run = 0; run < 300; run += 1) {
      const settings = randomSettings(random);
      const states = playSession(random, freshBook(random.int(1, 100_000), gridPrice(random)), settings, 10);
      states.slice(1).forEach((after, index) => {
        const before = states[index]!;
        const yesBought = after.holdings.yesMicro - before.holdings.yesMicro < after.holdings.noMicro - before.holdings.noMicro;
        const change = referencePriceOf(after)! - referencePriceOf(before)!;
        if (yesBought) expect(change).toBeGreaterThanOrEqual(0);
        else expect(change).toBeLessThanOrEqual(0);
      });
    }
  });
});

describe("never below the curve", () => {
  it("prices each level at or above the curve at the top of its segment, so whole levels leave y x n where it was or higher", () => {
    const random = new SeededRandom(5150);
    for (let run = 0; run < 2000; run += 1) {
      const book = eitherBook(random);
      const settings = randomSettings(random);
      const pool = poolOf(book.holdings, heldBackOf(book.fundingMicro, book.startingPriceMicro));
      const yesPrice = referencePriceMicro(pool);
      const offers = computeOffers(book, settings);
      if (yesPrice === null) {
        expect(offers).toEqual([]);
        continue;
      }
      for (const side of SIDES) {
        const [own, other] = side === "YES" ? [pool.yesMicro, pool.noMicro] : [pool.noMicro, pool.yesMicro];
        const reference = side === "YES" ? yesPrice : MICROS_PER_UNIT - yesPrice;
        let sold = 0n;
        let paid = 0n;
        onSide(offers, side).forEach((offer, index) => {
          // Offer i is level i or a later one, since empty levels are skipped; so level i's bound holds a fortiori.
          expect(offer.priceMicro).toBeGreaterThanOrEqual(Math.min(reference + (index + 1) * PRICE_STEP_MICRO, MAX_PRICE_MICRO));
          sold += BigInt(offer.sharesMicro);
          paid += BigInt(payFor(offer.sharesMicro, offer.priceMicro));
          expect((own - sold + paid) * (other + paid)).toBeGreaterThanOrEqual(own * other);
        });
      }
    }
  });

  it("keeps y x n from falling when buyers requote before every buy, and so sells no pair under 1 credit", () => {
    const random = new SeededRandom(777);
    for (let run = 0; run < 150; run += 1) {
      let book = freshBook(random.int(1, 100_000), gridPrice(random));
      const settings = randomSettings(random);
      const shares = { YES: 0, NO: 0 };
      let spent = 0;
      for (let trade = 0; trade < 25; trade += 1) {
        const offers = computeOffers(book, settings);
        const side: Side = random.next() < 0.5 ? "YES" : "NO";
        const wholeCredits = Math.floor(costOfSide(offers, side) / MICROS_PER_UNIT);
        if (wholeCredits < 1) continue;
        const amount = random.int(1, random.next() < 0.5 ? Math.min(wholeCredits, 5) : wholeCredits);
        const taken = buyWithBudget(offers, side, credits(amount));
        expect(taken).not.toBeNull();
        const before = curveProduct(book);
        for (const { offer, shares: count, cost } of taken!) {
          book = { ...book, holdings: settle(book.holdings, offer, count) };
          shares[side] += count;
          spent += cost;
        }
        expect(curveProduct(book)).toBeGreaterThanOrEqual(before);
      }
      expect(Math.min(shares.YES, shares.NO)).toBeLessThanOrEqual(spent);
    }
  });

  /** One purchase of `amount` whole credits from offers that have been resting since an earlier quote. */
  function buyFromResting(book: PricingInput, offers: readonly Offer[], side: Side, amount: number) {
    const taken = buyWithBudget(offers, side, credits(amount));
    if (taken === null) return null;
    const remaining = offers.map((offer) => ({ ...offer }));
    let holdings = book.holdings;
    for (const { offer, shares } of taken) {
      holdings = settle(holdings, offer, shares);
      const resting = remaining.find((candidate) => candidate.side === offer.side && candidate.priceMicro === offer.priceMicro)!;
      resting.sharesMicro -= shares;
    }
    return {
      book: { ...book, holdings },
      offers: remaining.filter((offer) => offer.sharesMicro > 0),
      shares: taken.reduce((sum, t) => sum + t.shares, 0),
      cost: taken.reduce((sum, t) => sum + t.cost, 0),
    };
  }

  it("keeps y x n at or above its value at the quote through any buys against the offers one quote leaves resting", () => {
    const random = new SeededRandom(4242);
    let windowsWithSeveralBuys = 0;
    let buysUnderPreviousPool = 0;
    for (let run = 0; run < 400; run += 1) {
      let book = eitherBook(random);
      let offers: readonly Offer[] = computeOffers(book, randomSettings(random));
      const atQuote = curveProduct(book);
      const shares = { YES: 0, NO: 0 };
      let spent = 0;
      let buys = 0;
      for (let left = random.int(1, 40); left > 0; left -= 1) {
        const side: Side = random.next() < 0.5 ? "YES" : "NO";
        const wholeCredits = Math.floor(costOfSide(offers, side) / MICROS_PER_UNIT);
        if (wholeCredits < 1) continue;
        const amount = random.int(1, random.next() < 0.5 ? Math.min(wholeCredits, 5) : wholeCredits);
        const result = buyFromResting(book, offers, side, amount);
        expect(result).not.toBeNull();
        const before = curveProduct(book);
        book = result!.book;
        offers = result!.offers;
        shares[side] += result!.shares;
        spent += result!.cost;
        buys += 1;
        // A single buy can land under the pool just before it, never under the quote's own product.
        if (curveProduct(book) < before) buysUnderPreviousPool += 1;
        expect(curveProduct(book)).toBeGreaterThanOrEqual(atQuote);
      }
      expect(Math.min(shares.YES, shares.NO)).toBeLessThanOrEqual(spent);
      if (buys > 1) windowsWithSeveralBuys += 1;
    }
    // Not vacuous: there are windows with several buys, and some buys do take y x n under the pool before them.
    expect(windowsWithSeveralBuys).toBeGreaterThan(100);
    expect(buysUnderPreviousPool).toBeGreaterThan(0);
  });

  it("pins a case where one-credit YES buys from one quote take y x n under the previous pool, never under the quote's", () => {
    let book = freshBook(1000, 10_000);
    let offers: readonly Offer[] = computeOffers(book, DEFAULT_SETTINGS);
    const atQuote = curveProduct(book);
    const lowering: number[] = [];
    for (let buy = 1; buy <= 12; buy += 1) {
      const before = curveProduct(book);
      const result = buyFromResting(book, offers, "YES", 1);
      expect(result).not.toBeNull();
      book = result!.book;
      offers = result!.offers;
      if (curveProduct(book) < before) lowering.push(buy);
      expect(curveProduct(book)).toBeGreaterThanOrEqual(atQuote);
    }
    // "Every fill pays what the curve asks, so y x n never falls" is false per fill; it holds against the quote.
    expect(lowering[0]).toBe(6);
  });

  it("sells no pair under 1 credit to a buyer alternating YES and NO with a requote between, at the narrowest spread", () => {
    for (const fundingCredits of [1, 7, 5000, 1_000_000]) {
      for (const p0 of [10_000, 300_000, 500_000, 600_000, 980_000]) {
        for (const takeWholeLevel of [true, false]) {
          let book = freshBook(fundingCredits, p0);
          const shares = { YES: 0, NO: 0 };
          let spent = 0;
          for (let cycle = 0; cycle < 200; cycle += 1) {
            for (const side of SIDES) {
              const offers = computeOffers(book, TIGHTEST);
              const cheapest = sortOffers(offers).find((offer) => offer.side === side);
              if (cheapest === undefined) continue;
              const levelCost = payFor(cheapest.sharesMicro, cheapest.priceMicro);
              let taken: Taken[] = [];
              if (takeWholeLevel) taken = [{ offer: cheapest, shares: cheapest.sharesMicro, cost: levelCost }];
              else if (levelCost >= MICROS_PER_UNIT) taken = buyWithBudget(offers, side, Math.floor(levelCost / MICROS_PER_UNIT) * MICROS_PER_UNIT)!;
              for (const { offer, shares: count, cost } of taken) {
                book = { ...book, holdings: settle(book.holdings, offer, count) };
                shares[side] += count;
                spent += cost;
              }
            }
            expect(Math.min(shares.YES, shares.NO)).toBeLessThanOrEqual(spent);
          }
        }
      }
    }
  });
});
