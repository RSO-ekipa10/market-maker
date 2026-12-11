import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mathRandom, newCorrelationId, systemClock, systemDelay } from "../../src/adapters/system.js";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("the real clock, waits and ids", () => {
  describe("with the system time frozen", () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: new Date("2026-11-30T23:59:58.500Z") });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("reads the time from the system on every call", () => {
      expect(systemClock.now().toISOString()).toBe("2026-11-30T23:59:58.500Z");
      vi.advanceTimersByTime(1500);
      expect(systemClock.now().toISOString()).toBe("2026-12-01T00:00:00.000Z");
    });

    it("hands out a fresh Date, so a caller cannot move the clock", () => {
      const taken = systemClock.now();
      taken.setUTCFullYear(2000);

      expect(systemClock.now().getUTCFullYear()).toBe(2026);
    });

    it("sleeps exactly as long as asked", async () => {
      let woke = false;
      const sleep = systemDelay.sleep(400).then(() => {
        woke = true;
      });

      await vi.advanceTimersByTimeAsync(399);
      expect(woke).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await sleep;
      expect(woke).toBe(true);
    });
  });

  it("draws numbers from 0 up to but not including 1", () => {
    for (let i = 0; i < 300; i += 1) {
      const drawn = mathRandom.next();
      expect(drawn >= 0 && drawn < 1).toBe(true);
    }
  });

  it("makes a different random UUID for every trigger", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const id = newCorrelationId();
      expect(id).toMatch(UUID_V4);
      seen.add(id);
    }
    expect(seen.size).toBe(25);
  });
});
