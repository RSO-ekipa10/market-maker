import { describe, expect, it } from "vitest";
import { TradingUnavailable } from "../../src/usecases/errors.js";
import { KeyedSerializer, STALE_RETRY_BASE_DELAY_MS, staleRetryDelayMs } from "../../src/usecases/support.js";
import { FixedRandom } from "../support/fakes.js";

/** A promise that the test settles by hand. */
function deferred<T>() {
  const handles = {} as { resolve: (value: T) => void; reject: (error: Error) => void };
  const promise = new Promise<T>((resolve, reject) => Object.assign(handles, { resolve, reject }));
  return { promise, ...handles };
}

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

describe("KeyedSerializer", () => {
  it("runs one key at a time and lets another key go on", async () => {
    const serializer = new KeyedSerializer<string>();
    const first = deferred<string>();
    const started: string[] = [];
    const a1 = serializer.run("a", () => {
      started.push("a1");
      return first.promise;
    });
    const a2 = serializer.run("a", () => {
      started.push("a2");
      return Promise.resolve("second");
    });
    const b = serializer.run("b", () => {
      started.push("b");
      return Promise.resolve("other");
    });
    await flush();

    expect(started).toEqual(["a1", "b"]);
    expect(serializer.activeKeys).toBe(1);
    first.resolve("first");

    expect([await a1, await a2, await b]).toEqual(["first", "second", "other"]);
    expect(started).toEqual(["a1", "b", "a2"]);
    expect(serializer.activeKeys).toBe(0);
  });

  it("hands the same waiting run to every caller that comes while it waits", async () => {
    const serializer = new KeyedSerializer<number>();
    const first = deferred<number>();
    const starts: number[] = [];
    const work = (): Promise<number> => {
      starts.push(starts.length + 1);
      return starts.length === 1 ? first.promise : Promise.resolve(starts.length);
    };

    const one = serializer.run("m", work);
    const two = serializer.run("m", work);
    const three = serializer.run("m", work);
    first.resolve(1);

    expect(three).toBe(two);
    expect([await one, await two, await three]).toEqual([1, 2, 2]);
    expect(starts).toEqual([1, 2]);
  });

  it("starts the waiting run after a failed one, and the failure reaches only its own callers", async () => {
    const serializer = new KeyedSerializer<string>();
    const first = deferred<string>();
    const doomed = serializer.run("m", () => first.promise);
    const queued = serializer.run("m", () => Promise.resolve("queued"));
    first.reject(new Error("the run failed"));

    await expect(doomed).rejects.toThrow("the run failed");
    expect(await queued).toBe("queued");
    expect(serializer.activeKeys).toBe(0);
  });

  it("treats work that throws before it returns a promise as a failed run, and takes the next one", async () => {
    const serializer = new KeyedSerializer<string>();

    await expect(
      serializer.run("m", () => {
        throw new Error("at once");
      }),
    ).rejects.toThrow("at once");

    expect(await serializer.run("m", () => Promise.resolve("after"))).toBe("after");
  });
});

describe("staleRetryDelayMs", () => {
  it("grows with the attempt, around the base", () => {
    expect(staleRetryDelayMs(1, new FixedRandom(0.5))).toBe(STALE_RETRY_BASE_DELAY_MS);
    expect(staleRetryDelayMs(4, new FixedRandom(0.5))).toBe(4 * STALE_RETRY_BASE_DELAY_MS);
  });

  it("jitters from half to one and a half times, the upper end excluded", () => {
    expect(staleRetryDelayMs(3, new FixedRandom(0))).toBe(1.5 * STALE_RETRY_BASE_DELAY_MS);
    expect(staleRetryDelayMs(2, new FixedRandom(0.999))).toBeLessThan(3 * STALE_RETRY_BASE_DELAY_MS);
  });
});

describe("TradingUnavailable", () => {
  it("concerns one call unless it says it concerns the whole service", () => {
    expect(new TradingUnavailable("timeout").scope).toBe("call");

    const cause = new Error("circuit open");
    expect(new TradingUnavailable("circuit open", { scope: "service", cause })).toMatchObject({ scope: "service", code: "trading_unavailable", cause });
  });
});
