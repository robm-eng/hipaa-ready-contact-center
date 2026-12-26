import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { guardedPlans, peoplePlans } from "../lib/center/people.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const MAYA = "agt_maya";

function commandRows(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("cmd:"))
    .map((key) => records[key])
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

async function setup(extraRecords = {}) {
  const records = {
    ...seedCallRecords({ settings: { autoRing: false, softphone: true, mode: "demo" } }),
    "agent:agt_maya": {
      id: MAYA,
      display_name: "Maya Chen",
      role: "agent",
      skills: [{ skill: "intake", proficiency: 5 }],
      status: "Busy",
      signed_in: true,
    },
    "presence:agt_maya": {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: NOW,
      updated_at: iso(NOW),
    },
    ...extraRecords,
  };
  const store = new MemoryStore({ records });
  const center = await openCenter({
    store,
    plans: guardedPlans({ ...peoplePlans(), ...callPlans() }),
    clock: () => NOW,
  });
  const first = await center.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    password_hash: "ha",
    password_salt: "sa",
  });
  assert.equal(first.result.ok, true);
  const adminSession = Object.keys(center.read())
    .find((key) => key.startsWith("session:"))
    .slice("session:".length);
  const added = await center.submit({
    type: "access.addPerson",
    session_id: adminSession,
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: MAYA,
    password_hash: "h",
    password_salt: "s",
  });
  assert.equal(added.result.ok, true);
  const mayaId = added.result.people.find((person) => person.username === "maya.chen").id;
  return { center, store, adminSession, mayaId };
}

function bridgedCall(extra = {}) {
  return {
    id: "call_1",
    direction: "inbound",
    state: "bridged",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 5,
    agent_id: MAYA,
    offered_agent_id: MAYA,
    connected_at: iso(NOW - 10000),
    waiting_since: iso(NOW - 30000),
    queue_entered_at: iso(NOW - 30000),
    created_at: iso(NOW - 30000),
    updated_at: iso(NOW - 10000),
    callback_id: null,
    staff_audio: "browser",
    relay_version: 3,
    parts: [
      {
        id: "part_call_1_1",
        seq: 1,
        agent_id: MAYA,
        name: MAYA,
        role: "owner",
        started_at: iso(NOW - 9000),
        ended_at: null,
        end_reason: null,
        preset: null,
        outcome: null,
        recorded_at: null,
        became_owner_at: iso(NOW - 9000),
      },
    ],
    transfer: null,
    joining: null,
    disposition: null,
    supervision: [],
    gate_staff: [],
    typed_mode: "entry",
    typed_digits: "5",
    typed_tries: 1,
    typed_deadline: iso(NOW + 30000),
    typed_closing: true,
    say_active: true,
    close_after_clips: true,
    last_offer_clip_at: iso(NOW - 10000),
    last_clip_at: iso(NOW - 10000),
    ...extra,
  };
}

function legs() {
  return {
    "leg:leg_customer": {
      id: "leg_customer",
      work_item_id: "call_1",
      leg_role: "customer",
      endpoint_type: "phone",
      endpoint_value: "+14155550181",
      call_control_id: "cc_customer_1",
      state: "answered",
    },
    "leg:leg_agent": {
      id: "leg_agent",
      work_item_id: "call_1",
      leg_role: "agent",
      endpoint_type: "browser",
      endpoint_value: null,
      call_control_id: "cc_agent_1",
      state: "answered",
    },
  };
}

test("removal returns the caller through the lines requeue path and clears stale typed/say/close flags", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": bridgedCall(),
    ...legs(),
  });
  const removed = await center.submit({
    type: "access.removePerson",
    session_id: adminSession,
    person_id: mayaId,
  });
  assert.equal(removed.result.ok, true);
  let records = (await store.load()).records;
  let call = records["call:call_1"];
  assert.equal(call.state, "queued");
  assert.equal(call.agent_id, null);
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.waiting_since, iso(NOW - 30000));
  assert.equal(call.typed_mode, null);
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_tries, 0);
  assert.equal(call.typed_deadline, null);
  assert.equal(call.typed_closing, false);
  assert.equal(call.say_active, false);
  assert.equal(call.close_after_clips, false);
  assert.equal(call.last_offer_clip_at, null);
  assert.equal(call.last_clip_at, null);
  assert.equal(records["leg:leg_agent"].state, "ended");
  assert.equal(records["agent:agt_maya"].status, "Offline");

  const beforeDone = commandRows(records).length;
  await center.submit({
    type: "relay.event",
    internal: true,
    callId: "call_1",
    event: "dtmf",
    digit: "1",
    at: NOW + 1000,
  });
  records = (await store.load()).records;
  call = records["call:call_1"];
  assert.equal(call.typed_mode, null);
  assert.notEqual(call.typed_digits, "51");

  await center.submit({
    type: "relay.event",
    internal: true,
    callId: "call_1",
    event: "say_done",
    say_id: "s1",
    reason: "ended",
    clips: ["hold_announcement"],
    at: NOW + 2000,
  });
  records = (await store.load()).records;
  call = records["call:call_1"];
  assert.ok(call, "returned caller stays live");
  assert.notEqual(call.state, "ended");
  assert.equal(call.close_after_clips, false);
  const afterDone = commandRows(records).slice(beforeDone);
  assert.equal(
    afterDone.some(
      (row) =>
        row.kind === "command" &&
        row.command === "hangup" &&
        (row.callId === "call_1" || row.params?.sessionId === "call_1"),
    ),
    false,
    "say_done from the old prompt must not hang up the returned caller",
  );
});

test("transfers and removal share one command table", async () => {
  const removal = await readFile(new URL("../lib/center/access-removal.mjs", import.meta.url), "utf8");
  const transfers = await readFile(new URL("../lib/center/transfers.mjs", import.meta.url), "utf8");
  assert.match(removal, /runTransferCommands/);
  assert.doesNotMatch(removal, /case "lineCheck"/);
  assert.doesNotMatch(removal, /case "closeBrowser"/);
  assert.match(transfers, /export function runTransferCommands/);
  assert.match(transfers, /hangupAgentLegs\(ctx/);
  assert.match(transfers, /speak\(ctx/);
});
