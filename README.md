# market-maker

The market-maker bot of **Chance**: a stateless Node.js service (TypeScript, Fastify) without a user interface and
without a database. It offers YES and NO shares in every open market and prices them again after every trade.

## What it does

- A market opens, or somebody buys from the bot or sells shares back: it reads the market's book from trading, computes
  its offers and replaces the resting ones.
- A market closes or is resolved: nothing to do, trading cancels the offers itself.
- Every `RECHECK_INTERVAL_MS`, and at start, it goes over all open markets, so a missed event costs a delay and no more.

It also has the health probes, request metrics on a port of their own, structured logs, a graceful shutdown and a runtime
file that changes some settings while it runs.

## Events

The bot reads two JetStream streams of other services and publishes nothing. Which events and which of their attributes
it uses is in [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml).

| Stream | Events | What the bot does |
|---|---|---|
| `MARKETS` (markets) | `MarketOpened` | quotes the market |
| `MARKETS` (markets) | `MarketClosed`, `MarketResolved` (any outcome) | logs it |
| `TRADING` (trading) | `TradeExecuted`, for a buy or a sale | quotes the market again |

Each stream has one durable pull consumer named `market-maker`, created or updated on every connect. A new one gets the
events published from then on; an existing one goes on where it stopped, and events written more than 60 seconds before
the process started are passed over, because the check at start reads every open book anyway.

- Acknowledgements are explicit and come after the quote run. Messages are pulled and handled one at a time; the ack wait
  of 30 s is extended while a run lasts. At most 10 are unacknowledged and the broker does not limit deliveries.
- A run that failed, or a market that trading cannot price yet, is delivered again after 5 s. At the fifth delivery the
  event is logged as an error and acknowledged; the periodic check quotes the market.
- A message of another type, or one that is not a usable CloudEvent, is logged and acknowledged.
- There is no inbox. A repeated or late event costs one read, and a list equal to the resting one is not sent.

A stream that does not exist yet (its publisher creates it) or a NATS server that is down does not stop the bot: it logs
a warning, tries again every 5 s and quotes through the periodic check meanwhile. A consumer that vanished is created
again in the same way. Events published before the new one exists do not reach it, and the periodic check covers their
markets.

## What it needs

- **trading**, its internal port, for the book and the offers.
- **Keycloak**, for the service token of the client `market-maker`.
- **NATS with JetStream**, with the streams `MARKETS` and `TRADING`. The bot creates its consumer
  `market-maker` on both; the broker has no logins.

## Configuration

