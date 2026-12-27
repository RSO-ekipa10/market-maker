import { ROOT_CONTEXT, context } from "@opentelemetry/api";
import type { Clock } from "../../usecases/ports.js";
import { inSpan, inTrace } from "../tracing/span.js";

export interface ClientCredentialsOptions {
  /** The realm's token endpoint, see keycloakTokenUrl in config.ts. */
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  clock?: Clock;
  fetch?: typeof fetch;
  /** Per request; 3000 unless given. */
  timeoutMs?: number;
  /** A cached token is dropped this long before it expires; 30000 unless given. */
  refreshBeforeExpiryMs?: number;
}

/** Where the trading client gets the bearer token for trading's internal port. */
export interface AccessTokenSource {
  token(): Promise<string>;
  /** The other side refused the token: drop it, so the next call asks for a new one. */
  invalidate?(): void;
}

/** No token could be had: identity provider down, too slow, or it turned the client away. The message never holds the secret. */
export class TokenUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TokenUnavailable";
  }
}

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_REFRESH_MARGIN_MS = 30_000;
/** Keycloak always sends expires_in; this is for an answer that leaves it out. */
const FALLBACK_LIFETIME_S = 60;

interface IssuedToken {
  value: string;
  lifetimeMs: number;
}

/** Checks a token response; every complaint is a fixed sentence, so nothing of the body reaches a log. */
function readIssuedToken(body: unknown): IssuedToken {
  if (typeof body !== "object" || body === null) throw new TokenUnavailable("The token response has no access_token");
  const { access_token: value, token_type: type, expires_in: expiresIn } = body as Record<string, unknown>;
  if (typeof value !== "string" || value === "") throw new TokenUnavailable("The token response has no access_token");
  if (type !== undefined && (typeof type !== "string" || type.toLowerCase() !== "bearer")) {
    throw new TokenUnavailable("The token response is not a bearer token");
  }
  const seconds = expiresIn ?? FALLBACK_LIFETIME_S;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new TokenUnavailable("The token response has no usable expires_in");
  }
  return { value, lifetimeMs: seconds * 1000 };
}

/**
 * Client-credentials grant for the Keycloak client `market-maker` (a service account; ADR-041). The token is kept until
 * shortly before it expires. Callers that arrive while a request runs share it, so a burst of quote runs costs one
 * request. A failure is a TokenUnavailable and is not remembered.
 */
export class ClientCredentialsTokenProvider implements AccessTokenSource {
  private readonly send: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly marginMs: number;
  private kept: { value: string; expiresAtMs: number } | null = null;
  private running: Promise<string> | null = null;
  /** Counts invalidations: a request that started before one must not keep its token. */
  private epoch = 0;

  constructor(private readonly options: ClientCredentialsOptions) {
    const clock = options.clock ?? { now: () => new Date() };
    this.now = () => clock.now().getTime();
    this.send = options.fetch ?? fetch;
    this.marginMs = options.refreshBeforeExpiryMs ?? DEFAULT_REFRESH_MARGIN_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  token(): Promise<string> {
    if (this.kept !== null && this.now() < this.kept.expiresAtMs) return Promise.resolve(this.kept.value);
    this.running ??= this.issue().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  invalidate(): void {
    this.kept = null;
    this.epoch += 1;
  }

  private async issue(): Promise<string> {
    const startedInEpoch = this.epoch;
    const issued = readIssuedToken(await this.fetchApart());
    // What is left after the margin; a token that is not worth keeping is used once.
    const keepForMs = issued.lifetimeMs - this.marginMs;
    if (keepForMs > 0 && startedInEpoch === this.epoch) {
      this.kept = { value: issued.value, expiresAtMs: this.now() + keepForMs };
    }
    return issued.value;
  }

  /**
   * The trace of whoever asked first shows the wait, but goes no further: the token is for every run that shares the
   * request and for those to come, so only trading hears of a trace.
   */
  private fetchApart(): Promise<unknown> {
    const ask = (): Promise<unknown> => context.with(ROOT_CONTEXT, () => this.fetchBody());
    return inTrace() ? inSpan("token request", {}, ask) : ask();
  }

  private async fetchBody(): Promise<unknown> {
    const { tokenUrl, clientId, clientSecret } = this.options;
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret });
    let response: Response;
    try {
      response = await this.send(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
        // The secret is in the body; a redirect would hand it to whoever is named there.
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const slow = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new TokenUnavailable(slow ? "The token endpoint did not answer in time" : "The token endpoint cannot be reached", { cause: error });
    }
    if (response.ok) {
      try {
        return await response.json();
      } catch (error) {
        throw new TokenUnavailable("The token response is not JSON", { cause: error });
      }
    }
    await response.body?.cancel();
    throw new TokenUnavailable(`The token endpoint answered ${response.status}`);
  }
}
