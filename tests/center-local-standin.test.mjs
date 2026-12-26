import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ActorOutputGateError,
  createFakeClock,
  createLocalRuntime,
  createLocalCenter,
} from "../lib/center/edge/local.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { summarizeRecordSet } from "../lib/center/edge/transfer-records.mjs";
import { defaultEnv } from "../lib/env-default.mjs";
import { signControlHeaders } from "../relay/src/contract.mjs";

// These tests drive the Center door, actor sender and record transfer with
// internal events and direct seeds, not person sessions; pin sign-in off so
// their promise holds in both suites.
process.env.CC_PERSON_LOGIN = "0";

async function tempFile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-local-standin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "root.json");
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("local stand-in: one actor runs methods one after another through awaits", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(10_000);
  const runtime = createLocalRuntime({ file, clock: clock.now, timers: clock });
  const order = [];
  let release = null;
  const a = runtime.define("a", ({ storage }) => ({
    async slow(label) {
      order.push(`${label}:start`);
      await new Promise((resolve) => {
        release = resolve;
      });
      await storage.put("last", label);
      order.push(`${label}:end`);
      return label;
    },
    async quick() {
      order.push("quick");
      return await storage.get("last");
    },
  }));

  const first = a.call("slow", "first");
  const second = a.call("quick");
  await tick();
  await tick();
  assert.deepEqual(order, ["first:start"], "second method waited for the first including its await");
  release();
  assert.equal(await first, "first");
  assert.equal(await second, "first");
  assert.deepEqual(order, ["first:start", "first:end", "quick"]);
  runtime.close();
});

test("local stand-in: actors share one file root and a turn flushes atomically, or fails after return", async (t) => {
  const file = await tempFile(t);
  const runtime = createLocalRuntime({ file });
  const a = runtime.define("a", ({ storage }) => ({
    async write(key, value) {
      await storage.put(key, value);
      return { wrote: value };
    },
    async boom(key, value) {
      await storage.put(key, value);
      throw new Error("plan failed");
    },
    async read(key) {
      return await storage.get(key);
    },
  }));
  const b = runtime.define("b", ({ storage }) => ({
    async readOwn(key) {
      return await storage.get(key);
    },
    async writeOwn(key, value) {
      await storage.put(key, value);
    },
  }));
  assert.deepEqual(await a.call("write", "k", 1), { wrote: 1 });
  await b.call("writeOwn", "own", "yes");
  assert.equal(await b.call("readOwn", "own"), "yes");

  // A turn that throws commits nothing.
  await assert.rejects(a.call("boom", "k", 2), /plan failed/);
  assert.equal(await a.call("read", "k"), 1);

  // Every actor lives in the same file root; a fresh runtime sees both.
  runtime.close();
  const onDisk = JSON.parse(await readFile(file, "utf8"));
  assert.equal(onDisk.actors.a.data.k, 1);
  assert.equal(onDisk.actors.b.data.own, "yes");
  const fresh = createLocalRuntime({ file });
  const freshA = fresh.define("a", ({ storage }) => ({
    async read(key) {
      return await storage.get(key);
    },
  }));
  assert.equal(await freshA.call("read", "k"), 1);
  fresh.close();

  // A post-commit flush failure surfaces as ActorOutputGateError with .cause;
  // durable storage stays behind while the actor's memory has moved on.
  const runtime3 = createLocalRuntime({ file });
  const cause = Object.assign(new Error("flush disk full"), { code: "EIO" });
  let handlerReturned = false;
  const a3 = runtime3.define("a", ({ storage }) => ({
    async write(key, value) {
      await storage.put(key, value);
      handlerReturned = true;
      return { wrote: value };
    },
    async peek(key) {
      return await storage.get(key);
    },
  }));
  runtime3.failNextFlush("a", cause);
  await assert.rejects(a3.call("write", "k", 99), (error) => {
    assert.ok(error instanceof ActorOutputGateError);
    assert.equal(error.cause, cause);
    return true;
  });
  assert.equal(handlerReturned, true, "the flush failed after the method had returned");
  assert.equal(await a3.call("peek", "k"), 1, "durable storage kept the old value");
  const after = JSON.parse(await readFile(file, "utf8"));
  assert.equal(after.actors.a.data.k, 1, "the file was not changed by the failed flush");
  runtime3.close();
});

test("local stand-in: an alarm fires up to 1 s late and can be replaced", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(50_000);
  const runtime = createLocalRuntime({
    file,
    clock: clock.now,
    timers: clock,
    alarmLatenessMs: 1000,
  });
  const fired = [];
  const a = runtime.define("a", ({ storage }) => ({
    async arm(when) {
      await storage.setAlarm(when);
    },
    async disarm() {
      await storage.deleteAlarm();
    },
    alarm() {
      fired.push(clock.now());
    },
  }));
  await a.call("arm", 55_000);
  await clock.advance(5_000);
  assert.deepEqual(fired, [], "not early");
  await clock.advance(999);
  assert.deepEqual(fired, []);
  await clock.advance(1);
  assert.deepEqual(fired, [56_000], "fires at most 1 s late");
  assert.equal(await a.storage.getAlarm(), null, "the fired alarm is consumed");

  // Replacing an alarm before it fires drops the old timer.
  await a.call("arm", 60_000);
  await a.call("arm", 70_000);
  await clock.advance(14_000);
  assert.deepEqual(fired, [56_000]);
  await clock.advance(1_000);
  assert.deepEqual(fired, [56_000, 71_000]);
  runtime.close();
});

