// Ports: what the inner layers need from the outside, as interfaces. The adapters implement them, src/main.ts wires
// them, the tests replace them with fakes.

/** pino's logger fits this shape. Never log a secret or a token. */
export interface Logger {
  debug(fields: object, message: string): void;
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

export interface Clock {
  now(): Date;
}
