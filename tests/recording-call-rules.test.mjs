import test from "node:test";
import assert from "node:assert/strict";

import recordingRules, {
  recordingRules as namedRules,
  recordingSettings,
  recordingSettingsFromRecord,
} from "../lib/recording/call-rules.mjs";

const ON = { recordCalls: true, noticeText: "This call may be recorded.", version: 1 };
const OFF = { recordCalls: false, noticeText: "", version: 2 };
const CALL = { id: "call-1", direction: "inbound", state: "queued" };
const LEGS = [
  { id: "leg-caller", work_item_id: "call-1", leg_role: "customer", call_control_id: "cc-caller" },
  { id: "leg-agent", work_item_id: "call-1", leg_role: "agent", call_control_id: "cc-agent" },
];
const AT = 1_700_000_000_000;

function withRec(call, rec) {
  return { ...call, recording: rec };
}

function startOn(call = CALL, legs = LEGS, settings = ON) {
  const first = recordingRules(call, legs, { type: "answer", who: call.direction === "outbound" ? "customer" : "staff", at: AT }, settings);
  assert.equal(first.recording.status, "starting");
  const accepted = recordingRules(
    withRec(call, first.recording),
    legs,
    { type: "command_result", command: "record_start", ok: true, at: AT + 50 },
    settings,
  );
  assert.equal(accepted.recording.status, "on");
  return accepted.recording;
}

test("missing or off settings: no command, no record, no change", () => {
  for (const settings of [undefined, null, {}, OFF]) {
    const out = namedRules(CALL, LEGS, { type: "answer", who: "staff", at: AT }, settings);
    assert.deepEqual(out.changes, {});
    assert.equal(out.recording, null);
    assert.deepEqual(out.commands, []);
    assert.deepEqual(CALL, { id: "call-1", direction: "inbound", state: "queued" });
    const hold = namedRules(CALL, LEGS, { type: "hold", held: true, at: AT }, settings);
    assert.deepEqual(hold.changes, {});
    assert.deepEqual(hold.commands, []);
    const closed = namedRules(CALL, LEGS, { type: "leg_closed", at: AT }, settings);
    assert.deepEqual(closed.changes, {});
    assert.deepEqual(closed.commands, []);
  }
  assert.deepEqual(recordingSettingsFromRecord({}), { recordCalls: false, noticeText: "", version: 0 });
  assert.equal(recordingSettings(ON).recordCalls, true);
});

test("incoming starts once on caller leg when staff answers, not in menu or customer events", () => {
  assert.deepEqual(recordingRules(CALL, LEGS, { type: "answer", who: "customer", at: AT }, ON).commands, []);
  const out = recordingRules(CALL, LEGS, { type: "answer", who: "staff", at: AT }, ON);
  assert.equal(out.recording.status, "starting");
  assert.equal(out.recording.leg, "cc-caller");
  assert.equal(out.recording.started_at, null);
  assert.equal(out.recording.attempts, 0);
  assert.equal(out.recording.wanted, false);
  assert.equal(out.commands.length, 1);
  const command = out.commands[0];
  assert.equal(command.type, "record_start");
  assert.equal(command.leg, "cc-caller");
  assert.equal(command.commandId, "rec-call-1-start");
  assert.equal(command.params.format, "wav");
  assert.equal(command.params.channels, "dual");
  assert.equal(command.params.play_beep, false);
  assert.ok(command.params.client_state);
  // A second answer event never starts a second recording.
  const again = recordingRules(withRec(CALL, out.recording), LEGS, { type: "answer", who: "staff", at: AT + 1 }, ON);
  assert.deepEqual(again.commands, []);
  assert.equal(again.changes.recording.status, "starting");
  // Start accepted turns starting into on with started_at.
  const accepted = recordingRules(withRec(CALL, out.recording), LEGS, { type: "command_result", command: "record_start", ok: true, at: AT + 100 }, ON);
  assert.equal(accepted.recording.status, "on");
  assert.equal(accepted.recording.started_at, new Date(AT + 100).toISOString());
  // A failed start is final and never retried.
  const failed = recordingRules(withRec(CALL, out.recording), LEGS, { type: "command_result", command: "record_start", ok: false, at: AT + 100 }, ON);
  assert.equal(failed.recording.status, "failed");
  assert.deepEqual(failed.commands, []);
  const afterFail = recordingRules(withRec(CALL, failed.recording), LEGS, { type: "answer", who: "staff", at: AT + 200 }, ON);
  assert.deepEqual(afterFail.commands, []);
  assert.equal(afterFail.recording.status, "failed");
});