async function offeredLocalCenter(t, options = {}) {
  const file = await tempFile(t);
  const clock = createFakeClock(Date.now());
  const savedRelay = process.env.CENTER_RELAY_URL;
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  let local;
  try {
    local = createLocalCenter({
      file,
      clock: clock.now,
      timers: clock,
      autoAlarm: true,
      secret: "test-secret",
      ...options,
    });
  } finally {
    if (savedRelay === undefined) delete process.env.CENTER_RELAY_URL;
    else process.env.CENTER_RELAY_URL = savedRelay;
  }
  t.after(() => local.close());
  await local.centerActor.call("submit", {
    type: "app.bootstrap",
    records: seedCallRecords({
      settings: { autoRing: true, softphone: true, mode: "demo" },
    }),
  });
  for (const [agentId, tab] of [
    ["agt_maya", "tab-maya"],
    ["agt_luis", "tab-luis"],
  ]) {
    await local.centerActor.call("submit", {
      type: "call.setBrowserPresence",
      agentId,
      patch: { tab, ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now: clock.now(),
    });
  }
  await local.centerActor.call("submit", {
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const records = (await local.core.changes(0)).records;
  const call = Object.entries(records)
    .filter(([key]) => key.startsWith("call:"))
    .map(([, value]) => value)[0];
  return { local, clock, callId: call.id, offeredAgent: call.offered_agent_id, file };
}

async function callRecordOf(local, callId) {
  const records = (await local.core.changes(0)).records;
  return records[`call:${callId}`] ?? null;
}

async function offeredAgentOf(local, callId) {
  const call = await callRecordOf(local, callId);
  return call?.offered_agent_id ?? null;
}

test("center alarm: submit sets the earliest deadline alarm and the next person is offered", async (t) => {
  const { local, clock, callId, offeredAgent } = await offeredLocalCenter(t);
  assert.equal(offeredAgent, "agt_maya");
  const call = await callRecordOf(local, callId);
  const offerAt = Date.parse(call.offer_expires_at);
  assert.equal(
    await local.centerStorage.getAlarm(),
    offerAt,
    "submit sets Center's alarm in the same turn",
  );
  await clock.advance(offerAt + 1_000 - clock.now());
  assert.equal(await offeredAgentOf(local, callId), "agt_luis");
});

test("center alarm lost: sender overdue backstop calls center.runDue and offers the next person", async (t) => {
  const { local, clock, callId, offeredAgent } = await offeredLocalCenter(t);
  assert.equal(offeredAgent, "agt_maya");
  const call = await callRecordOf(local, callId);
  const offerAt = Date.parse(call.offer_expires_at);
  await local.centerStorage.deleteAlarm();
  assert.equal(await local.centerStorage.getAlarm(), null);
  await clock.advance(offerAt + 2_500 - clock.now());
  assert.equal(
    await offeredAgentOf(local, callId),
    "agt_maya",
    "nothing ticks until the sender backstop runs",
  );
  await local.senderOnce(clock.now());
  assert.equal(await offeredAgentOf(local, callId), "agt_luis");
});

function answerCommand(sessionId = "c1") {
  return {
    command: "answer",
    callId: sessionId,
    params: { type: "answer", sessionId, callControlId: `cc-${sessionId}` },
  };
}

test("kick: submit handler sends at once and replies before the send finishes", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(1_000_000_000_000);
  const started = [];
  let releaseSend = null;
  let releasedByTimer = false;
  let realTimer = null;
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
    plans: {
      "test.cmd": (state, event) => ({ commands: event.commands ?? [], result: { ok: true } }),
    },
    execute: async (row) => {
      started.push({ id: row.id, at: clock.now() });
      await new Promise((resolve) => {
        releaseSend = resolve;
        realTimer = setTimeout(() => {
          releasedByTimer = true;
          resolve();
        }, 200);
      });
      return { ok: true };
    },
  });
  t.after(() => {
    if (realTimer) clearTimeout(realTimer);
    releaseSend?.();
    local.close();
  });
  const body = JSON.stringify({ event: { type: "test.cmd", commands: [answerCommand()] } });
  const response = await local.server.fetch(
    new Request("http://local/submit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signControlHeaders("test-secret", body, Math.floor(clock.now() / 1000)),
      },
      body,
    }),
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  assert.equal(releasedByTimer, false, "the handler replied without waiting for the send");
  for (let i = 0; i < 50 && started.length === 0; i += 1) await Promise.resolve();
  assert.equal(started.length, 1, "kick started the send now, not through an alarm");
  assert.equal(started[0].at, clock.now());
  clearTimeout(realTimer);
  releaseSend();
});

test("alarm: Center alarm tells Sender to ensure an alarm one second out (one-way)", async (t) => {
  const file = await tempFile(t);
  const start = 1_000_000_000_000;
  const clock = createFakeClock(start);
  const started = [];
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    autoAlarm: true,
    secret: "test-secret",
    plans: {
      "call.tick": () => ({
        changes: { "presence:grace": null },
        commands: [answerCommand()],
        result: { ok: true },
      }),
    },
    execute: async (row) => {
      started.push({ id: row.id, at: clock.now() });
      return { ok: true };
    },
  });
  t.after(() => local.close());
  const until = start + 5_000;
  await local.centerActor.call("submit", { type: "call.setPresenceGraceUntil", until });
  assert.equal(await local.centerStorage.getAlarm(), until);
  await clock.advance(until + 1_000 - clock.now());
  for (let i = 0; i < 100 && started.length === 0; i += 1) await Promise.resolve();
  // Note 16/17 replaced the old immediate Center kick with ensureAlarm:
  // Center only tells the Sender, and the Sender's own alarm runs 1 s out.
  assert.equal(started.length, 0, "Center alarm does not wait for or start the sender");
  assert.equal(await local.senderStorage.getAlarm(), until + 2_000, "Sender alarm set 1 s out");
  await clock.advance(2_000);
  for (let i = 0; i < 100 && started.length === 0; i += 1) await Promise.resolve();
  assert.equal(started.length, 1, "Sender alarm sent the row");
  assert.equal(started[0].at, until + 3_000, "fired at the stored alarm plus the stand-in lateness");
});

