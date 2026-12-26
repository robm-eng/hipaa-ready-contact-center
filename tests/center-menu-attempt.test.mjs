import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const T0 = Date.parse("2026-12-24T12:00:00.000Z");

async function openMenu(records = seedCallRecords(SEED)) {
  const store = new MemoryStore({ records });
  const center = await openCenter({ store, plans: callPlans(), clock: () => T0 });
  return center;
}

async function startInbound(center, cc) {
  const started = await center.submit({
    id: `menu-init-${cc}`,
    type: "call.inboundInitiated",
    callControlId: cc,
    from: "+14155550185",
    to: "+14155550190",
    now: T0,
  });
  return started.result.sessionId;
}

function callOf(center, callId) {
  return center.read()[`call:${callId}`] ?? null;
}

function commandsOf(center, commandIds = []) {
  const records = center.read();
  return commandIds
    .map((id) => records[`cmd:${id}`] ?? records[id])
    .filter(Boolean);
}

async function beginSecondAttempt(center, callId, cc) {
  const wrong = await center.submit({
    id: `menu-wrong-${cc}`,
    type: "call.dtmfReceived",
    callControlId: cc,
    digits: "9",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
  });
  assert.equal(wrong.result.retry, true);
  assert.equal(callOf(center, callId).ivr_attempt, 1);
}

test("menu: a valid key from the first attempt arriving after the second began routes once", async () => {
  const center = await openMenu();
  const callId = await startInbound(center, "cc-menu-old-key");
  await beginSecondAttempt(center, callId, "cc-menu-old-key");

  const pressed = await center.submit({
    id: "menu-old-key-1",
    type: "call.dtmfReceived",
    callControlId: "cc-menu-old-key",
    digits: "1",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
  });
  assert.equal(pressed.result.ok, true);
  const routed = callOf(center, callId);
  assert.equal(routed.state, "queued");
  assert.equal(routed.queue_id, "q_intake");
  assert.equal(routed.ivr_choice, "1");
  const stops = commandsOf(center, pressed.commandIds);
  assert.equal(stops.length, 1, "late valid key stops the newer gather once");
  assert.equal(stops[0].command, "gather_stop");
  assert.equal(stops[0].params.callControlId, "cc-menu-old-key");
  assert.equal(stops[0].params.sessionId, callId);

  const before = center.version;
  const second = await center.submit({
    id: "menu-old-key-2",
    type: "call.gatherEnded",
    callId,
    digits: "1",
    attempt: 0,
  });
  assert.equal(second.result.ignored, true);
  assert.equal(center.version, before, "a second key after routing saves nothing");
  assert.equal(callOf(center, callId).state, "queued");
});

test("menu: the same key by both the DTMF and the gather event routes once", async () => {
  const center = await openMenu();
  const callId = await startInbound(center, "cc-menu-both");
  const first = await center.submit({
    id: "menu-both-dtmf",
    type: "call.dtmfReceived",
    callControlId: "cc-menu-both",
    digits: "1",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
  });
  assert.equal(first.result.ok, true);
  assert.equal(callOf(center, callId).state, "queued");
  const routed = callOf(center, callId);
  const version = center.version;

  const second = await center.submit({
    id: "menu-both-gather",
    type: "call.gatherEnded",
    callId,
    digits: "1",
    attempt: 0,
  });
  assert.equal(second.result.ignored, true);
  assert.equal(center.version, version);
  assert.equal(callOf(center, callId).state, "queued");
  assert.equal(callOf(center, callId).ivr_choice, routed.ivr_choice);
});

test("menu: an old timeout or invalid key after a new attempt began does nothing", async () => {
  const center = await openMenu();
  const callId = await startInbound(center, "cc-menu-old-timeout");
  await beginSecondAttempt(center, callId, "cc-menu-old-timeout");
  const before = callOf(center, callId);
  const version = center.version;

  const oldTimeout = await center.submit({
    id: "menu-old-timeout",
    type: "call.gatherEnded",
    callId,
    digits: "",
    reason: "timeout",
    attempt: 0,
  });
  assert.equal(oldTimeout.result.ignored, true);
  assert.equal(oldTimeout.result.staleAttempt, true);
  assert.equal(center.version, version);
  assert.equal(callOf(center, callId).ivr_attempt, 1);

  const oldInvalid = await center.submit({
    id: "menu-old-invalid",
    type: "call.gatherEnded",
    callId,
    digits: "9",
    reason: "invalid",
    attempt: 0,
  });
  assert.equal(oldInvalid.result.ignored, true);
  assert.equal(oldInvalid.result.staleAttempt, true);
  assert.equal(center.version, version);
  const after = callOf(center, callId);
  assert.equal(after.state, "ivr");
  assert.equal(after.ivr_attempts, before.ivr_attempts);
});

test("menu: a valid key on the current attempt does not stop the gather", async () => {
  const center = await openMenu();
  const callId = await startInbound(center, "cc-menu-current-key");
  await beginSecondAttempt(center, callId, "cc-menu-current-key");

  const pressed = await center.submit({
    id: "menu-current-key",
    type: "call.dtmfReceived",
    callControlId: "cc-menu-current-key",
    digits: "2",
    clientState: { role: "ivr", sessionId: callId, attempt: 1 },
  });
  assert.equal(pressed.result.routed_by, "2");
  assert.equal(callOf(center, callId).queue_id, "q_referral");
  assert.equal(
    commandsOf(center, pressed.commandIds).some((row) => row.command === "gather_stop"),
    false,
  );
});
