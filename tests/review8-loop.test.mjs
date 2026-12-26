import test from "node:test";
import assert from "node:assert/strict";
import { CenterActor, SenderActor } from "../lib/center/edge/center-actor.ts";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { withEnv, memoryStorage, actorCtx, secrets, centerStub } from "./helpers/review8-helpers.mjs";
import { createRealActors, pendingCallback, seedRecords } from "./helpers/center-actor-harness.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

function withClock(t, start = NOW) {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  t.after(() => {
    Date.now = realNow;
  });
  return {
    get now() {
      return now;
    },
    set now(value) {
      now = value;
    },
    plus(ms) {
      now += ms;
      return now;
    },
  };
}

function silenceWarn(t) {
  const original = console.warn;
  console.warn = () => {};
  t.after(() => {
    console.warn = original;
  });
}

test("review8: CenterActor constructor loads state and arms the earliest stored deadline without running due work", async (t) => {
  withEnv(t);
  withClock(t);
  const records = seedCallRecords({
    settings: { autoRing: true, mode: "demo", softphone: false },
  });
  records["presence:grace"] = { until: NOW - 1_000 };
  records["call:call_ivr"] = {
    id: "call_ivr",
    state: "ivr",
    direction: "inbound",
    queue_id: "q_intake",
    created_at: iso(NOW - 5_000),
    updated_at: iso(NOW - 5_000),
    ivr_stuck_at: iso(NOW + 60_000),
  };
  const storage = memoryStorage({ records, version: 1 });
  const box = actorCtx(t, storage);
  new CenterActor(box.ctx, { SECRETS: secrets() });
  await box.blocked();
  assert.equal(storage.control.data.has("r:presence:grace"), true, "init must not run due tick work");
  assert.equal(storage.control.data.get("__center_version"), 1, "init must not commit Center changes");
  assert.equal(await storage.getAlarm(), NOW + 1_000, "overdue deadline is armed at the 1 s minimum");

  // A future stored deadline keeps its exact time.
  const futureRecords = seedCallRecords({
    settings: { autoRing: true, mode: "demo", softphone: false },
  });
  futureRecords["presence:grace"] = { until: NOW + 30_000 };
  futureRecords["call:call_ivr"] = records["call:call_ivr"];
  const futureStorage = memoryStorage({ records: futureRecords, version: 2 });
  const futureBox = actorCtx(t, futureStorage);
  new CenterActor(futureBox.ctx, { SECRETS: secrets() });
  await futureBox.blocked();
  assert.equal(await futureStorage.getAlarm(), NOW + 30_000, "future deadline keeps exact time");
  assert.equal(futureStorage.control.data.get("__center_version"), 2);
});

test("review8: repeated submits keep an overdue alarm and due work runs within 3 s", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "1", CC_CALLBACKS: "1" },
  });
  t.after(() => world.close());
  const records = seedRecords({ callbacks: [], at: NOW - 20_000 });
  const cb = pendingCallback("c1", NOW - 20_000);
  cb.scheduled_at = iso(NOW - 10_000);
  records["callback:c1"] = cb;
  const startedAt = world.platform.now;
  await world.centerActor.submit({ type: "app.bootstrap", internal: true, records });

  let orderedAt = null;
  for (let elapsed = 0; elapsed <= 30_000; elapsed += 300) {
    await world.platform.runUntil(startedAt + elapsed);
    const { records: after } = await world.centerActor.changes(0);
    const row = after["callback:c1"];
    if (row?.order_since && orderedAt === null) orderedAt = world.platform.now;
    if (elapsed < 30_000) {
      await world.centerActor.submit({ type: "app.bootstrap", internal: true, records: {} });
    }
  }
  assert.notEqual(orderedAt, null, "the overdue callback was ordered");
  assert.ok(
    orderedAt - startedAt <= 3_000,
    `due work ran ${orderedAt - startedAt} ms after the first submit, within 3 s`,
  );
  assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
});

