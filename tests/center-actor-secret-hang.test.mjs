import test from "node:test";
import assert from "node:assert/strict";
import { CenterActor, SenderActor } from "../lib/center/edge/center-actor.ts";
import { centerFetch, resetHostedConfigLog } from "../lib/center/edge/http.mjs";
import { signControlHeaders } from "../relay/src/contract.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";

const SECRET = "s".repeat(32);
const ENV_KEYS = [
  "CENTER_SECRET",
  "TELNYX_API_KEY",
  "APP_PUBLIC_URL",
  "SOFTPHONE_RELAY_URL",
  "CENTER_RELAY_URL",
  "CC_PERSON_LOGIN",
  "CC_TRANSFERS",
  "CC_BUSY_LINES",
  "CC_CALLBACKS",
  "COPY_OF_LIVE",
];

function withEnv(t, values) {
  const previous = {};
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  resetHostedConfigLog();
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    resetHostedConfigLog();
  });
}

function captureWarnings(t) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => {
    warnings.push(args);
  };
  t.after(() => {
    console.warn = original;
  });
  return warnings;
}

function memoryStorage() {
  const data = new Map();
  let alarm = null;
  const alarms = [];
  let deleted = 0;
  return {
    alarms,
    get deleted() {
      return deleted;
    },
    async get(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async put(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    async list({ prefix = "", limit = 1000, startAfter = null } = {}) {
      const entries = [...data.entries()]
        .filter(([key]) => key.startsWith(prefix) && (startAfter === null || key > startAfter))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, limit);
      return new Map(entries);
    },
    async transaction(fn) {
      return fn({
        get: async (key) => (data.has(key) ? data.get(key) : null),
        put: async (key, value) => {
          data.set(key, value);
        },
        delete: async (key) => {
          data.delete(key);
        },
      });
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(at) {
      alarm = at;
      alarms.push(at);
    },
    async deleteAlarm() {
      deleted += 1;
      alarm = null;
    },
  };
}

function actorCtx(t, storage) {
  let blocked = Promise.resolve();
  const ctx = {
    storage,
    broadcast() {},
    blockConcurrencyWhile(fn) {
      blocked = Promise.resolve().then(fn);
      t.after(() => blocked.catch(() => {}));
    },
  };
  return { ctx, blocked: () => blocked };
}

async function offeredBrowserRecords() {
  const now = Date.now();
  const store = new MemoryStore({
    records: seedCallRecords({
      settings: { autoRing: true, softphone: true, mode: "demo" },
    }),
  });
  const center = await openCenter({ store, plans: callPlans(), clock: () => now });
  for (const [agentId, tab] of [
    ["agt_maya", "tab-maya"],
    ["agt_luis", "tab-luis"],
  ]) {
    await center.submit({
      type: "call.setBrowserPresence",
      agentId,
      patch: { tab, ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now,
    });
  }
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const records = JSON.parse(JSON.stringify(center.read()));
  for (const key of Object.keys(records)) {
    if (key.startsWith("cmd:")) delete records[key];
  }
  const callKey = Object.keys(records).find((key) => key.startsWith("call:"));
  const call = records[callKey];
  // The caller stream already started while ringing, so Answer saves one
  // relay_control and one playback_stop (no stream_start needing a secret).
  call.stream_ring = true;
  call.stream_state = "started";
  call.stream_id = "stream-1";
  call.stream_started_at = new Date(now).toISOString();
  return { records, callId: call.id, agentId: call.offered_agent_id ?? "agt_maya" };
}

function signedPost(path, payload) {
  const raw = JSON.stringify(payload);
  const headers = signControlHeaders(SECRET, raw);
  return new Request(`https://cc-center.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
}

function within(promise, ms, label) {
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} waited for the secret`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

test("press and webhook do not wait for a hanging secret; sender defers, re-arms and sends once in order via ROOMS binding", async (t) => {
  withEnv(t, {
    CENTER_SECRET: SECRET,
    TELNYX_API_KEY: "function-key",
    APP_PUBLIC_URL: "https://site.example.test",
    SOFTPHONE_RELAY_URL: "https://relay.example.test",
    CENTER_RELAY_URL: "https://relay.example.test",
    CC_PERSON_LOGIN: "0",
    CC_TRANSFERS: "0",
    CC_BUSY_LINES: "0",
    COPY_OF_LIVE: "0",
  });
  const warnings = captureWarnings(t);
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    throw new Error("unexpected HTTP call");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const roomCalls = [];
  const rooms = {
    idFromName(room) {
      return {
        async applyControl(body) {
          roomCalls.push({ room: String(room), body });
          return { status: 200, body: { ok: true, v: body?.v ?? null } };
        },
      };
    },
  };

  let secretMode = "hang";
  const secretReads = [];
  const secrets = {
    get(name) {
      secretReads.push(name);
      if (secretMode === "hang") return new Promise(() => {});
      if (name === "TELNYX_API_KEY") return "recovered-key";
      return new Promise(() => {});
    },
  };

  const centerStorage = memoryStorage();
  const senderStorage = memoryStorage();
  const centerBox = actorCtx(t, centerStorage);
  const senderBox = actorCtx(t, senderStorage);
  const markResults = [];
  const kicked = [];

  const env = { SECRETS: secrets, ROOMS: rooms };
  const centerActor = new CenterActor(centerBox.ctx, env);
  const centerStub = {
    health: () => centerActor.health(),
    press: (args) => centerActor.press(args),
    submit: (event) => centerActor.submit(event),
    ask: (name, args) => centerActor.ask(name, args),
    changes: (since) => centerActor.changes(since),
    resync: () => centerActor.resync(),
    due: (now) => centerActor.due(now),
    beginSend: (id, now) => centerActor.beginSend(id, now),
    markResult: (id, outcome, now) => {
      markResults.push({ id, outcome });
      return centerActor.markResult(id, outcome, now);
    },
    work: (now) => centerActor.work(now),
    runDue: (now) => centerActor.runDue(now),
    read: () => centerActor.core?.read?.() ?? {},
  };
  const senderStub = {
    health: () => senderActor.health(),
    kick: () => {
      kicked.push(Date.now());
      return Promise.resolve();
    },
  };
  const senderActor = new SenderActor(senderBox.ctx, {
    SECRETS: secrets,
    ROOMS: rooms,
    CENTER: { idFromName: () => centerStub },
  });
  env.CENTER = { idFromName: () => centerStub };
  env.SENDER = { idFromName: () => senderStub };
  await centerBox.blocked();
  await senderBox.blocked();

  const { records, callId, agentId } = await offeredBrowserRecords();
  await within(
    centerActor.submit({ type: "app.bootstrap", records }),
    500,
    "bootstrap",
  );
  await centerActor.submit({
    type: "call.setBrowserPresence",
    agentId,
    patch: { tab: "tab-maya", ready: true, mic: "granted", epoch: "e1", seq: 2 },
    now: Date.now(),
  });
  assert.ok(secretReads.includes("TELNYX_API_KEY"), "the actor started a secret read");
  assert.equal(roomCalls.length, 0);

  const pressBody = {
    viewer: { id: "test-admin", kind: "operator", role: "admin" },
    action: "call:own",
    agentId,
    event: { type: "call.answerQueued", agentId, callId },
  };
  const pressResponse = await within(
    centerFetch(signedPost("/press", pressBody), env),
    500,
    "Answer press",
  );
  const pressReply = await pressResponse.json();
  assert.equal(pressResponse.status, 200, JSON.stringify(pressReply));
  assert.equal(pressReply.ok, true);
  assert.equal("sound" in (pressReply.result ?? {}), false, "sound is delivered separately");

  const recordsAfterAnswer = centerActor.core.read();
  const commandRows = Object.entries(recordsAfterAnswer)
    .filter(([key]) => key.startsWith("cmd:"))
    .map(([, row]) => row)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  assert.deepEqual(
    commandRows.map((row) => row.kind === "relay_control" ? "relay_control" : row.command),
    ["relay_control", "playback_stop"],
    "Answer saved its relay control and playback stop",
  );
  assert.equal(roomCalls.length, 1, "Answer sound reached the room");
  assert.equal(roomCalls[0].room, callId);
  assert.deepEqual(roomCalls[0].body, commandRows[0].body);
  assert.equal(commandRows[0].body.v, roomCalls[0].body.v);

  const webhookResponse = await within(
    centerFetch(
      signedPost("/submit", {
        event: { type: "call.setAgentStatus", agentId: "agt_luis", status: "Away" },
      }),
      env,
    ),
    500,
    "webhook submit",
  );
  assert.equal(webhookResponse.status, 200);
  assert.equal(await webhookResponse.json().then((body) => body.ok), true);
  assert.equal(centerActor.core.read()["agent:agt_luis"].status, "Away");
  const kicksBeforeSender = kicked.length;

  // No key yet: the sender leaves the rows due and untouched, and its alarm
  // stays armed for the next check.
  const alarmNow = Date.now();
  await within(senderActor.alarm(), 500, "deferred sender alarm");
  assert.equal(markResults.length, 0, "no row was claimed or marked");
  assert.equal(fetched.length, 0, "no HTTP send was attempted");
  assert.ok(
    senderStorage.alarms.at(-1) >= alarmNow + 30_000 &&
      senderStorage.alarms.at(-1) <= alarmNow + 30_500,
    "a deferred row backs off 30 s instead of waking every second",
  );
  assert.equal(senderStorage.deleted, 0);
  assert.equal((await centerActor.due(Date.now())).length, 2, "both rows are still due");

  // The key arrives (the relay secret still never answers). The next sender
  // alarm sends the saved relay control through the ROOMS binding, then the
  // playback stop, once each in saved order and with no HTTP or signature.
  secretMode = "key";
  const health = await senderActor.health();
  assert.deepEqual(health.missing, ["SOFTPHONE_RELAY_SECRET"]);
  const sendNow = Date.now();
  await within(senderActor.alarm(), 1000, "sender alarm after key arrives");
  assert.equal(markResults.length, 2, "both saved rows completed once");
  assert.deepEqual(
    markResults.map((entry) => entry.id),
    commandRows.map((row) => row.id),
    "relay control went before playback stop",
  );
  assert.equal(markResults.every((entry) => entry.outcome?.ok === true), true);
  assert.equal(roomCalls.length, 2, "the sender replayed the same room control once");
  assert.equal(roomCalls[1].room, callId);
  assert.deepEqual(roomCalls[1].body, commandRows[0].body);
  assert.equal(fetched.length, 0, "room control used the binding and no signed HTTP");
  assert.equal((await centerActor.due(sendNow)).length, 0, "no commands remain due");
  assert.equal(kicked.length, kicksBeforeSender, "sender did not re-wake itself");
  assert.ok(warnings.length >= 1, "hung secret failures were logged");
});