test("kick: the backstop alarm is set first, so a sender stopped right after kick still sends the row once", async (t) => {
  const file = await tempFile(t);
  const start = 1_000_000_000_000;
  const clock = createFakeClock(start);
  const plans = {
    "test.cmd": (state, event) => ({ commands: event.commands ?? [], result: { ok: true } }),
  };
  const command = {
    command: "speak",
    callId: "c1",
    atMostOnce: false,
    params: { type: "speak", sessionId: "c1" },
  };
  const first = createLocalCenter({
    file,
    secret: "test-secret",
    clock: clock.now,
    timers: clock,
    plans,
    execute: () => new Promise(() => {}),
  });
  await first.centerActor.call("submit", { type: "test.cmd", commands: [command] });
  await first.senderActor.call("kick");
  assert.equal(
    await first.senderStorage.getAlarm(),
    start + 1000,
    "the alarm is saved before kick returns, alongside the run",
  );
  // The sender dies right after kick: stop the runtime before its run can finish.
  first.close();

  const sent = [];
  const second = createLocalCenter({
    file,
    secret: "test-secret",
    clock: clock.now,
    timers: clock,
    autoAlarm: true,
    alarmLatenessMs: 1000,
    plans,
    execute: async (row) => {
      sent.push(row.id);
      return { ok: true };
    },
  });
  t.after(() => second.close());
  for (let i = 0; i < 20 && (await second.senderStorage.getAlarm()) !== start + 1000; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await second.senderStorage.getAlarm(), start + 1000, "the stored alarm survived the stop");
  await clock.advance(2_000);
  assert.deepEqual(sent, ["cmd_1"], "the alarm brought the due row out");
  await clock.advance(5_000);
  assert.deepEqual(sent, ["cmd_1"], "the row went out once");
});

test("hosted SenderActor.kick sets the backstop alarm before starting the run", () => {
  const source = readFileSync(
    new URL("../lib/center/edge/center-actor.ts", import.meta.url),
    "utf8",
  );
  const body = /async kick\(\): Promise<void> \{([\s\S]*?)\n  \}/.exec(source);
  assert.ok(body, "SenderActor.kick is present");
  const setAlarm = body[1].indexOf("setAlarm");
  const run = body[1].indexOf("runAndArm");
  assert.ok(setAlarm >= 0, "kick sets the backstop alarm");
  assert.ok(run > setAlarm, "kick sets the alarm before starting the run");
  assert.doesNotMatch(body[1], /await this\.runAndArm/, "kick returns before the run ends");
});

function alarmLogEntries(captured) {
  return captured
    .map((args) => {
      for (const arg of args) {
        if (typeof arg !== "string") continue;
        try {
          return JSON.parse(arg);
        } catch {}
      }
      return null;
    })
    .filter(Boolean);
}

test("local alarm parity: Center alarm catches, logs and re-arms with backoff like the hosted actor", async (t) => {
  const file = await tempFile(t);
  const start = 1_700_000_000_000;
  const clock = createFakeClock(start);
  const captured = [];
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    autoAlarm: false,
    secret: "test-secret",
    logs: { warn: (...args) => captured.push(args) },
  });
  t.after(() => local.close());

  let fail = true;
  local.core.alarm = async (now) => {
    if (fail) {
      throw Object.assign(new Error("boom"), { status: 503, code: "BACKOFF_TEST" });
    }
    return { ran: true, version: 0, nextAt: null, stalled: [], commandIds: [], now };
  };
  await local.centerActor.call("alarm", clock.now());
  assert.equal(await local.centerStorage.getAlarm(), start + 1000, "center first backoff");
  await local.centerActor.call("alarm", clock.now());
  assert.equal(await local.centerStorage.getAlarm(), start + 2000, "center doubled backoff");
  fail = false;
  await local.centerActor.call("alarm", clock.now());
  assert.equal(await local.centerStorage.getAlarm(), null, "center success cleared alarm");
  fail = true;
  await local.centerActor.call("alarm", clock.now());
  assert.equal(await local.centerStorage.getAlarm(), start + 1000, "center backoff reset on success");

  const row = alarmLogEntries(captured).find((entry) => entry.msg === "center_alarm_failed");
  assert.ok(row, "center_alarm_failed logged");
  assert.equal(row.message, "boom");
  assert.equal(row.status, 503);
  assert.equal(row.code, "BACKOFF_TEST");
});

test("local alarm parity: Sender alarm catches, logs and re-arms with backoff like the hosted actor", async (t) => {
  const file = await tempFile(t);
  const start = 1_700_000_000_000;
  const fake = createFakeClock(start);
  let poisonNextClock = false;
  const clock = () => {
    if (poisonNextClock) {
      poisonNextClock = false;
      return NaN;
    }
    return fake.now();
  };
  const captured = [];
  const local = createLocalCenter({
    file,
    clock,
    timers: fake,
    autoAlarm: false,
    secret: "test-secret",
    logs: { warn: (...args) => captured.push(args) },
  });
  t.after(() => local.close());

  // An invalid turn time makes runOnce reject, like a failing sender run.
  poisonNextClock = true;
  await local.senderActor.call("alarm");
  assert.equal(await local.senderStorage.getAlarm(), start + 1000, "sender first backoff");
  poisonNextClock = true;
  await local.senderActor.call("alarm");
  assert.equal(await local.senderStorage.getAlarm(), start + 2000, "sender doubled backoff");
  await local.senderActor.call("alarm");
  assert.equal(await local.senderStorage.getAlarm(), null, "sender success cleared alarm");
  poisonNextClock = true;
  await local.senderActor.call("alarm");
  assert.equal(await local.senderStorage.getAlarm(), start + 1000, "sender backoff reset on success");

  const row = alarmLogEntries(captured).find((entry) => entry.msg === "sender_alarm_failed");
  assert.ok(row, "sender_alarm_failed logged");
  assert.match(row.message, /finite number/);
});

