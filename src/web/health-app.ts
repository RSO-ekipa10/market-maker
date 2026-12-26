import { STATUS_CODES } from "node:http";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "pino";

// Only the three Kubernetes probes are served; nothing routes user traffic to the bot, so there is no authentication
// and every other path gets a 404 problem. GET /metrics is not here: it has a listener of its own.

export type BrokerState = "connected" | "disconnected" | "not_configured";

export interface HealthChecks {
  /** State of the event consumers shown by readiness; `not_configured` when the bot runs without a broker. */
  brokerState(): BrokerState;
  /** The streams whose consumer is still at its first attempt. */
  untriedConsumers(): string[];
  /** The streams whose consumer the broker has refused since the start (see JetStreamConsumer). */
  refusedConsumers(): string[];
  /** True once SIGTERM arrived: readiness then answers 503 while running work finishes. */
  isDraining(): boolean;
}

export interface HealthAppDeps {
  logger: Logger;
  checks: HealthChecks;
  /** Records the request metrics; without it none are recorded. */
  metrics?: { attach(app: FastifyInstance): void };
}

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

const PROBE_PATHS = { startup: "/health/startup", ready: "/health/ready", live: "/health/live" } as const;

/** Problem body in the shape of RFC 9457; `code` is the machine-readable snake_case name. */
function problemBody(url: string, status: number, code: string, detail: string) {
  return {
    type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    instance: url.split("?")[0] ?? url,
    code,
  };
}

function reject(request: FastifyRequest, reply: FastifyReply, status: number, code: string, detail: string): FastifyReply {
  return reply.code(status).type(PROBLEM_CONTENT_TYPE).send(problemBody(request.url, status, code, detail));
}

const isClientError = (status: unknown): status is number => typeof status === "number" && status >= 400 && status < 500;

/**
 * Creates the Fastify app without listening (tests drive it with app.inject).
 *
 * - `/health/startup`: up as soon as the server answers.
 * - `/health/ready`: 503 `shutting_down` while draining, 503 `not_ready` until the first attempt of every consumer has
 *   ended, and while the broker refuses one that has not read yet, so that the smoke test fails such a release. Otherwise 200 with the broker state, which is reported
 *   and never fails the probe: a broker restart cannot stall a rollout.
 * - `/health/live`: up while the process answers; it checks nothing, so no outage elsewhere restarts the Pod.
 */
export function buildHealthApp({ logger, checks, metrics }: HealthAppDeps): FastifyInstance {
  // Typed as Fastify's base logger so the returned instance has the plain FastifyInstance type.
  const requestLogger: FastifyBaseLogger = logger;
  const app: FastifyInstance = Fastify({
    loggerInstance: requestLogger,
    exposeHeadRoutes: false,
    // Errors Fastify raises before routing, such as a malformed URL.
    frameworkErrors: (error: FastifyError, request, reply) => {
      const status = isClientError(error.statusCode) ? error.statusCode : 400;
      reject(request, reply, status, "bad_request", "The request URL is invalid");
      // No hook runs for this answer, so the metrics are told here.
      app.recordFrameworkError?.(request, reply);
    },
  });

  metrics?.attach(app);

  // Kubelet polls every few seconds, so successful probes stay out of the log.
  const quiet = { logLevel: "warn" } as const;

  const readBroker = (log: FastifyRequest["log"]): BrokerState => {
    try {
      return checks.brokerState();
    } catch (error) {
      log.warn({ err: error }, "The broker state could not be read");
      return "disconnected";
    }
  };

  app.get(PROBE_PATHS.startup, quiet, () => ({ status: "up" }));
  app.get(PROBE_PATHS.live, quiet, () => ({ status: "up" }));
  app.get(PROBE_PATHS.ready, quiet, (request, reply) => {
    if (checks.isDraining()) return reject(request, reply, 503, "shutting_down", "The service is shutting down");
    const untried = checks.untriedConsumers();
    if (untried.length > 0) return reject(request, reply, 503, "not_ready", `The consumers of ${untried.join(", ")} have not been tried yet`);
    const refused = checks.refusedConsumers();
    if (refused.length > 0) return reject(request, reply, 503, "not_ready", `The broker refuses the consumers of ${refused.join(", ")}`);
    return { status: "up", broker: readBroker(request.log) };
  });

  app.setNotFoundHandler((request, reply) => reject(request, reply, 404, "not_found", "No such resource"));

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (isClientError(error.statusCode)) return reject(request, reply, error.statusCode, "bad_request", "The request is invalid");
    request.log.error({ err: error }, "Unhandled error");
    return reject(request, reply, 500, "internal_error", "The service failed to handle the request");
  });

  return app;
}
