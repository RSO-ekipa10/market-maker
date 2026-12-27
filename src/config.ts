import { LEVELS_MAX, SPREAD_MICRO_MAX, SPREAD_MICRO_MIN } from "./domain/pricing.js";
import { SecretFilesError, withSecretFiles } from "./secret-files.js";
import type { QuotingSettings } from "./usecases/ports.js";

// Settings come from environment variables, and for the secrets from the files of SECRETS_DIR, which a local run does
// without. They are checked once at startup. All violations are collected and reported
// together in one error; the offending values themselves are never echoed (the client secret is one of them).
//
// ADR-037 orders the sources: defaults, then the watched runtime file, then the environment, which always wins. This
// module reads the runtime keys as their startup values; while the bot runs, the watcher in adapters/runtime-config.ts
// feeds the file through parseRuntimeFile for every key the environment leaves alone.

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const APP_ENV_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** The Keycloak client `market-maker`: the bot's service account for trading's internal port (client credentials). */
export interface KeycloakConfig {
  clientId: string;
  /** Never logged or put into an error. */
  clientSecret: string;
  /** Base URL of Keycloak, without a trailing slash. */
  url: string;
  realm: string;
}

/** How calls to trading are guarded (one cockatiel policy per process; README, "Resilience"). */
export interface TradingPolicyConfig {
  /** Extra attempts of a read after the first one. A PUT is never repeated. */
  retries: number;
  /** Per attempt. */
  timeoutMs: number;
  /** Consecutive failures that open the circuit. */
  circuitFailures: number;
  /** How long the circuit stays open before one call may try again. */
  circuitHalfOpenMs: number;
}

export interface Config {
  /** Environment name: lowercase letters, digits and dashes. "local" may leave out what the others require. */
  appEnv: string;
  isLocal: boolean;
  /** Port the probes listen on. */
  port: number;
  /** Where GET /metrics listens; never the probes' port. */
  metricsPort: number;
  /** The running version, for the traces; the image sets it. */
  version: string;
  /** Where the traces go (OTLP over HTTP); null sends none. */
  tracesEndpoint: string | null;
  logLevel: string;
  /** The ConfigMap file with the runtime keys; null when the bot has none to watch. */
  runtimeConfigFile: string | null;
  runtimeConfigPollMs: number;
  /** NATS server the events are consumed from. Null only in local mode. */
  natsUrl: string | null;
  /** Base URL of trading's internal port, for example http://trading:8081. Null only in local mode. */
  tradingUrl: string | null;
  /** Null only in local mode without TRADING_URL. */
  keycloak: KeycloakConfig | null;
  tradingPolicy: TradingPolicyConfig;
  /** The quoting keys as they are at startup. */
  quoting: QuotingSettings;
  /** Wait between readiness turning 503 and closing the server, for work still in flight. */
  shutdownDelayMs: number;
}

/** Largest allowed drain delay: plus the 10 s a close may take, it still ends within the chart's 30 s grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

/** Longest wait between two attempts of a read (exponential backoff with jitter). */
export const TRADING_RETRY_MAX_DELAY_MS = 2000;

/** The keys that may change while the bot runs: the runtime file overrides their startup values. */
export interface RuntimeSettings {
  logLevel: string;
  quoting: QuotingSettings;
}

/** Bounds of RECHECK_INTERVAL_MS: below 5 s the check would only load trading, above 10 min a market waits too long for its offers. */
export const MIN_RECHECK_INTERVAL_MS = 5000;
export const MAX_RECHECK_INTERVAL_MS = 600_000;

/** The keys a runtime file may set; any other key in it is reported and ignored. */
export const RUNTIME_KEYS = ["LOG_LEVEL", "QUOTING_ENABLED", "SPREAD_MICRO", "LEVELS", "RECHECK_INTERVAL_MS"] as const;

