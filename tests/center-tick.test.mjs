import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords, ACCEPTANCE_TIMEOUT_SECONDS } from "../lib/center/calls.mjs";
import {
  callDeadlines,
  createTicker,
  nextDeadline,
  tick,
  ACCEPTANCE_TIMEOUT_SECONDS as TICK_ACCEPTANCE,
} from "../lib/center/tick.mjs";
import { AGENTS, QUEUES } from "../lib/seed-data.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };

async function openTickCenter({ seed = SEED, clock } = {}) {
  const store = new MemoryStore({ records: seedCallRecords(seed) });
  let now = Date.now();
  const center = await openCenter({
    store,
    plans: callPlans(),
    clock: clock ?? (() => now),
  });
  return {
    center,
    store,
    now: () => now,
    setNow(value) {
      now = value;
      return now;
    },
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

function callKeys(records) {
  return Object.keys(records).filter((key) => key.startsWith("call:"));
}

function onlyCallId(records) {
  const keys = callKeys(records);
  assert.equal(keys.length, 1);
  return keys[0].slice("call:".length);
}

test("tick deadlines: derived from stored times for queue, acceptance, softphone and grace", () => {
  assert.equal(ACCEPTANCE_TIMEOUT_SECONDS, 30);
  assert.equal(TICK_ACCEPTANCE, 30);
  const records = {
    settings: { softphone: true },
    "queue:q1": { id: "q1", max_wait_seconds: 60, overflow_queue_id: "q2" },
    "queue:q2": { id: "q2" },
    "call:q": {
      id: "q",
      state: "queued",
      queue_id: "q1",
      queue_entered_at: "2026-12-24T00:00:00.000Z",
    },
    "call:acc": {
      id: "acc",
      state: "agent_answered",
      acceptance_required: true,
      acceptance_started_at: "2026-12-24T00:00:10.000Z",
      agent_id: "agt_maya",
    },
    "call:ring": {
      id: "ring",
      state: "agent_ringing",
      staff_audio: "browser",
      offer_expires_at: "2026-12-24T00:00:30.000Z",
      stream_ring: true,
      stream_state: "starting",
      stream_expires_at: "2026-12-24T00:00:20.000Z",
      agent_id: "agt_maya",
    },
    "call:answer": {
      id: "answer",
      state: "agent_answered",
      staff_audio: "browser",
      stream_state: "starting",
      stream_expires_at: "2026-12-24T00:00:40.000Z",
      agent_id: "agt_maya",
    },
    "call:lost": {
      id: "lost",
      state: "bridged",
      staff_audio: "browser",
      staff_reconnect_expires_at: "2026-12-24T00:00:50.000Z",
      staff_reconnect_retry_until: "2026-12-24T00:01:20.000Z",
      agent_id: "agt_maya",
    },
    "call:ended": {
      id: "ended",
      state: "ended",
      staff_audio: "browser",
      stream_state: "starting",
      stream_expires_at: "2026-12-24T00:00:01.000Z",
      offer_expires_at: "2026-12-24T00:00:01.000Z",
    },
    "call:plain": {
      id: "plain",
      state: "bridged",
      staff_audio: "pstn",
      stream_state: "starting",
      stream_expires_at: "2026-12-24T00:00:02.000Z",
    },
    "call:cbanswer": {
      id: "cbanswer",
      state: "customer_dialing",
      answer_deadline: "2026-12-24T00:00:37.000Z",
      callback_id: "cb_offered",
    },
    "callback:retry": {
      id: "retry",
      status: "pending",
      order_since: null,
      next_try_at: "2026-12-24T00:01:10.000Z",
    },
    "callback:scheduled": {
      id: "scheduled",
      status: "pending",
      order_since: null,
      next_try_at: "2026-12-24T00:01:00.000Z",
      scheduled_at: "2026-12-24T00:02:00.000Z",
    },
    "callback:offered": {
      id: "offered",
      status: "pending",
      order_since: "2026-12-24T00:00:30.000Z",
      offered_agent_id: "agt_maya",
      offer_expires_at: "2026-12-24T00:00:35.000Z",
    },
    "callback:ordered": {
      id: "ordered",
      status: "pending",
      order_since: "2026-12-24T00:00:30.000Z",
    },
    "callback:done": {
      id: "done",
      status: "completed",
      order_since: null,
      next_try_at: "2026-12-24T00:00:03.000Z",
      offered_agent_id: "agt_maya",
      offer_expires_at: "2026-12-24T00:00:03.000Z",
    },
    "presence:grace": { until: Date.parse("2026-12-24T00:00:45.000Z") },
  };
  const deadlines = callDeadlines(records);
  const byKind = (kind) => deadlines.filter((d) => d.kind === kind);
  assert.deepEqual(
    byKind("queue_max_wait").map((d) => [d.callId, d.at]),
    [["q", Date.parse("2026-12-24T00:01:00.000Z")]],
  );
  assert.deepEqual(
    byKind("acceptance_timeout").map((d) => [d.callId, d.at]),
    [["acc", Date.parse("2026-12-24T00:00:40.000Z")]],
  );
  assert.deepEqual(
    byKind("offer_timeout").map((d) => [d.callId, d.at]),
    [["ring", Date.parse("2026-12-24T00:00:30.000Z")]],
  );
  assert.deepEqual(
    byKind("ring_stream_timeout").map((d) => [d.callId, d.at]),
    [["ring", Date.parse("2026-12-24T00:00:20.000Z")]],
  );
  assert.deepEqual(
    byKind("stream_timeout").map((d) => [d.callId, d.at]),
    [["answer", Date.parse("2026-12-24T00:00:40.000Z")]],
  );
  // The staff reconnect deadline waits for the later retry_until time.
  assert.deepEqual(
    byKind("staff_reconnect_timeout").map((d) => [d.callId, d.at]),
    [["lost", Date.parse("2026-12-24T00:01:20.000Z")]],
  );
  assert.deepEqual(
    byKind("presence_grace").map((d) => d.at),
    [Date.parse("2026-12-24T00:00:45.000Z")],
  );
  assert.deepEqual(
    byKind("callback_answer_timeout").map((d) => [d.callId, d.at]),
    [["cbanswer", Date.parse("2026-12-24T00:00:37.000Z")]],
  );
  assert.deepEqual(
    byKind("callback_offer_timeout").map((d) => [d.callbackId, d.at]),
    [["offered", Date.parse("2026-12-24T00:00:35.000Z")]],
  );
  // A callback waiting on a retry or schedule wakes at the later of its times.
  assert.deepEqual(
    byKind("callback_due").map((d) => [d.callbackId, d.at]),
    [
      ["retry", Date.parse("2026-12-24T00:01:10.000Z")],
      ["scheduled", Date.parse("2026-12-24T00:02:00.000Z")],
    ],
  );
  assert.equal(deadlines.some((d) => d.callbackId === "ordered"), false);
  assert.equal(deadlines.some((d) => d.callbackId === "done"), false);
  // Terminal calls and non-browser calls with softphone off/on are ignored.
  assert.equal(deadlines.some((d) => d.callId === "ended"), false);
  assert.equal(deadlines.some((d) => d.callId === "plain"), false);
  assert.equal(deadlines[0].kind, "ring_stream_timeout");
  assert.equal(nextDeadline(records).at, Date.parse("2026-12-24T00:00:20.000Z"));

  // With softphone off, browser-only deadlines disappear. Offer expiry stays
  // for every offered call (external-phone offers included): e4ad175 made the
  // engine expire all agent_ringing offers, not only browser audio ones.
  const off = callDeadlines({ ...records, settings: { softphone: false } });
  assert.equal(
    off.some((d) => d.kind === "ring_stream_timeout" && d.callId === "ring"),
    false,
  );
  assert.equal(
    off.some((d) => d.kind === "offer_timeout" && d.callId === "ring"),
    true,
    "offer expiry is kept when softphone is off",
  );
  assert.equal(off.some((d) => d.kind === "presence_grace"), true);
});

test("tick: queue max wait moves the caller to overflow and saves one event", async () => {
  const queues = QUEUES.map((queue) =>
    queue.id === "q_intake"
      ? { ...queue, max_wait_seconds: 60, overflow_queue_id: "q_referral" }
      : queue,
  );
  // No ready intake person, so the caller waits unoffered while referral staff
  // are signed in and the overflow line has room.
  const agents = AGENTS.map((agent) => ({
    ...agent,
    status: agent.id === "agt_luis" ? "Available" : "Away",
    skills: agent.skills.filter((entry) => entry.skill !== "intake" || agent.id !== "agt_luis"),
  }));
  const { center, store, setNow } = await openTickCenter({
    seed: { settings: { autoRing: false, softphone: false, mode: "demo" }, queues, agents },
  });
  await center.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550100", queue_id: "q_intake" },
  });
  const records = center.read();
  const callId = onlyCallId(records);
  const entered = Date.parse(records[`call:${callId}`].queue_entered_at);
  const dueAt = entered + 60_000;
  const deadline = nextDeadline(records);
  assert.equal(deadline.kind, "queue_max_wait");
  assert.equal(deadline.at, dueAt);

  // The first position clip plays at 10 s; once the relay reports it ended,
  // the caller is still waiting and the overdue move happens at max wait.
  const waitStart = Math.max(
    entered,
    Date.parse(records[`call:${callId}`].created_at),
  );
  const clipAt = waitStart + 10_000;
  setNow(clipAt);
  await center.submit({ type: "call.tick", now: clipAt });
  const clipRow = Object.values(center.read()).find(
    (row) => row.kind === "relay_control" && Array.isArray(row.body?.say) &&
      row.body.say.includes("position_1"),
  );
  assert.ok(clipRow);
  await center.submit({
    type: "relay.event",
    callId,
    event: "say_done",
    say_id: clipRow.body.say_id,
    reason: "ended",
    clips: clipRow.body.say,
  });
  assert.equal(center.read()[`call:${callId}`].say_active, false);

  const versionBefore = center.version;
  const early = await tick(center, dueAt - 1);
  assert.equal(early.ran, false);
  assert.deepEqual(early.due, []);
  assert.equal(early.nextAt, dueAt);
  assert.equal(center.version, versionBefore);
  assert.equal((await store.load()).version, versionBefore);

  setNow(dueAt);
  const ran = await tick(center, dueAt);
  assert.equal(ran.ran, true);
  assert.equal(ran.due.length, 1);
  assert.equal(ran.due[0].kind, "queue_max_wait");
  assert.equal(ran.result.moved.length, 1);
  assert.equal(ran.result.moved[0].to, "q_referral");
  assert.equal(center.version, versionBefore + 1);
  assert.equal(center.read()[`call:${callId}`].queue_id, "q_referral");
  assert.equal(ran.nextAt, null);
  assert.equal((await store.load()).version, versionBefore + 1);
});