test("local alarm parity: Center alarm tells Sender to ensure an alarm when rows wait (one-way)", async (t) => {
  const file = await tempFile(t);
  const start = 1_700_000_000_000;
  const clock = createFakeClock(start);
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    autoAlarm: false,
    autoSender: false,
    secret: "test-secret",
    plans: {
      "test.cmd": (state, event) => ({
        commands: event.commands ?? [],
        result: { ok: true },
      }),
    },
    execute: async () => ({ ok: true }),
  });
  t.after(() => local.close());

  const calls = [];
  const originalCall = local.senderActor.call.bind(local.senderActor);
  local.senderActor.call = (name, ...args) => {
    calls.push(name);
    return originalCall(name, ...args);
  };

  await local.centerActor.call("alarm", clock.now());
  assert.deepEqual(calls, [], "no waiting rows: Center does not wake or ask Sender");

  await local.centerActor.call("submit", {
    type: "test.cmd",
    commands: [
      {
        command: "speak",
        callId: "c1",
        atMostOnce: false,
        params: { type: "speak", sessionId: "c1" },
      },
    ],
  });
  await local.senderStorage.setAlarm(start + 30_000);
  calls.length = 0;
  // Note 16/17 changed this from "Center asks hasAlarm then kicks" to the
  // one-way path: Center only tells ensureAlarm without waiting, and Sender
  // keeps an existing alarm or sets one second out. The old hasAlarm/kick
  // assertions asserted the two-actor wait that is now forbidden.
  await local.centerActor.call("alarm", clock.now());
  assert.ok(calls.includes("ensureAlarm"), "Center told Sender to ensure an alarm");
  assert.ok(!calls.includes("kick"), "sender already armed: Center does not kick");
  assert.ok(!calls.includes("hasAlarm"), "Center never asks Sender whether it is armed");
  await local.senderActor.call("health");
  assert.equal(await local.senderStorage.getAlarm(), start + 30_000, "sender alarm left alone");

  await local.senderStorage.deleteAlarm();
  calls.length = 0;
  await local.centerActor.call("alarm", clock.now());
  assert.ok(calls.includes("ensureAlarm"), "Center tells Sender to ensure an alarm again");
  assert.ok(!calls.includes("hasAlarm"), "Center never waits for Sender to answer");
  await local.senderActor.call("health");
  assert.equal(await local.senderStorage.getAlarm(), start + 1000, "unarmed sender gets a 1 s alarm");
  await local.senderIdle();
});

async function settle(check, tries = 100) {
  for (let i = 0; i < tries; i += 1) {
    if (check()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return Boolean(check());
}

test("one general sender: slow hangup on A does not delay B's Answer", async (t) => {
  const file = await tempFile(t);
  const start = 1_000_000_000_000;
  const clock = createFakeClock(start);
  const started = [];
  let releaseA = null;
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
    plans: {
      "test.cmd": (state, event) => ({ commands: event.commands ?? [], result: { ok: true } }),
    },
    execute: async (row) => {
      started.push({ id: row.id, callId: row.callId, command: row.command });
      if (row.callId === "cA" && row.command === "hangup") {
        await new Promise((resolve) => {
          releaseA = resolve;
        });
      }
      return { ok: true };
    },
  });
  t.after(() => {
    releaseA?.();
    local.close();
  });
  const command = (callId, name) => ({
    command: name,
    callId,
    params: { type: name, sessionId: callId, callControlId: `cc-${callId}` },
  });
  const submit = async (commands) => {
    const body = JSON.stringify({ event: { type: "test.cmd", commands } });
    const response = await local.server.fetch(
      new Request("http://local/submit", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signControlHeaders("test-secret", body, Math.floor(clock.now() / 1000)),
        },
        body,
      }),
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  await submit([command("cA", "hangup")]);
  assert.equal(await settle(() => started.length === 1), true, "A hangup started");

  await submit([command("cB", "answer")]);
  assert.equal(
    await settle(() => started.some((entry) => entry.callId === "cB")),
    true,
    "B Answer went out while A hangup was still held",
  );
  assert.equal(
    started.filter((entry) => entry.callId === "cA").length,
    1,
    "A's slow hangup was not sent twice by overlapping runs",
  );

  releaseA();
  assert.equal(await settle(() => started.length === 2), true);
});

async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return Boolean(check());
}

