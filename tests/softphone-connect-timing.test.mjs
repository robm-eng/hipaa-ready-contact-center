import test from "node:test";
import assert from "node:assert/strict";
import { noteSoftphoneTiming, resetSoftphoneTimingsForTests } from "../lib/center/softphone-timing.mjs";
import { openWorld } from "./helpers/full-world.mjs";
import { redactText } from "../lib/redact.mjs";

test("softphone_connect_timing uses ring-time base, first value wins, logs once with all three stages", () => {
  resetSoftphoneTimingsForTests();
  const logged = [];
  const log = (msg, fields) => logged.push({ msg, fields });
  const call = {
    stream_attempt_started_at: "2026-01-01T00:00:00.000Z",
    stream_stop_skipped: true,
  };
  const base = Date.parse(call.stream_attempt_started_at);
  noteSoftphoneTiming("call-1", "controlMs", call, { now: base + 25, log });
  noteSoftphoneTiming("call-1", "controlMs", call, { now: base + 99, log });
  noteSoftphoneTiming("call-1", "streamMs", call, { now: base + 40, log });
  assert.equal(logged.length, 0, "not logged until all three stages are known");
  noteSoftphoneTiming("call-1", "telnyxMs", call, { now: base + 70, log });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].msg, "softphone_connect_timing");
  assert.deepEqual(logged[0].fields, {
    sessionId: "call-1",
    controlMs: 25,
    streamMs: 40,
    telnyxMs: 70,
    stopSkipped: true,
  });
  noteSoftphoneTiming("call-1", "streamMs", call, { now: base + 500, log });
  assert.equal(logged.length, 1, "already logged and removed");

  // Without a stream attempt time the base is the first stage's now.
  noteSoftphoneTiming("call-2", "telnyxMs", null, { now: 1000, log });
  noteSoftphoneTiming("call-2", "controlMs", null, { now: 1010, log });
  noteSoftphoneTiming("call-2", "streamMs", null, { now: 1020, log });
  assert.equal(logged.length, 2);
  assert.equal(logged[1].fields.telnyxMs, 0);
  assert.equal(logged[1].fields.controlMs, 10);
  assert.equal(logged[1].fields.streamMs, 20);
  assert.equal(logged[1].fields.stopSkipped, false);
  resetSoftphoneTimingsForTests();
});

test("real incoming call through Center logs softphone_connect_timing with numbers only", async () => {
  resetSoftphoneTimingsForTests();
  const originalLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.map(String).join(" "));
  const world = await openWorld();
  try {
    await world.connect("agt_maya", { join: false });
    const callId = await world.callIn();
    await world.join("agt_maya");
    await world.pump();
    const answered = await world.route("agt_maya", "POST", "/api/calls", {
      action: "answer",
      callId,
    });
    assert.equal(answered.status, 200, await answered.clone().text());
    await world.pump();
    // Let the relay room report telnyx_connected and the stream start settle.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await world.pump();
    const line = logs.find((entry) => {
      if (!entry.includes('"msg":"softphone_connect_timing"')) return false;
      try {
        return JSON.parse(entry).sessionId === redactText(callId);
      } catch {
        return false;
      }
    });
    assert.ok(line, "softphone_connect_timing line was logged");
    const timing = JSON.parse(line);
    for (const key of ["controlMs", "streamMs", "telnyxMs"]) {
      assert.equal(typeof timing[key], "number", `${key} is a number`);
      assert.ok(timing[key] >= 0);
    }
    assert.equal(typeof timing.stopSkipped, "boolean");
    assert.equal(timing.sessionId, redactText(callId));
    assert.equal(timing.msg, "softphone_connect_timing");
    const raw = JSON.stringify(timing);
    assert.equal(/\+\d{8,}/.test(raw), false, "no phone numbers in the timing line");
  } finally {
    console.log = originalLog;
    await world.close();
  }
});
