import test from "node:test";
import assert from "node:assert/strict";
import { requestCallback, tick as linesTick, rankEntries, claimCallback } from "../lib/lines.mjs";
import { callDeadlines, nextDeadline, tick, createTicker } from "../lib/center/tick.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans } from "../lib/center/calls.mjs";
import { logger } from "../lib/logger.mjs";
import { callbacksView } from "../components/lines/view.mjs";
import { OWNER_LOST_MS, OUTSIDE_REAP_MS } from "../lib/transfers.mjs";

// Wednesday 2026-12-23 20:00 EST == 2026-12-24T01:00Z; opens Thu 09:00 EST = 14:00Z.
const HOURS = { days: [3, 4], open: "09:00", close: "17:00", timezone: "America/New_York" };
const at = (s) => Date.parse(s);
const closedEvening = at("2026-12-24T01:00:00Z");
const openMorning = at("2026-12-24T14:30:00Z");
const openAt = at("2026-12-24T14:00:00Z");

function baseState() {
  return {
    agents: [{ id: "a1", status: "Available", signed_in: true, browser_present: true,
      skills: [{ skill: "s", proficiency: 1 }], ready_since: new Date(closedEvening).toISOString() }],
    queues: [{ id: "q1", skill: "s", max_waiting: 5, business_hours: HOURS }],
    calls: [],
    callbacks: [],
    presence: {},
  };
}

test("after-hours callback gets an opening deadline, orders at opening and is claimable", () => {
  const state = baseState();
  const req = requestCallback(state, { phone: "+13125550142", name: "Pat", lineId: "q1",
    source: "staff", now: closedEvening });
  const cb = req.callback;
  assert.equal(cb.order_since, null);
  const records = { "queue:q1": state.queues[0], [`callback:${cb.id}`]: cb };
  assert.deepEqual(callDeadlines(records, closedEvening).map((d) => [d.kind, d.at]),
    [["callback_due", openAt]]);
  assert.equal(nextDeadline(records, closedEvening).at, openAt);

  const t = linesTick({ ...state, callbacks: [cb] }, openMorning);
  const ordered = t.state.callbacks[0];
  assert.equal(ordered.order_since, new Date(openMorning).toISOString());
  const ranked = rankEntries({ ...state, callbacks: [ordered] }, openMorning);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, cb.id);
  const claim = claimCallback({ ...state, callbacks: [ordered] },
    { callbackId: cb.id, agentId: "a1", now: openMorning });
  assert.equal(claim.result?.ok, undefined);
  assert.equal(claim.changed, true);
});

test("after-hours callbacks order at opening in the order they asked", () => {
  const state = baseState();
  const first = requestCallback(state, { phone: "+13125550142", name: "First", lineId: "q1",
    source: "staff", now: closedEvening }).callback;
  const later = closedEvening + 60_000;
  const second = requestCallback({ ...state, callbacks: [first] },
    { phone: "+13125550143", name: "Second", lineId: "q1",
      source: "staff", now: later }).callback;
  const ticked = linesTick({ ...state, callbacks: [first, second] }, openMorning);
  const ordered = ticked.state.callbacks;
  assert.equal(ordered.every((cb) => cb.order_since === new Date(openMorning).toISOString()), true);
  const ranked = rankEntries({ ...state, callbacks: ordered }, openMorning);
  assert.deepEqual(ranked.map((e) => e.id), [first.id, second.id]);
});

test("a scheduled callback due while closed waits for opening, never a past deadline", () => {
  const state = baseState();
  const scheduled = requestCallback(state, {
    phone: "+13125550143",
    scheduledAt: "2026-12-24T13:00:00Z", // 08:00 EST, line opens 09:00 EST
    lineId: "q1", source: "staff", now: closedEvening,
  }).callback;
  const rec = { "queue:q1": state.queues[0], [`callback:${scheduled.id}`]: scheduled };
  const early = at("2026-12-24T13:00:00Z");
  assert.equal(nextDeadline(rec, early).kind, "callback_due");
  assert.equal(nextDeadline(rec, early).at, openAt);
  // Tick at 08:00 sees the line closed; the deadline moves forward to opening.
  const tt = linesTick({ ...state, callbacks: [scheduled] }, early);
  const cb2 = tt.state.callbacks[0];
  assert.equal(cb2.order_since, null);
  const rec3 = { "queue:q1": state.queues[0], [`callback:${cb2.id}`]: cb2 };
  assert.deepEqual(callDeadlines(rec3, early).map((d) => [d.kind, d.at]),
    [["callback_due", openAt]]);
  assert.equal(nextDeadline(rec3, early).at, openAt);
  // At opening it orders.
  const ordered = linesTick({ ...state, callbacks: [cb2] }, openMorning);
  assert.equal(ordered.state.callbacks[0].order_since, new Date(openMorning).toISOString());
});

