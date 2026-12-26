import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { callDeadlines } from "../lib/center/tick.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const callOf = (center, id) => center.read()[`call:${id}`] ?? center.read()[`history:${id}`]?.call ?? null;

function withCopyEnv(t) {
  const keys = ["COPY_OF_LIVE", "COPY_MAX_CALL_MINUTES", "COPY_ALLOWED_NUMBERS"];
  const previous = {};
  for (const key of keys) previous[key] = process.env[key];
  process.env.COPY_OF_LIVE = "1";
  process.env.COPY_MAX_CALL_MINUTES = "5";
  process.env.COPY_ALLOWED_NUMBERS = "+14155550185,+14155550190";
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}

async function openMenu() {
  let now = T0;
  const store = new MemoryStore({ records: seedCallRecords(SEED) });
  const center = await openCenter({ store, plans: callPlans(), clock: () => now });
  return { center, setNow: (v) => { now = v; } };
}

test("copy call in the queue ends at the minute limit by a deadline", async (t) => {
  withCopyEnv(t);
  const { center } = await openMenu();
  const started = await center.submit({
    id: "calls2-init-1",
    type: "call.inboundInitiated",
    callControlId: "cc-calls2-1",
    from: "+14155550185",
    to: "+14155550190",
    now: T0,
  });
  const callId = started.result.sessionId;
  await center.submit({
    id: "calls2-dtmf-1",
    type: "call.dtmfReceived",
    callControlId: "cc-calls2-1",
    digits: "1",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
  });
  const queued = callOf(center, callId);
  assert.equal(queued.state, "queued");

  const startedAt = Date.parse(queued.created_at);
  const at = startedAt + 5 * 60 * 1000;
  const deadlines = callDeadlines(center.read(), at);
  const limit = deadlines.find((d) => d.kind === "copy_call_limit" && d.callId === callId);
  assert.ok(limit, "a copy_call_limit deadline exists for the queued call");
  assert.equal(limit.at, at);

  const ticked = await center.submit({ type: "call.tick", now: at + 1 });
  const ended = callOf(center, callId);
  assert.equal(ended.state, "ended");
  assert.ok(ended.ended_at);
  assert.equal(ended.failure_reason, "copy_call_limit");
  const commands = (ticked.commandIds ?? [])
    .map((id) => center.read()[`cmd:${id}`] ?? center.read()[id])
    .filter(Boolean);
  assert.ok(commands.some((c) => c.command === "hangup" && c.params?.callControlId === "cc-calls2-1"));
});

test("copy call in every open state ends at the minute limit", async (t) => {
  withCopyEnv(t);
  const states = ["ivr", "queued", "agent_ringing", "agent_answered", "bridged", "held"];
  for (const state of states) {
    const { center } = await openMenu();
    const started = await center.submit({
      id: `calls2-init-${state}`,
      type: "call.inboundInitiated",
      callControlId: `cc-calls2-${state}`,
      from: "+14155550185",
      to: "+14155550190",
      now: T0,
    });
    const callId = started.result.sessionId;
    const records = center.read();
    const call = callOf(center, callId);
    call.state = state;
    if (state === "queued") call.queue_id = "q_intake";
    if (state === "agent_ringing" || state === "agent_answered" || state === "bridged" || state === "held") {
      call.agent_id = "agt_maya";
      call.offered_agent_id = "agt_maya";
    }
    const startedAt = Date.parse(center.read()[`call:${callId}`].created_at);
    await center.submit({ type: "call.tick", now: startedAt + 5 * 60 * 1000 + 1 });
    const after = callOf(center, callId);
    assert.equal(after.state, "ended", `${state} call ended at the limit`);
    assert.equal(after.failure_reason, "copy_call_limit", `${state} reason`);
  }
});