test("outgoing and callback start when the customer answers, never on staff answer", () => {
  for (const call of [
    { id: "out-1", direction: "outbound", state: "customer_dialing" },
    { id: "cb-1", direction: "outbound", state: "customer_dialing", callback_id: "cb-7" },
  ]) {
    const staff = recordingRules(call, LEGS, { type: "answer", who: "staff", at: AT }, ON);
    assert.deepEqual(staff.commands, []);
    assert.deepEqual(staff.changes, {});
    const out = recordingRules(call, LEGS, { type: "answer", who: "customer", at: AT }, ON);
    assert.equal(out.recording.status, "starting");
    assert.equal(out.commands[0].type, "record_start");
    assert.equal(out.commands[0].leg, "cc-caller");
  }
});

test("hold and staff pause are two reasons; screen status only changes on acceptance", () => {
  const rec = startOn();
  const call = withRec(CALL, rec);
  const hold = recordingRules(call, LEGS, { type: "hold", held: true, at: AT + 100 }, ON);
  assert.equal(hold.recording.status, "on");
  assert.equal(hold.recording.hold_paused, true);
  assert.equal(hold.recording.wanted, true);
  assert.equal(hold.commands.length, 1);
  assert.equal(hold.commands[0].type, "record_pause");
  assert.match(hold.commands[0].commandId, /^rec-call-1-pause-/);
  let cur = withRec(CALL, hold.recording);
  const paused = recordingRules(cur, LEGS, { type: "command_result", command: "record_pause", ok: true, at: AT + 150 }, ON);
  assert.equal(paused.recording.status, "paused");
  cur = withRec(CALL, paused.recording);
  const staffPause = recordingRules(cur, LEGS, { type: "staff_pause", paused: true, at: AT + 200 }, ON);
  assert.equal(staffPause.recording.status, "paused");
  assert.equal(staffPause.recording.staff_paused, true);
  assert.deepEqual(staffPause.commands, []);
  cur = withRec(CALL, staffPause.recording);
  const unhold = recordingRules(cur, LEGS, { type: "unhold", held: false, at: AT + 300 }, ON);
  assert.equal(unhold.recording.hold_paused, false);
  assert.equal(unhold.recording.wanted, true);
  assert.equal(unhold.recording.status, "paused");
  assert.deepEqual(unhold.commands, []);
  cur = withRec(CALL, unhold.recording);
  const unpause = recordingRules(cur, LEGS, { type: "staff_pause", paused: false, at: AT + 400 }, ON);
  assert.equal(unpause.recording.status, "paused");
  assert.equal(unpause.recording.wanted, false);
  assert.equal(unpause.commands.length, 1);
  assert.equal(unpause.commands[0].type, "record_resume");
  const resumed = recordingRules(withRec(CALL, unpause.recording), LEGS, { type: "command_result", command: "record_resume", ok: true, at: AT + 450 }, ON);
  assert.equal(resumed.recording.status, "on");
  assert.equal(resumed.recording.wanted, false);
});

test("pause pressed while starting is saved and applied once the start is accepted", () => {
  const started = recordingRules(CALL, LEGS, { type: "answer", who: "staff", at: AT }, ON);
  const call = withRec(CALL, started.recording);
  const hold = recordingRules(call, LEGS, { type: "hold", held: true, at: AT + 10 }, ON);
  assert.equal(hold.recording.status, "starting");
  assert.equal(hold.recording.hold_paused, true);
  assert.equal(hold.recording.wanted, true);
  assert.deepEqual(hold.commands, []);
  const accepted = recordingRules(withRec(CALL, hold.recording), LEGS, { type: "command_result", command: "record_start", ok: true, at: AT + 40 }, ON);
  assert.equal(accepted.recording.status, "on");
  assert.equal(accepted.recording.wanted, true);
  assert.equal(accepted.commands.length, 1);
  assert.equal(accepted.commands[0].type, "record_pause");
});

