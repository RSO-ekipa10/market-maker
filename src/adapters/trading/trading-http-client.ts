import type { TradingPolicyConfig } from "../../config.js";
import { TRADING_RETRY_MAX_DELAY_MS } from "../../config.js";
import type { BotBook } from "../../domain/book.js";
import { TradingContractViolation, TradingUnavailable } from "../../usecases/errors.js";
import type { CallContext, Logger, OpenMarketsPage, ReplaceOffersRequest, ReplaceResult, TradingClient } from "../../usecases/ports.js";
import {
  BrokenCircuitError,
  circuitBreaker,
  ConsecutiveBreaker,
  ExponentialBackoff,
  handleWhen,
  IsolatedCircuitError,
  noop,
  retry,
  TaskCancelledError,
  timeout,
  TimeoutStrategy,
  wrap,
} from "cockatiel";
import type { IPolicy } from "cockatiel";
import { TokenUnavailable } from "./token-provider.js";
import type { AccessTokenSource } from "./token-provider.js";
import { parseBotBook, parseOpenMarketsPage, problemOf, PROBLEM_DETAIL_MAX_LENGTH } from "./trading-bodies.js";

export interface TradingHttpClientOptions {
  /** Trading's internal port, for example http://trading:8081. */
  baseUrl: string;
  tokens: AccessTokenSource;
  logger: Logger;
  policy: TradingPolicyConfig;
  fetch?: typeof fetch;
  /** First and longest wait between attempts of a read; 250 and 2000 unless given. */
  retryInitialDelayMs?: number;
  retryMaxDelayMs?: number;
}

const MARKETS = "/v1/internal/markets";
/** Trading keeps a correlation id of these characters up to this length and makes up its own for any other. */
const CORRELATION_MAX = 128;
const FIRST_RETRY_WAIT_MS = 250;
const TIMED_OUT = "trading timed out";
/** Statuses that say this client is not let in, with how a log line and a message put it. */
const TURNED_AWAY: Partial<Record<number, string>> = { 401: "rejected the service token", 403: "does not accept the client" };

/** A failure of one attempt that is worth repeating and that counts towards the circuit: trading is not there, or not now. */
class Transient extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "Transient";
  }
}

const isTransient = (error: unknown): boolean => error instanceof Transient || error instanceof TaskCancelledError;

/** What a failed attempt says about itself, for a log line or a message: no token, URL or body. */
const reasonOf = (error: unknown): string => (error instanceof Transient ? error.message : error instanceof TaskCancelledError ? TIMED_OUT : "client defect");

/** A system error code such as ECONNREFUSED, when the value has one of that shape. */
function codeIn(value: unknown): string | undefined {
  const code = typeof value === "object" && value !== null && "code" in value ? value.code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
}

/** fetch hides the code of a refused connection (ECONNREFUSED and the like) one level down, in the cause of its TypeError. */
function transportFailure(error: unknown): Transient {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return new Transient(TIMED_OUT, { cause: error });
  const code = codeIn(error instanceof Error ? error.cause : undefined) ?? codeIn(error instanceof Error && error.cause instanceof Error ? error.cause.cause : undefined);
  return new Transient(`trading unreachable (${code ?? "network error"})`, { cause: error });
}

/** The correlation id as a header value that trading takes over; null when nothing of it is left. */
function correlationHeader(id: string): string | null {
  return id.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, CORRELATION_MAX) || null;
}

/** What came back from an exchange: the status and the whole text of the answer. */
interface Answer {
  status: number;
  text: string;
}

interface Exchange {
  /** Names the call in logs and messages. */
  label: string;
  method: "GET" | "PUT";
  /** With its query. */
  path: string;
  body?: string;
  /** What repeats the whole attempt, its token included. */
  repeat: IPolicy;
}

interface Policies {
  /** The reads' retries; the PUT has none. */
  repeat: IPolicy;
  /** The circuit and the time limit of one request to trading. */
  trading: IPolicy;
}

/**
 * One breaker serves all calls, so the reads and the PUT see the same circuit. The reads are retried outside it, which
 * sends every retry through the breaker again with a fresh timeout; the PUT gets a single attempt.
 */
