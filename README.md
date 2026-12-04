# market-maker

The market-maker bot of **Chance**: a stateless Node.js service (TypeScript, Fastify) without a user interface and
without a database. So far it has the service skeleton: typed configuration, the health probes, structured logs and a
graceful shutdown.

## Configuration

Settings are environment variables. The service refuses to start, with one message that names every problem, when a
value is invalid, and never prints a value. The source of truth is [`src/config.ts`](src/config.ts) with
[`tests/config.test.ts`](tests/config.test.ts).

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `APP_ENV` | `production` | no | Name of the environment: lowercase letters, digits and dashes |
| `PORT` | `8080` | no | HTTP port of the health probes |
| `LOG_LEVEL` | `info` | no | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `SHUTDOWN_DELAY_MS` | `0` | no | Drain delay after SIGTERM, 0 to 15000 (see "Shutdown"); nothing routes requests to the bot, so it does not need to wait |

## Health

| Path | Answer |
|---|---|
| `GET /health/startup` | `200` once the server listens |
| `GET /health/ready` | `503` (`application/problem+json`, code `shutting_down`) while the service drains after SIGTERM, otherwise `200 {"status": "up", "broker": "connected" \| "disconnected" \| "not_configured"}` |
| `GET /health/live` | `200` while the process runs |

The broker state is reported and never turned into a `503`, so a broker restart cannot stall a rollout. Any other path
is a `404` problem (`application/problem+json`).

## Shutdown

On SIGTERM or SIGINT:

1. **Drain.** `GET /health/ready` answers `503` from this moment; the service keeps working for `SHUTDOWN_DELAY_MS`.
2. **Close** the HTTP server and exit with `0`. If the close takes more than 10 seconds after the delay, the process
   exits with `1`.

A second signal changes nothing.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
npm start
curl http://localhost:8080/health/ready
```

## Tests

```bash
npm run lint         # ESLint, including the layer rules below
npm run typecheck
npm test             # npm test -- --coverage for the report (80 % gate on lines, functions and statements)
```

The chart is checked the way the pipeline checks it: `helm lint helm -f helm/values-dev.yaml` (and the prod values) and
`helm template market-maker helm -f helm/values-prod.yaml | kubeconform -strict`.

## Layout (Clean Architecture)

| Folder | Holds | May import |
|---|---|---|
| `src/usecases` | The ports (interfaces) | nothing outside the layer |
| `src/web` | The health routes | use cases |
| `src/main.ts` | Composition root | everything |
| `src/config.ts`, `src/shutdown.ts`, `src/logger.ts` | Typed configuration, the shutdown sequence (its steps are passed in, so it is tested with fake timers), the structured logger (credentials redacted) | the logger port |
| `helm` | Chart with dev and prod values and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run lint, type check, tests with coverage, chart checks and an image build. A merge to `main` builds the
image once and pushes it to Docker Hub; nothing is deployed yet. The steps live in the organization's shared workflow;
see [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). The image holds `dist/` and the production
dependencies and runs as a non-root user on a read-only file system.

The chart (`helm`) creates a Deployment (one Pod, `Recreate`), a Service, the environment ConfigMap and a `helm test`
smoke test. The Service exists only so the smoke test can reach `GET /health/ready` by name; nothing else routes to the
bot. The optional Secret `market-maker-env` is created by the pipeline from the organization secret `MARKET_MAKER_ENV`
and is never part of the chart; the pipeline also passes the image tag and digest.
