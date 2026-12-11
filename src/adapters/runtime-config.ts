import { readFile } from "node:fs/promises";
import { parseRuntimeFile } from "../config.js";
import type { RuntimeSettings } from "../config.js";
import type { Logger, QuotingSettings, QuotingSettingsSource } from "../usecases/ports.js";

/** The runtime settings in force. Quote runs read the quoting part from here at their start. */
export class RuntimeSettingsHolder implements QuotingSettingsSource {
  private logLevel: string;
  private quoting: QuotingSettings;

  constructor(initial: RuntimeSettings) {
    ({ logLevel: this.logLevel, quoting: this.quoting } = RuntimeSettingsHolder.detached(initial));
  }

  set(next: RuntimeSettings): void {
    ({ logLevel: this.logLevel, quoting: this.quoting } = RuntimeSettingsHolder.detached(next));
  }

  get(): RuntimeSettings {
    return { logLevel: this.logLevel, quoting: this.quoting };
  }

  current(): QuotingSettings {
    return this.quoting;
  }

  /** What is stored must not change when the caller later changes the object it passed. */
  private static detached(settings: RuntimeSettings): RuntimeSettings {
    return { logLevel: settings.logLevel, quoting: { ...settings.quoting } };
  }
}

export interface RuntimeConfigWatcherOptions {
  /** A file in a ConfigMap mounted as a directory; a subPath mount would never see an update. */
  path: string;
  everyMs: number;
  /** Defaults plus environment: what a key the file does not mention falls back to. */
  startup: RuntimeSettings;
  /** Runtime keys the environment sets; the file cannot change them. */
  envKeys?: readonly string[];
  /** The settings now in force. Without it a wrong value falls back to `startup`. */
  inForce?: () => RuntimeSettings;
  logger: Logger;
  /** Gets the settings whenever the content of the file changes, and at start if the file is there. */
  apply: (settings: RuntimeSettings) => void;
}

/**
 * Applies the runtime file (ADR-037). The kubelet updates a mounted ConfigMap by swapping a link, which file events
 * report unreliably, so the file is read every `everyMs` and compared with what was read last. A file that cannot be
 * read leaves the settings alone and is logged once until it comes back.
 */
export class RuntimeConfigWatcher {
  private seen: string | undefined;
  private lostLogged = false;
  private nextRead: NodeJS.Timeout | undefined;
  private polling = false;

  constructor(private readonly options: RuntimeConfigWatcherOptions) {}

  /** Reads the file once. True when the content differs from the last read and `apply` ran. */
  async checkNow(): Promise<boolean> {
    const { path, logger } = this.options;
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if (!this.lostLogged) logger.warn({ file: path, err }, "Cannot read the runtime configuration file; keeping the current settings");
      this.lostLogged = true;
      return false;
    }
    this.lostLogged = false;
    if (text === this.seen) return false;
    this.seen = text;

    const { startup, envKeys, inForce, apply } = this.options;
    const result = parseRuntimeFile(text, startup, envKeys, inForce?.() ?? startup);
    for (const problem of result.problems) logger.warn({ file: path, problem }, "Ignored a setting of the runtime configuration file");
    // Error level on purpose: a bot that stopped itself over a typo must not go unnoticed.
    if (result.quotingFailedClosed) {
      logger.error({ file: path }, "QUOTING_ENABLED in the runtime configuration file is invalid or empty; quoting is off until it is true");
    }
    apply(result.settings);
    logger.info({ file: path, logLevel: result.settings.logLevel, quoting: result.settings.quoting }, "Applied the runtime configuration");
    return true;
  }

  /** Reads now, then keeps reading; the next read is scheduled when one is done, so reads never overlap. */
  async start(): Promise<void> {
    this.polling = true;
    await this.checkNow();
    this.schedule();
  }

  stop(): Promise<void> {
    this.polling = false;
    clearTimeout(this.nextRead);
    return Promise.resolve();
  }

  private schedule(): void {
    if (!this.polling) return;
    this.nextRead = setTimeout(() => {
      void this.checkNow().then(() => this.schedule());
    }, this.options.everyMs);
    this.nextRead.unref();
  }
}
