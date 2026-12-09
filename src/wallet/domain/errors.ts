/**
 * Domain errors and their stable GraphQL codes.
 *
 * WHY STRUCTURED ERRORS
 *
 * A client has to branch on what went wrong. Parsing an English message is not
 * branching; `extensions.code` is. Every error this application raises on
 * purpose carries one of the codes below, and the resolver layer translates a
 * domain error into a GraphQLError with that code — never into a generic 500.
 *
 * The distinction that matters most:
 *
 *   BAD_USER_INPUT       the caller asked for something invalid
 *   ACCOUNT_NOT_FOUND    the caller named an account that does not exist
 *   INSUFFICIENT_FUNDS   a valid request the account cannot fund
 *   CURRENCY_MISMATCH    a transfer between accounts in different currencies
 *   IDEMPOTENCY_CONFLICT one key, two different payloads
 *   OPERATION_TEMPORARILY_UNAVAILABLE  a transient condition; retry is safe
 *   INTERNAL_SERVER_ERROR  we broke; the message is deliberately vague
 */

export type WalletErrorCode =
  | 'BAD_USER_INPUT'
  | 'ACCOUNT_NOT_FOUND'
  | 'INSUFFICIENT_FUNDS'
  | 'CURRENCY_MISMATCH'
  | 'IDEMPOTENCY_CONFLICT'
  | 'OPERATION_TEMPORARILY_UNAVAILABLE'
  | 'INTERNAL_SERVER_ERROR';

/**
 * Base class for every error that is safe to show a client.
 *
 * Anything that is NOT one of these is treated as an internal fault: it is
 * logged with its stack and returned as a flat INTERNAL_SERVER_ERROR, because
 * an unexpected exception can carry SQL text, a connection string or a stack
 * trace, and none of that belongs in an API response.
 */
export class WalletDomainError extends Error {
  readonly code: WalletErrorCode;

  constructor(code: WalletErrorCode, message: string) {
    super(message);
    this.name = 'WalletDomainError';
    this.code = code;
  }
}

/**
 * Raised when a caller supplies an argument the contract rejects.
 *
 * Kept as its own class because the read path already throws it (pagination)
 * and because `BAD_USER_INPUT` is the most common code by a wide margin.
 */
export class BadRequestError extends WalletDomainError {
  constructor(message: string) {
    super('BAD_USER_INPUT', message);
    this.name = 'BadRequestError';
  }
}

export class AccountNotFoundError extends WalletDomainError {
  constructor(accountId: number) {
    super('ACCOUNT_NOT_FOUND', `Account ${accountId} does not exist`);
    this.name = 'AccountNotFoundError';
  }
}

export class InsufficientFundsError extends WalletDomainError {
  constructor(accountId: number, available: string, requested: string) {
    super(
      'INSUFFICIENT_FUNDS',
      `Account ${accountId} has ${available} available, which does not cover ${requested}`,
    );
    this.name = 'InsufficientFundsError';
  }
}

export class CurrencyMismatchError extends WalletDomainError {
  constructor(fromCurrency: string, toCurrency: string) {
    super(
      'CURRENCY_MISMATCH',
      `Cannot transfer between ${fromCurrency} and ${toCurrency}: no exchange rate exists in this service`,
    );
    this.name = 'CurrencyMismatchError';
  }
}

export class IdempotencyConflictError extends WalletDomainError {
  constructor(key: string) {
    super(
      'IDEMPOTENCY_CONFLICT',
      `Idempotency key "${key}" was already used for a different operation`,
    );
    this.name = 'IdempotencyConflictError';
  }
}

export class TemporarilyUnavailableError extends WalletDomainError {
  constructor(message: string) {
    super('OPERATION_TEMPORARILY_UNAVAILABLE', message);
    this.name = 'TemporarilyUnavailableError';
  }
}
