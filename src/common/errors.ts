/** Domain errors, mapped to HTTP by DomainExceptionFilter and to retry decisions by the job worker. */
export class DomainError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly httpStatus: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}
export class NotFoundError extends DomainError {
  constructor(what: string, id: string) {
    super(`${what} ${id} not found`, 'NOT_FOUND', 404);
  }
}
export class ConflictError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 'CONFLICT', 409, details);
  }
}
export class ValidationError extends DomainError {
  constructor(message: string, details?: unknown) {
    super(message, 'VALIDATION_FAILED', 422, details);
  }
}

/** Thrown from job handlers: try again later (optionally not before `retryAfterMs`). */
export class RetryableError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'RetryableError';
  }
}
/** Thrown from job handlers: retrying cannot help; park the job as DEAD for ops. */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

/**
 * Thrown from job handlers: not a failure, the job cannot run yet (e.g. purchasing is
 * paused). Rescheduled without consuming one of its attempts.
 */
export class DeferJob extends Error {
  constructor(message: string, readonly delayMs: number) {
    super(message);
    this.name = 'DeferJob';
  }
}
