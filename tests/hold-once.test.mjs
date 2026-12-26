import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { RelayCore } = await import("../relay/src/core.mjs");
const { staffRoomId } = await import("../lib/softphone.mjs");
const { personFixture } = await import("./helpers/person.mjs");

const SECRET = "hold-once-center-secret";

async function centerWithCall(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-hold-once-"));
  const savedRelay = process.env.CENTER_RELAY_URL;
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  let local;
  try {
    local = await listenLocalCenter({
      file: options.file ?? path.join(dir, "center.json"),
      secret: SECRET,
      ...options,
    });
  } finally {
    if (savedRelay === undefined) delete process.env.CENTER_RELAY_URL;
    else process.env.CENTER_RELAY_URL = savedRelay;
  }
  if (!options.deferCleanup) {
    t.after(async () => {
      await local.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    });
  }
  const signIn = personFixture({ username: "hold.admin", role: "admin", staffId: "agt_maya" });
  const records = {
    ...seedCallRecords({ settings: { autoRing: true, softphone: true, mode: "demo" } }),
    ...signIn.records,
  };
  await local.core.submit({ type: "app.bootstrap", internal: true, records });
  await local.core.submit({
    type: "call.setBrowserPresence",
    internal: true,
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: Date.now(),
  });
  await local.core.submit({
    type: "call.enqueueInbound",
    ...signIn.fields,
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  let stored = (await local.core.changes(0)).records;
  const callId = Object.keys(stored)
    .filter((key) => key.startsWith("call:"))
    .map((key) => key.slice(5))[0];
  await local.core.submit({ type: "call.answerQueued", agentId: "agt_maya", callId, ...signIn.fields });
  await local.core.submit({ type: "call.onStreamStarted", internal: true, callId });
  stored = (await local.core.changes(0)).records;
  assert.equal(stored[`call:${callId}`].state, "bridged");
  return { local, callId, dir, signIn };
}

function press(local, callId, type, signIn) {
  return local.core.press({
    sessionId: signIn.sessionId,
    event: { type, callId },
    sync: { since: 0, epoch: null },
  });
}

function relayRows(records, callId) {
  return Object.values(records)
    .filter((row) => row?.kind === "relay_control" && row.callId === callId && row.control)
    .sort((a, b) => Number(a.v) - Number(b.v));
}

test("hold-once: a Hold that fails for good restores bridged, notes the staff, and sends the changed notice", async (t) => {
  const notices = [];
  let failHold = true;
  const { local, callId, signIn } = await centerWithCall(t, {
    rooms: {
      idFromName(room) {
        return {
          applyControl(body) {
            return { status: 200, body: { ok: true, v: body?.v ?? null } };
          },
          notifyChanged() {
            notices.push(room);
            return { ok: true };
          },
        };
      },
    },
    execute: async (row) => {
      if (failHold && row.kind === "relay_control" && row.control === "hold") {
        throw Object.assign(new Error("room refused"), {
          status: 400,
          code: "RELAY_CONTROL_FAILED",
          terminal: true,
        });
      }
      return { relay: true, version: row.v };
    },
  });

  const hold = await press(local, callId, "call.hold", signIn);
  assert.equal(hold.ok, true, JSON.stringify(hold));
  let records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held", "page sees On hold from the one save");
  assert.equal(records[`call:${callId}`].control_state.hold, "confirmed");
  assert.equal(records["agent:agt_maya"].softphone_notice ?? null, null);
  const holdVersion = records[`call:${callId}`].relay_version;
  notices.length = 0;

  await local.senderOnce(Date.now());
  records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "bridged", "failed Hold puts the call back");
  assert.equal(records[`call:${callId}`].held, false);
  assert.equal(records[`call:${callId}`].hold_pending, null);
  assert.equal(records[`call:${callId}`].control_state.hold, "failed");
  assert.equal(
    records["agent:agt_maya"].softphone_notice?.message,
    "The caller could not be put on hold. Try again.",
  );
  assert.ok(
    notices.includes(staffRoomId("agt_maya")),
    "the changed notice goes to the staff socket at once",
  );
  assert.equal(records[`call:${callId}`].relay_version, holdVersion);

  // A later successful Hold clears the failure note.
  failHold = false;
  const retry = await press(local, callId, "call.hold", signIn);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  await local.senderOnce(Date.now());
  records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held");
  assert.equal(records["agent:agt_maya"].softphone_notice ?? null, null);
});

test("hold-once: a Resume that fails for good keeps the call held and notes the staff", async (t) => {
  const notices = [];
  let failControl = null;
  const { local, callId, signIn } = await centerWithCall(t, {
    rooms: {
      idFromName(room) {
        return {
          applyControl(body) {
            return { status: 200, body: { ok: true, v: body?.v ?? null } };
          },
          notifyChanged() {
            notices.push(room);
            return { ok: true };
          },
        };
      },
    },
    execute: async (row) => {
      if (row.kind === "relay_control" && row.control && row.control === failControl) {
        throw Object.assign(new Error("room refused"), {
          status: 400,
          code: "RELAY_CONTROL_FAILED",
          terminal: true,
        });
      }
      return { relay: true, version: row.v };
    },
  });

  await press(local, callId, "call.hold", signIn);
  await local.senderOnce(Date.now());
  let records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held");
  notices.length = 0;

  failControl = "unhold";
  const unhold = await press(local, callId, "call.unhold", signIn);
  assert.equal(unhold.ok, true, JSON.stringify(unhold));
  records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "bridged", "one save says bridged");
  await local.senderOnce(Date.now());
  records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held", "failed Resume puts it back on hold");
  assert.equal(records[`call:${callId}`].held, true);
  assert.equal(records[`call:${callId}`].control_state.hold, "failed");
  assert.equal(
    records["agent:agt_maya"].softphone_notice?.message,
    "The caller is still on hold. Try again.",
  );
  assert.ok(notices.includes(staffRoomId("agt_maya")));
});

