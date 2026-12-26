// Recording storm rules, one short function each, in the same shape as
// tests/storm/rules.mjs on build/watch. JOIN spreads RECORDING_RULES (or RULES)
// into that list and calls check / checkRecordingRules with records and the
// sent-command timeline:
//   import { RECORDING_RULES } from "../storm-recording.mjs";
//   const RULES = [...existingRules, ...RECORDING_RULES];
const RETRY_DELAYS_MS = [1000, 2000];
const RETRY_WINDOW_MS = RETRY_DELAYS_MS.reduce((sum, value) => sum + value, 0);
const ACTIVE_RECORDING = new Set(["starting", "on", "paused", "stopping"]);
const PENDING_PHASES = new Set(["due", "sending"]);

function callsOf(records) {
  const out = [];
  for (const [key, value] of Object.entries(records ?? {})) {
    if (key.startsWith("call:") && value && typeof value === "object" && value.id) {
      out.push(value);
    }
  }
  return out;
}

function commandRows(records) {
  const out = [];
  for (const [key, row] of Object.entries(records ?? {})) {
    if (key.startsWith("cmd:") && row && typeof row === "object") out.push(row);
  }
  return out;
}

function rowCallId(row) {
  return row?.callId ?? row?.params?.callId ?? row?.params?.sessionId ?? null;
}

function rowCommand(row) {
  return row?.command ?? row?.params?.type ?? null;
}

function pauseWanted(call, rec) {
  return (
    rec.wanted === true ||
    rec.hold_paused === true ||
    rec.staff_paused === true ||
    call.recording_staff_paused === true ||
    call.state === "held" ||
    call.held === true
  );
}

// Never recorded while held or paused for longer than the retries take: a
// recording that Telnyx accepted as on must have a pause request or retry
// waiting while hold/staff pause wants it paused, unless both retries were
// already refused (attempts = 2 and Telnyx still says on).
function neverRecordedWhilePaused(records, _sentCommands) {
  const out = [];
  const rows = commandRows(records);
  for (const call of callsOf(records)) {
    const rec = call.recording;
    if (!rec || rec.status !== "on") continue;
    if (!pauseWanted(call, rec)) continue;
    const attempts = Number(rec.attempts ?? 0);
    if (attempts >= RETRY_DELAYS_MS.length) continue;
    const pending = rows.filter(
      (row) =>
        row.kind === "command" &&
        rowCallId(row) === call.id &&
        (rowCommand(row) === "record_pause" || rowCommand(row) === "record_stop") &&
        PENDING_PHASES.has(row.phase),
    );
    if (pending.length === 0) {
      out.push(
        `call ${call.id} is recorded while held or paused and no pause request or retry is waiting`,
      );
      continue;
    }
    for (const row of pending) {
      const created = Number(row.createdAt);
      const next = Number(row.nextAttemptAt);
      if (
        Number.isFinite(created) &&
        Number.isFinite(next) &&
        next - created > RETRY_WINDOW_MS
      ) {
        out.push(
          `call ${call.id} pause retry waits ${next - created} ms, longer than the retries take`,
        );
      }
    }
  }
  return out;
}

// Nothing recorded when the setting is off. Until the setting has ever been
// on (missing record or version <= 1 while recordCalls is false), no call may
// carry a recording and no record_start may go out. After a switch-off
// (version >= 2) existing recordings may continue (switching off stops new
// recordings only), but a recording that never sent or queued a start is new.
function nothingRecordedWhenOff(records, sentCommands) {
  const settings = records?.["recording:settings"];
  if (settings?.recordCalls === true) return [];
  const version = Number(settings?.version ?? 0);
  const switchedOffAfterOn = Number.isFinite(version) && version >= 2;
  const out = [];
  if (!switchedOffAfterOn) {
    for (const call of callsOf(records)) {
      if (call.recording) {
        out.push(
          `call ${call.id} has recording ${call.recording.status ?? "unknown"} while recording setting is off`,
        );
      }
    }
    const seen = new Set();
    for (const item of sentCommands ?? []) {
      if (!item || item.kind !== "telnyx" || item.action !== "record_start") continue;
      const key = `${item.commandId ?? ""}:${item.callControlId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(
        `record_start sent to ${item.callControlId ?? "a call"} while recording setting is off`,
      );
    }
    return out;
  }
  const rows = commandRows(records);
  for (const call of callsOf(records)) {
    const rec = call.recording;
    if (!rec || !ACTIVE_RECORDING.has(rec.status)) continue;
    const leg = rec.leg ?? null;
    const hasPendingStart = rows.some(
      (row) =>
        row.kind === "command" &&
        rowCallId(row) === call.id &&
        rowCommand(row) === "record_start" &&
        PENDING_PHASES.has(row.phase),
    );
    const hasSentStart = (sentCommands ?? []).some(
      (item) =>
        item &&
        item.kind === "telnyx" &&
        item.action === "record_start" &&
        (leg === null || item.callControlId === leg),
    );
    if (!hasPendingStart && !hasSentStart) {
      out.push(
        `call ${call.id} started recording (${rec.status}) after recording was switched off`,
      );
    }
  }
  return out;
}

const RECORDING_RULES = [
  ["never recorded while held or paused longer than the retries take", neverRecordedWhilePaused],
  ["nothing recorded when the setting is off", nothingRecordedWhenOff],
];

function checkRecordingRules(records, sentCommands) {
  const violations = [];
  for (const [name, rule] of RECORDING_RULES) {
    for (const message of rule(records, sentCommands)) {
      violations.push(`${name}: ${message}`);
    }
  }
  return violations;
}

// Same name and shape as tests/storm/rules.mjs check() so JOIN can call either.
function check(records, sentCommands) {
  return checkRecordingRules(records, sentCommands);
}

export { RECORDING_RULES, check, checkRecordingRules };
export { RECORDING_RULES as RULES };
