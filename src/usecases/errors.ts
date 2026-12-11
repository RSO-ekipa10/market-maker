// What the TradingClient adapter throws. Use cases do not swallow either: a consumer naks the message so a later
// delivery quotes again; the periodic check counts the failure, moves on to the next market, and stops its run only
// when the list call fails or every further call would fail too (scope "service"). Messages never carry a token, a
// secret or a piece of a response body.

/**
 * How far a failure reaches. "service": every call would fail now (open circuit, no service token, 401, 403), so a
 * periodic check ends its run. "call": only this call failed (network, timeout, 408, 429, 5xx once the retries are
 * spent), and the next market may well work. "call" is the default, so a forgotten scope never ends a check early.
 */
export type UnavailableScope = "service" | "call";

export interface TradingUnavailableOptions extends ErrorOptions {
  scope?: UnavailableScope;
  /**
   * false when not one request of the call went out (circuit already open, or no token), so the market was never
   * tried. Left out when a request was sent or the adapter cannot tell.
   */
  sent?: boolean;
}

/** trading cannot answer now: unreachable, slow, 408, 429, 5xx, open circuit, no service token, or 401/403. */
export class TradingUnavailable extends Error {
  override readonly name = "TradingUnavailable";
  readonly code = "trading_unavailable";
  readonly scope: UnavailableScope;
  readonly sent: boolean | undefined;

  constructor(message: string, { scope = "call", sent, ...errorOptions }: TradingUnavailableOptions = {}) {
    super(message, errorOptions);
    this.scope = scope;
    this.sent = sent;
  }
}

/** trading answered outside its contract (a status nobody documented, a body that fails the schema): a defect to report. */
export class TradingContractViolation extends Error {
  override readonly name = "TradingContractViolation";
  readonly code = "trading_contract_violation";
}
