import { createHash } from "node:crypto";

// How long Center waits before trying a refused hang-up again. Waits grow
// with each recheck and carry a deterministic per-call jitter so a burst of
// refused hangups does not retry in lockstep.
export function hangupRecheckDelayMs(callId, attempt) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const base = Math.min(30_000, 1000 * 2 ** (n - 1));
  const low = Math.ceil(base * 0.75);
  const high = Math.min(30_000, Math.ceil(base * 1.25));
  const digest = createHash("sha256").update(String(callId ?? "call")).digest("hex").slice(0, 8);
  const r = parseInt(digest, 16) / 0xffffffff;
  const pos =
    base >= 30_000
      ? Math.min(0.99, 0.15 + r * 0.6 + (n - 6) * 0.05)
      : r;
  return Math.min(high, low + Math.round((high - low) * pos));
}
