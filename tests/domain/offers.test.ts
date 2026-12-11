import { describe, expect, it } from "vitest";
import { quotingStateOf } from "../../src/domain/book.js";
import { DomainError } from "../../src/domain/errors.js";
import { bestPriceMicro, offerViolations, offeredBySide, sameOffers, sortOffers } from "../../src/domain/offers.js";
import type { Offer } from "../../src/domain/offers.js";
import { ceilToGrid, isMicroQuantity, isPriceMicro, isSide, otherSide } from "../../src/domain/units.js";
import { bookOf, credits } from "../support/fakes.js";

const yesAt = (priceMicro: number, sharesMicro = credits(10)): Offer => ({ side: "YES", priceMicro, sharesMicro });
const noAt = (priceMicro: number, sharesMicro = credits(10)): Offer => ({ side: "NO", priceMicro, sharesMicro });

// 20 + 5 credits can be delivered per side.
const account = { balanceMicro: credits(5), yesMicro: credits(20), noMicro: credits(20) };

describe("units", () => {
  it.each([
    [10_000, true],
    [990_000, true],
    [500_000, true],
    [0, false],
    [1_000_000, false],
    [505_000, false],
    [510_000.5, false],
    [-10_000, false],
    ["510000", false],
  ])("isPriceMicro(%j) is %s", (value, expected) => {
    expect(isPriceMicro(value)).toBe(expected);
  });

  it.each([
    [0, true],
    [Number.MAX_SAFE_INTEGER, true],
    [-1, false],
    [0.5, false],
    [Number.MAX_SAFE_INTEGER + 1, false],
    [Number.NaN, false],
    [null, false],
  ])("isMicroQuantity(%j) is %s", (value, expected) => {
    expect(isMicroQuantity(value)).toBe(expected);
  });

  it("rounds a price up to the grid and never below 0.01, with the result free to pass 0.99", () => {
    expect(ceilToGrid(-5)).toBe(10_000);
    expect(ceilToGrid(0)).toBe(10_000);
    expect(ceilToGrid(510_000)).toBe(510_000);
    expect(ceilToGrid(510_001)).toBe(520_000);
    expect(ceilToGrid(995_000)).toBe(1_000_000);
  });

  it("knows the sides", () => {
    expect(isSide("YES")).toBe(true);
    expect(isSide("NO")).toBe(true);
    expect(isSide("yes")).toBe(false);
    expect(isSide(undefined)).toBe(false);
    expect(otherSide("YES")).toBe("NO");
    expect(otherSide("NO")).toBe("YES");
  });
});

describe("DomainError", () => {
  it("carries a code and the field that was refused", () => {
    const error = new DomainError("invalid_input", "no good", "levels");
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "DomainError", code: "invalid_input", field: "levels", message: "no good" });
  });
});

