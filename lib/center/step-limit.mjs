// Time limits for Sender housekeeping steps. A hook gets 20 s and a Center
// call gets 10 s; a timeout never leaves a housekeeping run stuck forever.
export const CENTER_CALL_TIMEOUT_MS = 10_000;
export const HOOK_CALL_TIMEOUT_MS = 20_000;

export function stepTimeoutError(step, op = null) {
  const label = op ? `${step}:${op}` : String(step ?? "step");
  return Object.assign(new Error(`${label} timed out`), {
    code: "SENDER_STEP_TIMEOUT",
    status: 504,
    timeout: true,
    step: step ?? "step",
    op: op ?? null,
  });
}

export function withStepTimeout(task, timeoutMs, step, op = null) {
  let timer = null;
  const source = Promise.resolve().then(() =>
    typeof task === "function" ? task() : task,
  );
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(stepTimeoutError(step, op)), timeoutMs);
  });
  return Promise.race([source, limit]).finally(() => clearTimeout(timer));
}