function policiesFor(settings: TradingPolicyConfig, log: Logger, backoff: { initialMs: number; maxMs: number }): Policies {
  const gate = circuitBreaker(handleWhen(isTransient), {
    breaker: new ConsecutiveBreaker(settings.circuitFailures),
    halfOpenAfter: settings.circuitHalfOpenMs,
  });
  gate.onBreak((event) => {
    const reason = "error" in event ? reasonOf(event.error) : "isolated";
    log.warn({ reason, halfOpenAfterMs: settings.circuitHalfOpenMs }, "Circuit breaker to trading is open");
  });
  gate.onReset(() => log.info({}, "Circuit breaker to trading is closed again"));

  const perAttempt = timeout(settings.timeoutMs, TimeoutStrategy.Aggressive);
  const repeat = retry(handleWhen(isTransient), {
    backoff: new ExponentialBackoff({ initialDelay: backoff.initialMs, maxDelay: backoff.maxMs }),
    maxAttempts: settings.retries,
  });
  return { repeat, trading: wrap(gate, perAttempt) };
}

/**
 * The bot's three calls to trading's internal port (contracts/outgoing/trading-bot.openapi.yaml, ADR-041), each with the
 * service token of the client `market-maker`.
 *
 * Every exchange runs under one policy set made here: a timeout for each attempt, one circuit breaker for all three
 * calls (consecutive failures; half-open after a wait) and, for the two reads only, retries with exponential backoff and
 * jitter outside the breaker. An attempt gets the service token before it enters the breaker and the timeout: a slow
 * Keycloak says nothing about trading, and the token provider has a timeout of its own. Network errors, timeouts, 408, 429 and 5xx count as failures and are repeated. Any other
 * answer is a result that tells the circuit trading is up, even a refusal. The PUT is not repeated here: it would carry
 * prices from a book that may be stale, so the use case reads again and decides anew.
 *
 * Callers see TradingUnavailable (scope "service" when every call would fail now, "call" when only this one did) and
 * TradingContractViolation. Messages hold no token, URL or response body.
 */
export class TradingHttpClient implements TradingClient {
  private readonly root: string;
  private readonly send: typeof fetch;
  private readonly policies: Policies;

  constructor(private readonly options: TradingHttpClientOptions) {
    this.policies = policiesFor(options.policy, options.logger, {
      initialMs: options.retryInitialDelayMs ?? FIRST_RETRY_WAIT_MS,
      maxMs: options.retryMaxDelayMs ?? TRADING_RETRY_MAX_DELAY_MS,
    });
    this.root = options.baseUrl.replace(/\/+$/, "");
    this.send = options.fetch ?? fetch;
  }

  async listOpenMarkets(page: { cursor: string | null; limit: number }, context: CallContext): Promise<OpenMarketsPage> {
    const pairs: [string, string][] = [
      ["status", "open"],
      ["limit", String(page.limit)],
    ];
    if (page.cursor !== null) pairs.push(["cursor", page.cursor]);
    const call: Exchange = { label: "GET open markets", method: "GET", path: `${MARKETS}?${new URLSearchParams(pairs).toString()}`, repeat: this.policies.repeat };
    const { status, text } = await this.exchange(call, context);
    if (status !== 200) throw unexpectedStatus(call.label, status);
    return readBody(call.label, text, parseOpenMarketsPage);
  }

  async getBotBook(marketId: string, context: CallContext): Promise<BotBook | null> {
    const call: Exchange = { label: "GET bot-book", method: "GET", path: `${MARKETS}/${encodeURIComponent(marketId)}/bot-book`, repeat: this.policies.repeat };
    const { status, text } = await this.exchange(call, context);
    if (status === 404) return null;
    if (status !== 200) throw unexpectedStatus(call.label, status);
    return readBody(call.label, text, parseBotBook);
  }

  async replaceBotOrders(marketId: string, request: ReplaceOffersRequest, context: CallContext): Promise<ReplaceResult> {
    const call: Exchange = {
      label: "PUT bot-orders",
      method: "PUT",
      path: `${MARKETS}/${encodeURIComponent(marketId)}/bot-orders`,
      // The request schema allows these fields and no others.
      body: JSON.stringify({
        basedOnSequence: request.basedOnSequence,
        offers: request.offers.map(({ side, priceMicro, sharesMicro }) => ({ side, priceMicro, sharesMicro })),
      }),
      repeat: noop,
    };
    const { status, text } = await this.exchange(call, context);
    if (status === 200) return { kind: "replaced", book: readBody(call.label, text, parseBotBook) };
    if (status === 404) return { kind: "not_found" };
    if (status !== 400 && status !== 409) throw unexpectedStatus(call.label, status);

    const problem = problemOf(text);
    const refused: ReplaceResult = { kind: "refused", status, code: problem.code, detail: (problem.detail ?? `trading answered ${status}`).slice(0, PROBLEM_DETAIL_MAX_LENGTH) };
    if (status === 400) return refused;
    switch (problem.code) {
      case "stale_sequence":
        return { kind: "stale_sequence", tradeSequence: problem.tradeSequence };
      case "market_not_open":
        return { kind: "market_not_open" };
      case "insufficient_holdings":
        return refused;
      default:
        throw new TradingContractViolation(`${call.label}: trading answered 409 with the unexpected code ${problem.code ?? "(none)"}`);
    }
  }

