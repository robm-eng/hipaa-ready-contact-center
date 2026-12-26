// Shared flush guard for /submit and /press, hosted and local.
// If the platform flush fails after an actor method returned, read storage
// again before the next turn. A good path does exactly one call, no resync.
export async function withResyncOnFailure(call, resync) {
  try {
    return await call();
  } catch (error) {
    try {
      await resync();
    } catch {
      /* keep the original failure */
    }
    throw error;
  }
}