test("refused pause retried after 1 s and 3 s with fresh command ids, then stops", () => {
  const rec = startOn();
  const hold = recordingRules(withRec(CALL, rec), LEGS, { type: "hold", held: true, at: AT + 100 }, ON);
  const firstCommandId = hold.commands[0].commandId;
  let cur = withRec(CALL, hold.recording);
  const r1 = recordingRules(cur, LEGS, { type: "command_result", command: "record_pause", ok: false, refused: true, at: AT + 200 }, ON);
  assert.equal(r1.recording.status, "on");
  assert.equal(r1.recording.attempts, 1);
  assert.equal(r1.commands.length, 1);
  assert.equal(r1.commands[0].type, "record_pause");
  assert.equal(r1.commands[0].delayMs, 1000);
  assert.notEqual(r1.commands[0].commandId, firstCommandId);
  assert.equal(r1.retryAt, AT + 1200);
  cur = withRec(CALL, r1.recording);
  const r2 = recordingRules(cur, LEGS, { type: "command_result", command: "record_pause", ok: false, refused: true, at: AT + 1200 }, ON);
  assert.equal(r2.recording.status, "on");
  assert.equal(r2.recording.attempts, 2);
  assert.equal(r2.commands.length, 1);
  assert.equal(r2.commands[0].delayMs, 2000);
  assert.notEqual(r2.commands[0].commandId, r1.commands[0].commandId);
  assert.equal(r2.retryAt, AT + 3200);
  cur = withRec(CALL, r2.recording);
  const r3 = recordingRules(cur, LEGS, { type: "command_result", command: "record_pause", ok: false, refused: true, at: AT + 3200 }, ON);
  assert.equal(r3.recording.status, "on");
  assert.equal(r3.recording.attempts, 2);
  assert.deepEqual(r3.commands, []);
});

test("refused pause is not retried if the pause reason went away", () => {
  const rec = startOn();
  const hold = recordingRules(withRec(CALL, rec), LEGS, { type: "hold", held: true, at: AT + 100 }, ON);
  const refused = recordingRules(withRec(CALL, hold.recording), LEGS, { type: "command_result", command: "record_pause", ok: false, refused: true, at: AT + 200 }, ON);
  const unhold = recordingRules(withRec(CALL, refused.recording), LEGS, { type: "unhold", held: false, at: AT + 300 }, ON);
  assert.equal(unhold.recording.wanted, false);
  assert.deepEqual(unhold.commands, []);
});

test("hang-up ends only when caller leg is really closed", () => {
  const rec = startOn();
  const call = withRec(CALL, rec);
  for (const type of ["hangup_requested", "hangup_refused", "hangup_possibly_open", "leg_possibly_open"]) {
    const out = recordingRules(call, LEGS, { type, at: AT + 100 }, ON);
    assert.equal(out.recording.status, "on");
    assert.deepEqual(out.commands, []);
  }
  const open = recordingRules(call, LEGS, { type: "hangup", closed: false, at: AT + 100 }, ON);
  assert.equal(open.recording.status, "on");
  assert.deepEqual(open.commands, []);

  const closed = recordingRules(call, LEGS, { type: "leg_closed", at: AT + 200 }, ON);
  assert.equal(closed.recording.status, "ended");
  // Telnyx ends the recording with the caller leg; the confirmed closed leg
  // does not send a record_stop command.
  assert.deepEqual(closed.commands, []);
});

test("hang-up while starting ends the recording when the caller leg closes", () => {
  const started = recordingRules(CALL, LEGS, { type: "answer", who: "staff", at: AT }, ON);
  const closed = recordingRules(withRec(CALL, started.recording), LEGS, { type: "leg_closed", at: AT + 10 }, ON);
  assert.equal(closed.recording.status, "ended");
  assert.deepEqual(closed.commands, []);
  const accepted = recordingRules(withRec(CALL, closed.recording), LEGS, { type: "command_result", command: "record_start", ok: true, at: AT + 20 }, ON);
  assert.equal(accepted.recording.status, "ended");
  assert.deepEqual(accepted.commands, []);
});

