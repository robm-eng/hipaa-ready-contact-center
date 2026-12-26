import test from "node:test";
import assert from "node:assert/strict";
import { CenterActor, SenderActor } from "../lib/center/edge/center-actor.ts";
import { centerFetch } from "../lib/center/edge/http.mjs";
import { signControlHeaders } from "../relay/src/contract.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { importLegacy } from "../lib/center/import-legacy.mjs";
import {
  changeoverPollDelay,
  CHANGEOVER_REQUEST_POLL_MS,
  CHANGEOVER_REQUEST_SLOW_POLL_MS,
} from "../lib/center/changeover-requests.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { requestCallback } from "../lib/lines.mjs";
import { callingCallbackIsLive } from "../lib/center/release-calls.mjs";
import { callbacksView } from "../components/lines/view.mjs";
import { withEnv, memoryStorage, actorCtx, secrets, centerStub } from "./review8-helpers.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SECRET = "s".repeat(32);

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

function throwingDb(message) {
  const queries = [];
  return {
    queries,
    prepare(sql) {
      return {
        bind() {
          return {
            async all() {
              queries.push(sql);
              throw new Error(message);
            },
            async run() {
              queries.push(sql);
              throw new Error(message);
            },
          };
        },
      };
    },
    async batch() {
      queries.push("batch");
      throw new Error(message);
    },
  };
}

function legacyBatch({ calls = [], legs = [], callbacks = [] }) {
  const entry = (results = []) => ({ results, meta: { changes: 0 } });
  return async () => {
    const out = Array.from({ length: 13 }, () => entry([]));
    out[2] = entry(calls.map((call) => ({ data: JSON.stringify(call) })));
    out[3] = entry(legs.map((leg) => ({ data: JSON.stringify(leg) })));
    out[4] = entry(callbacks.map((callback) => ({ data: JSON.stringify(callback) })));
    return out;
  };
}

function legacyEngineCall() {
  const engine = createCallEngine();
  engine.updateSettings({ autoRing: true, softphone: false, mode: "demo" });
  const created = engine.enqueueInbound({
    caller_number: "+12125550100",
    destination_number: "+12028675300",
    queue_id: "q_intake",
  }).call;
  const snapshot = engine.snapshot();
  const call = { ...snapshot.calls.find((row) => row.id === created.id) };
  const legs = snapshot.legs.filter((leg) => leg.work_item_id === call.id);
  return { call, legs };
}

test("review8: idle changeover poll slows to 5 minutes after the first hour", async (t) => {
  withEnv(t);
  const start = NOW;
  assert.equal(CHANGEOVER_REQUEST_POLL_MS, 15_000);
  assert.equal(CHANGEOVER_REQUEST_SLOW_POLL_MS, 5 * 60_000);
  assert.equal(changeoverPollDelay({ now: start, startedAt: start }), 15_000);
  assert.equal(changeoverPollDelay({ now: start + 59 * 60_000, startedAt: start }), 15_000);
  assert.equal(changeoverPollDelay({ now: start + 60 * 60_000, startedAt: start }), 5 * 60_000);
  // A row seen later resets the 15 s window for an hour.
  const rowAt = start + 2 * 60 * 60_000;
  assert.equal(
    changeoverPollDelay({ now: rowAt + 30 * 60_000, startedAt: start, lastRowAt: rowAt }),
    15_000,
  );
  assert.equal(
    changeoverPollDelay({ now: rowAt + 60 * 60_000, startedAt: start, lastRowAt: rowAt }),
    5 * 60_000,
  );
  // After the first hour, fake-clock alarms are 5 minutes apart (12/hour).
  let at = start + 60 * 60_000;
  let alarms = 0;
  const end = at + 60 * 60_000;
  while (at < end) {
    at += changeoverPollDelay({ now: at, startedAt: start });
    alarms += 1;
  }
  assert.equal(alarms, 12);
});

