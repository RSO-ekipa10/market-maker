import { LEVELS_MAX, SPREAD_MICRO_MAX, SPREAD_MICRO_MIN } from "./domain/pricing.js";
import type { QuotingSettings } from "./usecases/ports.js";

// Settings come from environment variables and are checked once at startup. All violations are collected and reported
// together in one error; the offending values themselves are never echoed (the client secret is one of them).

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
  /** Port the probes listen on; they are the only HTTP surface. */
  port: number;
  logLevel: string;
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

/** The keys that are meant to change while the bot runs. Here they are read as their value at startup. */
export interface RuntimeSettings {
  logLevel: string;
  quoting: QuotingSettings;
}

/** Spread 0.02 (the least pricing.ts allows), three levels per side. */
export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  logLevel: "info",
  quoting: { enabled: true, spreadMicro: 20_000, levels: 3 },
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

  constructor(private readonly env: Env) {}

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

  integer(name: string, fallback: number, min: number, max: number): number {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= min && parsed <= max) return parsed;
    this.problems.push(`${name} must be an integer from ${min} to ${max}`);
    return fallback;
  }

  boolean(name: string, fallback: boolean): boolean {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    if (raw === "true" || raw === "false") return raw === "true";
    this.problems.push(`${name} must be true or false`);
    return fallback;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const match = allowed.find((option) => option === raw);
    if (match !== undefined) return match;
    this.problems.push(`${name} must be one of: ${allowed.join(", ")}`);
    return fallback;
  }

  /** The runtime keys on top of `base`: a key that is not set keeps its value from `base`. */
  runtime(base: RuntimeSettings): RuntimeSettings {
    return {
      logLevel: this.oneOf("LOG_LEVEL", LOG_LEVELS, base.logLevel),
      quoting: {
        enabled: this.boolean("QUOTING_ENABLED", base.quoting.enabled),
        spreadMicro: this.integer("SPREAD_MICRO", base.quoting.spreadMicro, SPREAD_MICRO_MIN, SPREAD_MICRO_MAX),
        levels: this.integer("LEVELS", base.quoting.levels, 1, LEVELS_MAX),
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
  const reader = new EnvReader(env);

  const appEnv = reader.string("APP_ENV") ?? "production";
  if (!APP_ENV_PATTERN.test(appEnv)) reader.problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";
  const required = (name: string, hint: string): string | undefined => {
    const value = reader.string(name);
    if (value === undefined && !isLocal) reader.problems.push(`${name} is required (${hint}); only APP_ENV=local may leave it out`);
    return value;
  };

  const tradingUrl = reader.url("TRADING_URL", HTTP, required("TRADING_URL", "trading's internal port, for example http://trading:8081"));
  const keycloak = readKeycloak(reader, required("KEYCLOAK_URL", "Keycloak, for the bot's service token"), isLocal && reader.string("TRADING_URL") !== undefined);
  const tradingPolicy: TradingPolicyConfig = {
    timeoutMs: reader.integer("TRADING_TIMEOUT_MS", 3000, 100, 60_000),
    retries: reader.integer("TRADING_RETRIES", 2, 0, 10),
    circuitFailures: reader.integer("TRADING_CIRCUIT_FAILURES", 5, 1, 100),
    circuitHalfOpenMs: reader.integer("TRADING_CIRCUIT_HALF_OPEN_MS", 10_000, 1000, 600_000),
  };

  const port = reader.integer("PORT", 8080, 1, 65535);
  const runtime = reader.runtime(DEFAULT_RUNTIME_SETTINGS);
  const shutdownDelayMs = reader.integer("SHUTDOWN_DELAY_MS", 0, 0, MAX_SHUTDOWN_DELAY_MS);

  if (reader.problems.length > 0) throw new ConfigError(reader.problems);
  return { appEnv, isLocal, port, logLevel: runtime.logLevel, tradingUrl, keycloak, tradingPolicy, quoting: runtime.quoting, shutdownDelayMs };
}

/** The runtime keys as a config holds them at startup. */
export function runtimeSettingsOf(config: Config): RuntimeSettings {
  return { logLevel: config.logLevel, quoting: { ...config.quoting } };
}

/** The realm's token endpoint for the client-credentials grant. */
export function keycloakTokenUrl(keycloak: KeycloakConfig): string {
  return `${keycloak.url}/realms/${encodeURIComponent(keycloak.realm)}/protocol/openid-connect/token`;
}