test("hold-once: Hold, Resume, Hold within 300 ms ends held; wrong-order rows and a stale Resume failure cannot win", async (t) => {
  const executed = [];
  const { local, callId, signIn } = await centerWithCall(t, {
    execute: async (row) => {
      executed.push(row);
      if (row.kind === "relay_control" && row.control === "unhold") {
        throw Object.assign(new Error("room refused"), {
          status: 400,
          code: "RELAY_CONTROL_FAILED",
          terminal: true,
        });
      }
      return { relay: true, version: row.v };
    },
  });

  const rows = [];
  const startedAt = performance.now();
  for (const type of ["call.hold", "call.unhold", "call.hold"]) {
    const out = await press(local, callId, type, signIn);
    assert.equal(out.ok, true, JSON.stringify(out));
    const now = (await local.core.changes(0)).records;
    rows.push(relayRows(now, callId).find((row) => row.phase === "due"));
  }
  assert.ok(performance.now() - startedAt < 300, "three presses inside 300 ms");
  let records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held");
  assert.equal(records[`call:${callId}`].held, true);
  assert.deepEqual(rows.map((row) => row.control), ["hold", "unhold", "hold"]);
  assert.ok(rows[0].v < rows[1].v && rows[1].v < rows[2].v, "versions rise in press order");

  // Real relay version guard: bodies arrive in the wrong order; newest wins.
  const relay = new RelayCore({ log: () => {} });
  const room = relay.getRoom("room-1");
  room.knownStaff.add("agt_maya");
  const out1 = relay.applyControl("room-1", rows[2].body);
  assert.equal(out1.status, 200);
  relay.applyControl("room-1", rows[0].body);
  relay.applyControl("room-1", rows[1].body);
  assert.equal(room.v, rows[2].v);
  assert.equal(room.hold, true, "late Hold or Resume rows do not win over newer Hold");
  assert.deepEqual([...room.talk], []);
  const room2 = relay.getRoom("room-2");
  room2.knownStaff.add("agt_maya");
  relay.applyControl("room-2", rows[1].body);
  relay.applyControl("room-2", rows[0].body);
  assert.equal(room2.hold, false, "late Hold row never wins over newer Resume");
  assert.deepEqual([...room2.talk], ["agt_maya"]);

  // Only the newest body stays pending; the sender brings it once.
  await local.senderOnce(Date.now());
  records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held", "rapid presses end held");
  assert.equal(records[`call:${callId}`].held, true);
  assert.equal(
    executed.filter((row) => row.kind === "relay_control" && row.control).length,
    1,
    "sender brought the newest saved row",
  );
  // A stale failure for the older Resume version cannot restore hold state.
  await local.core.submit({
    type: "call.confirmControl",
    internal: true,
    callId,
    control: "unhold",
    ok: false,
    v: rows[1].v,
  });
  records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held", "stale Resume failure ignored");
  assert.equal(records[`call:${callId}`].held, true);
  assert.equal(records["agent:agt_maya"].softphone_notice ?? null, null);
});