function signedLocalPost(local, clock, secret, pathname, body) {
  const raw = JSON.stringify(body);
  return local.server.fetch(
    new Request(`http://local${pathname}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signControlHeaders(secret, raw, Math.floor(clock.now() / 1000)),
      },
      body: raw,
    }),
  );
}

test("stand-in timing: Answer tells the room at once in one save and the sender still owns the row", async (t) => {
  const secret = "timing-secret";
  const events = [];
  const executed = [];
  const rooms = {
    idFromName(room) {
      return {
        applyControl(body) {
          events.push({ type: "room", room, body });
          return { status: 200, body: { ok: true, v: body?.v ?? null } };
        },
      };
    },
  };
  const { local, clock, callId, offeredAgent } = await offeredLocalCenter(t, {
    secret,
    saveMs: 40,
    hopMs: 10,
    rooms,
    execute: async (row) => {
      events.push({ type: "execute", id: row.id, kind: row.kind });
      executed.push(row);
      return { ok: true };
    },
  });
  const savesBefore = local.stats.saves;
  const response = await signedLocalPost(local, clock, secret, "/submit", {
    event: { type: "call.answerQueued", agentId: offeredAgent, callId },
  });
  const reply = await response.json();
  events.push({ type: "reply" });
  assert.equal(response.status, 200);
  assert.equal(reply.ok, true);
  assert.equal("sound" in (reply.result ?? {}), false, "sound was taken out of the reply");
  assert.equal(local.stats.saves - savesBefore, 1, "one save before the reply");

  const room = events.find((entry) => entry.type === "room");
  assert.ok(room, "the room got the Answer sound");
  assert.equal(room.room, callId);
  assert.equal(events.some((entry) => entry.type === "execute"), false, "the sender had done nothing before the reply");
  assert.ok(
    events.findIndex((entry) => entry.type === "room") < events.findIndex((entry) => entry.type === "reply"),
    "the room saw the sound before the reply",
  );

  const records = local.core.read();
  const row = Object.entries(records)
    .filter(([key]) => key.startsWith("cmd:"))
    .map(([, value]) => value)
    .find((item) => item.kind === "relay_control" && item.callId === callId);
  assert.ok(row, "saved relay_control row");
  assert.deepEqual(room.body, row.body);
  assert.equal(room.body.v, row.v);

  assert.equal(
    await waitFor(() => events.some((entry) => entry.type === "execute" && entry.kind === "relay_control")),
    true,
    "the sender later brought the same relay_control row",
  );
  await local.senderIdle();
  const sent = executed.filter((item) => item.kind === "relay_control");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, row.id);
  assert.deepEqual(sent[0].body, row.body);
  assert.equal(sent[0].v, row.v);
  assert.ok(
    events.findIndex((entry) => entry.type === "reply") <
      events.findIndex((entry) => entry.type === "execute"),
    "the sender ran after the reply",
  );
});

test("stand-in timing: Answer does not wait for a blocked room; the sender is the safety net", async (t) => {
  const secret = "timing-secret";
  const events = [];
  let releaseRoom = null;
  const rooms = {
    idFromName(room) {
      return {
        applyControl(body) {
          events.push({ type: "room", room, body });
          return new Promise((resolve) => {
            releaseRoom = () => resolve({ status: 200, body: { ok: true, v: body?.v ?? null } });
          });
        },
      };
    },
  };
  const center = await offeredLocalCenter(t, {
    secret,
    saveMs: 40,
    hopMs: 10,
    rooms,
    execute: async (row) => {
      events.push({ type: "execute", id: row.id, kind: row.kind, row });
      return { ok: true };
    },
  });
  const startedAt = performance.now();
  const response = await signedLocalPost(center.local, center.clock, secret, "/submit", {
    event: { type: "call.answerQueued", agentId: center.offeredAgent, callId: center.callId },
  });
  const reply = await response.json();
  const elapsed = performance.now() - startedAt;
  events.push({ type: "reply" });
  assert.equal(response.status, 200);
  assert.equal(reply.ok, true);
  assert.equal("sound" in (reply.result ?? {}), false);
  assert.ok(elapsed < 130, `Answer answered without waiting for the room (${elapsed.toFixed(1)} ms)`);
  assert.ok(reply.timing.sound < 50, `front sound time is the tell only (${reply.timing.sound} ms)`);
  const room = events.find((entry) => entry.type === "room");
  assert.ok(room, "front told the room at once");
  assert.ok(
    events.findIndex((entry) => entry.type === "room") < events.findIndex((entry) => entry.type === "reply"),
    "the room call started before the reply",
  );
  assert.equal(
    await waitFor(() => events.some((entry) => entry.type === "execute" && entry.kind === "relay_control")),
    true,
    "the sender brought the sound after the reply",
  );
  await center.local.senderIdle();
  const sent = events.find((entry) => entry.type === "execute" && entry.kind === "relay_control");
  assert.equal(sent.row.callId, center.callId);
  assert.deepEqual(sent.row.body, room.body);
  assert.equal(sent.row.v, room.body.v);
  assert.ok(
    events.findIndex((entry) => entry.type === "reply") <
      events.findIndex((entry) => entry.type === "execute"),
    "the sender delivery happened after the reply",
  );
  releaseRoom?.();
});

test("stand-in: an Answer press does not wait for a blocked room and the sender still sends the row", async (t) => {
  const secret = "press-secret";
  const events = [];
  let releaseRoom = null;
  const { local, clock, callId, offeredAgent } = await offeredLocalCenter(t, {
    secret,
    saveMs: 40,
    hopMs: 10,
    rooms: {
      idFromName(room) {
        return {
          applyControl(body) {
            events.push({ type: "room", room, body });
            return new Promise((resolve) => {
              releaseRoom = () => resolve({ status: 200, body: { ok: true, v: body?.v ?? null } });
            });
          },
        };
      },
    },
    execute: async (row) => {
      events.push({ type: "execute", id: row.id, kind: row.kind, row });
      return { ok: true };
    },
  });
  const viewer = { id: "op_admin", name: "Operator", role: "admin", agentId: null };
  const startedAt = performance.now();
  const response = await signedLocalPost(local, clock, secret, "/press", {
    viewer,
    agentId: offeredAgent,
    event: { type: "call.answerQueued", callId },
  });
  const reply = await response.json();
  const elapsed = performance.now() - startedAt;
  events.push({ type: "reply" });
  assert.equal(response.status, 200, JSON.stringify(reply));
  assert.equal(reply.ok, true);
  assert.ok(elapsed < 130, `Answer press did not wait for the room (${elapsed.toFixed(1)} ms)`);
  assert.ok(reply.timing.sound < 50, `press sound time is the tell only (${reply.timing.sound} ms)`);
  assert.ok(events.some((entry) => entry.type === "room" && entry.room === callId));
  assert.equal(
    await waitFor(() => events.some((entry) => entry.type === "execute" && entry.kind === "relay_control")),
    true,
    "the sender brought the saved Answer row after the reply",
  );
  await local.senderIdle();
  const records = (await local.core.changes(0)).records;
  assert.equal(records[`call:${callId}`]?.agent_id, offeredAgent);
  const row = Object.values(records).find(
    (item) => item?.kind === "relay_control" && item.callId === callId && item.phase === "sent",
  );
  assert.ok(row, "the sender marked the Answer row sent");
  releaseRoom?.();
});

test("stand-in: a press on a call wakes no per-call actor", async (t) => {
  const secret = "press-secret";
  const rooms = [];
  const { local, clock, callId, offeredAgent, file } = await offeredLocalCenter(t, {
    secret,
    saveMs: 40,
    hopMs: 10,
    rooms: {
      idFromName(room) {
        return {
          applyControl(body) {
            rooms.push({ room, body });
            return { status: 200, body: { ok: true, v: body?.v ?? null } };
          },
        };
      },
    },
    execute: async () => ({ ok: true }),
  });
  const viewer = { id: "op_admin", name: "Operator", role: "admin", agentId: null };
  const response = await signedLocalPost(local, clock, secret, "/press", {
    viewer,
    agentId: offeredAgent,
    event: { type: "call.answerQueued", callId },
  });
  const reply = await response.json();
  assert.equal(response.status, 200);
  assert.equal(reply.ok, true);
  assert.equal("sound" in (reply.result ?? {}), false, "sound was taken out of the press reply");
  assert.equal(rooms.length, 1, "the press sound went straight to the room");
  assert.equal(rooms[0].room, callId);

  await waitFor(() => local.stats.hops >= 2);
  await local.senderIdle();
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(stored.actors).sort(), ["center", "sender"]);
  assert.equal(stored.actors[`sender:${callId}`], undefined);
  assert.equal(local.senderActor.name, "sender");
});

test("knownNumbers: shared sendDeps refuses a hosted sender dial before any Telnyx lookup", async (t) => {
  const aiNumber = "+12021234523";
  const lookups = [];
  const dials = [];
  const client = {
    async findPhoneNumber(number) {
      lookups.push(number);
      return {
        data: [{ phone_number: number, connection_name: "ai-assistant-qa" }],
      };
    },
    async dial(body) {
      dials.push(body);
      return { data: { call_control_id: "cc_should_not_dial" } };
    },
  };
  const previousKey = process.env.TELNYX_API_KEY;
  process.env.TELNYX_API_KEY = "test-key-known-numbers";
  t.after(() => {
    if (previousKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = previousKey;
  });
  const clock = createFakeClock(1_000_000_000_000);
  const file = await tempFile(t);
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
    plans: {
      "test.dial": () => ({
        commands: [
          {
            command: "dial",
            callId: "call_known",
            params: {
              type: "dial",
              sessionId: "call_known",
              callControlId: null,
              role: "agent",
              to: aiNumber,
              clientState: { role: "agent", sessionId: "call_known" },
            },
          },
        ],
        result: { ok: true },
      }),
    },
    execute: async (row) => {
      const deps = await local.core.ask("sendDeps", { callId: row.callId });
      return executeSavedCommand(row, {
        client: deps?.liveReady ? client : null,
        call: deps?.call ?? null,
        legs: deps?.legs ?? [],
        settings: deps?.settings ?? {},
        liveReady: Boolean(deps?.liveReady),
        knownNumbers: deps?.knownNumbers ?? [],
      });
    },
  });
  t.after(() => local.close());
  await local.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records: {
      settings: {
        connectionId: "conn-live-1",
        fromNumber: "+13125550100",
        knownNumbers: [{ phone_number: aiNumber, connection_name: "ai-assistant-qa" }],
      },
    },
  });
  const deps = await local.core.ask("sendDeps", { callId: "call_known" });
  assert.equal(deps.liveReady, true, "the shared sendDeps reported liveReady");
  assert.equal(deps.knownNumbers.length, 1, "the shared sendDeps returned knownNumbers");

  const submitted = await local.centerActor.call("submit", { type: "test.dial" });
  assert.equal(submitted.result?.ok, true);
  await local.senderOnce(clock.now());
  const row = local.core.read()["cmd:cmd_1"];
  assert.equal(row.phase, "failed");
  assert.equal(row.error, "STAFF_PHONE_AI_ASSISTANT");
  assert.deepEqual(lookups, [], "the known AI-assistant number refused before a lookup");
  assert.deepEqual(dials, [], "no dial was placed");
});

function pendingHistoryFixture() {
  const finishedAt = 1_700_000_000_000;
  const at = new Date(finishedAt).toISOString();
  return {
    settings: { autoRing: false, softphone: false, mode: "demo" },
    "history:call_hist_done": {
      id: "call_hist_done",
      finishedAt,
      call: {
        id: "call_hist_done",
        direction: "inbound",
        state: "ended",
        queue_id: "q_intake",
        agent_id: "agt_maya",
        caller_number: "+14155550181",
        caller_label: "Jordan Alvarez",
        contact_id: "con_jordan",
        created_at: new Date(finishedAt - 60_000).toISOString(),
        connected_at: new Date(finishedAt - 50_000).toISOString(),
        ended_at: at,
        disposition: "Resolved",
      },
      legs: [
        {
          id: "leg_hist_done",
          work_item_id: "call_hist_done",
          call_control_id: "cc_hist_done",
          leg_role: "customer",
          state: "ended",
        },
      ],
    },
    "history:audit:000001": {
      id: "audit:000001",
      kind: "audit",
      finishedAt,
      audit: {
        userId: "person_admin",
        role: "admin",
        action: "user.created",
        resource: "new.user",
        detail: "Created first admin user new.user",
        at,
      },
    },
  };
}

function fakeHistoryStore() {
  const rows = new Map();
  const writes = [];
  let failRead = false;
  const clone = (value) => JSON.parse(JSON.stringify(value));
  return {
    rows,
    writes,
    failNextRead() {
      failRead = true;
    },
    async write(entries) {
      writes.push(entries.map((entry) => entry.id));
      for (const entry of entries) rows.set(entry.id, clone(entry));
    },
    async read(ids) {
      if (failRead) {
        failRead = false;
        throw new Error("restart between write and mark");
      }
      return ids
        .map((id) => rows.get(id))
        .filter(Boolean)
        .map((entry) => clone(entry));
    },
    async readAll() {
      return [...rows.values()].map((entry) => clone(entry));
    },
  };
}

test("history when hosted: the general sender drains finished calls and audit rows once across a restart", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(1_700_000_000_000);
  const store = fakeHistoryStore();
  const records = pendingHistoryFixture();
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
    historyStore: store,
  });
  await local.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records,
  });
  assert.ok(local.historyWriter, "the local stand-in wires a history writer for the sender");
  const before = await local.centerActor.call("work", clock.now());
  assert.equal(before.hasHistory, true, "pending history rows count as sender work");
  assert.equal(before.hasCommands, false);

  // The rows are written to history, then the process stops before the
  // written mark reaches Center.
  store.failNextRead();
  await local.senderActor.call("alarm");
  assert.equal(store.rows.size, 2, "one call row and one audit row reached the store");
  const pendingAfterStop = Object.keys(local.core.read())
    .filter((key) => key.startsWith("history:"))
    .sort();
  assert.deepEqual(pendingAfterStop, ["history:audit:000001", "history:call_hist_done"]);
  assert.equal(
    await local.senderStorage.getAlarm(),
    clock.now() + 1000,
    "pending history rows keep a 1 s sender retry alarm",
  );
  local.close();

  const restarted = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
    historyStore: store,
  });
  t.after(() => restarted.close());
  await restarted.centerActor.call("work", clock.now());
  assert.equal(
    Object.keys(restarted.core.read()).filter((key) => key.startsWith("history:")).length,
    2,
    "pending rows survived the restart",
  );
  const drained = await restarted.senderOnce(clock.now());
  const drainedHook = drained.hooks?.find(
    (entry) => entry && typeof entry === "object" && "written" in entry,
  );
  assert.deepEqual(drainedHook, { written: 2, removed: 2, failed: 0 });
  assert.equal(
    Object.keys(restarted.core.read()).filter((key) => key.startsWith("history:")).length,
    0,
    "Center marked both rows written",
  );
  assert.equal(store.rows.size, 2, "a retry after the restart never duplicates a history row");
  assert.equal(store.rows.get("call_hist_done").call.id, "call_hist_done");
  assert.equal(store.rows.get("audit:000001").audit.action, "user.created");
  const after = await restarted.centerActor.call("work", clock.now());
  assert.equal(after.hasHistory, false);
  assert.equal(after.hasCommands, false);

  const writesBefore = store.writes.length;
  const rerun = await restarted.senderOnce(clock.now());
  const rerunHook = rerun.hooks?.find(
    (entry) => entry && typeof entry === "object" && "written" in entry,
  );
  assert.deepEqual(rerunHook, { written: 0, removed: 0, failed: 0 });
  assert.equal(store.writes.length, writesBefore, "a rerun after the mark writes nothing");
  assert.equal(store.rows.size, 2);
});

test("failed submit: caller asks Center to resync before the next turn and nothing is sent meanwhile", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(1_000_000_000_000);
  const executed = [];
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
    plans: {
      "test.set": (state, event) => ({
        changes: { "test:value": { v: event.v } },
        commands: event.commands ?? [],
        result: { ok: true, v: event.v },
      }),
    },
    execute: async (row) => {
      executed.push(row.id);
      return { ok: true };
    },
  });
  t.after(() => local.close());
  const submit = (event) => {
    const body = JSON.stringify({ event });
    return local.server.fetch(
      new Request("http://local/submit", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signControlHeaders("test-secret", body, Math.floor(clock.now() / 1000)),
        },
        body,
      }),
    );
  };
  const first = await submit({ type: "test.set", v: 1 });
  assert.equal(first.status, 200);
  assert.equal((await local.core.changes(0)).version, 1);

  const cause = new Error("flush failed after commit");
  local.runtime.failNextFlush("center", cause);
  const failed = await submit({
    type: "test.set",
    v: 2,
    commands: [answerCommand("cA")],
  });
  assert.equal(failed.status, 500);
  const body = await failed.json();
  assert.match(body.error, /flush failed/);
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(executed, [], "no command went out after the failed flush");
  assert.equal(
    (await local.core.changes(0)).version,
    1,
    "Center was resynced from storage by the caller before any next turn",
  );

  const third = await submit({ type: "test.set", v: 3 });
  assert.equal(third.status, 200);
  assert.equal((await local.core.changes(0)).version, 2);
});

test("records door: the local/hosted core includes the transfer plans", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(Date.now());
  const local = createLocalCenter({ file, clock: clock.now, timers: clock, secret: "test-secret" });
  t.after(() => local.close());
  const empty = await local.centerActor.call("submit", { type: "records.export" });
  assert.equal(empty.result.format, "cc-center-records-v1");
  assert.equal(empty.result.count, 0);
  const records = { "agent:agt_maya": { id: "agt_maya", status: "Available" } };
  const summary = summarizeRecordSet(records);
  const imported = await local.centerActor.call("submit", {
    type: "records.import",
    transferId: "imp-local",
    part: 0,
    parts: 1,
    format: "cc-center-records-v1",
    records,
    final: { count: summary.count, hash: summary.hash },
  });
  assert.equal(imported.result.imported, true);
  assert.equal(imported.result.hash, summary.hash);
  const exported = await local.centerActor.call("submit", { type: "records.export" });
  assert.deepEqual(exported.result.records, records);
});

test("strict stand-in: actors get their own env object and process.env throws inside actor turns", async (t) => {
  const file = await tempFile(t);
  const runtime = createLocalRuntime({ file });
  const probe = runtime.define("probe", ({ env, storage }) => ({
    envKeys() {
      return Object.keys(env).sort();
    },
    direct() {
      return process.env.TELNYX_API_KEY;
    },
    write() {
      process.env.LOCAL_ACTOR_WRITE = "nope";
      return true;
    },
    async withStorage() {
      await storage.put("k", 1);
      return process.env.APP_PUBLIC_URL;
    },
  }));
  assert.notEqual(probe.env, runtime.define("other", () => ({})).env);
  await assert.rejects(probe.call("direct"), (error) => {
    assert.equal(error.code, "ACTOR_PROCESS_ENV_FORBIDDEN");
    assert.match(error.message, /process\.env\.TELNYX_API_KEY/);
    return true;
  });
  await assert.rejects(probe.call("write"), (error) => {
    assert.equal(error.code, "ACTOR_PROCESS_ENV_FORBIDDEN");
    return true;
  });
  await assert.rejects(probe.call("withStorage"), (error) => {
    assert.equal(error.code, "ACTOR_PROCESS_ENV_FORBIDDEN");
    return true;
  });
  assert.throws(
    () =>
      runtime.define("factoryReadsEnv", () => {
        void process.env.APP_PUBLIC_URL;
        return {};
      }),
    (error) => error.code === "ACTOR_PROCESS_ENV_FORBIDDEN",
  );
  assert.equal(process.env.LOCAL_ACTOR_WRITE, undefined, "guard blocked writes too");
  runtime.close();
});

test("strict stand-in: center actors build settings from a snapshot and refuse direct process.env reads", async (t) => {
  const saved = {
    TELNYX_API_KEY: process.env.TELNYX_API_KEY,
    SOFTPHONE_RELAY_SECRET: process.env.SOFTPHONE_RELAY_SECRET,
    APP_PUBLIC_URL: process.env.APP_PUBLIC_URL,
    SOFTPHONE_RELAY_URL: process.env.SOFTPHONE_RELAY_URL,
    TELNYX_API_BASE_URL: process.env.TELNYX_API_BASE_URL,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.TELNYX_API_KEY = "test-snapshot-key";
  process.env.SOFTPHONE_RELAY_SECRET = "relay-snapshot-secret";
  process.env.APP_PUBLIC_URL = "https://snapshot.example.test";
  process.env.SOFTPHONE_RELAY_URL = "https://relay.example.test";
  process.env.TELNYX_API_BASE_URL = "https://api.example.test";
  const clock = createFakeClock(1_000_000_000_000);
  const file = await tempFile(t);
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
    plans: {
      "test.readDirect": () => ({ result: { value: process.env.APP_PUBLIC_URL } }),
      "test.readDefault": () => ({ result: { value: defaultEnv().APP_PUBLIC_URL } }),
    },
  });
  t.after(() => local.close());
  assert.notEqual(local.centerActor.env, local.senderActor.env);
  assert.notEqual(local.centerActor.env.SECRETS, local.senderActor.env.SECRETS);
  assert.notEqual(local.centerActor.settings, local.senderActor.settings);
  assert.equal(local.centerActor.env.TELNYX_API_KEY, undefined, "secrets are not env vars");
  assert.equal(local.centerActor.env.APP_PUBLIC_URL, "https://snapshot.example.test");
  assert.equal(await local.centerActor.env.SECRETS.get("TELNYX_API_KEY"), "test-snapshot-key");
  assert.equal(local.centerActor.settings.TELNYX_API_KEY, "test-snapshot-key");
  assert.equal(local.centerActor.settings.APP_PUBLIC_URL, "https://snapshot.example.test");
  assert.equal(local.centerActor.settings.TELNYX_API_BASE_URL, undefined, "non-loopback API base is not passed to actors");
  assert.equal(typeof local.centerActor.env.CENTER.idFromName, "function");
  assert.equal(typeof local.centerActor.env.SENDER.idFromName, "function");
  assert.deepEqual(await local.centerActor.call("health"), { ok: true, missing: [] });
  assert.deepEqual(await local.senderActor.call("health"), { ok: true, missing: [] });

  process.env.APP_PUBLIC_URL = "https://changed.example.test";
  const viaDefault = await local.centerActor.call("submit", { type: "test.readDefault" });
  assert.equal(viaDefault.result.value, "https://snapshot.example.test", "actor sees the creation snapshot");
  await assert.rejects(local.centerActor.call("submit", { type: "test.readDirect" }), (error) => {
    assert.equal(error.code, "ACTOR_PROCESS_ENV_FORBIDDEN");
    assert.match(error.message, /process\.env\.APP_PUBLIC_URL/);
    return true;
  });

  process.env.TELNYX_API_BASE_URL = "http://127.0.0.1:4010";
  const loopbackFile = await tempFile(t);
  const loopback = createLocalCenter({
    file: loopbackFile,
    clock: clock.now,
    timers: clock,
    secret: "test-secret",
  });
  t.after(() => loopback.close());
  assert.equal(loopback.centerActor.settings.TELNYX_API_BASE_URL, "http://127.0.0.1:4010");
});

test("local stand-in center exposes honest actor turns", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(Date.now());
  const local = createLocalCenter({
    file,
    clock: clock.now,
    timers: clock,
    autoAlarm: true,
    secret: "test-secret",
  });
  t.after(() => local.close());
  assert.equal(typeof createLocalCenter, "function");
  assert.equal(local.centerActor.name, "center");
  await local.centerActor.call("resync");
});
