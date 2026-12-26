import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { mapWebhook } from "../lib/center/webhooks.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const CC = "cc-calls2-menu";

async function openMenu() {
  const store = new MemoryStore({ records: seedCallRecords(SEED) });
  const center = await openCenter({ store, plans: callPlans() });
  return center;
}

function initiated(id = "evt-init-1") {
  return {
    data: {
      id,
      event_type: "call.initiated",
      payload: {
        call_control_id: CC,
        direction: "incoming",
        from: "+14155550185",
        to: "+14155550190",
      },
    },
  };
}

function answered(id = "evt-answered-1") {
  return {
    data: {
      id,
      event_type: "call.answered",
      payload: { call_control_id: CC },
    },
  };
}

function commandsOf(center, ids) {
  return (ids ?? []).map((id) => center.read()[`cmd:${id}`] ?? center.read()[id]).filter(Boolean);
}

test("incoming call answers first, then starts the menu only after call.answered", async () => {
  const center = await openMenu();
  const first = await center.submit(mapWebhook(initiated(), center));
  const firstCommands = commandsOf(center, first.commandIds);
  assert.ok(firstCommands.some((c) => c.command === "answer"), "answer is sent on call.initiated");
  assert.equal(
    firstCommands.some((c) => c.command === "gather"),
    false,
    "no gather is sent before the call is answered",
  );
  const callId = first.result.sessionId;
  assert.ok(callId);

  const mapAnswered = mapWebhook(answered(), center);
  assert.ok(mapAnswered, "inbound call.answered maps to a Center event");
  const second = await center.submit(mapAnswered);
  const secondCommands = commandsOf(center, second.commandIds);
  const gathers = secondCommands.filter((c) => c.command === "gather");
  assert.equal(gathers.length, 1, "one gather starts on call.answered");
  assert.equal(gathers[0].params.callControlId, CC);
  const call = center.read()[`call:${callId}`];
  assert.equal(call.ivr_prompted, true);

  const againMap = mapWebhook(answered("evt-answered-2"), center);
  const again = againMap ? await center.submit(againMap) : { commandIds: [] };
  const againGathers = commandsOf(center, again.commandIds).filter(
    (c) => c.command === "gather",
  );
  assert.equal(againGathers.length, 0, "a repeated call.answered does not prompt twice");
});