test("tick: acceptance timeout requeues the caller and releases the agent", async () => {
  const { center, advance } = await openTickCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550100", queue_id: "q_intake" },
  });
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "cc-agent-1",
    options: { requireAcceptance: true },
  });
  const call = center.read()[`call:${callId}`];
  assert.equal(call.state, "agent_answered");
  assert.equal(call.acceptance_required, true);
  const started = Date.parse(call.acceptance_started_at);
  const dueAt = started + 30_000;
  assert.equal(nextDeadline(center.read()).at, dueAt);
  assert.equal(nextDeadline(center.read()).kind, "acceptance_timeout");

  advance(30_000);
  const ran = await tick(center, dueAt);
  assert.equal(ran.ran, true);
  assert.equal(ran.result.expired.length, 1);
  assert.equal(ran.result.expired[0].reason, "acceptance_timeout");
  const records = center.read();
  assert.equal(records[`call:${callId}`].state, "queued");
  assert.equal(records["agent:agt_maya"].status, "Available");
});

test("tick: presence grace clears at its stored deadline and a no-op tick saves nothing", async () => {
  const { center, store } = await openTickCenter();
  const empty = await tick(center, Date.now());
  assert.equal(empty.ran, false);
  assert.equal(empty.nextAt, null);
  assert.equal(center.version, 0);

  const until = Date.now() + 5000;
  await center.submit({ type: "call.setPresenceGraceUntil", until });
  assert.deepEqual(center.read()["presence:grace"], { until });
  assert.equal(nextDeadline(center.read()).kind, "presence_grace");

  const versionBefore = center.version;
  const early = await tick(center, until - 1);
  assert.equal(early.ran, false);
  assert.equal(center.version, versionBefore);

  const ran = await tick(center, until);
  assert.equal(ran.ran, true);
  assert.equal(ran.result.presenceGraceCleared, true);
  assert.equal(center.read()["presence:grace"], undefined);
  assert.equal(center.version, versionBefore + 1);
  assert.equal((await store.load()).version, versionBefore + 1);

  // Ticking again with nothing due does not save another turn.
  const again = await tick(center, until + 1);
  assert.equal(again.ran, false);
  assert.equal(center.version, versionBefore + 1);
});

