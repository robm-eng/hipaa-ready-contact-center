import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { parseRelayEventBody } from "../lib/softphone.mjs";

const SEED = { settings: { autoRing: false, softphone: true, mode: "demo" } };
const T0 = Date.parse("2026-12-24T12:00:00.000Z");

test("relay first_staff_frame is accepted and saved on the call record once", async () => {
  const parsed = parseRelayEventBody(
    JSON.stringify({ id: "evt-frame-0", room: "room-1", event: "first_staff_frame", user: "agt_maya", at: T0 }),
  );
  assert.equal(parsed.ok, true);

  let now = T0;
  const store = new MemoryStore({ records: seedCallRecords(SEED) });
  const center = await openCenter({ store, plans: callPlans(), clock: () => now });
  const started = await center.submit({
    id: "calls2-frame-init",
    type: "call.inboundInitiated",
    callControlId: "cc-calls2-frame",
    from: "+14155550185",
    to: "+14155550190",
    now: T0,
  });
  const callId = started.result.sessionId;
  const firstAt = T0 + 4200;
  await center.submit({
    id: "calls2-frame-1",
    type: "relay.event",
    callId,
    event: "first_staff_frame",
    at: firstAt,
  });
  let call = center.read()[`call:${callId}`];
  assert.equal(call.first_staff_frame_at, new Date(firstAt).toISOString());

  now = T0 + 5000;
  await center.submit({
    id: "calls2-frame-2",
    type: "relay.event",
    callId,
    event: "first_staff_frame",
    at: T0 + 4700,
  });
  call = center.read()[`call:${callId}`];
  assert.equal(call.first_staff_frame_at, new Date(firstAt).toISOString(), "a later frame keeps the first time");
});
