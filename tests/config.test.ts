import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_RUNTIME_SETTINGS,
  MAX_SHUTDOWN_DELAY_MS,
  keycloakTokenUrl,
  loadConfig,
  parseRuntimeFile,
  runtimeKeysInEnv,
  runtimeSettingsOf,
} from "../src/config.js";
import type { RuntimeSettings } from "../src/config.js";

const PRODUCTION = {
  KEYCLOAK_REALM: "chance",
  KEYCLOAK_URL: "http://keycloak:8080",
  MARKET_MAKER_CLIENT_SECRET: "test-secret", // hooks:allow test value
  NATS_URL: "nats://nats:4222",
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
      metricsPort: 9464,
      version: "unknown",
      tracesEndpoint: null,
      logLevel: "info",
      runtimeConfigFile: null,
      runtimeConfigPollMs: 10_000,
      natsUrl: "nats://nats:4222",
      tradingUrl: "http://trading:8081",
      keycloak: { url: "http://keycloak:8080", realm: "chance", clientId: "market-maker", clientSecret: PRODUCTION.MARKET_MAKER_CLIENT_SECRET },
      tradingPolicy: { timeoutMs: 3000, retries: 2, circuitFailures: 5, circuitHalfOpenMs: 10_000 },
      quoting: { enabled: true, spreadMicro: 20_000, levels: 3, recheckIntervalMs: 30_000 },
      shutdownDelayMs: 0,
    });
    expect(runtimeSettingsOf(config)).toEqual(DEFAULT_RUNTIME_SETTINGS);
    expect(keycloakTokenUrl(config.keycloak!)).toBe("http://keycloak:8080/realms/chance/protocol/openid-connect/token");
  });

  it("requires NATS, trading and Keycloak outside local mode and names every problem", () => {
    expect(problemsOf({})).toEqual([expect.stringContaining("NATS_URL"), expect.stringContaining("TRADING_URL"), expect.stringContaining("KEYCLOAK_URL")]);
    expect(problemsOf({ ...PRODUCTION, KEYCLOAK_REALM: "", MARKET_MAKER_CLIENT_SECRET: "" })).toEqual([
      "KEYCLOAK_REALM is required when KEYCLOAK_URL is set",
      "MARKET_MAKER_CLIENT_SECRET is required when KEYCLOAK_URL is set",
    ]);
  });

  it("runs locally without NATS and trading, but wants Keycloak as soon as TRADING_URL is set", () => {
    expect(loadConfig({ APP_ENV: "local" })).toMatchObject({ isLocal: true, natsUrl: null, tradingUrl: null, keycloak: null });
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
    ["NATS_URL", "http://nats:4222"],
    ["NATS_URL", "nats://user:pw@nats:4222"],
    ["TRADING_URL", "ftp://trading"],
    ["TRADING_URL", "http://user:pw@trading:8081"],
    ["KEYCLOAK_URL", "keycloak:8080"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", "tempo:4318"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", "http://user:pw@tempo:4318"],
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
      { SPREAD_MICRO: secret, LEVELS: secret, QUOTING_ENABLED: secret, RECHECK_INTERVAL_MS: secret },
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

  it("reads where the traces go and which version sends them; an empty value is none", () => {
    expect(loadConfig({ ...PRODUCTION, OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318/", SERVICE_VERSION: "c0ffee" })).toMatchObject({ tracesEndpoint: "http://tempo:4318", version: "c0ffee" });
    expect(loadConfig({ ...PRODUCTION, OTEL_EXPORTER_OTLP_ENDPOINT: "", SERVICE_VERSION: "" })).toMatchObject({ tracesEndpoint: null, version: "unknown" });
  });

  it("reads the quoting keys", () => {
    const config = loadConfig({ ...PRODUCTION, QUOTING_ENABLED: "false", SPREAD_MICRO: "200000", LEVELS: "10", RECHECK_INTERVAL_MS: "5000", LOG_LEVEL: "warn" });
    const quoting = { enabled: false, spreadMicro: 200_000, levels: 10, recheckIntervalMs: 5000 };

    expect(config.quoting).toEqual(quoting);
    expect(runtimeSettingsOf(config)).toEqual({ logLevel: "warn", quoting });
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
    ["RECHECK_INTERVAL_MS", "4999", "RECHECK_INTERVAL_MS must be an integer from 5000 to 600000"],
    ["RECHECK_INTERVAL_MS", "600001", "RECHECK_INTERVAL_MS must be an integer from 5000 to 600000"],
    ["QUOTING_ENABLED", "yes", "QUOTING_ENABLED must be true or false"],
    ["QUOTING_ENABLED", "TRUE", "QUOTING_ENABLED must be true or false"],
  ])("refuses %s=%s", (name, value, problem) => {
    expect(problemsOf({ ...PRODUCTION, [name]: value })).toEqual([problem]);
  });

  it("reads where the runtime file is and how often to look at it", () => {
    expect(loadConfig({ ...PRODUCTION, RUNTIME_CONFIG_FILE: " /etc/mm/runtime.env ", RUNTIME_CONFIG_POLL_MS: "1000" })).toMatchObject({
      runtimeConfigFile: "/etc/mm/runtime.env",
      runtimeConfigPollMs: 1000,
    });
    expect(problemsOf({ ...PRODUCTION, RUNTIME_CONFIG_POLL_MS: "999" })).toEqual(["RUNTIME_CONFIG_POLL_MS must be an integer from 1000 to 3600000"]);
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

  it("serves the metrics on a port of their own, never the probes' one", () => {
    const clash = ["METRICS_PORT must differ from PORT"];

    expect(loadConfig({ ...PRODUCTION, METRICS_PORT: "9100" }).metricsPort).toBe(9100);
    expect(problemsOf({ ...PRODUCTION, METRICS_PORT: "8080" })).toEqual(clash);
    expect(problemsOf({ ...PRODUCTION, PORT: "9464" })).toEqual(clash);
    expect(problemsOf({ ...PRODUCTION, METRICS_PORT: "0" })).toEqual(["METRICS_PORT must be an integer from 1 to 65535"]);
  });

  it.each(["0", "-1", "80.5", "eighty", "12abc"])("refuses the port %s", (port) => {
    expect(problemsOf({ ...PRODUCTION, PORT: port })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });
});

describe("parseRuntimeFile", () => {
  const startup = DEFAULT_RUNTIME_SETTINGS;
  const withQuoting = (changes: Partial<RuntimeSettings["quoting"]>): RuntimeSettings => ({ ...startup, quoting: { ...startup.quoting, ...changes } });

  it("takes every runtime key from the file and the startup value of a key it lacks", () => {
    const result = parseRuntimeFile("# the bot is tuned\nLOG_LEVEL=debug\n\nQUOTING_ENABLED=false\nSPREAD_MICRO=40000\nRECHECK_INTERVAL_MS=45000\n", startup);

    expect(result.settings).toEqual({ logLevel: "debug", quoting: { enabled: false, spreadMicro: 40_000, levels: 3, recheckIntervalMs: 45_000 } });
    expect(result.problems).toEqual([]);
    expect(parseRuntimeFile("", startup).settings).toEqual(startup);
  });

  it("lets the last of a repeated key count, with CRLF line ends and spaces around the key", () => {
    expect(parseRuntimeFile("LEVELS=2\r\n LEVELS = 4 \r\n", startup).settings.quoting.levels).toBe(4);
  });

  it("keeps the value in force for a wrong or empty key and reports an unknown one", () => {
    const inForce: RuntimeSettings = { logLevel: "debug", quoting: { enabled: true, spreadMicro: 40_000, levels: 5, recheckIntervalMs: 60_000 } };

    const result = parseRuntimeFile("LOG_LEVEL=loud\nSPREAD_MICRO=1\nLEVELS=\nRECHECK_INTERVAL_MS=soon\nLEVLES=4\njunk", startup, [], inForce);

    expect(result.settings).toEqual(inForce);
    expect(result.quotingFailedClosed).toBe(false);
    expect(result.problems).toEqual([
      expect.stringContaining("Line 5: LEVLES is not a runtime key"),
      expect.stringContaining("Line 6: a line without KEY=value"),
      expect.stringContaining("Line 3: LEVELS has no value"),
      expect.stringContaining("LOG_LEVEL must be one of"),
      expect.stringContaining("SPREAD_MICRO must be an integer"),
      expect.stringContaining("RECHECK_INTERVAL_MS must be an integer"),
    ]);
  });

  it("switches quoting off for a wrong kill switch, whatever is in force, and for a restart with nothing in force", () => {
    for (const inForce of [withQuoting({ enabled: false }), withQuoting({ enabled: true }), undefined]) {
      const result = parseRuntimeFile("QUOTING_ENABLED=flase\nSPREAD_MICRO=30000", startup, [], inForce);

      expect(result.settings.quoting).toMatchObject({ enabled: false, spreadMicro: 30_000 });
      expect(result.quotingFailedClosed).toBe(true);
      expect(result.problems).toEqual([expect.stringContaining("QUOTING_ENABLED must be true or false")]);
    }
  });

  it.each(["QUOTING_ENABLED=", "QUOTING_ENABLED=   ", "QUOTING_ENABLED=\r\nSPREAD_MICRO=30000", "QUOTING_ENABLED=true\nQUOTING_ENABLED="])(
    "treats an emptied kill switch as wrong, not as missing: %j",
    (content) => {
      const result = parseRuntimeFile(content, startup, [], withQuoting({ enabled: false }));

      expect(result.settings.quoting.enabled).toBe(false);
      expect(result.quotingFailedClosed).toBe(true);
      expect(result.problems).toEqual([expect.stringContaining("QUOTING_ENABLED has no value")]);
    },
  );

  it("quotes again for a true after an empty line, and for a line deleted outright", () => {
    const off = withQuoting({ enabled: false });

    expect(parseRuntimeFile("QUOTING_ENABLED=\nQUOTING_ENABLED=true", startup, [], off)).toMatchObject({ settings: { quoting: { enabled: true } }, problems: [] });
    expect(parseRuntimeFile("SPREAD_MICRO=30000", startup, [], off).settings.quoting.enabled).toBe(true);
  });

  it("does not call a valid true or false a failure", () => {
    expect(parseRuntimeFile("QUOTING_ENABLED=true", startup)).toMatchObject({ problems: [], quotingFailedClosed: false });
    expect(parseRuntimeFile("QUOTING_ENABLED=false", startup)).toMatchObject({ settings: { quoting: { enabled: false } }, quotingFailedClosed: false });
  });

  it("leaves a key the environment sets at its startup value, empty in the file or not", () => {
    const setInEnv = runtimeKeysInEnv({ SPREAD_MICRO: "30000", LEVELS: "  ", LOG_LEVEL: "warn" });
    expect(setInEnv).toEqual(["LOG_LEVEL", "SPREAD_MICRO"]);

    const result = parseRuntimeFile("SPREAD_MICRO=50000\nLEVELS=4\nLOG_LEVEL=", startup, setInEnv, withQuoting({ spreadMicro: 30_000 }));

    expect(result.settings).toEqual({ logLevel: "info", quoting: { enabled: true, spreadMicro: 20_000, levels: 4, recheckIntervalMs: 30_000 } });
    expect(result.problems).toEqual([expect.stringContaining("LOG_LEVEL is set in the environment"), expect.stringContaining("SPREAD_MICRO is set in the environment")]);
    expect(result.quotingFailedClosed).toBe(false);
  });
});

describe("settings from files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "config-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a file in SECRETS_DIR wins over the environment", () => {
    writeFileSync(join(dir, "MARKET_MAKER_CLIENT_SECRET"), "from-the-file\n");
    expect(loadConfig({ ...PRODUCTION, SECRETS_DIR: dir }).keycloak?.clientSecret).toBe("from-the-file");
  });

  it("without SECRETS_DIR the environment is read as before", () => {
    writeFileSync(join(dir, "MARKET_MAKER_CLIENT_SECRET"), "from-the-file");
    expect(loadConfig(PRODUCTION).keycloak?.clientSecret).toBe(PRODUCTION.MARKET_MAKER_CLIENT_SECRET);
  });

  it("names a directory that cannot be read beside the other problems", () => {
    const missing = join(dir, "nothing");
    expect(problemsOf({ ...PRODUCTION, PORT: "0", SECRETS_DIR: missing })).toEqual([
      `SECRETS_DIR: the directory ${missing} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);
  });
});