test("review8: recording minute hook backs off when SQL fails", async (t) => {
  withEnv(t);
  const clock = withClock(t);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  t.after(() => {
    console.warn = originalWarn;
  });
  const db = throwingDb("no such table: call_recordings");
  const center = centerStub();
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const sender = new SenderActor(box.ctx, {
    SECRETS: secrets(),
    DB: db,
    CENTER: { idFromName: () => center },
  });
  await sender.health();
  const end = clock.now + 30 * 60 * 1000;
  for (let i = 0; i < 30; i += 1) {
    if (clock.now > end) break;
    await sender.alarm();
    const next = await storage.getAlarm();
    if (next === null) break;
    clock.now = next;
  }
  const inWindow = storage.alarms.filter((at) => at <= end).length;
  assert.ok(inWindow <= 5, `expected recording retry backoff, got ${inWindow} alarms in 30 min`);
  assert.ok(storage.alarms.length <= 5, `expected recording retry backoff, got ${storage.alarms.length} alarms`);
  const minuteWarnings = warnings.filter((args) =>
    String(args[0] ?? "").startsWith("recording_minute"),
  );
  assert.equal(minuteWarnings.length, 1, "repeated SQL failure logs once per state change");
  assert.match(String(minuteWarnings[0]?.[1]?.message ?? ""), /call_recordings/);
  assert.equal(typeof minuteWarnings[0]?.[1]?.status, "number");
});

test("review8: alarm handler catches a transient storage error and re-arms with backoff", async (t) => {
  withEnv(t);
  const clock = withClock(t);
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const actor = new CenterActor(box.ctx, { SECRETS: secrets() });
  await box.blocked();
  storage.control.failDeleteAlarm = true;
  clock.plus(1_000);
  await assert.doesNotReject(() => actor.alarm());
  assert.ok(Number(await storage.getAlarm()) > clock.now, "alarm handler re-arms with backoff");
});

