import { RuntimeConfigWatcher, RuntimeSettingsHolder } from "./adapters/runtime-config.js";
import { ConfigError, loadConfig, runtimeKeysInEnv, runtimeSettingsOf } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { buildHealthApp } from "./web/health-app.js";

// Composition root: the only place that builds the pieces and connects them.

/** Startup failures happen before the logger exists, so they go to stderr. */
function abort(message: string): never {
  console.error(message);
  return process.exit(1);
}

function readConfig(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) abort(error.message);
    throw error;
  }
}

async function start(): Promise<void> {
  const config = readConfig();
  const log = createLogger(config.logLevel);
  log.info({ appEnv: config.appEnv }, "Starting market-maker");

  const startup = runtimeSettingsOf(config);
  const rules = new RuntimeSettingsHolder(startup);
  const runtimeConfig = config.runtimeConfigFile
    ? new RuntimeConfigWatcher({
        path: config.runtimeConfigFile,
        everyMs: config.runtimeConfigPollMs,
        startup,
        envKeys: runtimeKeysInEnv(process.env),
        inForce: () => rules.get(),
        logger: log,
        apply: (settings) => {
          rules.set(settings);
          log.level = settings.logLevel;
        },
      })
    : null;
  await runtimeConfig?.start();

  let draining = false;
  const server = buildHealthApp({
    logger: log,
    checks: {
      // No broker is wired yet.
      brokerState: () => "not_configured",
      isDraining: () => draining,
    },
  });
  await server.listen({ host: "0.0.0.0", port: config.port });

  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
      },
      stopRuntimeConfig: () => runtimeConfig?.stop() ?? Promise.resolve(),
      closeServer: () => server.close(),
    },
    { logger: log, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

start().catch((error: unknown) => {
  abort(`market-maker failed to start: ${error instanceof Error ? error.message : String(error)}`);
});
