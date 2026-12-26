// The two recording storm rules: never recorded while held or paused for
// longer than the retries take, and nothing recorded when the setting is off.
import test from "node:test";
import assert from "node:assert/strict";
import {
  RULES,
  RECORDING_RULES,
  check,
  checkRecordingRules,
} from "./storm-recording.mjs";

function recordsWith({ settings, calls = [], commands = [] }) {
  const records = {};
  if (settings !== undefined) records["recording:settings"] = settings;
  for (const call of calls) records[`call:${call.id}`] = call;
  commands.forEach((row, index) => {
    records[`cmd:${index + 1}`] = row;
  });
  return records;
}

function callWith(recording, extra = {}) {
  return {
    id: "call_1",
    state: "bridged",
    recording: {
      status: "on",
      staff_paused: false,
      hold_paused: false,
      wanted: false,
      attempts: 0,
      started_at: "2026-12-25T00:00:00.000Z",
      leg: "cc-caller",
      ...recording,
    },
    ...extra,
  };
}

function pendingPause(extra = {}) {
  return {
    kind: "command",
    callId: "call_1",
    command: "record_pause",
    params: { type: "record_pause", sessionId: "call_1", callId: "call_1" },
    phase: "due",
    createdAt: 1000,
    nextAttemptAt: null,
    ...extra,
  };
}

test("storm recording rules have the storm rules shape JOIN can hook in", () => {
  assert.equal(RULES, RECORDING_RULES);
  assert.equal(RECORDING_RULES.length, 2);
  for (const entry of RECORDING_RULES) {
    assert.equal(typeof entry[0], "string");
    assert.equal(typeof entry[1], "function");
  }
  assert.deepEqual(checkRecordingRules({}, []), []);
  assert.equal(typeof check, "function");
});

test("rule 1: an accepted recording while hold or staff pause wants it paused needs a pending pause retry", () => {
  const settings = { recordCalls: true, noticeText: "", version: 1 };
  const held = callWith({ hold_paused: true, wanted: true }, { state: "held" });
  assert.equal(
    checkRecordingRules(recordsWith({ settings, calls: [held] }), []).length,
    1,
  );
  assert.match(
    checkRecordingRules(recordsWith({ settings, calls: [held] }), [])[0],
    /no pause request or retry is waiting/,
  );

  // A pause command or retry waiting inside the retry delays is allowed.
  assert.deepEqual(
    checkRecordingRules(
      recordsWith({ settings, calls: [held], commands: [pendingPause()] }),
      [],
    ),
    [],
  );
  assert.deepEqual(
    checkRecordingRules(
      recordsWith({
        settings,
        calls: [held],
        commands: [pendingPause({ createdAt: 2000, nextAttemptAt: 3000 })],
      }),
      [],
    ),
    [],
  );

  // A retry waiting longer than the retries take is a violation.
  const slow = checkRecordingRules(
    recordsWith({
      settings,
      calls: [held],
      commands: [pendingPause({ createdAt: 2000, nextAttemptAt: 62000 })],
    }),
    [],
  );
  assert.equal(slow.length, 1);
  assert.match(slow[0], /longer than the retries take/);

  // Both retries refused (attempts 2): Telnyx keeps saying on, allowed.
  assert.deepEqual(
    checkRecordingRules(
      recordsWith({
        settings,
        calls: [callWith({ hold_paused: true, wanted: true, attempts: 2 }, { state: "held" })],
      }),
      [],
    ),
    [],
  );

  // A staff pause is the same second reason; paused status itself is fine.
  const staffPaused = callWith({ staff_paused: true, wanted: true });
  assert.equal(
    checkRecordingRules(recordsWith({ settings, calls: [staffPaused] }), []).length,
    1,
  );
  assert.deepEqual(
    checkRecordingRules(
      recordsWith({
        settings,
        calls: [callWith({ status: "paused", hold_paused: true, wanted: true }, { state: "held" })],
      }),
      [],
    ),
    [],
  );
  // A recording on while not held or paused is fine.
  assert.deepEqual(
    checkRecordingRules(recordsWith({ settings, calls: [callWith({})] }), []),
    [],
  );
});

test("rule 2: nothing is recorded or asked to record when the setting is off", () => {
  const off = { recordCalls: false, noticeText: "", version: 1 };
  const recording = callWith({ status: "starting", started_at: null });
  const violations = checkRecordingRules(
    recordsWith({ settings: off, calls: [recording] }),
    [],
  );
  assert.equal(violations.length, 1);
  assert.match(violations[0], /setting is off/);

  const startSent = [
    {
      kind: "telnyx",
      at: 1000,
      method: "POST",
      action: "record_start",
      callControlId: "cc-caller",
      commandId: "rec-call_1-start",
      status: 200,
    },
  ];
  const sentViolations = checkRecordingRules(recordsWith({ settings: off }), startSent);
  assert.equal(sentViolations.length, 1);
  assert.match(sentViolations[0], /record_start sent .* setting is off/);
  // Missing settings record means off too.
  assert.equal(checkRecordingRules({}, startSent).length, 1);

  // Recording on: the same records pass.
  assert.deepEqual(
    checkRecordingRules(
      recordsWith({
        settings: { recordCalls: true, noticeText: "", version: 1 },
        calls: [callWith({ status: "starting", started_at: null })],
      }),
      startSent,
    ),
    [],
  );

  // Switched off after being on (version >= 2): an existing recording that
  // already sent its start may continue, but a new recording is not allowed.
  const switchedOff = { recordCalls: false, noticeText: "", version: 3 };
  assert.deepEqual(
    checkRecordingRules(
      recordsWith({ settings: switchedOff, calls: [callWith({})] }),
      startSent,
    ),
    [],
  );
  const newCall = callWith({ leg: "cc-caller-2" }, { id: "call_2" });
  const newViolations = checkRecordingRules(
    recordsWith({ settings: switchedOff, calls: [newCall] }),
    startSent,
  );
  assert.equal(newViolations.length, 1);
  assert.match(newViolations[0], /started recording \(on\) after recording was switched off/);
});