/** Spread 0.02 (the least pricing.ts allows), three levels per side, a check every 30 s. */
export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  logLevel: "info",
  quoting: { enabled: true, spreadMicro: 20_000, levels: 3, recheckIntervalMs: 30_000 },
};

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** Collects violations while reading, so that one pass can report all of them. */
class EnvReader {
  readonly problems: string[] = [];

  /** `emptyKeys`: keys the source sets with nothing after the `=`. They count as invalid, not as missing. */
  constructor(
    private readonly env: Env,
    private readonly emptyKeys: ReadonlySet<string> = new Set(),
  ) {}

  /** The trimmed value, or undefined when unset or blank. */
  string(name: string): string | undefined {
    return this.env[name]?.trim() || undefined;
  }

  /** A URL of one of the protocols, without a login: the secret has its own setting. Returned without a trailing slash. */
  url(name: string, protocols: readonly string[], raw: string | undefined): string | null {
    if (raw === undefined) return null;
    try {
      const parsed = new URL(raw);
      if (protocols.includes(parsed.protocol) && parsed.username === "" && parsed.password === "") return raw.replace(/\/+$/, "");
    } catch {
      // Not a URL at all: reported below like any other wrong one.
    }
    this.problems.push(`${name} must be a URL starting with ${protocols.map((protocol) => `${protocol}//`).join(" or ")}, without a user name or password`);
    return null;
  }

  /** A key that is not set gives `fallback`; one that is set with no value gives `onInvalid`, like a wrong value. */
  private unset<T>(name: string, fallback: T, onInvalid: T): T {
    return this.emptyKeys.has(name) ? onInvalid : fallback;
  }

  /** `onInvalid`: what a set but wrong value gives; `fallback` is what an unset one gives. */
  integer(name: string, fallback: number, min: number, max: number, onInvalid = fallback): number {
    const raw = this.string(name);
    if (raw === undefined) return this.unset(name, fallback, onInvalid);
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= min && parsed <= max) return parsed;
    this.problems.push(`${name} must be an integer from ${min} to ${max}`);
    return onInvalid;
  }

  boolean(name: string, fallback: boolean, onInvalid = fallback): boolean {
    const raw = this.string(name);
    if (raw === undefined) return this.unset(name, fallback, onInvalid);
    if (raw === "true" || raw === "false") return raw === "true";
    this.problems.push(`${name} must be true or false`);
    return onInvalid;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T, onInvalid = fallback): T {
    const raw = this.string(name);
    if (raw === undefined) return this.unset(name, fallback, onInvalid);
    const match = allowed.find((option) => option === raw);
    if (match !== undefined) return match;
    this.problems.push(`${name} must be one of: ${allowed.join(", ")}`);
    return onInvalid;
  }

  /**
   * The runtime keys on top of `base`: a key that is not set keeps its value from `base`, one that is set but wrong the
   * value in `inForce`, so a typo never undoes a change that is running. The kill switch is the exception: a wrong
   * QUOTING_ENABLED gives false whatever is in force, or a typo could leave a bot quoting that someone meant to stop.
   */
  runtime(base: RuntimeSettings, inForce: RuntimeSettings = base): RuntimeSettings {
    return {
      logLevel: this.oneOf("LOG_LEVEL", LOG_LEVELS, base.logLevel, inForce.logLevel),
      quoting: {
        enabled: this.boolean("QUOTING_ENABLED", base.quoting.enabled, false),
        spreadMicro: this.integer("SPREAD_MICRO", base.quoting.spreadMicro, SPREAD_MICRO_MIN, SPREAD_MICRO_MAX, inForce.quoting.spreadMicro),
        levels: this.integer("LEVELS", base.quoting.levels, 1, LEVELS_MAX, inForce.quoting.levels),
        recheckIntervalMs: this.integer(
          "RECHECK_INTERVAL_MS",
          base.quoting.recheckIntervalMs,
          MIN_RECHECK_INTERVAL_MS,
          MAX_RECHECK_INTERVAL_MS,
          inForce.quoting.recheckIntervalMs,
        ),
      },
    };
  }
}

