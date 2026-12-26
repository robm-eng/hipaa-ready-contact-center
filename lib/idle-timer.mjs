// Node 22's test runner treats an unref'd timeout as "the event loop is idle"
// and cancels the rest of the file while a promise is still pending. Keep
// timeout handles referenced under `node --test`. Production still unrefs so a
// hung read cannot pin a process open.
// Read the flag once at load. Actor turns forbid later process.env access.
const UNDER_NODE_TEST = Boolean(process.env.NODE_TEST_CONTEXT);

export function unrefIdleTimer(timer) {
  if (UNDER_NODE_TEST) return timer;
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

export function timeoutSignal(ms) {
  const timeoutMs = Number(ms);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  if (
    !UNDER_NODE_TEST &&
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    controller.abort(error);
  }, timeoutMs);
  unrefIdleTimer(timer);
  return controller.signal;
}