  /** Runs the exchange under its policy and hands back the answer, unless trading turned the client away (401, 403). */
  private async exchange(call: Exchange, context: CallContext): Promise<Answer> {
    const { logger, tokens } = this.options;
    let attempts = 0;
    // True once a request went out. A call stopped by an open circuit or a missing token never reached trading, and the
    // periodic check needs to tell such a call from one that failed (TradingUnavailable.sent).
    let reachedTrading = false;
    let answer: Answer;
    try {
      answer = await call.repeat.execute(async () => {
        const token = await tokens.token();
        return this.policies.trading.execute(({ signal }) => {
          attempts += 1;
          reachedTrading = true;
          return this.attempt(call, token, context, signal);
        });
      });
    } catch (error) {
      throw failureOf(error, call.label, reachedTrading);
    }
    if (attempts > 1) logger.debug({ operation: call.label, correlationId: context.correlationId, attempts }, "Trading answered after a retry");

    const turnedAway = TURNED_AWAY[answer.status];
    if (turnedAway !== undefined) {
      logger.warn({ operation: call.label, correlationId: context.correlationId, status: answer.status }, `Trading ${turnedAway}`);
      throw new TradingUnavailable(`${call.label}: trading ${turnedAway} (${answer.status})`, { scope: "service" });
    }
    return answer;
  }

  /** One request and its whole answer. A redirect stays an answer: following it would carry the bearer token elsewhere. */
  private async attempt(call: Exchange, token: string, context: CallContext, signal: AbortSignal): Promise<Answer> {
    const correlation = correlationHeader(context.correlationId);
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      ...(correlation === null ? {} : { "x-correlation-id": correlation }),
      ...(call.body === undefined ? {} : { "content-type": "application/json" }),
    };

    let response: Response;
    try {
      response = await this.send(`${this.root}${call.path}`, { method: call.method, headers, body: call.body, redirect: "manual", signal });
    } catch (error) {
      throw transportFailure(error);
    }

    const verdict = verdictOf(response.status);
    if (verdict === "answer") {
      try {
        return { status: response.status, text: await response.text() };
      } catch (error) {
        throw transportFailure(error);
      }
    }
    // A revoked token is the usual reason for a 401, so the next call asks for a new one. A 403 is about the client, not the token.
    if (response.status === 401) this.options.tokens.invalidate?.();
    await response.body?.cancel().catch(() => undefined);
    if (verdict === "repeat") throw new Transient(`trading answered ${response.status}`);
    return { status: response.status, text: "" };
  }
}

/** What an attempt does with a status: hand the body on, repeat the call, or stop at the status with no body. */
function verdictOf(status: number): "answer" | "repeat" | "turned-away" {
  if (status === 401 || status === 403) return "turned-away";
  return status === 408 || status === 429 || status >= 500 ? "repeat" : "answer";
}

/** A service-wide failure; `sent: false` only when no request of the call went out, since a retry that meets an open circuit after one that did is a failed call. */
function failureOf(error: unknown, label: string, reachedTrading: boolean): TradingUnavailable | TradingContractViolation {
  const serviceDown = (why: string): TradingUnavailable =>
    new TradingUnavailable(`${label}: ${why}`, { scope: "service", cause: error, ...(reachedTrading ? {} : { sent: false }) });

  if (error instanceof BrokenCircuitError || error instanceof IsolatedCircuitError) return serviceDown("circuit breaker to trading is open");
  if (error instanceof TokenUnavailable) return serviceDown(`service token unavailable (${error.message})`);
  if (isTransient(error)) return new TradingUnavailable(`${label}: ${reasonOf(error)}`, { scope: "call", cause: error });
  // Only the name of a defect is kept: its message may say too much.
  return new TradingContractViolation(`${label}: client defect (${error instanceof Error ? error.name : "unknown"})`, { cause: error });
}

const unexpectedStatus = (label: string, status: number): TradingContractViolation => new TradingContractViolation(`${label}: trading answered the unexpected status ${status}`);

/** Parses the text of a 200 answer. What the parser complains about is the field, never the value. */
function readBody<T>(label: string, text: string, parse: (body: unknown) => T): T {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new TradingContractViolation(`${label}: the body is not JSON`);
  }
  try {
    return parse(body);
  } catch (error) {
    if (error instanceof TradingContractViolation) throw new TradingContractViolation(`${label}: ${error.message}`);
    throw error;
  }
}