test("hold-once: caller hangs up between press and row; the late row never brings the call back", async (t) => {
  const executed = [];
  const { local, callId, signIn } = await centerWithCall(t, {
    execute: async (row) => {
      executed.push(row);
      if (row.kind === "relay_control" && row.control === "hold") {
        throw Object.assign(new Error("room refused"), {
          status: 400,
          code: "RELAY_CONTROL_FAILED",
          terminal: true,
        });
      }
      return { relay: true, version: row.v };
    },
  });

  await press(local, callId, "call.hold", signIn);
  await local.core.submit({
    type: "call.hangupReceived",
    internal: true,
    callControlId: "caller-cc",
    hangupCause: "normal_clearing",
    clientState: { role: "customer", sessionId: callId },
  });
  let records = (await local.core.changes(0)).records;
  const ended = records[`call:${callId}`] ?? records[`history:${callId}`]?.call ?? null;
  assert.ok(ended, "call still recorded");
  assert.equal(ended.state, "ended", "caller hang-up ends the call after the press");
  await local.senderOnce(Date.now());
  records = (await local.core.changes(0)).records;
  const after = records[`call:${callId}`] ?? records[`history:${callId}`]?.call ?? null;
  assert.equal(after.state, "ended", "late Hold row does not resurrect the call");
  assert.notEqual(after.state, "held");
  assert.notEqual(
    records["agent:agt_maya"]?.softphone_notice?.message,
    "The caller could not be put on hold. Try again.",
  );
});

test("hold-once: a row saved before a restart is brought again by the sender after restart", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-hold-restart-"));
  const file = path.join(dir, "center.json");
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const first = await centerWithCall(t, { file, deferCleanup: true });
  const { callId, signIn } = first;
  const hold = await press(first.local, callId, "call.hold", signIn);
  assert.equal(hold.ok, true, JSON.stringify(hold));
  let records = (await first.local.core.changes(0)).records;
  const saved = relayRows(records, callId)[0];
  assert.ok(saved, "Hold row saved");
  assert.equal(saved.phase, "due", "not sent before restart");
  const savedV = saved.v;
  await first.local.stop();

  const executed = [];
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  const second = await listenLocalCenter({
    file,
    secret: SECRET,
    execute: async (row) => {
      executed.push(row);
      if (row.kind === "relay_control" || row.kind === "relay_warm") {
        return { relay: true, version: row.v };
      }
      return { ok: true };
    },
  });
  t.after(async () => {
    await second.stop().catch(() => {});
  });
  records = (await second.core.changes(0)).records;
  assert.equal(records[`call:${callId}`].state, "held", "restart loads held state");
  await second.senderOnce(Date.now());
  const delivered = executed.find(
    (row) => row.kind === "relay_control" && row.control === "hold" && row.callId === callId,
  );
  assert.ok(delivered, "sender brought the saved row after restart");
  assert.equal(delivered.v, savedV, "same saved body version");
  assert.equal(delivered.body.hold, true);
  records = (await second.core.changes(0)).records;
  assert.equal(records[`cmd:${saved.id}`].phase, "sent", "row marked done");
  assert.equal(records[`call:${callId}`].state, "held");
  assert.equal(records[`call:${callId}`].hold_pending, null);
});