test("review8: callback answer deadline only exists where its handler runs (busy lines on)", async (t) => {
  withClock(t);
  const { callDeadlines } = await import("../lib/center/tick.mjs");
  const records = seedCallRecords({
    settings: { autoRing: true, mode: "demo", softphone: false },
  });
  records["callback:cb_answer"] = {
    id: "cb_answer",
    phone: "+12125550112",
    name: "Test Caller",
    reason: "Asked for a callback",
    status: "calling",
    queue_id: "q_intake",
    skill: "intake",
    agent_id: "agt_maya",
    call_id: "call_cb_answer",
    claimed_at: iso(NOW - 60_000),
    started_at: iso(NOW - 60_000),
    created_at: iso(NOW - 60_000),
    updated_at: iso(NOW - 60_000),
  };
  records["call:call_cb_answer"] = {
    id: "call_cb_answer",
    direction: "outbound",
    state: "ringing",
    callback_id: "cb_answer",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    from_number: "+12028675300",
    to_number: "+12125550112",
    caller_number: "+12028675300",
    destination_number: "+12125550112",
    created_at: iso(NOW - 60_000),
    updated_at: iso(NOW - 60_000),
    answer_deadline: iso(NOW - 5_000),
  };

  withEnv(t, { CC_BUSY_LINES: "0" });
  assert.deepEqual(
    callDeadlines(records, NOW).filter((d) => d.kind === "callback_answer_timeout"),
    [],
    "busy lines off has no callback answer deadline without a handler",
  );
  const offStorage = memoryStorage({ records, version: 5 });
  const offBox = actorCtx(t, offStorage);
  new CenterActor(offBox.ctx, { SECRETS: secrets() });
  await offBox.blocked();
  assert.equal(await offStorage.getAlarm(), null, "no alarm loops for a handlerless deadline");

  withEnv(t, { CC_BUSY_LINES: "1", CC_CALLBACKS: "1" });
  assert.equal(
    callDeadlines(records, NOW).filter((d) => d.kind === "callback_answer_timeout").length,
    1,
    "busy lines on has the callback answer deadline",
  );
  const onStorage = memoryStorage({ records: structuredClone(records), version: 5 });
  const onBox = actorCtx(t, onStorage);
  const onActor = new CenterActor(onBox.ctx, { SECRETS: secrets() });
  await onBox.blocked();
  await onActor.alarm();
  assert.notEqual(onActor.core.read()["callback:cb_answer"].status, "calling", "handler runs with deadline");
});

