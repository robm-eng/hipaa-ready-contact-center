import test from "node:test";
import assert from "node:assert/strict";
import { SenderActor } from "../lib/center/edge/center-actor.ts";

// Direct test of the hosted SenderActor settings cache: the first secret read
// fails at startup, the next turn six seconds later reads again and sends the
// saved command with the recovered key.
test("SenderActor retries a missing secret on the next turn after five seconds and sends the command", async (t) => {
  const savedEnv = {
    APP_PUBLIC_URL: process.env.APP_PUBLIC_URL,
    SOFTPHONE_RELAY_URL: process.env.SOFTPHONE_RELAY_URL,
    CC_PERSON_LOGIN: process.env.CC_PERSON_LOGIN,
    CC_TRANSFERS: process.env.CC_TRANSFERS,
    CC_BUSY_LINES: process.env.CC_BUSY_LINES,
    CC_CALLBACKS: process.env.CC_CALLBACKS,
  };
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  process.env.APP_PUBLIC_URL = "https://site.example.test";
  process.env.SOFTPHONE_RELAY_URL = "https://relay.example.test";
  process.env.CC_PERSON_LOGIN = "0";
  process.env.CC_TRANSFERS = "0";
  process.env.CC_BUSY_LINES = "0";
  process.env.CC_CALLBACKS = "0";
  t.after(() => {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let failKey = true;
  let secretReads = 0;
  const secretValues = {
    TELNYX_API_KEY: "recovered-key",
    SOFTPHONE_RELAY_SECRET: "relay-secret",
  };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization ?? null });
    return new Response(JSON.stringify({ data: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const rows = [];
  const markResults = [];
  const centerStub = {
    async due() {
      return [...rows];
    },
    async beginSend(id) {
      return rows.find((row) => row.id === id) ?? null;
    },
    async markResult(id, outcome) {
      const index = rows.findIndex((row) => row.id === id);
      const row = index >= 0 ? rows.splice(index, 1)[0] : { id };
      markResults.push({ id, outcome });
      return { ...row, phase: outcome?.ok ? "sent" : "failed" };
    },
    async ask(name) {
      if (name === "sendDeps") {
        return {
          liveReady: true,
          call: { id: "call-1", call_control_id: "cc-1" },
          legs: [],
          settings: {},
          knownNumbers: [],
        };
      }
      return {};
    },
    async submit() {
      return { ok: true };
    },
    async work() {
      return { hasCommands: rows.length > 0, hasHistory: false, nextAt: null };
    },
    read() {
      return {};
    },
  };
  const env = {
    SECRETS: {
      async get(name) {
        secretReads += 1;
        if (name === "TELNYX_API_KEY" && failKey) throw new Error("temporary secret failure");
        return secretValues[name];
      },
    },
    CENTER: {
      idFromName() {
        return centerStub;
      },
    },
  };
  let deletedAlarms = 0;
  let currentAlarm = null;
  const alarms = [];
  let blockPromise = Promise.resolve();
  const ctx = {
    blockConcurrencyWhile(fn) {
      blockPromise = Promise.resolve().then(fn);
    },
    storage: {
      async setAlarm(at) {
        alarms.push(at);
        currentAlarm = at;
      },
      async deleteAlarm() {
        deletedAlarms += 1;
        currentAlarm = null;
      },
      async getAlarm() {
        return currentAlarm;
      },
    },
  };

  const sender = new SenderActor(ctx, env);
  await blockPromise;
  const failedHealth = await sender.health();
  assert.equal(failedHealth.ok, false);
  assert.deepEqual(failedHealth.missing, ["TELNYX_API_KEY"]);
  const afterStartup = secretReads;

  now += 1_000;
  assert.deepEqual((await sender.health()).missing, ["TELNYX_API_KEY"]);
  assert.equal(secretReads, afterStartup, "no retry before five seconds");

  rows.push({
    id: "row-1",
    kind: "command",
    command: "hangup",
    commandId: "cmd-1",
    atMostOnce: true,
    params: { type: "hangup", callControlId: "cc-1", sessionId: "call-1" },
  });
  now += 5_000; // six seconds after startup, key still failing
  await sender.alarm();

  assert.equal(calls.length, 0, "the alarm did not send while the secret was still missing");
  assert.equal(markResults.length, 0, "the row was not claimed or failed");
  assert.equal(rows.length, 1, "the row is still due");
  // d58e02e changed deferred missing-secret rows to back off (30 s first
  // wait) instead of waking every second; this assertion still expected the
  // old 1 s backstop. The behavior under test — the alarm stays armed and the
  // recovered secret sends at the next kick — is unchanged.
  assert.equal(alarms.at(-1), now + 30_000, "the deferred alarm backs off 30 s");
  assert.equal(deletedAlarms, 0);
  assert.deepEqual((await sender.health()).missing, ["TELNYX_API_KEY"]);

  failKey = false;
  now += 5_000;
  const recoveredHealth = await sender.health();
  assert.equal(recoveredHealth.ok, true);
  assert.deepEqual(recoveredHealth.missing, []);
  assert.ok(recoveredHealth.secretReadFailures >= 1, "failed secret reads are counted");
  assert.ok(Number.isFinite(recoveredHealth.secretReadMs));
  now += 1_000;
  await sender.alarm();

  assert.equal(calls.length, 1, "the command was sent after the secret recovered");
  assert.equal(calls[0].auth, "Bearer recovered-key");
  assert.match(calls[0].url, /\/v2\/calls\/cc-1\/actions\/hangup$/);
  assert.equal(markResults.length, 1);
  assert.equal(markResults[0].outcome.ok, true);
  const finalHealth = await sender.health();
  assert.equal(finalHealth.ok, true);
  assert.deepEqual(finalHealth.missing, []);
  assert.equal(JSON.stringify(finalHealth).includes("recovered-key"), false);
  assert.equal(JSON.stringify(finalHealth).includes("relay-secret"), false);
  assert.equal(deletedAlarms, 1);
});

// The deferral backoff must not make a secret that appeared wait: the next
// scheduled kick reads the secret again and sends the row without a health
// call in between.
test("SenderActor uses a secret that appears at the next scheduled kick", async (t) => {
  const savedEnv = {
    APP_PUBLIC_URL: process.env.APP_PUBLIC_URL,
    SOFTPHONE_RELAY_URL: process.env.SOFTPHONE_RELAY_URL,
    CC_PERSON_LOGIN: process.env.CC_PERSON_LOGIN,
    CC_TRANSFERS: process.env.CC_TRANSFERS,
    CC_BUSY_LINES: process.env.CC_BUSY_LINES,
    CC_CALLBACKS: process.env.CC_CALLBACKS,
  };
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  process.env.APP_PUBLIC_URL = "https://site.example.test";
  process.env.SOFTPHONE_RELAY_URL = "https://relay.example.test";
  process.env.CC_PERSON_LOGIN = "0";
  process.env.CC_TRANSFERS = "0";
  process.env.CC_BUSY_LINES = "0";
  process.env.CC_CALLBACKS = "0";
  t.after(() => {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let failKey = true;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization ?? null });
    return new Response(JSON.stringify({ data: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const rows = [
    {
      id: "row-1",
      kind: "command",
      command: "hangup",
      commandId: "cmd-1",
      atMostOnce: true,
      params: { type: "hangup", callControlId: "cc-1", sessionId: "call-1" },
    },
  ];
  const centerStub = {
    async due() {
      return [...rows];
    },
    async beginSend(id) {
      return rows.find((row) => row.id === id) ?? null;
    },
    async markResult(id, outcome) {
      const index = rows.findIndex((row) => row.id === id);
      const row = index >= 0 ? rows.splice(index, 1)[0] : { id };
      return { ...row, phase: outcome?.ok ? "sent" : "failed" };
    },
    async ask(name) {
      if (name === "sendDeps") {
        return {
          liveReady: true,
          call: { id: "call-1", call_control_id: "cc-1" },
          legs: [],
          settings: {},
          knownNumbers: [],
        };
      }
      return {};
    },
    async submit() {
      return { ok: true };
    },
    async work() {
      return { hasCommands: rows.length > 0, hasHistory: false, nextAt: null };
    },
    read() {
      return {};
    },
  };
  const alarms = [];
  let currentAlarm = null;
  let blockPromise = Promise.resolve();
  const ctx = {
    blockConcurrencyWhile(fn) {
      blockPromise = Promise.resolve().then(fn);
    },
    storage: {
      async setAlarm(at) {
        alarms.push(at);
        currentAlarm = at;
      },
      async deleteAlarm() {
        currentAlarm = null;
      },
      async getAlarm() {
        return currentAlarm;
      },
    },
  };
  const sender = new SenderActor(ctx, {
    SECRETS: {
      async get(name) {
        if (name === "TELNYX_API_KEY" && failKey) throw new Error("temporary secret failure");
        return name === "TELNYX_API_KEY" ? "recovered-key" : "relay-secret";
      },
    },
    CENTER: { idFromName: () => centerStub },
  });
  await blockPromise;
  const failed = await sender.health();
  assert.deepEqual(failed.missing, ["TELNYX_API_KEY"]);

  now += 6_000;
  await sender.alarm();
  assert.equal(calls.length, 0, "the row waits while the secret is missing");
  assert.equal(alarms.at(-1), now + 30_000, "the row is deferred 30 s");
  assert.equal(rows.length, 1, "the row stays due");

  failKey = false; // the secret appears; no health call is made
  now = alarms.at(-1);
  await sender.alarm();
  assert.equal(calls.length, 1, "the next kick sends the row with the appeared secret");
  assert.equal(calls[0].auth, "Bearer recovered-key");
  assert.equal(rows.length, 0, "the row was sent");
});
