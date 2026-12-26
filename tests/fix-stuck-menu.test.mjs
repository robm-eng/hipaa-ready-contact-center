// Stuck menu watchdog, against the Center/lines path.
// A caller left in the menu with no gather webhook is routed to the default
// line at its own stored deadline, once, through the same timeout path.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { callDeadlines } from "../lib/center/tick.mjs";
import {
  IVR_MENU,
  IVR_MENU_TIMEOUT_MS,
  IVR_STUCK_GRACE_MS,
  ivrPromptWindowMs,
} from "../lib/ivr.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const T0 = Date.parse("2026-12-24T12:00:00.000Z");

async function openMenuCenter({ clock = () => T0, records } = {}) {
  const store = new MemoryStore({ records: records ?? seedCallRecords(SEED) });
  const center = await openCenter({ store, plans: callPlans(), clock });
  return { center, store };
}

async function startInbound(center, callControlId, from = "+14155550185", at = T0) {
  const started = await center.submit({
    id: `evt-stuck-init-${callControlId}-${at}`,
    type: "call.inboundInitiated",
    callControlId,
    from,
    to: "+14155550190",
    now: at,
  });
  assert.equal(started.result.ok, true);
  const sessionId = started.result.sessionId;
  const answered = await center.submit({
    id: `evt-stuck-answered-${callControlId}-${at}`,
    type: "call.inboundAnswered",
    sessionId,
    callControlId,
    now: at,
  });
  assert.equal(answered.result.ok, true);
  return sessionId;
}

function liveCall(records, callId) {
  return records[`call:${callId}`] ?? records[`history:${callId}`]?.call ?? null;
}

test("a menu call with a lost gather webhook moves to the default queue at its deadline, once", async () => {
  const { center } = await openMenuCenter();
  const callId = await startInbound(center, "cc-stuck-lost");
  const call = liveCall(center.read(), callId);
  assert.equal(call.state, "ivr");
  assert.equal(call.ivr_prompted, true);
  const deadline = Date.parse(call.ivr_stuck_at);
  assert.ok(deadline > T0, "the prompt sets a future deadline");
  assert.ok(
    deadline >= T0 + IVR_STUCK_GRACE_MS,
    "the prompt window includes the 15 s grace",
  );
  assert.equal(
    deadline,
    T0 + ivrPromptWindowMs(call.ivr_prompt, IVR_MENU_TIMEOUT_MS),
    "deadline is the single menu prompt window from the turn time",
  );
  const deadlines = callDeadlines(center.read()).filter((d) => d.kind === "ivr_stuck");
  assert.deepEqual(deadlines, [{ kind: "ivr_stuck", at: deadline, callId }]);

  const early = await center.submit({ type: "call.tick", now: deadline - 1 });
  assert.deepEqual(early.result.ivrStuck, []);
  assert.equal(liveCall(center.read(), callId).state, "ivr");

  const due = await center.submit({ type: "call.tick", now: deadline + 1 });
  assert.deepEqual(due.result.ivrStuck, [callId]);
  const queued = liveCall(center.read(), callId);
  assert.equal(queued.state, "queued");
  assert.equal(queued.queue_id, "q_intake");
  assert.equal(queued.routed_by, undefined);
  assert.equal(queued.ivr_choice, "timeout");
  assert.equal(queued.ivr_stage, "routed");

  const again = await center.submit({ type: "call.tick", now: deadline + 60000 });
  assert.deepEqual(again.result.ivrStuck, []);
  assert.equal(liveCall(center.read(), callId).state, "queued");
});

test("late gather and DTMF webhooks after the watchdog moved the call on are ignored", async () => {
  const { center } = await openMenuCenter();
  const callId = await startInbound(center, "cc-stuck-late");
  const deadline = Date.parse(liveCall(center.read(), callId).ivr_stuck_at);
  await center.submit({ type: "call.tick", now: deadline + 1 });

  const lateGather = await center.submit({
    id: "evt-stuck-late-gather",
    type: "call.gatherEnded",
    callId,
    digits: "2",
    attempt: 0,
  });
  assert.equal(lateGather.result.ignored, true);
  assert.equal(liveCall(center.read(), callId).state, "queued");
  assert.equal(liveCall(center.read(), callId).queue_id, "q_intake");

  const lateDtmf = await center.submit({
    id: "evt-stuck-late-dtmf",
    type: "call.dtmfReceived",
    callControlId: "cc-stuck-late",
    digit: "3",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
  });
  assert.equal(lateDtmf.commandIds.length, 0);
  assert.equal(liveCall(center.read(), callId).queue_id, "q_intake");
  assert.equal(liveCall(center.read(), callId).line_id, "q_intake");
  assert.equal(liveCall(center.read(), callId).ivr_choice, "timeout");
});

test("a caller who already hung up is never moved to the queue", async () => {
  const { center } = await openMenuCenter();
  const callId = await startInbound(center, "cc-stuck-gone");
  const deadline = Date.parse(liveCall(center.read(), callId).ivr_stuck_at);
  const hung = await center.submit({
    id: "evt-stuck-hangup",
    type: "call.hangupReceived",
    callControlId: "cc-stuck-gone",
    hangupCause: "normal_clearing",
    clientState: { role: "customer", sessionId: callId },
  });
  assert.equal(hung.result.ok, true);
  assert.equal(liveCall(center.read(), callId).state, "ended");

  const after = await center.submit({ type: "call.tick", now: deadline + 60000 });
  assert.deepEqual(after.result.ivrStuck, []);
  assert.equal(liveCall(center.read(), callId).state, "ended");
  assert.equal(center.read()[`call:${callId}`], undefined);
});

