// Settings come from environment variables and are checked once at startup. All violations are collected and reported
// together in one error; the offending values themselves are never echoed.

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const APP_ENV_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export interface Config {
  /** Environment name: lowercase letters, digits and dashes. */
  appEnv: string;
  /** Port the probes listen on; they are the only HTTP surface. */
  port: number;
  logLevel: string;
  /** Wait between readiness turning 503 and closing the server, for work still in flight. */
  shutdownDelayMs: number;
}

/** Largest allowed drain delay: plus the 10 s a close may take, it still ends within the chart's 30 s grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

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

  integer(name: string, fallback: number, min: number, max: number): number {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= min && parsed <= max) return parsed;
    this.problems.push(`${name} must be an integer from ${min} to ${max}`);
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
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const reader = new EnvReader(env);

  const appEnv = reader.string("APP_ENV") ?? "production";
  if (!APP_ENV_PATTERN.test(appEnv)) reader.problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const port = reader.integer("PORT", 8080, 1, 65535);
  const logLevel = reader.oneOf("LOG_LEVEL", LOG_LEVELS, "info");
  const shutdownDelayMs = reader.integer("SHUTDOWN_DELAY_MS", 0, 0, MAX_SHUTDOWN_DELAY_MS);

  if (reader.problems.length > 0) throw new ConfigError(reader.problems);
  return { appEnv, port, logLevel, shutdownDelayMs };
}
