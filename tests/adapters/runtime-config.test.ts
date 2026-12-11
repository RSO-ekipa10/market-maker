import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeConfigWatcher, RuntimeSettingsHolder } from "../../src/adapters/runtime-config.js";
import type { RuntimeConfigWatcherOptions } from "../../src/adapters/runtime-config.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../../src/config.js";
import type { RuntimeSettings } from "../../src/config.js";
import { RecordingLogger } from "../support/fakes.js";

const STARTUP = DEFAULT_RUNTIME_SETTINGS;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("RuntimeSettingsHolder", () => {
  it("keeps its own copy of what it is given", () => {
    const holder = new RuntimeSettingsHolder(STARTUP);
    const next: RuntimeSettings = { logLevel: "debug", quoting: { ...STARTUP.quoting, levels: 7 } };

    holder.set(next);
    next.quoting.levels = 1;

    expect(holder.current().levels).toBe(7);
    expect(holder.get().logLevel).toBe("debug");
    expect(STARTUP.quoting.levels).toBe(3);
  });
});

describe("RuntimeConfigWatcher", () => {
  let folder: string;
  let file: string;
  let logger: RecordingLogger;
  let holder: RuntimeSettingsHolder;
  let changes: number;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "mm-runtime-"));
    file = join(folder, "runtime.env");
    logger = new RecordingLogger();
    holder = new RuntimeSettingsHolder(STARTUP);
    changes = 0;
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  /** Wired like main.ts wires it: the holder is both the settings in force and where changes go. */
  function watcher(extra: Partial<RuntimeConfigWatcherOptions> = {}): RuntimeConfigWatcher {
    return new RuntimeConfigWatcher({
      path: file,
      everyMs: 5,
      startup: STARTUP,
      inForce: () => holder.get(),
      logger,
      apply: (settings) => {
        changes += 1;
        holder.set(settings);
      },
      ...extra,
    });
  }

  it("applies the file when it first reads it and again only after its content changed", async () => {
    await writeFile(file, "SPREAD_MICRO=40000\n");
    const watching = watcher();

    expect(await watching.checkNow()).toBe(true);
    expect(await watching.checkNow()).toBe(false);
    expect(holder.current()).toMatchObject({ spreadMicro: 40_000, levels: 3 });

    await writeFile(file, "SPREAD_MICRO=40000\nLEVELS=4\n");
    expect(await watching.checkNow()).toBe(true);
    expect(holder.current()).toMatchObject({ spreadMicro: 40_000, levels: 4 });
    expect(changes).toBe(2);
    expect(logger.messages("info")).toEqual(["Applied the runtime configuration", "Applied the runtime configuration"]);
  });

  it("polls while it runs and stops polling after stop()", async () => {
    await writeFile(file, "LOG_LEVEL=warn\n");
    const watching = watcher();
    await watching.start();
    expect(holder.get().logLevel).toBe("warn");

    await writeFile(file, "LOG_LEVEL=debug\n");
    await vi.waitFor(() => expect(holder.get().logLevel).toBe("debug"));

    await watching.stop();
    // Lets a read that was already under way finish before the file changes again.
    await pause(20);
    await writeFile(file, "LOG_LEVEL=error\n");
    await pause(40);
    expect(holder.get().logLevel).toBe("debug");
  });

  it("keeps the value in force for a wrong key and falls back to the startup value only without `inForce`", async () => {
    await writeFile(file, "SPREAD_MICRO=40000\n");
    const watching = watcher();
    await watching.checkNow();

    await writeFile(file, "SPREAD_MICRO=3\nLEVELS=4\n");
    await watching.checkNow();
    expect(holder.current()).toMatchObject({ spreadMicro: 40_000, levels: 4 });
    expect(logger.messages("warn")).toEqual(["Ignored a setting of the runtime configuration file"]);
    expect(logger.lines.find((line) => line.level === "warn")?.fields).toMatchObject({ problem: expect.stringContaining("SPREAD_MICRO") });

    const forgetful = watcher({ inForce: undefined, apply: (settings) => holder.set(settings) });
    await forgetful.checkNow();
    expect(holder.current().spreadMicro).toBe(STARTUP.quoting.spreadMicro);
  });

  it("switches quoting off for a mistyped kill switch, and says so at error level", async () => {
    const watching = watcher();
    await writeFile(file, "QUOTING_ENABLED=flase\nSPREAD_MICRO=30000\n");

    await watching.checkNow();

    // A restarted bot has quoting on in its startup settings, and the first file it reads must still stop it.
    expect(holder.current()).toMatchObject({ enabled: false, spreadMicro: 30_000 });
    expect(logger.messages("error")).toEqual([expect.stringContaining("QUOTING_ENABLED")]);
  });

  it("does not quote again after the kill switch was emptied, only after an explicit true", async () => {
    const watching = watcher();
    await writeFile(file, "QUOTING_ENABLED=false\n");
    await watching.checkNow();

    // An edit that leaves `QUOTING_ENABLED=` behind is not "unset": the startup value (true) must not come back.
    await writeFile(file, "QUOTING_ENABLED=\n");
    await watching.checkNow();
    expect(holder.current().enabled).toBe(false);
    expect(logger.messages("error")).toHaveLength(1);

    await writeFile(file, "QUOTING_ENABLED=true\n");
    await watching.checkNow();
    expect(holder.current().enabled).toBe(true);
    expect(logger.messages("error")).toHaveLength(1);
  });

  it("lets a key the environment sets keep its value", async () => {
    holder.set({ ...STARTUP, quoting: { ...STARTUP.quoting, levels: 6 } });
    const watching = watcher({ startup: holder.get(), envKeys: ["LEVELS"] });
    await writeFile(file, "LEVELS=2\nLOG_LEVEL=trace\n");

    await watching.checkNow();

    expect(holder.current().levels).toBe(6);
    expect(holder.get().logLevel).toBe("trace");
  });

  it("keeps the settings and logs once while the file cannot be read, and again after a second loss", async () => {
    const watching = watcher();

    expect(await watching.checkNow()).toBe(false);
    expect(await watching.checkNow()).toBe(false);
    expect(changes).toBe(0);
    expect(logger.messages("warn")).toHaveLength(1);

    await writeFile(file, "LEVELS=2\n");
    expect(await watching.checkNow()).toBe(true);
    await unlink(file);
    expect(await watching.checkNow()).toBe(false);
    expect(logger.messages("warn")).toHaveLength(2);
    expect(holder.current().levels).toBe(2);
  });
});
