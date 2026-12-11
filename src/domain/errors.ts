export type DomainErrorCode = "invalid_input" | "invariant_violated";

/**
 * Input that the contract with trading never produces (a negative holding, a price off the grid) or a setting out of
 * range. It signals a defect to fix, not a state of the market; use cases only log it.
 */
export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly field: string | undefined;

  constructor(code: DomainErrorCode, message: string, field?: string) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.field = field;
  }
}
