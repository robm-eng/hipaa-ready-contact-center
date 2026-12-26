// Errors the platform raises around actor turns and context init.
export const BLOCK_CONCURRENCY_TIMEOUT_MS = 30_000;

export class BlockConcurrencyTimeoutError extends Error {
  constructor(timeoutMs = BLOCK_CONCURRENCY_TIMEOUT_MS) {
    super(`blockConcurrencyWhile exceeded ${timeoutMs}ms timeout`);
    this.name = "BlockConcurrencyTimeoutError";
  }
}

// Error the platform raises when a turn's storage output gate fails: the
// method's successful return value is replaced by this error. Also raised
// when a storage.transaction callback throws, even if the caller catches it.
export class ActorOutputGateError extends Error {
  constructor(cause) {
    const inner =
      cause instanceof Error
        ? cause.message
        : typeof cause === "string"
          ? cause
          : "unknown error";
    super(
      `Actor method completed but a storage write initiated during the ` +
        `invocation failed before commit: ${inner}`,
    );
    this.name = "ActorOutputGateError";
    this.cause = cause;
  }
}
