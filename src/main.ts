import { FakeTradingClient } from "./adapters/fake/fake-trading-client.js";
import { RecheckScheduler } from "./adapters/recheck-scheduler.js";
import { RuntimeConfigWatcher, RuntimeSettingsHolder } from "./adapters/runtime-config.js";
import { mathRandom, newCorrelationId, systemClock, systemDelay } from "./adapters/system.js";
import { ClientCredentialsTokenProvider } from "./adapters/trading/token-provider.js";
import { TradingHttpClient } from "./adapters/trading/trading-http-client.js";
import { ConfigError, keycloakTokenUrl, loadConfig, runtimeKeysInEnv, runtimeSettingsOf } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import type { Logger, TradingClient } from "./usecases/ports.js";
import { QuoteMarket } from "./usecases/quote-market.js";
import { RecheckOpenMarkets } from "./usecases/recheck-open-markets.js";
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

/** Trading over HTTP with the service token; only APP_ENV=local may go without a TRADING_URL, and then trading is in memory. */
function buildTrading(config: Config, logger: Logger): TradingClient {
  if (config.tradingUrl === null) {
    logger.warn({}, "TRADING_URL is not set: quoting one demo market in memory (APP_ENV=local)");
    return FakeTradingClient.withDemoMarket(systemClock);
  }
  // loadConfig asks for Keycloak whenever there is a trading URL.
  if (config.keycloak === null) throw new Error("A trading URL without Keycloak settings got past loadConfig");
  const tokens = new ClientCredentialsTokenProvider({
    tokenUrl: keycloakTokenUrl(config.keycloak),
    clientId: config.keycloak.clientId,
    clientSecret: config.keycloak.clientSecret,
  });
  return new TradingHttpClient({ baseUrl: config.tradingUrl, tokens, policy: config.tradingPolicy, logger });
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

  const trading = buildTrading(config, log);
  const quote = new QuoteMarket({ trading, settings: rules, clock: systemClock, delay: systemDelay, random: mathRandom, logger: log });
  const scheduler = new RecheckScheduler({
    recheck: new RecheckOpenMarkets({ trading, settings: rules, quote, logger: log }),
    settings: rules,
    logger: log,
    newCorrelationId,
  });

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
  // Last: the start-up check reads every open market at once.
  scheduler.start();

  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
      },
      stopRecheck: () => scheduler.stop(),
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