test("ticker: starts, runs the due tick once and stops", async () => {
  const store = new MemoryStore({ records: seedCallRecords(SEED) });
  const center = await openCenter({
    store,
    plans: callPlans(),
    clock: () => Date.now(),
  });
  const results = [];
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const ticker = createTicker({
    center,
    clock: () => Date.now(),
    minDelayMs: 5,
    maxDelayMs: 50,
    onResult: (result) => {
      results.push(result);
      resolveDone(result);
    },
  });
  const until = Date.now() + 30;
  await center.submit({ type: "call.setPresenceGraceUntil", until });
  assert.equal(ticker.dueAt(), until);
  ticker.start();
  assert.equal(ticker.running, true);
  const result = await done;
  assert.equal(result.ran, true);
  assert.equal(result.result.presenceGraceCleared, true);
  assert.equal(center.read()["presence:grace"], undefined);
  assert.equal(ticker.dueAt(), null);
  ticker.stop();
  assert.equal(ticker.running, false);
  assert.equal(results.length >= 1, true);
});

const BROWSER_SEED = {
  settings: { autoRing: true, softphone: true, mode: "demo" },
};

async function browserCenter() {
  const opened = await openTickCenter({ seed: BROWSER_SEED });
  await opened.center.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: Date.now(),
  });
  await opened.center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  return opened;
}

