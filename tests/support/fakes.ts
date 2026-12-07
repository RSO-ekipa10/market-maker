import type { Logger } from "../../src/usecases/ports.js";

type Level = "debug" | "info" | "warn" | "error";

interface LogLine {
  level: Level;
  fields: object;
  message: string;
}

/** Keeps what was logged, in order, for assertions. */
export class RecordingLogger implements Logger {
  readonly lines: LogLine[] = [];

  debug = (fields: object, message: string): void => this.record("debug", fields, message);
  info = (fields: object, message: string): void => this.record("info", fields, message);
  warn = (fields: object, message: string): void => this.record("warn", fields, message);
  error = (fields: object, message: string): void => this.record("error", fields, message);

  /** Messages in logging order, optionally only those of one level. */
  messages(level?: Level): string[] {
    return this.lines.filter((line) => !level || line.level === level).map((line) => line.message);
  }

  private record(level: Level, fields: object, message: string): void {
    this.lines.push({ level, fields, message });
  }
}
