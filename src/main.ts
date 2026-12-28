import { FakeTradingClient } from "./adapters/fake/fake-trading-client.js";
import { createMetrics, startMetricsServer } from "./adapters/metrics/metrics.js";
import { createQuoteMetrics } from "./adapters/metrics/quote-metrics.js";
import { JetStreamConsumer, MARKETS_CONSUMER, TRADING_CONSUMER } from "./adapters/nats/jetstream-consumer.js";
import type { JetStreamConsumerOptions } from "./adapters/nats/jetstream-consumer.js";
import { handleMarketMessage } from "./adapters/nats/message-handlers.js";
import { RecheckScheduler } from "./adapters/recheck-scheduler.js";
import { RuntimeConfigWatcher, RuntimeSettingsHolder } from "./adapters/runtime-config.js";
import { mathRandom, newCorrelationId, systemClock, systemDelay } from "./adapters/system.js";
import { ClientCredentialsTokenProvider } from "./adapters/trading/token-provider.js";
import { TradingHttpClient } from "./adapters/trading/trading-http-client.js";
import { inSpan } from "./adapters/tracing/span.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { ConfigError, keycloakTokenUrl, loadConfig, runtimeKeysInEnv, runtimeSettingsOf } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, exitWhileStarting, registerShutdownSignals } from "./shutdown.js";
import type { Logger, TradingClient } from "./usecases/ports.js";
import type { ReactToMarketEventUseCase } from "./usecases/use-cases.js";
import { QuoteMarket } from "./usecases/quote-market.js";
import { ReactToMarketEvent } from "./usecases/react-to-market-event.js";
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

/** One durable consumer for each stream; none without a broker, which only APP_ENV=local may leave out. */
function buildConsumers(config: Config, react: ReactToMarketEventUseCase, logger: Logger): JetStreamConsumer[] {
  const url = config.natsUrl;
  if (url === null) {
    logger.warn({}, "NATS_URL is not set: no events are consumed, only the periodic check quotes (APP_ENV=local)");
    return [];
  }
  const handle: JetStreamConsumerOptions["handle"] = (data, handling) => handleMarketMessage(data, react, logger, handling);
  return [MARKETS_CONSUMER, TRADING_CONSUMER].map((spec) => new JetStreamConsumer({ url, spec, handle, logger }));
}

async function start(): Promise<void> {
  // Before anything connects: events older than this are left to the start-up check.
  const startedAt = systemClock.now();
  const config = readConfig();
  const log = createLogger(config.logLevel);
  const started = exitWhileStarting(process, log, (code) => process.exit(code));
  log.info({ appEnv: config.appEnv }, "Starting market-maker");

  // Before the first call goes out. The probes are the only requests the bot serves, so the health app is not traced.
  const tracing = await startTracing({ service: "market-maker", version: config.version, endpoint: config.tracesEndpoint, tenantOf: () => null, logger: log });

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
  // The bot verifies no token, so no request names a tenant.
  const metrics = createMetrics({ tenantOf: () => null, version: config.version });
  const quote = new QuoteMarket({ trading, settings: rules, clock: systemClock, delay: systemDelay, random: mathRandom, logger: log, observer: createQuoteMetrics(metrics.registry) });
  const consumers = buildConsumers(config, new ReactToMarketEvent(quote, startedAt), log);
  const scheduler = new RecheckScheduler({
    recheck: new RecheckOpenMarkets({ trading, settings: rules, quote, logger: log, inTrace: (work) => inSpan("recheck", {}, work) }),
    settings: rules,
    logger: log,
    newCorrelationId,
  });

  let draining = false;
  const server = buildHealthApp({
    logger: log,
    metrics,
    checks: {
      brokerState: () => {
        if (consumers.length === 0) return "not_configured";
        return consumers.every((consumer) => consumer.isConsuming()) ? "connected" : "disconnected";
      },
      untriedConsumers: () => consumers.filter((consumer) => consumer.untried()).map((consumer) => consumer.stream),
      refusedConsumers: () => consumers.filter((consumer) => consumer.refused()).map((consumer) => consumer.stream),
      isDraining: () => draining,
    },
  });
  const metricsServer = await startMetricsServer(metrics.registry, { port: config.metricsPort });
  log.info({ port: metricsServer.port }, "Serving GET /metrics");
  await server.listen({ host: "0.0.0.0", port: config.port });
  // Last: events and the start-up check lead to calls at once.
  for (const consumer of consumers) consumer.start();
  scheduler.start();

  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
      },
      stopConsumers: async () => {
        await Promise.all(consumers.map((consumer) => consumer.stop()));
      },
      stopRecheck: () => scheduler.stop(),
      stopRuntimeConfig: () => runtimeConfig?.stop() ?? Promise.resolve(),
      // The metrics go last, so that they can still be scraped while the server closes.
      closeServer: async () => {
        await server.close();
        await metricsServer.close();
      },
      sendTraces: () => tracing.stop(),
    },
    { logger: log, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
  started();
}

start().catch((error: unknown) => {
  abort(`market-maker failed to start: ${error instanceof Error ? error.message : String(error)}`);
});