Settings are environment variables, and secrets may come from files (`SECRETS_DIR`). The service refuses to start, with one message that names every problem, when a
value is invalid, and never prints a value. The source of truth is [`src/config.ts`](src/config.ts) with
[`tests/config.test.ts`](tests/config.test.ts). Defaults come first, then the runtime file, then the environment, which
always wins (ADR-037). The rows marked **runtime** can also be set in the runtime file and then change without a
restart; a variable that is set in the environment keeps its value, whatever the file says.

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `SECRETS_DIR` | none | no | The folder of the mounted Secret, one file per setting, the file's name the variable's. A file wins over the environment; the files are read once, at start |
| `APP_ENV` | `production` | no | Name of the environment: lowercase letters, digits and dashes. `local` may leave out the settings for NATS, trading and Keycloak; any other name requires them |
| `PORT` | `8080` | no | HTTP port of the health probes |
| `METRICS_PORT` | `9464` | no | Port of the listener that serves `GET /metrics`, 1 to 65535, never the same as `PORT` (see "Metrics") |
| `SERVICE_VERSION` | `unknown` | no | The running version, in the traces. The image sets it itself, from its build argument `VERSION` (the commit) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | no | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP, no login. Without it none are sent (see "Traces") |
| `LOG_LEVEL` | `info` | no | **runtime.** `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `QUOTING_ENABLED` | `true` | no | **runtime.** The kill switch: `false` stops every call to trading. The offers already resting stay and keep filling; it does not withdraw them |
| `SPREAD_MICRO` | `20000` | no | **runtime.** The spread in microcredits per share, 20 000 to 200 000; each side's cheapest offer sits half of it above the reference price. The minimum keeps every level at or above the curve |
| `LEVELS` | `3` | no | **runtime.** Upper bound of the offers per side, 1 to 10; the levels quoted are `min(LEVELS, maxOffersPerSide of trading's book)` |
| `RECHECK_INTERVAL_MS` | `30000` | no | **runtime.** The pause between the end of one check of all open markets and the start of the next, 5000 to 600000 |
| `RUNTIME_CONFIG_FILE` | none | no | Path of the runtime file, lines of `KEY=value` for the runtime keys. Unset, no file is watched. The chart sets it to `/etc/market-maker/runtime/runtime.env` |
| `RUNTIME_CONFIG_POLL_MS` | `10000` | no | How often the file is read, 1000 to 3600000 |
| `NATS_URL` | required | no | NATS server, `nats://` or `tls://`, no login. Local mode may leave it out: nothing is consumed then and only the periodic check quotes |
| `TRADING_URL` | required | no | Base URL of trading's internal port, `http(s)://`, no login; in the cluster `http://trading:8081` (the chart builds it from `trading.host` and `trading.port`). Local mode may leave it out: an in-memory client with one open demo market answers |
| `KEYCLOAK_URL` | required | no | Keycloak base URL, for the bot's service token (in the cluster `http://identity:8080`). Local mode needs it once `TRADING_URL` is set |
| `KEYCLOAK_REALM` | required with `KEYCLOAK_URL` | no | Realm name |
| `MARKET_MAKER_CLIENT_ID` | `market-maker` | no | The service-account client of this service |
| `MARKET_MAKER_CLIENT_SECRET` | required with `KEYCLOAK_URL` | **yes** | The client's secret |
| `TRADING_TIMEOUT_MS` | `3000` | no | Timeout of one attempt of a call to trading, 100 to 60000 |
| `TRADING_RETRIES` | `2` | no | Retries of a read after the first attempt, 0 to 10; a write is never retried |
| `TRADING_CIRCUIT_FAILURES` | `5` | no | Consecutive failures that open the circuit breaker, 1 to 100 |
| `TRADING_CIRCUIT_HALF_OPEN_MS` | `10000` | no | How long the circuit stays open before one call may try again, 1000 to 600000 |
| `SHUTDOWN_DELAY_MS` | `0` | no | Drain delay after SIGTERM, 0 to 15000 (see "Shutdown"); nothing routes requests to the bot, so it does not need to wait |

### Runtime configuration

Five keys (`LOG_LEVEL`, `QUOTING_ENABLED`, `SPREAD_MICRO`, `LEVELS`, `RECHECK_INTERVAL_MS`) can change without a restart.
The watcher reads the file at start and then every `RUNTIME_CONFIG_POLL_MS`, and applies it when its content changed. The
lines are `KEY=value`; blank lines and lines that start with `#` are skipped, and a key that is not one of the five is
logged and ignored. A key that the file lacks has its startup value, so deleting a line undoes it. A key that the
environment sets keeps the environment's value, and the file's is logged and ignored, which is why the chart sets these
keys only in the file.

A wrong or empty value keeps the value now in force and is logged as a warning (delete the whole line to go back to the
startup value). The kill switch is the exception: a wrong or empty `QUOTING_ENABLED` switches quoting **off** and is
logged as an error, also in the first file a restarted bot reads, so a typo never starts a stopped bot again. Only an
explicit `true` does. A file that cannot be read changes nothing and is logged once. A misspelled key such as
`QUOTING_ENABLE=false` is an unknown key, so check the log after editing the switch.

In the chart the five keys are the `runtime` block of the values, rendered into the ConfigMap `<release>-runtime`. A
change reaches the running Pod within about a minute and does not restart it; everything else in `env` is read at start,
and a change restarts the Pod. `helm/values.schema.json` bounds each key as `src/config.ts` does.

### Changing a runtime key in the cluster

Argo CD runs the chart, so a key changes in Git: a pull request in the repository
[`deployments`](https://github.com/RSO-ekipa10/deployments) sets it under `settings` of the service in `apps/values.yaml`, for
example `"runtime.SPREAD_MICRO": "40000"` or `"runtime.QUOTING_ENABLED": "false"`. The quotes stay, because the chart
takes text only. The bot applies the new value within about a minute of the change reaching the cluster and does not
restart. A change made by hand in the cluster is undone.

## Health

| Path | Answer |
|---|---|
| `GET /health/startup` | `200` once the server listens |
| `GET /health/ready` | `503` (`application/problem+json`, code `shutting_down`) while the service drains after SIGTERM, `503` (code `not_ready`) until the first attempt of both consumers has ended and while the broker refuses one that has not read yet, otherwise `200 {"status": "up", "broker": "connected" \| "disconnected" \| "not_configured"}` |
| `GET /health/live` | `200` while the process runs |

`broker` is `connected` while both consumers are consuming, `disconnected` otherwise (also while a stream is missing) and
`not_configured` without `NATS_URL`. It is reported and never turned into a `503`, so a broker restart cannot stall a rollout. A broker that refuses a consumer
of a version that has not read yet is different: the smoke test then fails, and the release is taken back. Any other path
is a `404` problem (`application/problem+json`).

## Metrics

`GET /metrics` answers in the Prometheus text format on `METRICS_PORT` (9464), a listener of its own that answers `404`
to every other path. The probes' port never serves it.
[`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts) is the same module in every Node service of the
platform (prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets | `method`, `route`, `status_code` |
| `market_maker_quote_runs_total` | counter | `outcome` |
| `market_maker_refused_puts_total` | counter | none |
| `service_info` | gauge, always 1 | `version` |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- The bot's HTTP surface is the three probes, so the request series count the probes (`route` is `/health/ready` and so
  on), the `404` of any other path and the `400` of a malformed URL, which Fastify answers without any hook (`route` is
  `unmatched` for both; a raw URL never becomes a label value).
- A request whose client hangs up before the answer is complete is counted with `status_code` `499`, and its duration is
  the time until then.
- `service_info` says which version runs (`SERVICE_VERSION`).
- `tenant` is always `none`: the bot verifies no token, and it never takes a tenant from a header or a body.
- `outcome` is how one quote run of one market ended: `quoted`, `unchanged` (no `PUT` needed), `stopped`, `not_ready`,
  `not_found`, `disabled` (the kill switch), `contended` (every attempt met a stale sequence), `refused`, or `error`
  (the run threw: trading unavailable or an answer outside the contract). Callers that share a waiting run count once.
- `market_maker_refused_puts_total` counts the lists that trading refused (`400`, or `409 insufficient_holdings`). The
  bot checks them against the same rules first, so it should stay at 0. A list the bot itself held back is a `refused`
  run, not a refused `PUT`.

In the chart the port is `metrics.port`: it becomes `METRICS_PORT`, the container port `metrics` and the Pod
annotations `prometheus.io/scrape`, `prometheus.io/port` and `prometheus.io/path`. The Service does not expose it, and
rendering fails when it equals `service.port`. With `networkPolicy.enabled`, the port admits the namespace
`networkPolicy.metrics.namespace` (`monitoring`).

## Traces

A trace shows one request on its way through the services and where its time went. For the bot it began elsewhere: the
order of a user leads to a trade, and the new offers that follow are in the trace of that order. The bot takes part with
OpenTelemetry (ADR-072); the files of [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) are the same in every
Node service of the platform.

| Span | Made for | Attributes |
|---|---|---|
| `process si.chance.trading.TradeExecuted.v1` | each delivery of an event, from the broker's hands to the acknowledgement; `process` alone for a message that is no event the bot can read | `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name` (the subject), `messaging.message.id` (the event's) |
| `recheck` | each check that finds an open market, a trace of its own for all the markets it goes over | none |
| `GET trading`, `PUT trading` | each attempt of a call to trading within one of the two above | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |
| `token request` | the wait for a new service token within one of the first two | none |

- **Events.** The publishers send the `traceparent` of the request that wrote the event as a header of the message, and
  the span hangs on the one that published it: the time between the two is the time the event waited. An event given back
  to the broker has a failed span for each try. A message without the header, with one that cannot be read or with two is
  handled like any other, without a span.
- **Several notices, one quote run.** Notices of one market that come while a run of it is going share the next run. That
  run is in the trace of the first of them, whose `correlationId` it has too. The spans of the others last until the run
  is over and have no call below them.
- **The check** lists the open markets before its trace starts, since only the answer says whether there is anything to
  do. So the first call to list them is in no trace, and a check that finds no market, that fails at that call or that the
  kill switch stops leaves none.
- **Calls to trading** carry the trace on in the header `traceparent`. Keycloak gets none: the token is for every run that
  waits for it and for those to come.
- **From the log to the trace.** Every line written within a trace has `trace_id` and `span_id`. The summary of a check is
  written after its trace; it has the `correlationId` of the lines within.
- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the work.
  Without it nothing is sent and the SDK is not loaded, but the trace of an event still goes on to trading.
- **All are kept**, unless the `traceparent` says that its trace is not (the sampled flag).
- **A store that is slow or gone** costs a quote run nothing: at most 2048 spans wait, a batch is given up after 5 s and
  the shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over.
- **What is left out.** No span has a URL, a market id, an offer, anything of an event's data or a token. A failed span has
  the code or the class of the error (`error.type`), never its message.
- **No span** for the probes, the only requests the bot serves, for `/metrics` and for the wait for the next event.
- **In the chart** the address is the value `tracing.endpoint`, empty by default and rendered as
  `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. With `networkPolicy.enabled` the bot may then also reach the namespace of
  the store, `networkPolicy.egress.traces` (`monitoring`, port 4318), and rendering fails when that port is not the one of
  the address.

## Pricing

The offers come from a constant-product curve, defined in ADR-057. The code is pure and has no I/O: the functions of
[`src/domain/pricing.ts`](src/domain/pricing.ts), [`offers.ts`](src/domain/offers.ts) and
[`book.ts`](src/domain/book.ts), and every quantity is an exact integer.

**The curve.** The bot treats its YES and NO shares as a pool. Credits it holds count as pairs it can still create, so
each side of the pool is its shares plus its credits. With `y` for YES and `n` for NO:

    YES price = n / (y + n)        NO price = 1 - YES price

A YES buy never lowers the YES price and a NO buy never raises it.

**The starting price.** The creator funds the market (say 5000 credits) and picks a starting price. At 0.50 the bot holds
5000 YES and 5000 NO, so the YES price is 5000 / 10000. At 0.60 the pool needs less YES than NO, so the bot **holds
back** 1666.67 of its YES shares: they are never offered and go back to the creator at settlement. The pool is then
3333.33 YES and 5000 NO, and the price is 5000 / 8333.33 = 0.60. The held-back amount follows from the funding and the
starting price, which every book carries, so the bot remembers nothing. The price starts at the creator's price for
every funding of at least 1 credit and every price on the 0.01 grid.

**The ladder.** Each side gets up to `levels` offers, one 0.01 step apart. The cheapest sits half the spread above the
side's price, rounded up to the grid, and each next level is a step dearer. A level offers what the curve sells while
that side's price moves across its step (rounded down), and a side never offers more than its pool. A level above 0.99
is dropped, never clamped.

**Example.** 5000 credits at 0.50 with a spread of 0.02 and 5 levels give YES and NO at 0.51 to 0.55, about 200 shares on
each level.

**The spread has a floor of 0.02.** Half the spread is then at least one step, so every level costs at least what the
curve asks at the top of its step. Whatever is bought before the next quote, `y x n` stays at or above its value at that
quote, and a pair of one YES and one NO share bought from the bot costs at least 1 credit. A narrower spread would sell
the cheapest level below the curve, and a buyer alternating YES and NO between two quotes could get pairs for less. The
tests include that round trip at the floor.

**The edges.** A side has offers only while its cheapest price is at most 0.99. With the default spread a market at 0.99
has no YES offers and one at 0.98 has a single YES level (mirrored at 0.01 and 0.02 for NO).

**How many levels.** `levels` (1 to 10) is an upper bound. Every book carries trading's current limit per side,
`maxOffersPerSide`, and the bot quotes the smaller of the two, cheapest levels first, so a list is never refused for
having too many offers. Together the levels are all that a side sells before the next quote. At 0.50 a market of
1000 credits offers about 63 credits per side with 3 levels, 107 with 5 and 227 with 10. The bot's default is 3; the
chart sets 5, so that an order of 100 credits goes through. More levels do not make the first shares dearer, but let one
order move the price further.

**Units (ADR-055).** Credits and shares are integers in micro-units, prices are microcredits per share on the 0.01 grid
(10 000 to 990 000), and a pair is 1 microcredit. Products and square roots use `BigInt`, so no floating point touches a
quantity.

## The periodic check

On start, and then `RECHECK_INTERVAL_MS` after the end of each run, the bot lists every open market of every tenant, 100
to a page, and runs a quote run for each, one after the other. The bot keeps no state, so this is how a market that opened
while the bot was down, or whose offers are out of date, gets quoted. A run never overlaps the next one.

A market that fails does not keep the ones after it from being checked: a failure of one call is counted and the run goes
on. The run ends early only when no later call could work (the list call failed, or trading is unavailable as a whole: an
open circuit, no token, a `401` or `403`) or on shutdown. The next run then starts at the market after the one reached, or
at that market itself when its call never went out, and wraps round to the front of the list, so the markets before the
failure get their turn too. The position is kept in memory only. With the kill switch off a run makes no call.

## Resilience

Every call to trading goes through one cockatiel policy: a timeout per attempt (`TRADING_TIMEOUT_MS`), a circuit breaker
shared by all calls (it opens after `TRADING_CIRCUIT_FAILURES` consecutive failures and lets one call through after
`TRADING_CIRCUIT_HALF_OPEN_MS`), and, for reads only, retries (`TRADING_RETRIES`) with exponential backoff and jitter
between 250 ms and 2 s. Network errors, timeouts, `408`, `429` and `5xx` count as failures. The `PUT bot-orders` is never
retried by the client: after a failure the prices may be stale, so the next attempt reads the book again. A redirect is
never followed, so the bearer token cannot go to another host. A `401` drops the cached token and fails the call for the
whole service (the periodic check ends its run; the next call fetches a new token); a `403` means trading does not admit
the client `market-maker`. The token and the client secret never appear in a log line or an error message. Each attempt gets the
service token before it enters the circuit and the timeout, so a slow or failing Keycloak opens no circuit to trading.
The request for a token has a timeout of its own, 3 s.

Failures are counted rather than hidden: the periodic check logs one summary per run, at `warn` when `failed` or `refused`
is above 0. A `refused` count on every run is a defect to look at; a few right after trading lowered its
`MAX_OFFERS_PER_SIDE` are expected and clear on the next run.

## Shutdown

On SIGTERM or SIGINT:

1. **Drain.** `GET /health/ready` answers `503` from this moment; the service keeps working for `SHUTDOWN_DELAY_MS`.
2. **Stop** both consumers (the message in hand is finished and settled), the periodic check (a run in progress ends after
   the market it is quoting), then the runtime-file watcher.
3. **Close** the HTTP server, then the metrics listener, and exit with `0`. If stopping and closing take more than 10 seconds after the delay, the
   process exits with `1`. The last traces go out at the end, for 2 seconds at most.

A second signal changes nothing.

## One replica, no state

- **No database, no inbox.** The holdings and the offers live in trading (ADR-041). A quote run starts from a fresh read,
  so a duplicate or late notice costs one read. The only state in the process is in memory: a queue per market that runs
  one quote at a time, where a request that finds a run already waiting shares it.
- **Exactly one replica, with `strategy: Recreate`.** Trading checks `basedOnSequence` against trades only, and a
  replacement does not change the trade sequence. Two bots on one market would both get `200` and the last would win; with
  different settings or different code they would swap the book between their ladders on every trigger. So the chart fixes
  one replica and stops the old Pod before it starts the new one. The price is a short gap in each deploy, during which the
  resting offers keep filling.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local npm start          # an in-memory trading with one open demo market, no NATS: only the periodic check quotes
curl http://localhost:8080/health/ready
curl http://localhost:9464/metrics
```

In local mode the demo market (5000 credits at 0.60, closing in 30 days) is quoted on start and every
`RECHECK_INTERVAL_MS`; the log shows each quote with its offers. Set `RECHECK_INTERVAL_MS=5000` to see it quickly.

With NATS: `docker compose up --build` starts a NATS server with JetStream and the bot in local mode, published on port
8090. The streams `MARKETS` and `TRADING` appear once markets and trading have published to that server; until then the bot
logs that they are missing and tries again.

## Tests

```bash
npm run lint         # ESLint, including the layer rules below
npm run typecheck
npm test             # npm test -- --coverage for the report (80 % gate on lines, functions and statements)
npm run test:integration   # the consumers against a real NATS server; needs a running Docker daemon
```

- **Pricing** has property tests over random books and random trading sessions: the price starts at the starting price
  for every grid price, every list is on the grid, backed and never crossed, a YES buy never lowers the YES price, `y x n`
  never falls below its value at the quote (with a requote before every buy, and across many buys against the offers one
  quote leaves resting), a pair never costs less than 1 credit (including the YES/NO round trip at the narrowest
  spread), and the books at 0.01, 0.02, 0.98 and 0.99.

- **The runtime file** is parsed with every kind of mistake (wrong, empty, unknown and repeated keys, a key the
  environment sets), and the watcher runs against real files: a change, no change, a mistyped kill switch, an emptied
  one, a file that disappears and comes back.
- **The integration test** runs the two consumers against a NATS 2.15 server with JetStream, started through
  Testcontainers: how the durable consumers are created and updated, that a deleted consumer or stream is set up again,
  a lost connection, and when a message is acknowledged, kept in progress, delivered again or given up. The coverage
  gate leaves the consumer loop out, so this test is its only check. It runs on every pull request and push to `main`
  in a workflow of its own, [`integration.yml`](.github/workflows/integration.yml).
- **The events** are tested without a server: reading the envelope, what each event leads to and when a message is
  acknowledged, delivered again or given up.
- **The traces** are read where they arrive, in a small store on a local port: the shared files by themselves, and the bot
  wired as in `src/main.ts` between a stand-in for the broker and a small trading.
- **The use cases** run against an in-memory trading client that follows trading's internal API: stale sequences,
  refusals, trades that fill the cheapest offer first, a market whose reads fail. The same client serves the local mode.
  The periodic check is also run with a scripted quote run, for every way a run can end and every place the next one
  can start.
- **The trading client** runs against an injected `fetch`: every status of the three endpoints, retries only for reads and
  only on transient answers, the circuit breaker (and which calls it turned away without a request), no redirect, no token
  in a log. A real HTTP server covers the wire format, timeouts and a refused connection. The periodic check is also run over
  this real client, so a market behind one that fails and opens the circuit is still reached.
- **The contract tests** fail when an event example is not valid against its publisher's schema, when the outgoing
  contract is not a compatible subset of the copy of trading's file, when a PUT body or a parsed book does not match
  trading's schemas, or when a copy differs from the hash recorded for it. They read the copies in `contracts/external`,
  never the network. A further test compares each copy with the file in the sibling repository; it runs only where that
  repository sits next to this one and is skipped in the pipeline.

The chart is checked the way the pipeline checks it: `helm lint helm -f helm/values-dev.yaml` (and the prod values) and
`helm template market-maker helm -f helm/values-prod.yaml | kubeconform -strict`.

## Layout (Clean Architecture)

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | Units, the book, the offers, the pricing, the reading of an event; no I/O | nothing outside the domain |
| `src/usecases` | The quote run, the periodic check, the reaction to an event; the ports (interfaces) and the errors they throw | the domain |
| `src/adapters` | The NATS consumers and message handlers, the trading client with its token provider, the periodic-check scheduler, the clock and delay, the request and quote-run metrics, the traces, the runtime-file watcher, an in-memory trading client for local runs and tests | use cases and domain |
| `src/web` | The health routes | use cases |
| `src/main.ts` | Composition root: builds and starts the consumers and the periodic check | everything |
| `src/config.ts`, `src/secret-files.ts`, `src/shutdown.ts`, `src/logger.ts` | Typed configuration, the secret files, the shutdown sequence (its steps are passed in, so it is tested with fake timers), the structured logger (credentials redacted) | the logger port |
| `contracts` | The consumed events, the outgoing contract to trading and unchanged copies of the files of markets and trading | |
| `helm` | Chart with dev and prod values, a watched runtime ConfigMap and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run lint, type check, tests with coverage, chart checks and an image build. A merge to `main` builds the
image once, pushes it to Docker Hub and releases the version: the pipeline writes the commit and the image digest into
the repository [`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings it into the namespace `prod` and runs
the smoke test of the chart. A version that fails is taken back. To go back by hand, revert the release commit there, or
run the pipeline here with the older commit. The steps live in the organization's shared workflow;
see [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). The image holds `dist/` and the production
dependencies and runs as a non-root user on a read-only file system.

The chart (`helm`) creates a Deployment (one Pod, `Recreate`), a Service, the environment ConfigMap, the runtime
ConfigMap, a `helm test` smoke test and, when `networkPolicy.enabled` is set (the prod values set it), a NetworkPolicy.
The Service exists only so the smoke test can reach `GET /health/ready` by name; nothing else routes to the bot. The
NetworkPolicy admits that smoke test Pod to the HTTP port and the monitoring namespace to the metrics port, and lets the bot reach only trading's internal port, NATS, the
identity provider, DNS and, when traces are sent, their store; it picks them by the labels in `networkPolicy.egress`. The cluster runs
Cilium, which enforces it. The runtime ConfigMap is mounted as a directory, and a change to it does not
restart the Pod. The optional Secret `market-maker-env` (`MARKET_MAKER_CLIENT_SECRET`) is created by `deployments` from
the organization secret `MARKET_MAKER_ENV`, holds the same value as the identity provider's realm has for the client `market-maker`, and is never part of the chart; the release names the image by tag and
digest. The chart mounts the Secret read-only at `/run/secrets/app` and sets `SECRETS_DIR` to that folder, so the client
secret is not in the process environment, where child processes, `kubectl describe` or a dump would show it. The files
are read at start only; after a change of the Secret the Pod has to restart. A runtime key placed in the Secret is
only the value at start: where the runtime file sets it too, the file wins. To see which keys the Pod has (names only,
never the content): `kubectl exec -n prod deploy/market-maker -- ls /run/secrets/app`.

## Follow-ups

Recorded, not built:

- **NATS logins.** The broker has none, so its NetworkPolicy is the only control. With logins the bot needs the right to
  create and consume the durable consumer `market-maker` on the streams `MARKETS` and `TRADING`.
- **Kill switch and resting offers.** `QUOTING_ENABLED=false` leaves the resting offers, which keep filling. Whether it
  should also withdraw them (an empty replacement in every open market) is open.
- **Starting prices.** A market that starts at 0.01 or 0.99 has offers on one side only at the default spread. Whether
  markets should narrow the range of starting prices to 0.02 to 0.98 is open.