test("review8: expired callback offer with busy lines off is visible and claimable by any staff", async (t) => {
  withEnv(t, { CC_BUSY_LINES: "0" });
  withClock(t);
  const { openCenter } = await import("../lib/center/center.mjs");
  const { MemoryStore } = await import("../lib/center/store.mjs");
  const { callPlans } = await import("../lib/center/calls.mjs");
  const { createClient } = await import("../lib/center/client.mjs");
  const { authorize } = await import("../lib/center/people.mjs");
  const records = seedCallRecords({
    settings: { autoRing: true, mode: "demo", softphone: false },
  });
  records["person:person_luis"] = {
    id: "person_luis",
    username: "luis.user",
    display_name: "Luis Ortega",
    role: "agent",
    staff_id: "agt_luis",
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: iso(NOW - 1000),
    updated_at: iso(NOW - 1000),
  };
  records["session:sess_luis"] = {
    id: "sess_luis",
    user_id: "person_luis",
    created_at: iso(NOW - 1000),
    expires_at: iso(NOW + 12 * 60 * 60 * 1000),
    idle_at: iso(NOW - 1000),
    revoked_at: null,
  };
  const callback = {
    id: "cb_offer",
    phone: "+12125550111",
    name: "Test Caller",
    reason: "Asked for a callback",
    status: "pending",
    queue_id: "q_intake",
    skill: "intake",
    offered_agent_id: "agt_maya",
    offer_expires_at: iso(NOW - 5_000),
    order_since: iso(NOW - 60_000),
    waiting_since: iso(NOW - 120_000),
    created_at: iso(NOW - 120_000),
    updated_at: iso(NOW - 120_000),
  };
  records["callback:cb_offer"] = callback;
  const store = new MemoryStore({ records });
  const center = await openCenter({ store, plans: callPlans(), clock: () => NOW });
  const client = createClient({ center });
  const luisView = client.read({ role: "agent", agentId: "agt_luis" });
  const seen = luisView.snapshot.callbacks.find((row) => row.id === "cb_offer");
  assert.ok(seen, "Luis sees the expired-offer callback");
  assert.equal(seen.offered_agent_id ?? null, null, "stale offer is not shown to Luis");
  assert.equal(seen.offer_expires_at ?? null, null, "stale offer expiry is not shown to Luis");

  const allowed = authorize(
    records,
    { type: "callbacks:claim", session_id: "sess_luis", agentId: "agt_luis", callbackId: "cb_offer" },
    NOW,
  );
  assert.equal(allowed.allow, true, `Luis may claim: ${allowed.reason ?? ""}`);
  await center.submit({ type: "callbacks:claim", callbackId: "cb_offer", agentId: "agt_luis" });
  assert.equal(center.read()["callback:cb_offer"].agent_id, "agt_luis", "Luis claimed the callback");

  // A live future offer still belongs to the offered agent only.
  const liveRecords = structuredClone(records);
  liveRecords["callback:cb_offer"].offered_agent_id = "agt_maya";
  liveRecords["callback:cb_offer"].offer_expires_at = iso(NOW + 30_000);
  const liveStore = new MemoryStore({ records: liveRecords });
  const liveCenter = await openCenter({ store: liveStore, plans: callPlans(), clock: () => NOW });
  const liveLuis = createClient({ center: liveCenter }).read({ role: "agent", agentId: "agt_luis" });
  assert.equal(liveLuis.snapshot.callbacks.some((row) => row.id === "cb_offer"), false, "live offer hidden");
  const denied = authorize(
    liveRecords,
    { type: "callbacks:claim", session_id: "sess_luis", agentId: "agt_luis", callbackId: "cb_offer" },
    NOW,
  );
  assert.equal(denied.allow, false, "live offer cannot be claimed by another person");
});

test("review8: hosted sender missing-secret defer loops alarms every second with due rows", async (t) => {
  withEnv(t);
  const clock = withClock(t);
  silenceWarn(t);
  const row = {
    id: "row-1",
    kind: "command",
    command: "hangup",
    commandId: "cmd-1",
    atMostOnce: true,
    params: { type: "hangup", callControlId: "cc-1", sessionId: "call-1" },
  };
  const center = centerStub({
    async due() {
      return [row];
    },
    async work() {
      return { hasCommands: true, hasHistory: false, nextAt: null };
    },
  });
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const sender = new SenderActor(box.ctx, {
    SECRETS: secrets({ TELNYX_API_KEY: "", SOFTPHONE_RELAY_SECRET: "relay-secret" }),
    CENTER: { idFromName: () => center },
  });
  await sender.health();
  for (let i = 0; i < 60; i += 1) {
    clock.plus(1_000);
    await sender.alarm();
  }
  assert.ok(storage.alarms.length <= 5, `expected secret-defer backoff, got ${storage.alarms.length} alarms in 60 s`);
});