test("tick: softphone offer and answer stream timeouts expire from stored times", async () => {
  // Offer timeout while ringing.
  const offered = await browserCenter();
  const offerCallId = onlyCallId(offered.center.read());
  const offerAt = Date.parse(offered.center.read()[`call:${offerCallId}`].offer_expires_at);
  const offerDeadline = nextDeadline(offered.center.read());
  assert.equal(offerDeadline.kind, "offer_timeout");
  assert.equal(offerDeadline.at, offerAt);
  offered.setNow(offerAt);
  const offerTick = await tick(offered.center, offerAt);
  assert.equal(offerTick.ran, true);
  assert.equal(
    offerTick.result.expired.some((item) => item.reason === "offer_timeout"),
    true,
  );
  assert.equal(offered.center.read()[`call:${offerCallId}`].state, "queued");

  // Answer stream timeout after the staff person answered.
  const answered = await browserCenter();
  const callId = onlyCallId(answered.center.read());
  await answered.center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  const call = answered.center.read()[`call:${callId}`];
  assert.equal(call.state, "agent_answered");
  assert.equal(call.stream_state, "starting");
  const streamAt = Date.parse(call.stream_expires_at);
  assert.equal(nextDeadline(answered.center.read()).kind, "stream_timeout");
  assert.equal(nextDeadline(answered.center.read()).at, streamAt);
  answered.setNow(streamAt);
  const streamTick = await tick(answered.center, streamAt);
  assert.equal(streamTick.ran, true);
  assert.equal(
    streamTick.result.expired.some((item) => item.reason === "stream_timeout"),
    true,
  );
});