test("saving a line's hours runs the ordering step in the same turn", async () => {
  const records = {
    settings: { mode: "demo", softphone: false },
    "queue:q1": { id: "q1", name: "Intake", skill: "s", max_waiting: 5, business_hours: HOURS },
    "agent:a1": { id: "a1", name: "Maya", status: "Away", signed_in: true,
      browser_present: true, skills: [{ skill: "s", proficiency: 1 }] },
  };
  const center = await openCenter({ store: new MemoryStore({ records }), plans: callPlans(),
    clock: () => closedEvening });
  const created = await center.submit({
    type: "callbacks:create", phone: "+13125550142", name: "Pat", lineId: "q1",
    reason: "Call back", now: closedEvening,
  });
  assert.equal(created.result?.ok, undefined);
  const key = Object.keys(center.read()).find((k) => k.startsWith("callback:"));
  assert.equal(center.read()[key].order_since, null);
  await center.submit({
    type: "lines:save_settings", lineId: "q1",
    settings: { business_hours: { days: [1, 2, 3, 4, 5, 6, 0],
      open: "00:00", close: "23:59", timezone: "America/New_York" } },
  });
  assert.equal(center.read()[key].order_since, new Date(closedEvening).toISOString());
});

test("a line with no opening in the next 14 days has no deadline and shows waiting for the line", () => {
  const line = { id: "q1", name: "Intake", skill: "s", max_waiting: 5,
    business_hours: { days: [], open: "09:00", close: "17:00", timezone: "UTC" } };
  const state = { ...baseState(), queues: [line], lines: [line], callbacks: [] };
  const cb = requestCallback(state, { phone: "+13125550142", name: "Pat", lineId: "q1",
    source: "staff", now: closedEvening }).callback;
  const records = { "queue:q1": line, [`callback:${cb.id}`]: cb };
  assert.deepEqual(callDeadlines(records, closedEvening), []);
  assert.equal(nextDeadline(records, closedEvening), null);
  const view = callbacksView({ ...state, callbacks: [cb] }, { now: openMorning });
  const row = view.rows.find((r) => r.id === cb.id);
  assert.ok(row);
  assert.equal(row.notDue, true);
  assert.match(row.retryText, /waiting for the line to open/i);
});

// Every deadline kind: a tick that leaves a due deadline unchanged must wait
// longer and log which deadline.
const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const base = (extra = {}) => ({
  id: "call_1", state: "bridged", queue_id: "q_intake", agent_id: "agt_a",
  offered_agent_id: "agt_a", created_at: iso(NOW - 60_000), updated_at: iso(NOW - 10_000),
  waiting_since: iso(NOW - 60_000), queue_entered_at: iso(NOW - 60_000),
  staff_audio: "browser", parts: [], transfer: null, ...extra,
});
const tr = (state, extra = {}) => ({
  id: "tr_1", kind: "talk_first", target: { kind: "agent", id: "agt_b", label: "Luis" },
  state, from: "agt_a", to: "agt_b", expires_at: iso(NOW - 1000), ...extra,
});