test("review8: deferred rows back off to 5 min, log once, and send at once when the secret appears", async (t) => {
  withEnv(t);
  const clock = withClock(t);
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warns.push(args);
  };
  t.after(() => {
    console.warn = originalWarn;
  });
  const row = {
    id: "row-1",
    kind: "command",
    command: "hangup",
    commandId: "cmd-1",
    atMostOnce: true,
    params: { type: "hangup", callControlId: "cc-1", sessionId: "call-1" },
  };
  const marked = [];
  const center = centerStub({
    async due() {
      return marked.length === 0 ? [row] : [];
    },
    async work() {
      return { hasCommands: marked.length === 0, hasHistory: false, nextAt: null };
    },
    async beginSend(id) {
      return { ...row, id };
    },
    async markResult(id, outcome) {
      marked.push({ id, outcome });
      return { ok: true, rowAfter: null };
    },
  });
  const values = { TELNYX_API_KEY: "", SOFTPHONE_RELAY_SECRET: "relay-secret" };
  const secretStore = {
    async get(name) {
      return values[name] ?? "";
    },
  };
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const sender = new SenderActor(box.ctx, {
    SECRETS: secretStore,
    CENTER: { idFromName: () => center },
  });
  await sender.health();
  await sender.alarm();
  assert.equal(marked.length, 0, "deferred row is not sent without the secret");
  assert.equal(storage.alarms.at(-1), clock.now + 30_000, "first defer waits 30 s");
  const deferWarns = () =>
    warns.filter((args) => String(args[0] ?? "").includes("sender_rows_deferred"));
  assert.equal(deferWarns().length, 1, "defer reason logged once");
  assert.match(JSON.stringify(deferWarns()[0]), /TELNYX_API_KEY/);

  for (const nextWait of [60_000, 120_000, 240_000, 300_000, 300_000]) {
    const at = storage.alarms.at(-1);
    clock.now = at;
    await sender.alarm();
    assert.equal(storage.alarms.at(-1), at + nextWait, `defer backoff moves to ${nextWait}`);
  }
  assert.equal(deferWarns().length, 1, "same defer reason is not logged again");

  values.TELNYX_API_KEY = "now-present";
  clock.now = await storage.getAlarm();
  await sender.alarm();
  assert.equal(marked.length, 1, "row sent at the next look when the secret appears");
  assert.equal(await storage.getAlarm(), null, "sent row leaves no alarm");
});

test("sender sends at once with complete expired settings while the background secret read hangs", async (t) => {
  withEnv(t);
  const clock = withClock(t);
  silenceWarn(t);
  const row = {
    id: "row-1",
    kind: "command",
    command: "hangup",
    commandId: "cmd-1",
    atMostOnce: true,
    params: { type: "hangup", callControlId: "cc-1", sessionId: "call-1" },
  };
  const marked = [];
  const center = centerStub({
    async due() {
      return marked.length === 0 ? [row] : [];
    },
    async work() {
      return { hasCommands: marked.length === 0, hasHistory: false, nextAt: null };
    },
    async beginSend(id) {
      return { ...row, id };
    },
    async markResult(id, outcome) {
      marked.push({ id, outcome });
      return { ok: true, rowAfter: null };
    },
  });
  const values = { TELNYX_API_KEY: "test-key", SOFTPHONE_RELAY_SECRET: "relay-secret" };
  let hang = false;
  let reads = 0;
  const secretStore = {
    get(name) {
      reads += 1;
      if (hang) return new Promise(() => {});
      return Promise.resolve(values[name] ?? "");
    },
  };
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const sender = new SenderActor(box.ctx, {
    SECRETS: secretStore,
    CENTER: { idFromName: () => center },
  });
  const health = await sender.health();
  assert.equal(health.ok, true, "settings start complete");
  const readsBefore = reads;
  clock.plus(5 * 60 * 1000 + 1_000);
  hang = true;
  const started = performance.now();
  await sender.alarm();
  const elapsed = performance.now() - started;
  assert.equal(marked.length, 1, "the row goes out with complete settings");
  assert.ok(elapsed < 80, `alarm must not wait for a hanging secret read (took ${elapsed} ms)`);
  assert.ok(reads > readsBefore, "a background refresh was started");
});
