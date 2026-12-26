import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { createSender } from "../lib/center/sender.mjs";

process.env.CC_TRANSFERS = "1";
process.env.CC_BUSY_LINES = "0";

const T0 = Date.parse("2026-12-25T12:00:00.000Z");
const logger = { info() {}, warn() {}, error() {}, debug() {} };

function baseSeed() {
  const records = seedCallRecords({ settings: { softphone: true, autoRing: false, mode: "demo" } });
  for (const [key, value] of Object.entries(records)) {
    if (key.startsWith("agent:") && value) value.status = "Away";
  }
  records["queue:q_intake"] = {
    ...records["queue:q_intake"],
    max_wait_seconds: 60,
    overflow_queue_id: "q_referral",
    overflow_message: "Connecting you to referral.",
  };
  return records;
}

function rowsSince(center, since) {
  return Object.values(center.read())
    .filter((row) => row && typeof row === "object" && row.kind && Number(row.seq) > since)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

function maxSeq(center) {
  return Math.max(0, ...Object.values(center.read())
    .filter((row) => row && typeof row === "object" && row.seq != null)
    .map((row) => Number(row.seq) || 0));
}

function makeSender(center, clock, execute) {
  return createSender({
    center,
    clock: () => clock.now,
    timeoutMs: 5000,
    intervalMs: 60_000,
    logger,
    execute,
  });
}

async function drain(center, clock) {
  const sender = makeSender(center, clock, async () => ({}));
  await sender.runOnce(clock.now);
}

test("review6 part 2: overflow speech is not sent until waiting stream stop and relay pause finish", async () => {
  const store = new MemoryStore({ records: baseSeed() });
  const clock = { now: T0 };
  const center = await openCenter({ store, plans: callPlans(), clock: () => clock.now });

  const started = await center.submit({
    id: "r6-init",
    type: "call.inboundInitiated",
    callControlId: "cc-r6",
    from: "+14155550181",
    to: "+12028675300",
  });
  const callId = started.result.sessionId ?? started.result.callId;

  await center.submit({
    id: "r6-answered",
    type: "call.inboundAnswered",
    sessionId: callId,
    callControlId: "cc-r6",
  });
  await center.submit({
    id: "r6-route",
    type: "call.routeIvr",
    callId,
    digits: "1",
    options: { attempt: 0 },
  });
  await drain(center, clock);

  let call = center.read()[`call:${callId}`];
  await center.submit({
    id: "r6-speech-done",
    type: "call.speakEnded",
    callId,
    speechId: call.caller_speech.id,
  });
  await drain(center, clock);
  call = center.read()[`call:${callId}`];
  assert.equal(call.stream_state, "starting", "waiting music stream was opened after speech");
  await center.submit({ id: "r6-stream", type: "call.onStreamStarted", callId });
  assert.equal(center.read()[`call:${callId}`].stream_state, "started");

  clock.now = Date.parse(center.read()[`call:${callId}`].queue_entered_at) + 61_000;
  const since = maxSeq(center);
  await center.submit({ id: "r6-tick", type: "call.tick", now: clock.now });
  const rows = rowsSince(center, since);
  const stopRow = rows.find((row) => row.kind === "command" && row.command === "stream_stop");
  const speakRow = rows.find((row) => row.kind === "command" && row.command === "speak");
  const pauseRow = rows.find((row) => row.kind === "relay_control" && row.body?.speaking === true);
  assert.ok(stopRow, "overflow tick saved stream_stop");
  assert.ok(speakRow, "overflow tick saved speak");
  assert.ok(pauseRow, "overflow tick saved relay pause control");

  const gates = new Map();
  const entered = [];
  const openGate = (id) => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    gates.set(id, { promise, release });
    return id;
  };
  openGate(stopRow.id);
  openGate(pauseRow.id);
  let speakStarted = false;

  const sender = makeSender(center, clock, async (row) => {
    if (row.id === speakRow.id) {
      speakStarted = true;
      return {};
    }
    const gate = gates.get(row.id);
    if (gate) {
      entered.push(row.id);
      return gate.promise;
    }
    return {};
  });
  const run = sender.runOnce(clock.now);
  const deadline = Date.now() + 1000;
  while (entered.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(entered.length, 2, "stream_stop and relay pause started");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const spokeBeforeStopsFinished = speakStarted;
  for (const gate of gates.values()) gate.release({ ok: true });
  await run;
  assert.equal(
    spokeBeforeStopsFinished,
    false,
    "speak must wait until stream_stop and relay pause have finished",
  );
});