function allDeadlineRecords() {
  const early = iso(NOW - 1000);
  return {
    settings: { softphone: true },
    "queue:q1": { id: "q1", max_wait_seconds: 60, overflow_queue_id: "q2" },
    "queue:q2": { id: "q2" },
    "call:q": base({ id: "q", state: "queued", agent_id: null, offered_agent_id: null,
      queue_id: "q1", queue_entered_at: iso(NOW - 120_000) }),
    "call:acc": base({ id: "acc", state: "agent_answered", acceptance_required: true,
      acceptance_started_at: iso(NOW - 60_000) }),
    "call:ivr": base({ id: "ivr", state: "ivr", agent_id: null, offered_agent_id: null,
      queue_id: null, ivr_stuck_at: early }),
    "call:ring": base({ id: "ring", state: "agent_ringing", offer_expires_at: early,
      stream_ring: true, stream_state: "starting", stream_expires_at: early }),
    "call:stream": base({ id: "stream", state: "agent_answered", stream_state: "starting",
      stream_expires_at: early, acceptance_required: false }),
    "call:lost": base({ id: "lost", state: "bridged", staff_reconnect_expires_at: early }),
    "call:cbanswer": base({ id: "cbanswer", state: "customer_dialing",
      answer_deadline: early, callback_id: "cb_offered" }),
    "call:toffer": base({ id: "toffer", state: "transferring", transfer: tr("offering") }),
    "call:thand": base({ id: "thand", state: "transferring", agent_id: "agt_b",
      transfer: tr("accepting", { kind: "send_straight", handed_off_at: null }) }),
    "call:taccept": base({ id: "taccept", state: "transferring", transfer: tr("accepting") }),
    "call:tsound": base({ id: "tsound", state: "transferring",
      transfer: tr("dialing", { target: { kind: "outside", id: "outside" },
        outside_answered: true, answered_at: iso(NOW - 30000), outside_sound_at: null }) }),
    "call:tdial": base({ id: "tdial", state: "transferring",
      transfer: tr("dialing", { target: { kind: "outside", id: "outside" },
        outside_answered: false }) }),
    "call:tline": base({ id: "tline", state: "transferring",
      transfer: tr("dialing", { target: { kind: "line", id: "q_intake" } }) }),
    "call:tlost": base({ id: "tlost", state: "transferring", agent_id: null,
      owner_lost_at: iso(NOW - OWNER_LOST_MS - 1000), transfer: tr("owner_lost") }),
    "call:treap": base({ id: "treap", state: "transferring",
      outside_live_at: iso(NOW - OUTSIDE_REAP_MS - 1000),
      transfer: tr("outside_live", { target: { kind: "outside", id: "outside" } }) }),
    "callback:offered": { id: "offered", status: "pending",
      order_since: iso(NOW - 60000), offered_agent_id: "agt_a", offer_expires_at: early },
    "callback:due": { id: "due", status: "pending", order_since: null,
      scheduled_at: early, waiting_since: iso(NOW - 120000) },
    "presence:grace": { until: Date.parse(early) },
  };
}

test("a tick that leaves every deadline kind unchanged waits longer and logs which deadline", async () => {
  const records = allDeadlineRecords();
  const expectedKinds = [...new Set(callDeadlines(records, NOW).map((d) => d.kind))].sort();
  assert.equal(expectedKinds.length >= 17, true, `kinds: ${expectedKinds.join(",")}`);
  const fakeCenter = {
    read: () => records,
    submit: async () => ({ result: { moved: [], expired: [] }, commandIds: [], version: 1 }),
  };
  const logs = [];
  const originalWarn = logger.warn;
  logger.warn = (message, fields) => {
    logs.push({ message, fields });
    return { message, fields };
  };
  try {
    const result = await tick(fakeCenter, NOW);
    assert.equal(result.ran, true);
    const stalledKinds = [...new Set((result.stalled ?? []).map((d) => d.kind))].sort();
    assert.deepEqual(stalledKinds, expectedKinds);
    assert.ok(result.nextAt > NOW + 1000, `nextAt should wait longer, got ${result.nextAt - NOW}`);
    const log = logs.find((entry) => entry.message === "tick_deadline_unchanged");
    assert.ok(log, "logs which deadline stayed unchanged");
    const loggedKinds = [...new Set(log.fields.deadlines.map((d) => d.kind))].sort();
    assert.deepEqual(loggedKinds, expectedKinds);
  } finally {
    logger.warn = originalWarn;
  }
});

test("ticker does not spin at minDelay on a deadline that a tick leaves unchanged", async () => {
  const now = Date.now();
  const records = {
    settings: { mode: "demo", softphone: false },
    "callback:cb": { id: "cb", status: "pending", order_since: null,
      waiting_since: iso(now - 10000), scheduled_at: iso(now - 5000) },
  };
  const store = new MemoryStore({ records });
  // A plan that never moves the pending callback's deadline.
  const center = await openCenter({
    store,
    plans: { "call.tick": () => ({ keys: [], commands: [], result: { ok: true } }) },
    clock: () => now,
  });
  let wakes = 0;
  const ticker = createTicker({
    center,
    clock: () => now,
    minDelayMs: 5,
    maxDelayMs: 60_000,
    onResult: () => { wakes += 1; },
  });
  const logs = [];
  const originalWarn = logger.warn;
  logger.warn = (message, fields) => { logs.push({ message, fields }); return {}; };
  try {
    ticker.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    ticker.stop();
    assert.equal(wakes <= 1, true, `woke ${wakes} times`);
    assert.ok(logs.some((entry) => entry.message === "tick_deadline_unchanged"));
  } finally {
    logger.warn = originalWarn;
  }
});
