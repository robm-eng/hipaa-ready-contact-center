// Same softphone connect timing fields and meaning as live lib/runtime.mjs:
// the clock starts at the call's stream_attempt_started_at (ring-time stream),
// NOT at Answer. Logged once when controlMs, streamMs and telnyxMs are all
// known, under the existing log name softphone_connect_timing. No personal
// data: only the call id (redacted by the logger) and numbers.
import { logger } from "../logger.mjs";

const softphoneTimings = new Map();

export function resetSoftphoneTimingsForTests() {
  softphoneTimings.clear();
}

export function noteSoftphoneTiming(sessionId, stage, call = null, { now = Date.now(), log = logger.info } = {}) {
  const key = String(sessionId ?? "");
  if (!key) return;
  const callBase = Date.parse(call?.stream_attempt_started_at ?? "");
  let entry = softphoneTimings.get(key);
  if (!entry) {
    entry = {
      base: Number.isFinite(callBase) ? callBase : now,
      controlMs: null,
      streamMs: null,
      telnyxMs: null,
      stopSkipped: call?.stream_stop_skipped === true,
    };
    softphoneTimings.set(key, entry);
    while (softphoneTimings.size > 200) {
      softphoneTimings.delete(softphoneTimings.keys().next().value);
    }
  }
  if (entry[stage] == null) entry[stage] = Math.max(0, now - entry.base);
  if (entry.controlMs != null && entry.streamMs != null && entry.telnyxMs != null) {
    log("softphone_connect_timing", {
      sessionId: key,
      controlMs: entry.controlMs,
      streamMs: entry.streamMs,
      telnyxMs: entry.telnyxMs,
      stopSkipped: entry.stopSkipped === true,
    });
    softphoneTimings.delete(key);
  }
}
