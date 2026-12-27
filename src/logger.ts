import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { traceMixin } from "./adapters/tracing/log.js";

// Field names that can carry credentials, at the top level, one level down, and in request headers.
const SECRET_FIELDS = ["authorization", "clientSecret", "accessToken"];
const SECRET_PATHS = [
  ...SECRET_FIELDS,
  ...SECRET_FIELDS.map((field) => `*.${field}`),
  "headers.authorization",
  "req.headers.authorization",
  "req.headers.cookie",
];

/**
 * Node puts the bytes of a request it could not parse on the error as `rawPacket`, token and all; Fastify logs that
 * error at trace level. Redaction cannot find a token inside bytes, so the field goes.
 */
function serializeError(error: unknown): unknown {
  const serialized: unknown = pino.stdSerializers.err(error as Error);
  if (typeof serialized === "object" && serialized !== null && "rawPacket" in serialized) delete serialized.rawPacket;
  return serialized;
}

/**
 * Structured JSON logger with ISO timestamps; the paths above are replaced by "[redacted]". A line written inside a trace
 * names it (trace_id, span_id).
 */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service: "market-maker" },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin: traceMixin,
    serializers: { err: serializeError },
    redact: { paths: SECRET_PATHS, censor: "[redacted]" },
  };
  return pino(options, destination);
}
