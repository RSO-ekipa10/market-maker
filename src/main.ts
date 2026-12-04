import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { buildHealthApp } from "./web/health-app.js";
import type { BrokerState } from "./web/health-app.js";

// Composition root: configuration -> logger -> health server -> shutdown. Nothing else wires things together.

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting market-maker");

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  const app = buildHealthApp({
    logger,
    checks: {
      brokerState: (): BrokerState => "not_configured",
      isDraining: () => shuttingDown,
    },
  });
  await app.listen({ host: "0.0.0.0", port: config.port });

  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: () => app.close(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

main().catch((error: unknown) => {
  console.error("market-maker failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
