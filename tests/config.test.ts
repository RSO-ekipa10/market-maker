import { describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

const PRODUCTION = {};

function problemsOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error("loadConfig accepted the environment");
}

describe("loadConfig", () => {
  it("reads a production configuration with its defaults", () => {
    expect(loadConfig(PRODUCTION)).toEqual({ appEnv: "production", port: 8080, logLevel: "info", shutdownDelayMs: 0 });
  });

  it("reads every setting, trimming the values", () => {
    const config = loadConfig({ APP_ENV: " dev ", PORT: "9000", LOG_LEVEL: "debug", SHUTDOWN_DELAY_MS: "2500" });
    expect(config).toEqual({ appEnv: "dev", port: 9000, logLevel: "debug", shutdownDelayMs: 2500 });
  });

  it("treats a blank value as not set", () => {
    expect(loadConfig({ PORT: "  ", LOG_LEVEL: "" })).toMatchObject({ port: 8080, logLevel: "info" });
  });

  it("accepts the bounds of the numbers", () => {
    expect(loadConfig({ PORT: "1", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS) })).toMatchObject({ port: 1, shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS });
    expect(loadConfig({ PORT: "65535" }).port).toBe(65535);
  });

  it("names every problem at once and never prints a value", () => {
    const env = { PORT: "99999", LOG_LEVEL: "loud", SHUTDOWN_DELAY_MS: "15001", APP_ENV: "Prod_1" };
    expect(problemsOf(env)).toEqual([
      "APP_ENV must be lowercase letters, digits and dashes",
      "PORT must be an integer from 1 to 65535",
      "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent",
      `SHUTDOWN_DELAY_MS must be an integer from 0 to ${MAX_SHUTDOWN_DELAY_MS}`,
    ]);
    expect(() => loadConfig(env)).toThrow(/^Invalid configuration:/);
    expect(() => loadConfig(env)).not.toThrow(/Prod_1|loud|99999/);
  });

  it.each(["0", "-1", "80.5", "eighty", "12abc"])("refuses the port %s", (port) => {
    expect(problemsOf({ PORT: port })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });
});