test("tick: callback answer deadline, retry due and offer expiry all wake on stored times", async () => {
  const { center, setNow } = await openTickCenter();
  await center.submit({
    type: "callbacks:create",
    phone: "+12125550100",
    name: "Retry Caller",
    reason: "Retry after no answer",
    lineId: "q_intake",
  });
  const callbackKey = Object.keys(center.read()).find((key) => key.startsWith("callback:"));
  const callbackId = callbackKey.slice("callback:".length);
  await center.submit({ type: "callbacks:claim", callbackId, agentId: "agt_maya" });
  const callbackCallKey = Object.keys(center.read()).find(
    (key) => key.startsWith("call:") && center.read()[key]?.callback_id === callbackId,
  );
  assert.ok(callbackCallKey);
  const answerAt = Date.parse(center.read()[callbackCallKey].answer_deadline);
  assert.equal(nextDeadline(center.read()).kind, "callback_answer_timeout");
  assert.equal(nextDeadline(center.read()).at, answerAt);

  setNow(answerAt);
  const noAnswer = await tick(center, answerAt);
  assert.equal(noAnswer.ran, true);
  let callback = center.read()[callbackKey];
  assert.equal(callback.status, "pending");
  assert.equal(callback.last_error, "no_answer");
  assert.equal(callback.attempts, 1);
  assert.equal(callback.order_since, null);
  assert.equal(callback.offered_agent_id, null);
  const retryAt = Date.parse(callback.next_try_at);
  assert.equal(retryAt, answerAt + 300000);
  assert.equal(nextDeadline(center.read()).kind, "callback_due");
  assert.equal(nextDeadline(center.read()).at, retryAt);

  const early = await tick(center, retryAt - 1);
  assert.equal(early.ran, false);
  assert.equal(early.nextAt, retryAt);
  assert.equal(center.read()[callbackKey].order_since, null);

  setNow(retryAt);
  const due = await tick(center, retryAt);
  assert.equal(due.ran, true);
  callback = center.read()[callbackKey];
  assert.equal(callback.order_since, new Date(retryAt).toISOString());
  assert.equal(callback.offered_agent_id, "agt_maya");
  const offerAt = Date.parse(callback.offer_expires_at);
  assert.equal(nextDeadline(center.read()).kind, "callback_offer_timeout");
  assert.equal(nextDeadline(center.read()).at, offerAt);

  // A lapsed offer skips that person and offers the next ready intake person.
  setNow(offerAt);
  const missed = await tick(center, offerAt);
  assert.equal(missed.ran, true);
  assert.equal(
    missed.result.events.some((event) => event.type === "callback_offer_missed"),
    true,
  );
  callback = center.read()[callbackKey];
  assert.equal(callback.skipped_agent_ids.includes("agt_maya"), true);
  assert.equal(callback.offered_agent_id, "agt_luis");
  assert.ok(Date.parse(callback.offer_expires_at) > offerAt);
});

test("tick: staff lost deadline waits for retry_until and then returns the caller", async () => {
  const { center, setNow } = await browserCenter();
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({ type: "call.onStreamStarted", callId });
  assert.equal(center.read()[`call:${callId}`].state, "bridged");
  const lostAt = Date.now() + 5;
  await center.submit({ type: "call.onStaffLost", callId, userId: "agt_maya", at: lostAt });
  const call = center.read()[`call:${callId}`];
  const returnAt = Date.parse(call.staff_reconnect_expires_at);
  assert.equal(returnAt, lostAt + 45000);
  assert.equal(nextDeadline(center.read()).kind, "staff_reconnect_timeout");
  assert.equal(nextDeadline(center.read()).at, returnAt);

  // The relay could not be checked: wait an extra 30 s before acting, asking
  // again one second later.
  await center.submit({ type: "call.deferStaffReconnect", callId, now: returnAt });
  const retryUntil = Date.parse(center.read()[`call:${callId}`].staff_reconnect_retry_until);
  assert.equal(retryUntil, returnAt + 30000);
  assert.equal(
    Date.parse(center.read()[`call:${callId}`].staff_reconnect_next_check_at),
    returnAt + 1000,
  );
  assert.equal(nextDeadline(center.read()).at, returnAt + 1000);

  setNow(returnAt);
  const early = await tick(center, returnAt);
  assert.equal(early.ran, false);
  assert.equal(center.read()[`call:${callId}`].state, "bridged");

  setNow(retryUntil);
  const ran = await tick(center, retryUntil);
  assert.equal(ran.ran, true);
  assert.equal(
    ran.result.expired.some((item) => item.reason === "browser_lost_timeout"),
    true,
  );
  const after = center.read();
  assert.equal(after[`call:${callId}`].staff_reconnect_expires_at, null);
  assert.equal(after[`call:${callId}`].staff_reconnect_next_check_at, null);
});

test("ticker: failed relay retry waits 1 s and runs at most twice in a second", async () => {
  const { center } = await browserCenter();
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({ type: "call.onStreamStarted", callId });
  const lostAt = Date.now() - 46000;
  await center.submit({
    type: "call.onStaffLost",
    callId,
    userId: "agt_maya",
    at: lostAt,
  });
  assert.equal(center.read()[`call:${callId}`].state, "bridged");
  const runs = [];
  const ticker = createTicker({
    center,
    onResult: () => runs.push(Date.now()),
  });
  ticker.start();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  ticker.stop();
  assert.ok(runs.length >= 1, "first due tick ran");
  assert.ok(runs.length <= 2, `ticker ran ${runs.length} times in about a second`);
  assert.equal(center.read()[`call:${callId}`].state, "bridged");
});
