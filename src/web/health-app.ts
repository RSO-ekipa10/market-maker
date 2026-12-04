import { STATUS_CODES } from "node:http";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Logger as PinoLogger } from "pino";

// The only HTTP surface: the three Kubernetes probes. Nothing routes requests to the bot, so there is no
// authentication; every other path is a 404 problem.

export type BrokerState = "connected" | "disconnected" | "not_configured";

export interface HealthChecks {
  /** Connection to the message broker, as reported by readiness; `not_configured` while there is none. */
  brokerState(): BrokerState;
  /** True from SIGTERM on: readiness then answers 503 while the work in hand finishes. */
  isDraining(): boolean;
}

export interface HealthAppDeps {
  logger: PinoLogger;
  checks: HealthChecks;
}

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

function sendProblem(request: FastifyRequest, reply: FastifyReply, status: number, code: string, detail: string): FastifyReply {
  return reply
    .code(status)
    .type(PROBLEM_CONTENT_TYPE)
    .send({
      type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
      title: STATUS_CODES[status] ?? "Error",
      status,
      detail,
      instance: request.url.split("?")[0] ?? request.url,
      code,
    });
}

/**
 * Builds the Fastify application without starting it (tests use app.inject).
 *
 * - `/health/startup`: up once the server listens.
 * - `/health/ready`: 503 `shutting_down` while draining, else 200 `{status: "up", broker}`. The broker state is
 *   reported, never a reason for 503: a broker restart must not fail the smoke test or stall a rollout.
 * - `/health/live`: up while the process answers; checks nothing, so no outside outage restarts the Pod.
 */
export function buildHealthApp(deps: HealthAppDeps): FastifyInstance {
  const { checks } = deps;
  const logger: FastifyBaseLogger = deps.logger;
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    exposeHeadRoutes: false,
    // Fastify raises these (a malformed URL) before any route matches.
    frameworkErrors: (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
      const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 400;
      sendProblem(request, reply, status, "bad_request", "The request URL is invalid");
    },
  });

  // Probes run every few seconds: log only their problems.
  const probe = { logLevel: "warn" } as const;

  app.get("/health/startup", probe, () => ({ status: "up" }));

  app.get("/health/ready", probe, (request, reply) => {
    if (checks.isDraining()) return sendProblem(request, reply, 503, "shutting_down", "The service is shutting down");
    let broker: BrokerState;
    try {
      broker = checks.brokerState();
    } catch (error) {
      request.log.warn({ err: error }, "The broker state could not be read");
      broker = "disconnected";
    }
    return { status: "up", broker };
  });

  app.get("/health/live", probe, () => ({ status: "up" }));

  app.setNotFoundHandler((request, reply) => sendProblem(request, reply, 404, "not_found", "No such resource"));

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status >= 400 && status < 500) return sendProblem(request, reply, status, "bad_request", "The request is invalid");
    request.log.error({ err: error }, "Unhandled error");
    return sendProblem(request, reply, 500, "internal_error", "The service failed to handle the request");
  });

  return app;
}
