import test from "node:test";
import assert from "node:assert/strict";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";

const NOW = 1_700_000_000_000;
const RELEASE = { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" };
const DEMO_RECORDS = {
  settings: { mode: "demo", softphone: false, autoRing: false },
};

async function signInAdmin(world) {
  const first = await world.centerActor.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    staff_id: "agt_maya",
    password_hash: "hash-not-a-password",
    password_salt: "salt-test",
  });
  assert.equal(first.result.ok, true, JSON.stringify(first.result));
  assert.equal(first.result.person.role, "admin");
  const sessionId = first.result.session_id;
  assert.ok(sessionId);
  const signed = await world.centerActor.submit({
    type: "access.signIn",
    username: "avery.admin",
    ip: "203.0.113.5",
    verified: true,
    version: 1,
  });
  assert.equal(signed.result.ok, true, JSON.stringify(signed.result));
  assert.ok(signed.result.session_id);
  return { sessionId: signed.result.session_id, first };
}

function snapshotCenter(world) {
  const records = {};
  for (const [key, value] of world.centerCtx.storage.data) {
    if (!key.startsWith("r:")) continue;
    records[key.slice(2)] = JSON.parse(String(value));
  }
  const version = Number(world.centerCtx.storage.data.get("__center_version") ?? 1);
  return { records, version };
}

test("queue harness flow: first admin and sign-in through queued actors", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    centerRecords: seedCallRecords(DEMO_RECORDS),
  });
  t.after(() => world.close());

  const { sessionId, first } = await signInAdmin(world);
  assert.equal(first.result.next, "workspace");
  assert.equal(first.result.person.staff_id, "agt_maya");
  const people = Object.keys(world.centerActor.core.read()).filter((key) =>
    key.startsWith("person:"),
  );
  assert.deepEqual(people, ["person:person_avery.admin"]);

  // A failed sign-in and a good one queue behind each other and audit both.
  const wrong = await world.centerActor.submit({
    type: "access.signIn",
    username: "avery.admin",
    ip: "203.0.113.5",
    verified: false,
  });
  assert.equal(wrong.result.ok, false);
  assert.equal(wrong.result.error, "invalid_credentials");
  const good = await world.centerActor.submit({
    type: "access.signIn",
    username: "avery.admin",
    ip: "203.0.113.5",
    verified: true,
    version: 1,
  });
  assert.equal(good.result.ok, true);
  assert.notEqual(good.result.session_id, sessionId);

  await world.platform.runFor(2_000);
  assert.equal(world.deadlock, null, world.deadlock ? String(world.deadlock.message) : "");
  assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
});

test("queue harness flow: Answer then hangup through queued actors", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    centerRecords: seedCallRecords(DEMO_RECORDS),
  });
  t.after(() => world.close());

  const { sessionId } = await signInAdmin(world);
  const queued = await world.centerActor.submit({
    type: "call.enqueueInbound",
    session_id: sessionId,
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = queued.result?.call?.id;
  assert.ok(callId, JSON.stringify(queued.result));

  const answered = await world.centerActor.submit({
    type: "call.answerQueued",
    session_id: sessionId,
    agentId: "agt_maya",
    callId,
  });
  assert.equal(answered.result.call.state, "agent_ringing");
  assert.equal(answered.result.call.agent_id, "agt_maya");

  const ended = await world.centerActor.submit({
    type: "call.hangupReceived",
    internal: true,
    callControlId: "cc-harness-answer",
    hangupCause: "normal_clearing",
    clientState: { role: "customer", sessionId: callId },
  });
  assert.equal(ended.result.ok, true, JSON.stringify(ended.result));
  const records = world.centerActor.core.read();
  assert.equal(records[`call:${callId}`], undefined, "active call moved to history");
  assert.equal(records[`history:${callId}`]?.call?.state, "ended");

  await world.platform.runFor(2_000);
  assert.equal(world.deadlock, null, world.deadlock ? String(world.deadlock.message) : "");
  assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
});

test("queue harness flow: restart in the middle of an answered call finishes cleanly", async (t) => {
  const first = await createRealActors({
    start: NOW,
    switches: RELEASE,
    centerRecords: seedCallRecords(DEMO_RECORDS),
  });
  let callId;
  let snapshot;
  try {
    const { sessionId } = await signInAdmin(first);
    const queued = await first.centerActor.submit({
      type: "call.enqueueInbound",
      session_id: sessionId,
      input: {
        caller_number: "+12125550100",
        destination_number: "+12028675300",
        queue_id: "q_intake",
      },
    });
    callId = queued.result.call.id;
    const answered = await first.centerActor.submit({
      type: "call.answerQueued",
      session_id: sessionId,
      agentId: "agt_maya",
      callId,
    });
    assert.equal(answered.result.call.state, "agent_ringing");
    snapshot = snapshotCenter(first);
  } finally {
    await first.close();
  }

  const restarted = await createRealActors({
    start: NOW + 500,
    switches: RELEASE,
    centerRecords: snapshot.records,
    centerVersion: snapshot.version,
  });
  t.after(() => restarted.close());

  const restored = restarted.centerActor.core.read()[`call:${callId}`];
  assert.equal(restored?.state, "agent_ringing", "answered call survives the restart");
  assert.equal(restored?.agent_id, "agt_maya");

  const ended = await restarted.centerActor.submit({
    type: "call.hangupReceived",
    internal: true,
    callControlId: "cc-harness-restart",
    hangupCause: "normal_clearing",
    clientState: { role: "customer", sessionId: callId },
  });
  assert.equal(ended.result.ok, true, JSON.stringify(ended.result));
  const records = restarted.centerActor.core.read();
  assert.equal(records[`history:${callId}`]?.call?.state, "ended");
  assert.equal(records["agent:agt_maya"].status, "Available");

  await restarted.platform.runFor(3_000);
  assert.equal(
    restarted.deadlock,
    null,
    restarted.deadlock ? String(restarted.deadlock.message) : "",
  );
  assert.equal(restarted.platform.alarmErrors.length, 0, "no alarm errors");
});
