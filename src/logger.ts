import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";

// Field names that can carry credentials, at the top level, one level down, and in request headers.
const SECRET_FIELDS = ["authorization", "clientSecret", "accessToken"];
const SECRET_PATHS = [
  ...SECRET_FIELDS,
  ...SECRET_FIELDS.map((field) => `*.${field}`),
  "headers.authorization",
  "req.headers.authorization",
  "req.headers.cookie",
];

/** Structured JSON logger with ISO timestamps; the paths above are replaced by "[redacted]". */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service: "market-maker" },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: SECRET_PATHS, censor: "[redacted]" },
  };
  return pino(options, destination);
}