test("transfer promises: colleague continues, private talk pauses, bring-in continues, outside stops on last staff", () => {
  const rec = startOn();
  const call = withRec(CALL, rec);
  const colleague = recordingRules(call, LEGS, { type: "transfer", kind: "colleague", at: AT + 10 }, ON);
  assert.equal(colleague.recording.status, "on");
  assert.deepEqual(colleague.commands, []);
  const bringIn = recordingRules(call, LEGS, { type: "transfer", kind: "bring_in", at: AT + 20 }, ON);
  assert.equal(bringIn.recording.status, "on");
  assert.deepEqual(bringIn.commands, []);
  const priv = recordingRules(call, LEGS, { type: "transfer", kind: "private", at: AT + 30 }, ON);
  assert.equal(priv.recording.status, "on");
  assert.equal(priv.recording.hold_paused, true);
  assert.equal(priv.recording.wanted, true);
  assert.equal(priv.commands[0].type, "record_pause");
  const notLast = recordingRules(call, LEGS, { type: "transfer", kind: "outside", lastStaff: false, at: AT + 40 }, ON);
  assert.equal(notLast.recording.status, "on");
  assert.deepEqual(notLast.commands, []);
  const outside = recordingRules(call, LEGS, { type: "transfer", kind: "outside", lastStaff: true, at: AT + 50 }, ON);
  assert.equal(outside.recording.status, "stopping");
  assert.equal(outside.commands[0].type, "record_stop");
});

test("staff removal and return to line pause while waiting and resume with next person", () => {
  const rec = startOn();
  const call = withRec(CALL, rec);
  const removed = recordingRules(call, LEGS, { type: "staff_removed", at: AT + 10 }, ON);
  assert.equal(removed.recording.hold_paused, true);
  assert.equal(removed.recording.status, "on");
  assert.equal(removed.commands[0].type, "record_pause");
  const paused = recordingRules(withRec(CALL, removed.recording), LEGS, { type: "command_result", command: "record_pause", ok: true, at: AT + 20 }, ON);
  const next = recordingRules(withRec(CALL, paused.recording), LEGS, { type: "next_person_answered", at: AT + 30 }, ON);
  assert.equal(next.recording.hold_paused, false);
  assert.equal(next.recording.status, "paused");
  assert.equal(next.commands[0].type, "record_resume");
  const resumed = recordingRules(withRec(CALL, next.recording), LEGS, { type: "command_result", command: "record_resume", ok: true, at: AT + 40 }, ON);
  assert.equal(resumed.recording.status, "on");
});

test("switching recording off stops new recordings only", () => {
  const offAnswer = recordingRules(CALL, LEGS, { type: "answer", who: "staff", at: AT }, OFF);
  assert.deepEqual(offAnswer.changes, {});
  assert.deepEqual(offAnswer.commands, []);
  const rec = startOn();
  const call = withRec(CALL, rec);
  const hold = recordingRules(call, LEGS, { type: "hold", held: true, at: AT + 100 }, OFF);
  assert.equal(hold.recording.status, "on");
  assert.equal(hold.recording.hold_paused, true);
  assert.equal(hold.commands[0].type, "record_pause");
  const paused = recordingRules(withRec(CALL, hold.recording), LEGS, { type: "command_result", command: "record_pause", ok: true, at: AT + 150 }, OFF);
  assert.equal(paused.recording.status, "paused");
  const closed = recordingRules(withRec(CALL, paused.recording), LEGS, { type: "leg_closed", at: AT + 200 }, OFF);
  assert.equal(closed.recording.status, "ended");
  assert.deepEqual(closed.commands, []);
});

test("paused recording ends when the caller leg closes", () => {
  const rec = startOn();
  const hold = recordingRules(withRec(CALL, rec), LEGS, { type: "hold", held: true, at: AT + 10 }, ON);
  const paused = recordingRules(withRec(CALL, hold.recording), LEGS, { type: "command_result", command: "record_pause", ok: true, at: AT + 20 }, ON);
  const closed = recordingRules(withRec(CALL, paused.recording), LEGS, { type: "leg_closed", at: AT + 30 }, ON);
  assert.equal(closed.recording.status, "ended");
  assert.deepEqual(closed.commands, []);
});

test("switching recording on after an off answer never records that call mid-way", () => {
  const offAnswer = recordingRules(CALL, LEGS, { type: "answer", who: "staff", at: AT }, OFF);
  assert.deepEqual(offAnswer.changes, {});
  assert.deepEqual(offAnswer.commands, []);
  const call = { ...CALL };
  const hold = recordingRules(call, LEGS, { type: "hold", held: true, at: AT + 10 }, ON);
  assert.deepEqual(hold.changes, {});
  assert.deepEqual(hold.commands, []);
  const closed = recordingRules(call, LEGS, { type: "leg_closed", at: AT + 20 }, ON);
  assert.deepEqual(closed.changes, {});
  assert.deepEqual(closed.commands, []);
});