test("two ticks at once route a stuck menu call only once", async () => {
  const { center } = await openMenuCenter();
  const callId = await startInbound(center, "cc-stuck-race");
  const deadline = Date.parse(liveCall(center.read(), callId).ivr_stuck_at);

  const [first, second] = await Promise.all([
    center.submit({ type: "call.tick", now: deadline + 1 }),
    center.submit({ type: "call.tick", now: deadline + 1 }),
  ]);
  assert.equal(first.result.ivrStuck.length + second.result.ivrStuck.length, 1);
  const settled = liveCall(center.read(), callId);
  assert.equal(settled.state, "queued");
  assert.equal(settled.queue_id, "q_intake");
});

test("an old menu call loaded at start-up gets 15 s from start-up, and a saved deadline is kept", async () => {
  // Build one real ivr call, then reload its saved rows without the deadline
  // (the pre-fix shape) and with a pinned deadline.
  const first = await openMenuCenter();
  const callId = await startInbound(first.center, "cc-stuck-old");
  const saved = structuredClone(first.center.read());
  const callKey = `call:${callId}`;
  delete saved[callKey].ivr_stuck_at;
  // The ivr record plus its customer leg are the rows needed for hydrate.
  const rows = { settings: saved.settings };
  for (const [key, value] of Object.entries(saved)) {
    if (key.startsWith("agent:") || key.startsWith("queue:") || key.startsWith("call:") ||
        key.startsWith("leg:") || key.startsWith("callback:") || key === "dispositions") {
      rows[key] = value;
    }
  }
  rows[callKey] = saved[callKey];

  const before = Date.now();
  const reloaded = await openMenuCenter({ clock: () => before, records: rows });
  const fallback = callDeadlines(reloaded.center.read()).find(
    (d) => d.kind === "ivr_stuck" && d.callId === callId,
  );
  assert.ok(fallback, "a menu call missing its deadline still has an ivr_stuck deadline");
  assert.equal(fallback.at, Date.parse(saved[callKey].created_at));
  const ticked = await reloaded.center.submit({ type: "call.tick", now: before });
  assert.deepEqual(ticked.result.ivrStuck, []);
  const hydrated = liveCall(reloaded.center.read(), callId);
  const stamped = Date.parse(hydrated.ivr_stuck_at);
  assert.ok(stamped >= before + IVR_STUCK_GRACE_MS - 1000);
  assert.ok(stamped <= Date.now() + IVR_STUCK_GRACE_MS + 1000);
  const due = await reloaded.center.submit({ type: "call.tick", now: stamped + 1 });
  assert.deepEqual(due.result.ivrStuck, [callId]);
  assert.equal(liveCall(reloaded.center.read(), callId).state, "queued");

  const pinned = "2026-01-01T00:00:00.000Z";
  const withDeadlineRows = structuredClone(rows);
  withDeadlineRows[callKey].ivr_stuck_at = pinned;
  const kept = await openMenuCenter({ clock: () => before, records: withDeadlineRows });
  const dueKept = await kept.center.submit({ type: "call.tick", now: before });
  assert.deepEqual(dueKept.result.ivrStuck, [callId]);
  assert.equal(liveCall(kept.center.read(), callId).state, "queued");
  assert.equal(
    callDeadlines(withDeadlineRows).find((d) => d.kind === "ivr_stuck").at,
    Date.parse(pinned),
  );
});

test("a wrong-key re-offer moves the menu deadline forward", async () => {
  let clock = T0;
  const { center } = await openMenuCenter({ clock: () => clock });
  const callId = await startInbound(center, "cc-stuck-reoffer", "+14155550186", T0);
  const call = liveCall(center.read(), callId);
  const original = Date.parse(call.ivr_stuck_at);
  clock = T0 + 40_000;
  const reoffer = await center.submit({
    id: "evt-stuck-wrong",
    type: "call.dtmfReceived",
    callControlId: "cc-stuck-reoffer",
    digits: "9",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
    now: clock,
  });
  assert.equal(reoffer.result.retry, true);
  const retried = liveCall(center.read(), callId);
  assert.equal(retried.state, "ivr");
  assert.equal(retried.ivr_attempt, 1);
  assert.ok(Date.parse(retried.ivr_stuck_at) > original);
  const repeatWindow = ivrPromptWindowMs(
    `<speak>That was not a valid choice. Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.</speak>`,
  );
  assert.equal(repeatWindow, 10400 + 8000 + IVR_STUCK_GRACE_MS);
  assert.equal(
    Date.parse(retried.ivr_stuck_at),
    clock + repeatWindow,
    "the repeat choices deadline uses the turn time",
  );
  assert.ok(
    ivrPromptWindowMs(IVR_MENU) > IVR_STUCK_GRACE_MS,
    "the prompt window exceeds the plain 15 s grace",
  );

  const due = await center.submit({
    type: "call.tick",
    now: Date.parse(retried.ivr_stuck_at) + 1,
  });
  assert.deepEqual(due.result.ivrStuck, [callId]);
  assert.equal(liveCall(center.read(), callId).state, "queued");
});
