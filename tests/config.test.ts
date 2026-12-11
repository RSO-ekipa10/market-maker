import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_RUNTIME_SETTINGS, MAX_SHUTDOWN_DELAY_MS, keycloakTokenUrl, loadConfig, runtimeSettingsOf } from "../src/config.js";

const PRODUCTION = {
  KEYCLOAK_REALM: "chance",
  KEYCLOAK_URL: "http://keycloak:8080",
  MARKET_MAKER_CLIENT_SECRET: "test-secret", // hooks:allow test value
  TRADING_URL: "http://trading:8081/",
};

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
    const config = loadConfig(PRODUCTION);
    expect(config).toEqual({
      appEnv: "production",
      isLocal: false,
      port: 8080,
      logLevel: "info",
      tradingUrl: "http://trading:8081",
      keycloak: { url: "http://keycloak:8080", realm: "chance", clientId: "market-maker", clientSecret: PRODUCTION.MARKET_MAKER_CLIENT_SECRET },
      tradingPolicy: { timeoutMs: 3000, retries: 2, circuitFailures: 5, circuitHalfOpenMs: 10_000 },
      quoting: { enabled: true, spreadMicro: 20_000, levels: 3 },
      shutdownDelayMs: 0,
    });
    expect(runtimeSettingsOf(config)).toEqual(DEFAULT_RUNTIME_SETTINGS);
    expect(keycloakTokenUrl(config.keycloak!)).toBe("http://keycloak:8080/realms/chance/protocol/openid-connect/token");
  });

  it("requires trading and Keycloak outside local mode and names every problem", () => {
    expect(problemsOf({})).toEqual([expect.stringContaining("TRADING_URL"), expect.stringContaining("KEYCLOAK_URL")]);
    expect(problemsOf({ ...PRODUCTION, KEYCLOAK_REALM: "", MARKET_MAKER_CLIENT_SECRET: "" })).toEqual([
      "KEYCLOAK_REALM is required when KEYCLOAK_URL is set",
      "MARKET_MAKER_CLIENT_SECRET is required when KEYCLOAK_URL is set",
    ]);
  });

  it("runs locally without trading, but wants Keycloak as soon as TRADING_URL is set", () => {
    expect(loadConfig({ APP_ENV: "local" })).toMatchObject({ isLocal: true, tradingUrl: null, keycloak: null });
    expect(problemsOf({ APP_ENV: "local", TRADING_URL: "http://localhost:8091" })).toEqual([expect.stringContaining("KEYCLOAK_URL is required when TRADING_URL")]);
  });

  it("takes the client id and the policy from the environment, URLs without a trailing slash", () => {
    const config = loadConfig({
      ...PRODUCTION,
      KEYCLOAK_URL: "https://sso.example/",
      MARKET_MAKER_CLIENT_ID: "bot",
      KEYCLOAK_REALM: "my realm",
      TRADING_TIMEOUT_MS: "100",
      TRADING_RETRIES: "0",
      TRADING_CIRCUIT_FAILURES: "100",
      TRADING_CIRCUIT_HALF_OPEN_MS: "600000",
    });
    expect(config.keycloak).toMatchObject({ url: "https://sso.example", clientId: "bot" });
    expect(keycloakTokenUrl(config.keycloak!)).toBe("https://sso.example/realms/my%20realm/protocol/openid-connect/token");
    expect(config.tradingPolicy).toEqual({ timeoutMs: 100, retries: 0, circuitFailures: 100, circuitHalfOpenMs: 600_000 });
  });

  it.each([
    ["TRADING_URL", "ftp://trading"],
    ["TRADING_URL", "http://user:pw@trading:8081"],
    ["KEYCLOAK_URL", "keycloak:8080"],
    ["TRADING_TIMEOUT_MS", "99"],
    ["TRADING_RETRIES", "11"],
    ["TRADING_CIRCUIT_FAILURES", "0"],
    ["TRADING_CIRCUIT_HALF_OPEN_MS", "999"],
  ])("refuses %s=%s and names only the setting", (name, value) => {
    expect(problemsOf({ ...PRODUCTION, [name]: value })).toEqual([expect.stringContaining(name)]);
  });

  it("never prints the client secret, whatever else is wrong", () => {
    const secret = PRODUCTION.MARKET_MAKER_CLIENT_SECRET;
    const invalid: NodeJS.ProcessEnv[] = [
      { KEYCLOAK_URL: "not a url" },
      { KEYCLOAK_REALM: "" },
      { KEYCLOAK_URL: `http://admin:${secret}@keycloak:8080` },
      { TRADING_URL: "ftp://trading" },
      // a secret pasted into the wrong key: the problem names the key only
      { SPREAD_MICRO: secret, LEVELS: secret, QUOTING_ENABLED: secret },
    ];
    for (const change of invalid) {
      const env = { ...PRODUCTION, ...change };
      expect(problemsOf(env).join("\n")).not.toContain(secret);
      try {
        loadConfig(env);
      } catch (error) {
        expect(String(error)).not.toContain(secret);
      }
    }
  });

  it("reads every setting, trimming the values", () => {
    const config = loadConfig({ ...PRODUCTION, APP_ENV: " dev ", PORT: "9000", LOG_LEVEL: "debug", SHUTDOWN_DELAY_MS: "2500" });
    expect(config).toMatchObject({ appEnv: "dev", isLocal: false, port: 9000, logLevel: "debug", shutdownDelayMs: 2500 });
  });

  it("reads the quoting keys", () => {
    const config = loadConfig({ ...PRODUCTION, QUOTING_ENABLED: "false", SPREAD_MICRO: "200000", LEVELS: "10", LOG_LEVEL: "warn" });

    expect(config.quoting).toEqual({ enabled: false, spreadMicro: 200_000, levels: 10 });
    expect(runtimeSettingsOf(config)).toEqual({ logLevel: "warn", quoting: { enabled: false, spreadMicro: 200_000, levels: 10 } });
  });

  it("hands out the startup values of the runtime keys as a copy", () => {
    const config = loadConfig(PRODUCTION);

    runtimeSettingsOf(config).quoting.levels = 1;

    expect(config.quoting.levels).toBe(3);
  });

  it.each([
    ["SPREAD_MICRO", "19999", "SPREAD_MICRO must be an integer from 20000 to 200000"],
    ["SPREAD_MICRO", "200001", "SPREAD_MICRO must be an integer from 20000 to 200000"],
    ["LEVELS", "0", "LEVELS must be an integer from 1 to 10"],
    ["LEVELS", "11", "LEVELS must be an integer from 1 to 10"],
    ["QUOTING_ENABLED", "yes", "QUOTING_ENABLED must be true or false"],
    ["QUOTING_ENABLED", "TRUE", "QUOTING_ENABLED must be true or false"],
  ])("refuses %s=%s", (name, value, problem) => {
    expect(problemsOf({ ...PRODUCTION, [name]: value })).toEqual([problem]);
  });

  it("treats a blank value as not set", () => {
    expect(loadConfig({ ...PRODUCTION, PORT: "  ", LOG_LEVEL: "" })).toMatchObject({ port: 8080, logLevel: "info" });
  });

  it("accepts the bounds of the numbers", () => {
    expect(loadConfig({ ...PRODUCTION, PORT: "1", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS) })).toMatchObject({ port: 1, shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS });
    expect(loadConfig({ ...PRODUCTION, PORT: "65535" }).port).toBe(65535);
  });

  it("names every problem at once and never prints a value", () => {
    const env = { ...PRODUCTION, PORT: "99999", LOG_LEVEL: "loud", SHUTDOWN_DELAY_MS: "15001", APP_ENV: "Prod_1" };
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
    expect(problemsOf({ ...PRODUCTION, PORT: port })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });
});