test("newest pause wish during starting wins and pause/resume commands stay distinct", () => {
  const started = recordingRules(CALL, LEGS, { type: "answer", who: "staff", at: AT }, ON);
  const call = withRec(CALL, started.recording);
  const hold = recordingRules(call, LEGS, { type: "hold", held: true, at: AT + 10 }, ON);
  assert.equal(hold.recording.wanted, true);
  assert.deepEqual(hold.commands, []);
  const unhold = recordingRules(withRec(CALL, hold.recording), LEGS, { type: "unhold", held: false, at: AT + 20 }, ON);
  assert.equal(unhold.recording.wanted, false);
  const accepted = recordingRules(withRec(CALL, unhold.recording), LEGS, { type: "command_result", command: "record_start", ok: true, at: AT + 30 }, ON);
  assert.equal(accepted.recording.status, "on");
  assert.equal(accepted.recording.wanted, false);
  assert.deepEqual(accepted.commands, []);

  const paused = recordingRules(withRec(CALL, accepted.recording), LEGS, { type: "staff_pause", paused: true, at: AT + 40 }, ON);
  assert.equal(paused.commands[0].type, "record_pause");
  const pauseId = paused.commands[0].commandId;
  // A Resume wish arrives while the Pause is in flight; accepted Pause then asks for Resume.
  const unwish = recordingRules(withRec(CALL, paused.recording), LEGS, { type: "staff_pause", paused: false, at: AT + 50 }, ON);
  assert.deepEqual(unwish.commands, []);
  const pauseAccepted = recordingRules(withRec(CALL, unwish.recording), LEGS, { type: "command_result", command: "record_pause", ok: true, at: AT + 60 }, ON);
  assert.equal(pauseAccepted.recording.status, "paused");
  assert.equal(pauseAccepted.recording.wanted, false);
  assert.equal(pauseAccepted.commands[0].type, "record_resume");
  const resumeId = pauseAccepted.commands[0].commandId;
  const resumed = recordingRules(withRec(CALL, pauseAccepted.recording), LEGS, { type: "command_result", command: "record_resume", ok: true, at: AT + 70 }, ON);
  assert.equal(resumed.recording.status, "on");
  const closed = recordingRules(withRec(CALL, resumed.recording), LEGS, { type: "leg_closed", at: AT + 80 }, ON);
  assert.equal(closed.recording.status, "ended");
  assert.deepEqual(closed.commands, []);
  assert.notEqual(pauseId, resumeId);
});

test("refused stop after an outside handover is retried after 1 s and 3 s", () => {
  const rec = startOn();
  const call = withRec(CALL, rec);
  const outside = recordingRules(call, LEGS, { type: "transfer", kind: "outside", lastStaff: true, at: AT + 50 }, ON);
  assert.equal(outside.recording.status, "stopping");
  const firstId = outside.commands[0].commandId;
  let cur = withRec(CALL, outside.recording);
  const r1 = recordingRules(cur, LEGS, { type: "command_result", command: "record_stop", ok: false, refused: true, at: AT + 100 }, ON);
  assert.equal(r1.commands.length, 1);
  assert.equal(r1.commands[0].type, "record_stop");
  assert.equal(r1.commands[0].delayMs, 1000);
  assert.notEqual(r1.commands[0].commandId, firstId);
  assert.equal(r1.retryAt, AT + 1100);
  cur = withRec(CALL, r1.recording);
  const r2 = recordingRules(cur, LEGS, { type: "command_result", command: "record_stop", ok: false, refused: true, at: AT + 1100 }, ON);
  assert.equal(r2.commands.length, 1);
  assert.equal(r2.commands[0].delayMs, 2000);
  assert.notEqual(r2.commands[0].commandId, r1.commands[0].commandId);
  assert.equal(r2.retryAt, AT + 3100);
  cur = withRec(CALL, r2.recording);
  const r3 = recordingRules(cur, LEGS, { type: "command_result", command: "record_stop", ok: false, refused: true, at: AT + 3100 }, ON);
  assert.deepEqual(r3.commands, []);
  assert.equal(new Set([firstId, r1.commands[0].commandId, r2.commands[0].commandId]).size, 3);
});