test("review8: /press resyncs after a failed platform flush", async (t) => {
  withEnv(t, { CENTER_SECRET: SECRET, TELNYX_API_KEY: "function-key" });
  withClock(t);
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const actor = new CenterActor(box.ctx, { SECRETS: secrets() });
  await box.blocked();
  let resyncs = 0;
  const stub = {
    async press() {
      throw new Error("ActorOutputGateError");
    },
    async resync() {
      resyncs += 1;
      return actor.resync();
    },
  };
  const raw = JSON.stringify({
    viewer: { id: "test-admin", kind: "admin", role: "admin" },
    action: "call:own",
    agentId: "agt_maya",
    event: { type: "call.setAgentStatus", agentId: "agt_maya", status: "Available" },
  });
  const headers = signControlHeaders(SECRET, raw);
  const req = new Request("https://cc-center.test/press", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
  const res = await centerFetch(req, { CENTER: { idFromName: () => stub } });
  assert.equal(res.status, 500);
  assert.equal(resyncs, 1, "/press resyncs Center memory after flush failure");

  let presses = 0;
  let goodResyncs = 0;
  const goodStub = {
    async press() {
      presses += 1;
      return { ok: true };
    },
    async resync() {
      goodResyncs += 1;
      return {};
    },
  };
  const goodReq = new Request("https://cc-center.test/press", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
  const good = await centerFetch(goodReq, { CENTER: { idFromName: () => goodStub } });
  assert.equal(good.status, 200);
  assert.equal(presses, 1, "good /press path makes exactly one trip");
  assert.equal(goodResyncs, 0, "good /press path does not resync");
});

test("review8: legacy calling callback becomes failed with a readable reason", async (t) => {
  withEnv(t);
  const clock = withClock(t);
  const callback = {
    id: "cb_stale_calling",
    phone: "+14155550181",
    name: "Jordan Alvarez",
    reason: "Asked for a callback",
    status: "calling",
    source_call_id: "call_that_ended_before_changeover",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    skill: "intake",
    created_at: iso(NOW - 300_000),
    updated_at: iso(NOW - 200_000),
  };
  const records = await importLegacy(NOW, { batch: legacyBatch({ callbacks: [callback] }), env: process.env });
  const imported = records["callback:cb_stale_calling"];
  assert.equal(imported?.status, "failed");
  assert.match(imported?.last_error ?? "", /old system was still calling/i);
  assert.equal(imported?.call_id, null);
  const storage = memoryStorage({ records, version: 1 });
  const box = actorCtx(t, storage);
  const actor = new CenterActor(box.ctx, { SECRETS: secrets() });
  await box.blocked();
  clock.now = NOW + 3_600_000;
  await actor.alarm();
  const after = actor.core.read()["callback:cb_stale_calling"];
  assert.equal(after?.status, "failed", "stale calling callback stays failed for staff");
  assert.match(after?.last_error ?? "", /old system was still calling/i);
  const queues = Object.entries(records)
    .filter(([key]) => key.startsWith("queue:"))
    .map(([, queue]) => queue);
  const next = requestCallback(
    { queues, calls: [], callbacks: [after], agents: [] },
    {
      phone: callback.phone,
      name: "Jordan Alvarez",
      reason: "New request",
      lineId: callback.queue_id,
      source: "staff",
      now: NOW + 3_600_000,
    },
  );
  assert.notEqual(next.duplicate, true, "failed old callback does not block a new callback");
  assert.notEqual(next.callback?.id, callback.id);
  const view = callbacksView({ queues, calls: [], callbacks: [after] }, { now: NOW });
  const row = view.rows.find((item) => item.id === callback.id);
  assert.match(row?.meta ?? "", /old system was still calling/i, "staff see the plain reason");
});

test("review8: a calling callback is live when either its source_call_id or its call_id is live", async (t) => {
  withEnv(t);
  const live = {
    id: "call_live",
    state: "bridged",
    created_at: iso(NOW - 10_000),
    updated_at: iso(NOW - 10_000),
  };
  const ended = {
    id: "call_ended",
    state: "ended",
    ended_at: iso(NOW - 10_000),
    updated_at: iso(NOW - 10_000),
  };
  const callback = {
    id: "cb_both",
    status: "calling",
    source_call_id: "call_live",
    call_id: "call_ended",
  };
  assert.equal(
    callingCallbackIsLive({ "call:call_live": live, "call:call_ended": ended }, callback),
    true,
    "the old missed call is still live",
  );
  assert.equal(
    callingCallbackIsLive(
      { "call:call_live": ended, "call:call_ended": live },
      { ...callback, source_call_id: "call_ended", call_id: "call_live" },
    ),
    true,
    "the running call is still live",
  );
  assert.equal(
    callingCallbackIsLive(
      { "call:call_live": ended, "call:call_ended": ended },
      { ...callback, source_call_id: "call_ended", call_id: "call_live" },
    ),
    false,
    "both calls ended",
  );
});

test("review8: imported legacy ringing external-phone call never expires", async (t) => {
  withEnv(t);
  const clock = withClock(t);
  const { call, legs } = legacyEngineCall();
  call.state = "agent_ringing";
  call.agent_id = null;
  call.offered_agent_id = "agt_maya";
  call.offer_expires_at = iso(NOW - 5_000);
  delete call.staff_audio;
  call.updated_at = iso(NOW - 5_000);
  const records = await importLegacy(NOW, { batch: legacyBatch({ calls: [call], legs }), env: process.env });
  const key = `call:${call.id}`;
  assert.equal(records[key]?.state, "agent_ringing");
  const storage = memoryStorage({ records, version: 1 });
  const box = actorCtx(t, storage);
  const actor = new CenterActor(box.ctx, { SECRETS: secrets() });
  await box.blocked();
  clock.now = NOW + 3_600_000;
  await actor.alarm();
  const after = actor.core.read()[key];
  assert.notEqual(after?.state, "agent_ringing", "ringing legacy call must not stay stuck forever");
});

test("review8: imported queued call gets no offer or deadline with busy lines off", async (t) => {
  withEnv(t, { SOFTPHONE: "0" });
  const clock = withClock(t);
  const { call, legs } = legacyEngineCall();
  call.state = "queued";
  call.agent_id = null;
  call.offered_agent_id = null;
  call.queue_id = "q_intake";
  call.queue_entered_at = iso(NOW - 10_000);
  call.updated_at = iso(NOW - 10_000);
  const records = await importLegacy(NOW, { batch: legacyBatch({ calls: [call], legs }), env: process.env });
  const key = `call:${call.id}`;
  const storage = memoryStorage({ records, version: 1 });
  const box = actorCtx(t, storage);
  const actor = new CenterActor(box.ctx, { SECRETS: secrets() });
  await box.blocked();
  clock.now = NOW + 3_600_000;
  await actor.alarm();
  const after = actor.core.read()[key];
  const alarm = await storage.getAlarm();
  assert.ok(
    after?.offered_agent_id || after?.state !== "queued" || alarm !== null,
    "queued call must be offered or keep a deadline",
  );
});