const HTTP = ["http:", "https:"];

/**
 * KEYCLOAK_URL, the realm and the client secret go together. `tradingWithoutKeycloak` is local mode with a TRADING_URL
 * set: trading wants a token, so a missing KEYCLOAK_URL is a mistake there and not a way to run without one.
 */
function readKeycloak(reader: EnvReader, rawUrl: string | undefined, tradingWithoutKeycloak: boolean): KeycloakConfig | null {
  if (rawUrl === undefined) {
    if (tradingWithoutKeycloak) reader.problems.push("KEYCLOAK_URL is required when TRADING_URL is set: the calls to trading need a service token");
    return null;
  }
  const url = reader.url("KEYCLOAK_URL", HTTP, rawUrl);
  const realm = reader.string("KEYCLOAK_REALM");
  const clientSecret = reader.string("MARKET_MAKER_CLIENT_SECRET");
  if (realm === undefined) reader.problems.push("KEYCLOAK_REALM is required when KEYCLOAK_URL is set");
  if (clientSecret === undefined) reader.problems.push("MARKET_MAKER_CLIENT_SECRET is required when KEYCLOAK_URL is set");
  if (url === null || realm === undefined || clientSecret === undefined) return null;
  return { url, realm, clientId: reader.string("MARKET_MAKER_CLIENT_ID") ?? "market-maker", clientSecret };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  let settings = env;
  let unreadable: string | undefined;
  try {
    settings = withSecretFiles(env);
  } catch (error) {
    if (!(error instanceof SecretFilesError)) throw error;
    unreadable = error.message;
  }
  const reader = new EnvReader(settings);
  if (unreadable !== undefined) reader.problems.push(unreadable);

  const appEnv = reader.string("APP_ENV") ?? "production";
  if (!APP_ENV_PATTERN.test(appEnv)) reader.problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";
  const required = (name: string, hint: string): string | undefined => {
    const value = reader.string(name);
    if (value === undefined && !isLocal) reader.problems.push(`${name} is required (${hint}); only APP_ENV=local may leave it out`);
    return value;
  };

  const natsUrl = reader.url("NATS_URL", ["nats:", "tls:"], required("NATS_URL", "the NATS server with the market and trade events"));
  const tradingUrl = reader.url("TRADING_URL", HTTP, required("TRADING_URL", "trading's internal port, for example http://trading:8081"));
  const keycloak = readKeycloak(reader, required("KEYCLOAK_URL", "Keycloak, for the bot's service token"), isLocal && reader.string("TRADING_URL") !== undefined);
  const tradingPolicy: TradingPolicyConfig = {
    timeoutMs: reader.integer("TRADING_TIMEOUT_MS", 3000, 100, 60_000),
    retries: reader.integer("TRADING_RETRIES", 2, 0, 10),
    circuitFailures: reader.integer("TRADING_CIRCUIT_FAILURES", 5, 1, 100),
    circuitHalfOpenMs: reader.integer("TRADING_CIRCUIT_HALF_OPEN_MS", 10_000, 1000, 600_000),
  };

  const port = reader.integer("PORT", 8080, 1, 65535);
  const metricsPort = reader.integer("METRICS_PORT", 9464, 1, 65535);
  if (metricsPort === port) reader.problems.push("METRICS_PORT must differ from PORT");
  const tracesEndpoint = reader.url("OTEL_EXPORTER_OTLP_ENDPOINT", HTTP, reader.string("OTEL_EXPORTER_OTLP_ENDPOINT"));
  const runtime = reader.runtime(DEFAULT_RUNTIME_SETTINGS);
  const shutdownDelayMs = reader.integer("SHUTDOWN_DELAY_MS", 0, 0, MAX_SHUTDOWN_DELAY_MS);
  const runtimeConfigFile = reader.string("RUNTIME_CONFIG_FILE") ?? null;
  const runtimeConfigPollMs = reader.integer("RUNTIME_CONFIG_POLL_MS", 10_000, 1000, 3_600_000);

  if (reader.problems.length > 0) throw new ConfigError(reader.problems);
  return {
    appEnv,
    isLocal,
    port,
    metricsPort,
    version: reader.string("SERVICE_VERSION") ?? "unknown",
    tracesEndpoint,
    logLevel: runtime.logLevel,
    runtimeConfigFile,
    runtimeConfigPollMs,
    natsUrl,
    tradingUrl,
    keycloak,
    tradingPolicy,
    quoting: runtime.quoting,
    shutdownDelayMs,
  };
}

