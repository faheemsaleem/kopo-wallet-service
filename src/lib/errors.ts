export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_KEY_MISSING'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_IN_PROGRESS'
  | 'WALLET_NOT_FOUND'
  | 'WALLET_ALREADY_EXISTS'
  | 'CURRENCY_MISMATCH'
  | 'SAME_WALLET'
  | 'INSUFFICIENT_FUNDS'
  | 'INVALID_SIGNATURE'
  | 'NOT_FOUND'
  | 'TRY_AGAIN'
  | 'INTERNAL_ERROR';

/**
 * An expected, client-facing failure. Anything that isn't an AppError is
 * treated as a bug and reported as a 500.
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }

  toBody() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export const errors = {
  validation: (details: unknown) =>
    new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details),
  walletNotFound: (userId: string) =>
    new AppError(404, 'WALLET_NOT_FOUND', `No wallet for user ${userId}`),
  insufficientFunds: () =>
    new AppError(422, 'INSUFFICIENT_FUNDS', 'Wallet balance is too low for this transfer'),
  currencyMismatch: (expected: string, actual: string) =>
    new AppError(422, 'CURRENCY_MISMATCH', `Expected ${expected} but got ${actual}`),
};

/** Postgres SQLSTATE codes we react to. */
export const PG = {
  UNIQUE_VIOLATION: '23505',
  LOCK_NOT_AVAILABLE: '55P03',
  DEADLOCK_DETECTED: '40P01',
  SERIALIZATION_FAILURE: '40001',
} as const;

export function isPgError(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}
