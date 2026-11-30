/** An error the caller can do something about. Anything else is a bug and surfaces as a 500. */
export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message)
    this.name = 'DomainError'
  }
}

/** A reason the server cannot start that whoever is running it can fix. Reported as a sentence, not a stack trace. */
export class StartupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StartupError'
  }
}

export const fail = {
  invalid: (message: string) => new DomainError('INVALID_REQUEST', message, 400),
  unauthenticated: () => new DomainError('UNAUTHENTICATED', 'Sign in to continue.', 401),
  forbidden: (message = 'You do not have access to this.') => new DomainError('FORBIDDEN', message, 403),
  notFound: (what: string) => new DomainError('NOT_FOUND', `${what} was not found.`, 404),
  conflict: (code: string, message: string) => new DomainError(code, message, 409),
  insufficientFunds: (message = 'Not enough buying power for this.') =>
    new DomainError('INSUFFICIENT_FUNDS', message, 422),
  insufficientShares: (message = 'You do not have that many shares free to sell.') =>
    new DomainError('INSUFFICIENT_SHARES', message, 422),
  rateLimited: () => new DomainError('RATE_LIMITED', 'Too many requests. Give it a moment.', 429),
}