/** The runtime keys as a config holds them at startup. */
export function runtimeSettingsOf(config: Config): RuntimeSettings {
  return { logLevel: config.logLevel, quoting: { ...config.quoting } };
}

/** The realm's token endpoint for the client-credentials grant. */
export function keycloakTokenUrl(keycloak: KeycloakConfig): string {
  return `${keycloak.url}/realms/${encodeURIComponent(keycloak.realm)}/protocol/openid-connect/token`;
}

export interface RuntimeFileResult {
  settings: RuntimeSettings;
  /** Wrong or empty values, unknown keys and keys the environment overrides; the caller logs them. */
  problems: string[];
  /** The file's QUOTING_ENABLED is wrong or empty, so quoting is off. */
  quotingFailedClosed: boolean;
}

/** The runtime keys the environment sets; the environment wins over the file. */
export function runtimeKeysInEnv(env: NodeJS.ProcessEnv): string[] {
  return RUNTIME_KEYS.filter((key) => (env[key] ?? "").trim() !== "");
}

/** KEY=value lines; blank lines and # lines are skipped and the last of a repeated key counts, empty or not. */
function readRuntimeLines(content: string, problems: string[]): { values: Record<string, string>; empty: Map<string, number> } {
  const values: Record<string, string> = {};
  const empty = new Map<string, number>();
  content.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const equals = line.indexOf("=");
    const key = equals > 0 ? line.slice(0, equals).trim() : "";
    if (!(RUNTIME_KEYS as readonly string[]).includes(key)) {
      problems.push(`Line ${index + 1}: ${key || "a line without KEY=value"} is not a runtime key (${RUNTIME_KEYS.join(", ")})`);
      return;
    }
    const value = line.slice(equals + 1).trim();
    delete values[key];
    empty.delete(key);
    if (value === "") empty.set(key, index + 1);
    else values[key] = value;
  });
  return { values, empty };
}

/**
 * Applies the content of the runtime file on top of `startup` (defaults, then the environment): a key the file lacks
 * takes its startup value, so deleting a line undoes an override. A wrong or empty value keeps the one in `inForce`,
 * except QUOTING_ENABLED, which switches quoting off (`quotingFailedClosed`), also when nothing is in force yet after a
 * restart. Keys in `setInEnv` keep their environment value. Never throws: a running bot keeps what it has.
 */
export function parseRuntimeFile(content: string, startup: RuntimeSettings, setInEnv: readonly string[] = [], inForce: RuntimeSettings = startup): RuntimeFileResult {
  const problems: string[] = [];
  const { values, empty } = readRuntimeLines(content, problems);
  for (const key of setInEnv) {
    if (!(key in values) && !empty.has(key)) continue;
    problems.push(`${key} is set in the environment, which wins over the runtime file (ADR-037); the file's value is ignored`);
    delete values[key];
    empty.delete(key);
  }
  for (const [key, line] of empty) problems.push(`Line ${line}: ${key} has no value (delete the line to use the startup value)`);
  const reader = new EnvReader(values, new Set(empty.keys()));
  const settings = reader.runtime(startup, inForce);
  problems.push(...reader.problems);
  const switchValue = values["QUOTING_ENABLED"];
  const quotingFailedClosed = empty.has("QUOTING_ENABLED") || (switchValue !== undefined && switchValue !== "true" && switchValue !== "false");
  return { settings, problems, quotingFailedClosed };
}