describe("offer lists", () => {
  const list = [noAt(400_000), yesAt(620_000), noAt(390_000), yesAt(610_000)];

  it("sorts YES before NO and each side by price, without touching the input", () => {
    const before = structuredClone(list);
    expect(sortOffers(list).map(({ side, priceMicro }) => `${side}@${priceMicro}`)).toEqual([
      "YES@610000",
      "YES@620000",
      "NO@390000",
      "NO@400000",
    ]);
    expect(list).toEqual(before);
  });

  it("compares lists as sets of offers", () => {
    expect(sameOffers(list, [...list].reverse())).toBe(true);
    expect(sameOffers([], [])).toBe(true);
    expect(sameOffers(list, list.slice(1))).toBe(false);
    expect(sameOffers([yesAt(610_000, 1)], [yesAt(610_000, 2)])).toBe(false);
    expect(sameOffers([yesAt(610_000)], [yesAt(620_000)])).toBe(false);
    expect(sameOffers([yesAt(610_000)], [noAt(610_000)])).toBe(false);
  });

  it("finds the best price and the total of a side", () => {
    expect(bestPriceMicro(list, "YES")).toBe(610_000);
    expect(bestPriceMicro(list, "NO")).toBe(390_000);
    expect(bestPriceMicro([], "YES")).toBeNull();
    expect(bestPriceMicro([noAt(500_000)], "YES")).toBeNull();
    expect(offeredBySide(list)).toEqual({ YES: BigInt(credits(20)), NO: BigInt(credits(20)) });
    expect(offeredBySide([yesAt(500_000, Number.MAX_SAFE_INTEGER), yesAt(510_000, Number.MAX_SAFE_INTEGER)]).YES).toBe(2n * BigInt(Number.MAX_SAFE_INTEGER));
  });

  it("accepts what trading accepts", () => {
    expect(offerViolations([yesAt(610_000), noAt(400_000)], account, 10)).toEqual([]);
    expect(offerViolations([], account, 1)).toEqual([]);
    // Exactly what the account can deliver: 20 held + 5 credits that can become pairs.
    expect(offerViolations([yesAt(610_000, credits(25))], account, 10)).toEqual([]);
    // The cheapest pair costs exactly 1 credit.
    expect(offerViolations([yesAt(600_000), noAt(400_000)], account, 10)).toEqual([]);
  });

  it.each([
    ["a price off the grid", [yesAt(605_000)], 10, "off the grid"],
    ["a price above 0.99", [yesAt(1_000_000)], 10, "off the grid"],
    ["a size of zero", [yesAt(610_000, 0)], 10, "no positive safe size"],
    ["a size that is not an integer", [yesAt(610_000, 1.5)], 10, "no positive safe size"],
    ["two offers at one price", [yesAt(610_000), yesAt(610_000)], 10, "two offers at 610000"],
    ["more offers than the side may have", [yesAt(610_000), yesAt(620_000)], 1, "more than 1"],
    ["a crossed list", [yesAt(500_000), noAt(490_000)], 10, "crossed"],
    ["more than the account can deliver", [yesAt(610_000, credits(26))], 10, "more than the"],
  ] as const)("names the rule broken by %s", (_name, offers, maxPerSide, text) => {
    expect(offerViolations(offers, account, maxPerSide)).toEqual([expect.stringContaining(text)]);
  });

  it("reports every rule at once", () => {
    const problems = offerViolations([yesAt(605_000, 0), yesAt(605_000, 0)], account, 1);
    expect(problems.length).toBeGreaterThanOrEqual(4);
  });
});

describe("quotingStateOf", () => {
  const now = new Date("2026-11-01T10:00:00.000Z");

  it("quotes an open market, and a funded one once it has a starting price", () => {
    const expected = { kind: "quote", fundingMicro: credits(5000), startingPriceMicro: 500_000, maxOffersPerSide: 10 };
    expect(quotingStateOf(bookOf(), now)).toEqual(expected);
    expect(quotingStateOf(bookOf({ status: "funded" }), now)).toEqual(expected);
  });

  it("passes on the offer limit of the book, whatever trading set it to", () => {
    for (const maxOffersPerSide of [1, 4, 50]) {
      expect(quotingStateOf(bookOf({ maxOffersPerSide }), now)).toMatchObject({ kind: "quote", maxOffersPerSide });
    }
  });

  it("stops on a closed or resolved market and from the close time on", () => {
    expect(quotingStateOf(bookOf({ status: "closed" }), now)).toEqual({ kind: "stopped", reason: "closed" });
    expect(quotingStateOf(bookOf({ status: "resolved" }), now)).toEqual({ kind: "stopped", reason: "resolved" });
    expect(quotingStateOf(bookOf({ closeTime: now }), now)).toEqual({ kind: "stopped", reason: "past_close_time" });
    expect(quotingStateOf(bookOf({ closeTime: new Date(now.getTime() + 1) }), now).kind).toBe("quote");
  });

  it("is not ready without the funding or without the starting price", () => {
    expect(quotingStateOf(bookOf({ fundingCredits: null }), now)).toEqual({ kind: "not_ready", reason: "not_funded" });
    expect(quotingStateOf(bookOf({ status: "funded", startingPriceMicro: null, closeTime: null }), now)).toEqual({
      kind: "not_ready",
      reason: "no_starting_price",
    });
  });
});
