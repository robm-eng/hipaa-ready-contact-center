import test from "node:test";
import assert from "node:assert/strict";
import { CenterActor } from "../lib/center/edge/center-actor.ts";
import { centerFetch } from "../lib/center/edge/http.mjs";
import { makeBrowserToken, signControlHeaders } from "../relay/src/contract.mjs";
import {
  actorCtx,
  memoryStorage,
  secrets,
  withEnv,
} from "./helpers/review8-helpers.mjs";
import {
  createActorPlatform,
  createRealActors,
} from "./helpers/center-actor-harness.mjs";
import { createFakeClock, createLocalRuntime } from "../lib/center/edge/local.mjs";
import {
  assertAddressableActorId,
  encodeAgentName,
  escapedActorIdLength,
  isAddressableActorId,
} from "../lib/center/edge/actor-name.mjs";
import { createEdgeHandler } from "../relay/src/relay.mjs";
import {
  FETCH_MAX_BODY_BYTES,
  FETCH_TIMEOUT_MS,
  METHOD_WALL_CLOCK_DEFAULT_MS,
  METHOD_WALL_CLOCK_MAX_MS,
  createActorStub,
} from "../lib/center/edge/stub-rules.mjs";
import {
  WS_CLOSE_ABNORMAL,
  WS_CLOSE_HANDLER_ERROR,
  WS_CLOSE_NO_CODE,
  WS_CLOSE_NORMAL,
  WS_CLOSE_OVERFLOW,
  WS_CLOSE_TOO_BIG,
  WS_CONNECTION_MAX_MS,
  WS_MAX_FRAME_BYTES,
  WS_MAX_QUEUE_EVENTS,
  WS_MESSAGE_BUDGET_MS,
  WS_NO_HANDLER_REASON,
  checkWebSocketHandshake,
  isAppCloseCode,
  isSocketActorName,
  pickWebSocketProtocol,
} from "../lib/center/edge/websocket-rules.mjs";
import {
  SQL_MAX_PARAM_BYTES,
  SQL_MAX_PARAMS,
  SqlAsyncTransactionError,
  SqlParameterTooLargeError,
  SqlTransactionControlError,
  assertSqlBindings,
} from "../lib/center/edge/sql-rules.mjs";
import { batchSql, sql } from "../lib/db.mjs";
import { createSqliteBinding } from "../scripts/changeover-db.mjs";
import { withFakeEdge } from "./helpers/fake-edge.mjs";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SECRET = "s".repeat(32);

function signedPost(path, payload) {
  const raw = JSON.stringify(payload);
  return new Request(`https://cc-center.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...signControlHeaders(SECRET, raw) },
    body: raw,
  });
}

test("platform rule: known actor refusals cross the stub boundary as values, not lost error fields", async (t) => {
  withEnv(t, {
    CENTER_SECRET: SECRET,
    TELNYX_API_KEY: "test-key",
    APP_PUBLIC_URL: "https://cc.test",
  });
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const actor = new CenterActor(box.ctx, { SECRETS: secrets() });
  await box.blocked();

  const unknown = await actor.submit({ type: "not.a.real.event" });
  assert.equal(unknown.__centerRefusal, true);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.code, "CENTER_UNKNOWN_EVENT");
  assert.match(unknown.error, /unknown event/);

  const forbidden = await actor.ask("state", {});
  assert.equal(forbidden.__centerRefusal, true);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.code, "CENTER_QUESTION_FORBIDDEN");

  const ok = await actor.submit({ type: "app.bootstrap", records: {} });
  assert.equal(ok.__centerRefusal, undefined);
  assert.equal(ok.duplicate, false);

  // The front receives the value over a stub that drops thrown error fields,
  // which is what the real Stateful Actors stub does.
  const stub = {
    submit: (...args) => actor.submit(...args),
    ask: (...args) => actor.ask(...args),
    press: (...args) => actor.press(...args),
    changes: (...args) => actor.changes(...args),
    resync: () => actor.resync(),
    health: () => actor.health(),
  };
  const env = {
    CENTER: { idFromName: () => stub },
    SENDER: {
      idFromName: () => ({
        health: async () => ({ ok: true, missing: [] }),
        kick: async () => {},
      }),
    },
    ROOMS: null,
  };
  const submitRes = await centerFetch(
    signedPost("/submit", { event: { type: "not.a.real.event" } }),
    env,
  );
  assert.equal(submitRes.status, 400);
  const submitBody = await submitRes.json();
  assert.equal(submitBody.ok, false);
  assert.equal(submitBody.code, "CENTER_UNKNOWN_EVENT");

  const askRes = await centerFetch(signedPost("/ask", { name: "state", args: {} }), env);
  assert.equal(askRes.status, 403);
  const askBody = await askRes.json();
  assert.equal(askBody.ok, false);
  assert.equal(askBody.code, "CENTER_QUESTION_FORBIDDEN");
});

test("platform rule: storage.list defaults to 128, caps at 1000, and honors bounds and reverse", async () => {
  const platform = createActorPlatform();
  const store = platform.storageFor("list-rules");
  for (const key of ["a", "ab", "b", "ba", "c"]) await store.put(key, key);

  assert.deepEqual([...(await store.list()).keys()], ["a", "ab", "b", "ba", "c"]);
  assert.deepEqual([...(await store.list({ start: "b" })).keys()], ["b", "ba", "c"]);
  assert.deepEqual([...(await store.list({ startAfter: "b" })).keys()], ["ba", "c"]);
  assert.deepEqual([...(await store.list({ end: "ba" })).keys()], ["a", "ab", "b"]);
  assert.deepEqual([...(await store.list({ end: "ba", start: "ab" })).keys()], ["ab", "b"]);
  assert.deepEqual([...(await store.list({ reverse: true })).keys()], ["c", "ba", "b", "ab", "a"]);
  assert.deepEqual(
    [...(await store.list({ reverse: true, limit: 3 })).keys()],
    ["c", "ba", "b"],
  );

  const txnEntries = await store.transaction(async (txn) => [
    ...(await txn.list({ reverse: true, startAfter: "a" })).keys(),
  ]);
  assert.deepEqual(txnEntries, ["c", "ba", "b", "ab"]);

  for (let i = 0; i < 150; i += 1) {
    await store.put(`k${String(i).padStart(3, "0")}`, i);
  }
  const page = await store.list({ prefix: "k" });
  assert.equal(page.size, 128, "default limit is 128");
  assert.equal([...page.keys()][0], "k000");
  assert.equal([...page.keys()].at(-1), "k127");
  assert.equal((await store.list({ prefix: "k", limit: 1000 })).size, 150);
  await assert.rejects(
    () => store.list({ prefix: "k", limit: 1001 }),
    /between 1 and 1000/,
  );
  await assert.rejects(() => store.list({ limit: 0 }), /between 1 and 1000/);
});

test("platform rule: __telnyx_ keys are reserved and deleteAll clears keys but keeps the alarm", async () => {
  const platform = createActorPlatform();
  const store = platform.storageFor("reserved-keys");

  await assert.rejects(
    () => store.put("__telnyx_internal", 1),
    /reserved for the runtime/,
  );
  await assert.rejects(
    () => store.delete("__telnyx_internal"),
    /reserved for the runtime/,
  );
  await assert.rejects(
    () =>
      store.transaction(async (txn) => {
        await txn.put("__telnyx_internal", 1);
      }),
    /reserved for the runtime/,
  );
  await assert.rejects(
    () =>
      store.transaction(async (txn) => {
        await txn.delete("__telnyx_internal");
      }),
    /reserved for the runtime/,
  );

  await store.put("__center_version", 1);
  await store.put("r:room", { text: "hi" });
  await store.setAlarm(1_700_000_060_000);
  await store.deleteAll();
  assert.equal((await store.list()).size, 0);
  assert.equal(await store.getAlarm(), 1_700_000_060_000);
});

test("platform rule: a throwing storage.transaction poisons the turn with ActorOutputGateError even if caught", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "platform-rule-gate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = createLocalRuntime({ file: path.join(dir, "root.json") });
  t.after(() => runtime.close());
  const actor = runtime.define("gatecheck", ({ storage }) => ({
    async catchAndContinue() {
      try {
        await storage.transaction(async (txn) => {
          await txn.put("inside", 1);
          throw new Error("no dice");
        });
      } catch {
        // Platform still fails the enclosing method even when this is caught.
      }
      await storage.put("after", 2);
      return "ok";
    },
    async read(key) {
      return await storage.get(key);
    },
  }));

  await assert.rejects(actor.call("catchAndContinue"), (error) => {
    assert.equal(error.name, "ActorOutputGateError");
    assert.match(error.message, /no dice/);
    assert.equal(error.cause.message, "no dice");
    return true;
  });
  assert.equal(await actor.call("read", "inside"), undefined);
  assert.equal(await actor.call("read", "after"), 2);
});

test("platform rule: blockConcurrencyWhile has a 30 s budget and a timed-out activation is torn down", async (t) => {
  const NOW = 1_700_000_000_000;
  const world = await createRealActors({
    start: NOW,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
    evictBetweenCalls: true,
  });
  t.after(() => world.close());

  await world.centerActor.health();
  const realGet = world.centerCtx.storage.get.bind(world.centerCtx.storage);
  let hang = true;
  world.centerCtx.storage.get = (key) =>
    hang ? new Promise(() => {}) : realGet(key);

  const pending = world.centerActor.health().then(
    () => null,
    (error) => error,
  );
  await world.platform.runFor(30_000);
  const error = await pending;
  assert.ok(error, "the call waiting on init failed");
  assert.equal(error.name, "BlockConcurrencyTimeoutError");
  assert.match(error.message, /30000ms/);

  hang = false;
  const health = await world.centerActor.health();
  assert.equal(typeof health.ok, "boolean");
  assert.ok(world.evictions >= 2, "timed-out activation was evicted and re-initialised");
});

test("platform rule: actor ids stay addressable within 225 escaped characters and relay refuses malformed room names", async (t) => {
  assert.equal(encodeAgentName("+15550100"), ":2b:15550100");
  assert.equal(escapedActorIdLength(":2b:15550100"), 16);
  assert.equal(isAddressableActorId(":2b:15550100"), true);
  assert.equal(isAddressableActorId("call_" + "a".repeat(36)), true);
  assert.equal(isAddressableActorId("a".repeat(225)), true);
  assert.equal(isAddressableActorId("a".repeat(226)), false);
  for (const bad of ["", ".", "..", "call 9", "call:9", "café", ":zz:"]) {
    assert.equal(isAddressableActorId(bad), false, `${JSON.stringify(bad)} is unaddressable`);
    assert.throws(() => assertAddressableActorId(bad));
  }
  assert.throws(() => encodeAgentName("a".repeat(226)), /225-character limit/);
  assert.throws(() => encodeAgentName("bad\uD800name"), /unpaired surrogate/);
  assert.deepEqual(
    ["center", "sender", "call_" + "01234567-89ab-cdef-0123-456789abcdef"].map(
      (id) => assertAddressableActorId(id),
    ),
    ["center", "sender", "call_01234567-89ab-cdef-0123-456789abcdef"],
  );

  const dir = await mkdtemp(path.join(os.tmpdir(), "platform-rule-name-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = createLocalRuntime({ file: path.join(dir, "root.json") });
  t.after(() => runtime.close());
  assert.throws(() => runtime.define("bad name", () => ({})), /not addressable/);

  let touched = 0;
  const handler = createEdgeHandler({
    getConfig: async () => ({ secret: "relay-secret" }),
  });
  const env = {
    ROOMS: {
      idFromName() {
        touched += 1;
        return { stats: async () => ({}) };
      },
    },
  };
  for (const room of ["bad%20name", "a".repeat(226)]) {
    const res = await handler(
      new Request(`https://relay.test/v1/rooms/${room}/stats`, { method: "GET" }),
      env,
    );
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: "malformed_name" });
  }
  assert.equal(touched, 0, "malformed room names never reach idFromName");
});

test("platform rule: stubs reject private and unknown methods and flatten errors", async () => {
  const calls = [];
  const actor = {
    echo(value) {
      calls.push(value);
      return { value };
    },
    fail() {
      const error = new Error("no permission");
      error.status = 403;
      error.code = "NOPE";
      error.cause = new Error("inner");
      throw error;
    },
    _hidden() {
      return "secret";
    },
    fetch() {
      return new Response("handled", { status: 200 });
    },
  };
  const stub = createActorStub(actor, { methods: ["echo", "fail", "_hidden", "fetch"] });
  assert.deepEqual(await stub.echo("hi"), { value: "hi" });

  await assert.rejects(stub._hidden(), (error) => {
    assert.equal(error.name, "ActorPrivateMethodError");
    return true;
  });
  await assert.rejects(stub.missing(), (error) => {
    assert.equal(error.name, "ActorUnknownMethodError");
    return true;
  });
  await assert.rejects(stub.fail(), (error) => {
    assert.equal(error.name, "ActorMethodError");
    assert.equal(error.message, "no permission");
    assert.equal(error.status, undefined, "status is dropped at the stub boundary");
    assert.equal(error.code, undefined, "code is dropped at the stub boundary");
    assert.equal(error.cause, undefined, "cause is dropped at the stub boundary");
    return true;
  });

  const handled = await stub.fetch(new Request("https://actor.test/"));
  assert.equal(handled.status, 200);
  assert.equal(await handled.text(), "handled");

  const noFetch = createActorStub({ ok() {} }, { methods: ["ok"] });
  const missing = await noFetch.fetch(new Request("https://actor.test/"));
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "no_fetch_handler" });

  const throwing = createActorStub(
    {
      fetch() {
        throw new Error("fetch failed");
      },
    },
    { methods: ["fetch"] },
  );
  await assert.rejects(throwing.fetch(new Request("https://actor.test/")), (error) => {
    assert.equal(error.name, "ActorMethodError");
    assert.equal(error.message, "fetch failed");
    return true;
  });

  // Our hosted actor classes keep helper methods behind the `_` prefix.
  for (const file of ["../lib/center/edge/center-actor.ts", "../relay/src/index.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const match of source.matchAll(/private\s+(?:async\s+)?([A-Za-z0-9_]+)\s*\(/g)) {
      if (match[1] === "constructor") continue;
      assert.ok(
        match[1].startsWith("_"),
        `${file}: private method ${match[1]} must start with _ to stay off the stub RPC surface`,
      );
    }
  }
});

test("platform rule: actor fetch has a 30 s budget, a 32 MiB answer limit, and a streaming exception", async () => {
  assert.equal(FETCH_TIMEOUT_MS, 30_000);
  assert.equal(FETCH_MAX_BODY_BYTES, 32 * 1024 * 1024);

  let seen = null;
  const echo = createActorStub(
    {
      async fetch(req) {
        seen = {
          method: req.method,
          url: req.url,
          header: req.headers.get("x-test"),
          body: await req.text(),
        };
        return new Response("pong", {
          status: 201,
          headers: { "x-answer": "yes", "content-type": "text/plain" },
        });
      },
    },
    { methods: ["fetch"] },
  );
  const res = await echo.fetch(
    new Request("https://actor.test/echo?q=1", {
      method: "POST",
      headers: { "x-test": "value" },
      body: "ping",
    }),
  );
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-answer"), "yes");
  assert.equal(await res.text(), "pong");
  assert.deepEqual(seen, {
    method: "POST",
    url: "https://actor.test/echo?q=1",
    header: "value",
    body: "ping",
  });

  const slow = createActorStub(
    {
      async fetch() {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return new Response("too late");
      },
    },
    { methods: ["fetch"], fetchTimeoutMs: 15 },
  );
  await assert.rejects(slow.fetch(new Request("https://actor.test/slow")), (error) => {
    assert.equal(error.name, "ActorFetchTimeoutError");
    assert.match(error.message, /15ms wall-clock budget/);
    assert.equal(error.code, undefined);
    return true;
  });

  const small = createActorStub(
    {
      fetch() {
        return new Response("0123456789abcdefX");
      },
    },
    { methods: ["fetch"], maxFetchBodyBytes: 16 },
  );
  await assert.rejects(small.fetch(new Request("https://actor.test/big")), (error) => {
    assert.equal(error.name, "ActorFetchTooLargeError");
    assert.match(error.message, /16-byte limit/);
    return true;
  });

  const stream = createActorStub(
    {
      fetch() {
        const headers = new Headers({
          "content-type": "text/event-stream",
          "content-length": "50",
        });
        return new Response("data: " + "x".repeat(40) + "\n\n", { status: 200, headers });
      },
    },
    { methods: ["fetch"], maxFetchBodyBytes: 16 },
  );
  const streamed = await stream.fetch(new Request("https://actor.test/sse"));
  assert.equal(streamed.headers.get("content-length"), null, "SSE length header is removed");
  assert.equal((await streamed.text()).length, 48, "unencoded text/event-stream bypasses the cap");
});

test("platform rule: method wall clock defaults to 30 s, caps at 5 min, and times out by name only", async (t) => {
  assert.equal(METHOD_WALL_CLOCK_DEFAULT_MS, 30_000);
  assert.equal(METHOD_WALL_CLOCK_MAX_MS, 300_000);
  await assert.rejects(
    () => createRealActors({ methodTimeoutMs: METHOD_WALL_CLOCK_MAX_MS + 1 }),
    /exceeds the 300000 ms platform cap/,
  );

  const NOW = 1_700_000_000_000;
  const world = await createRealActors({
    start: NOW,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
    evictBetweenCalls: false,
    methodTimeoutMs: 120,
  });
  t.after(() => world.close());
  world.centerActor.work = async () => {
    await world.platform.after(500);
    return { ok: true };
  };
  const pending = world.centerActor.work().then(
    () => null,
    (error) => error,
  );
  await world.platform.runFor(120);
  const error = await pending;
  assert.equal(error.name, "ActorMethodTimeoutError");
  assert.equal(error.message, "RPC method work exceeded its 120ms wall-clock budget.");
  assert.equal(error.code, undefined);
  assert.equal(error.status, undefined);
  assert.equal(error.actor, undefined);
  assert.equal(error.method, undefined);
});

test("platform rule: alarms replace, persist when set inside alarm, and a failed alarm turn commits no alarm", async (t) => {
  const NOW = 1_700_000_000_000;

  // One alarm per actor: setting again replaces it; a successful alarm turn
  // that arms another alarm persists it, and the next delivery is a fresh
  // first attempt (retryCount 0).
  const platform = createActorPlatform({ start: NOW, alarmEarlyMs: 0 });
  const seen = [];
  let ctx = null;
  ctx = platform.register("alarm-rearm", {
    async alarm(info) {
      seen.push({ at: platform.now, retryCount: info.retryCount, isRetry: info.isRetry });
      if (seen.length === 1) await ctx.storage.setAlarm(NOW + 5000);
    },
  }).ctx;
  assert.equal(ctx.id, "alarm-rearm", "ctx carries the actor id");
  await ctx.setAlarm(NOW + 1000);
  assert.equal(await ctx.storage.getAlarm(), NOW + 1000, "ctx.setAlarm mirrors storage.setAlarm");
  await ctx.storage.setAlarm(NOW + 2000);
  assert.equal(await ctx.storage.getAlarm(), NOW + 2000, "setAlarm replaces the pending time");
  await platform.runFor(7000);
  assert.deepEqual(seen, [
    { at: NOW + 2000, retryCount: 0, isRetry: false },
    { at: NOW + 5000, retryCount: 0, isRetry: false },
  ]);
  assert.equal(await ctx.storage.getAlarm(), null, "a fired alarm with no re-arm is consumed");
  platform.stopTimers();

  // A failing alarm turn: setAlarm inside the handler is discarded, the
  // original scheduled alarm is redelivered 3 times with retryCount/isRetry,
  // and the new time never fires.
  const world = await createRealActors({
    start: NOW,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
    evictBetweenCalls: false,
    alarmEarlyMs: 0,
  });
  t.after(() => world.close());
  const infos = [];
  world.centerActor.alarm = async (info) => {
    infos.push({ retryCount: info.retryCount, isRetry: info.isRetry });
    await world.centerCtx.storage.setAlarm(NOW + 5000);
    throw new Error("alarm fail");
  };
  await world.centerCtx.storage.setAlarm(NOW + 100);
  await world.platform.runFor(6000);
  assert.deepEqual(infos, [
    { retryCount: 0, isRetry: false },
    { retryCount: 1, isRetry: true },
    { retryCount: 2, isRetry: true },
    { retryCount: 3, isRetry: true },
  ]);
  assert.deepEqual(
    world.platform.alarmDeliveries.map((entry) => [entry.at, entry.retryCount]),
    [
      [NOW + 100, 0],
      [NOW + 100, 1],
      [NOW + 100, 2],
      [NOW + 100, 3],
    ],
    "retries keep the original scheduled time",
  );
  assert.equal(
    await world.centerCtx.storage.getAlarm(),
    null,
    "a failed alarm turn's setAlarm is discarded and the alarm is deleted after the last retry",
  );
  await world.platform.runFor(5000);
  assert.equal(infos.length, 4, "the discarded re-arm never fires");

  // A failing ordinary method turn also drops its alarm change.
  await world.centerCtx.storage.setAlarm(NOW + 50_000);
  world.centerActor.work = async () => {
    await world.centerCtx.storage.setAlarm(NOW + 1000);
    throw new Error("method fail");
  };
  await assert.rejects(() => world.centerActor.work(), /method fail/);
  assert.equal(
    await world.centerCtx.storage.getAlarm(),
    NOW + 50_000,
    "a failed method turn commits no alarm change",
  );

  // Local stand-in delivers AlarmInfo and persists a re-arm made inside alarm.
  const dir = await mkdtemp(path.join(os.tmpdir(), "platform-rule-alarm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = createFakeClock(NOW);
  const runtime = createLocalRuntime({
    file: path.join(dir, "root.json"),
    clock: clock.now,
    timers: clock,
    alarmLatenessMs: 0,
  });
  t.after(() => runtime.close());
  const localSeen = [];
  const actor = runtime.define("local-rearm", ({ storage }) => ({
    async arm(when) {
      await storage.setAlarm(when);
    },
    async alarm(info) {
      localSeen.push({ at: clock.now(), info });
      if (localSeen.length === 1) await storage.setAlarm(clock.now() + 2000);
    },
    async readAlarm() {
      return await storage.getAlarm();
    },
  }));
  await actor.call("arm", NOW + 1000);
  await clock.advance(1000);
  assert.deepEqual(localSeen, [{ at: NOW + 1000, info: { retryCount: 0, isRetry: false } }]);
  assert.equal(await actor.call("readAlarm"), NOW + 3000, "re-arm inside alarm is stored");
  await clock.advance(2000);
  assert.deepEqual(localSeen.map((entry) => entry.at), [NOW + 1000, NOW + 3000]);
  assert.equal(await actor.call("readAlarm"), null, "re-armed local alarm fires once and is consumed");
});

function wsUpgrade(url, headers = {}) {
  return new Request(url, {
    method: "GET",
    headers: { Upgrade: "websocket", ...headers },
  });
}

async function drainSocketPlatform(platform, rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await platform.settle();
}

test("platform rule: WebSocket handshake is GET-only, echoes the first subprotocol, strips handshake headers, and rejects malformed names/headers", async () => {
  assert.equal(WS_MAX_FRAME_BYTES, 1024 * 1024);
  assert.equal(WS_MESSAGE_BUDGET_MS, 30_000);
  assert.equal(WS_CONNECTION_MAX_MS, 3_600_000);
  assert.equal(isSocketActorName("room a"), true);
  assert.equal(isSocketActorName(" room a"), false);
  assert.equal(isSocketActorName("room a "), false);
  assert.equal(isSocketActorName("room-\u00e9"), false);
  assert.equal(isSocketActorName(""), false);
  assert.equal(isSocketActorName("room\n"), false);
  assert.equal(pickWebSocketProtocol("chat.v2, chat.v1"), "chat.v2");
  assert.equal(pickWebSocketProtocol(""), null);
  assert.equal(isAppCloseCode(4001), true);
  assert.equal(isAppCloseCode(4999), true);
  assert.equal(isAppCloseCode(3999), false);
  assert.equal(isAppCloseCode(5000), false);
  assert.equal(checkWebSocketHandshake(wsUpgrade("https://actor.test/a")).ok, true);
  assert.equal(
    checkWebSocketHandshake(
      new Request("https://actor.test/a", {
        method: "POST",
        headers: { Upgrade: "websocket" },
      }),
    ).error,
    "upgrade_requires_get",
  );

  const platform = createActorPlatform({ start: 1_700_000_000_000 });
  let handlerCalls = 0;
  let seen = null;
  let ctx = null;
  const registration = platform.register("room-a", {
    async webSocket(ws, req) {
      handlerCalls += 1;
      seen = {
        protocol: ws.protocol,
        method: req.method,
        user: req.headers.get("x-user"),
        upgrade: req.headers.get("upgrade"),
        protocolHeader: req.headers.get("sec-websocket-protocol"),
        count: ctx.count(),
      };
      ws.on("message", (data) => {
        ws.send("echo:" + data.toString());
      });
      ws.send("welcome");
    },
  });
  ctx = registration.ctx;

  assert.deepEqual(
    platform.connectSocket("room-a", {
      request: new Request("https://actor.test/rooms/room-a", {
        method: "POST",
        headers: { Upgrade: "websocket" },
      }),
    }),
    { ok: false, status: 400, error: "upgrade_requires_get" },
  );
  assert.deepEqual(
    platform.connectSocket("room-a", {
      request: wsUpgrade("https://actor.test/rooms/room-a", { "x-user": "caf\u00e9" }),
    }),
    { ok: false, status: 400, error: "malformed_header" },
  );
  assert.deepEqual(
    platform.connectSocket(" room-a", {
      request: wsUpgrade("https://actor.test/rooms/x"),
    }),
    { ok: false, status: 400, error: "malformed_name" },
  );
  assert.equal(handlerCalls, 0, "refused handshakes never invoke webSocket()");

  const opened = platform.connectSocket("room-a", {
    request: wsUpgrade("https://actor.test/rooms/room-a?x=1", {
      "sec-websocket-protocol": "chat.v2, chat.v1",
      "sec-websocket-extensions": "permessage-deflate",
      "x-user": "alice",
    }),
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.client.protocol, "chat.v2", "first client-offered subprotocol echoed");
  assert.equal(opened.client.extensions, "", "compression is never negotiated");
  await opened.client.ready;
  await drainSocketPlatform(platform);
  assert.deepEqual(seen, {
    protocol: "chat.v2",
    method: "GET",
    user: "alice",
    upgrade: null,
    protocolHeader: null,
    count: 1,
  });
  assert.deepEqual(opened.client.sent, [{ data: "welcome", binary: false }]);
  assert.equal(opened.client.send("hi"), true);
  await drainSocketPlatform(platform);
  assert.deepEqual(opened.client.sent, [
    { data: "welcome", binary: false },
    { data: "echo:hi", binary: false },
  ]);
  assert.equal(ctx.count(), 1);
  platform.stopTimers();
});

test("platform rule: WebSocket frames cap at 1 MiB (1009) and queue overflow closes 1013", async () => {
  const platform = createActorPlatform({ start: 1_700_000_000_000 });
  const received = [];
  let mode = "record";
  let release = null;
  platform.register("ws-limits", {
    webSocket(ws) {
      ws.on("message", (data, isBinary) => {
        if (mode === "stall") {
          return new Promise((resolve) => {
            release = resolve;
          });
        }
        received.push({ size: data.length, isBinary });
      });
    },
  });

  // Exactly 1 MiB is accepted; one byte over closes 1009 before dispatch.
  let client = platform.connectSocket("ws-limits", {
    request: wsUpgrade("https://actor.test/ws-limits"),
  }).client;
  await client.ready;
  assert.equal(client.send(Buffer.alloc(WS_MAX_FRAME_BYTES), true), true);
  await drainSocketPlatform(platform);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], { size: WS_MAX_FRAME_BYTES, isBinary: true });
  assert.equal(client.closed, null);
  assert.equal(client.send(Buffer.alloc(WS_MAX_FRAME_BYTES + 1), true), false);
  assert.deepEqual(client.closed, {
    code: WS_CLOSE_TOO_BIG,
    reason: "",
    hadCloseFrame: true,
  });
  await drainSocketPlatform(platform);
  assert.equal(received.length, 1, "an oversized frame is not dispatched");

  // While a handler runs, 256 queued frames are allowed; the 257th closes 1013.
  mode = "stall";
  client = platform.connectSocket("ws-limits", {
    request: wsUpgrade("https://actor.test/ws-limits"),
  }).client;
  await client.ready;
  assert.equal(client.send("first"), true);
  await drainSocketPlatform(platform);
  assert.ok(release, "first frame is running in its handler");
  for (let i = 0; i < WS_MAX_QUEUE_EVENTS; i += 1) {
    assert.equal(client.send(`q${i}`), true);
  }
  assert.equal(client.closed, null, "256 queued events are within the limit");
  assert.equal(client.send("one-too-many"), false);
  assert.deepEqual(client.closed, {
    code: WS_CLOSE_OVERFLOW,
    reason: "",
    hadCloseFrame: true,
  });
  release();
  await drainSocketPlatform(platform);
  assert.equal(received.length, 1, "overflow printed no queued frame");

  // While a handler runs, queued bytes over 1 MiB close 1013 (each frame is
  // individually under the 1 MiB frame cap).
  release = null;
  client = platform.connectSocket("ws-limits", {
    request: wsUpgrade("https://actor.test/ws-limits"),
  }).client;
  await client.ready;
  assert.equal(client.send("first"), true);
  await drainSocketPlatform(platform);
  assert.ok(release);
  assert.equal(client.send(Buffer.alloc(600 * 1024), true), true);
  assert.equal(client.closed, null);
  assert.equal(client.send(Buffer.alloc(600 * 1024), true), false);
  assert.equal(client.closed.code, WS_CLOSE_OVERFLOW);
  release();
  await drainSocketPlatform(platform);
  platform.stopTimers();
});

test("platform rule: WebSocket handler throw or 30 s timeout closes 1011, pre-handler frames buffer, and connections end at 1 h with 1006", async () => {
  const platform = createActorPlatform({ start: 1_700_000_000_000 });
  let mode = "throw";
  const seen = [];
  platform.register("ws-fail", {
    async webSocket(ws) {
      if (mode === "delay-register") await platform.after(100);
      ws.on("message", (data) => {
        if (mode === "throw") {
          ws.send("sent-before-fail");
          throw new Error("boom");
        }
        if (mode === "hang") return new Promise(() => {});
        seen.push(data.toString());
      });
    },
  });

  // A handler send is immediate and kept even though the turn then fails.
  let client = platform.connectSocket("ws-fail", {
    request: wsUpgrade("https://actor.test/ws-fail"),
  }).client;
  await client.ready;
  client.send("fail");
  await drainSocketPlatform(platform);
  assert.deepEqual(client.closed, {
    code: WS_CLOSE_HANDLER_ERROR,
    reason: "",
    hadCloseFrame: true,
  });
  assert.deepEqual(client.sent, [{ data: "sent-before-fail", binary: false }]);

  // A handler exceeding the 30 s budget closes 1011.
  mode = "hang";
  client = platform.connectSocket("ws-fail", {
    request: wsUpgrade("https://actor.test/ws-fail"),
  }).client;
  await client.ready;
  client.send("slow");
  await drainSocketPlatform(platform);
  assert.equal(client.closed, null, "still inside the 30 s handler budget");
  await platform.runFor(WS_MESSAGE_BUDGET_MS);
  await drainSocketPlatform(platform);
  assert.deepEqual(client.closed, {
    code: WS_CLOSE_HANDLER_ERROR,
    reason: "",
    hadCloseFrame: true,
  });

  // Frames sent before webSocket() returns are buffered and replayed in order.
  mode = "delay-register";
  seen.length = 0;
  client = platform.connectSocket("ws-fail", {
    request: wsUpgrade("https://actor.test/ws-fail"),
  }).client;
  assert.equal(client.send("a"), true);
  assert.equal(client.send("b"), true);
  assert.deepEqual(seen, [], "no handler listener registered yet");
  await platform.runFor(150);
  await drainSocketPlatform(platform);
  assert.deepEqual(seen, ["a", "b"]);

  // Connection duration budget: 1 hour from the handshake, then 1006 with no
  // close frame even while the socket is active.
  assert.equal(client.closed, null);
  await platform.runFor(WS_CONNECTION_MAX_MS);
  await drainSocketPlatform(platform);
  assert.deepEqual(client.closed, {
    code: WS_CLOSE_ABNORMAL,
    reason: "",
    hadCloseFrame: false,
  });
  assert.equal(client.waitClosed ? await client.waitClosed() : null, client.closed);
  platform.stopTimers();
});

test("platform rule: WebSocket app closes pass through, and ctx.count/broadcast stay scoped to one actor id", async (t) => {
  const platform = createActorPlatform({ start: 1_700_000_000_000 });
  function makeRoom(name) {
    let ctx = null;
    const closes = [];
    const registration = platform.register(name, {
      async webSocket(ws) {
        ws.on("message", (data) => {
          const text = data.toString();
          if (text === "count") ws.send(String(ctx.count()));
          else if (text === "broadcast") ws.send("sent:" + ctx.broadcast("all:" + text));
          else if (text === "binary-broadcast") {
            ctx.broadcast(new Uint8Array([1, 2, 3]));
            ws.send("sent-binary");
          } else if (text === "app-close") ws.close(4001, "kicked");
          else if (text === "normal-close") ws.close(1000, "done");
          else if (text === "bare-close") ws.close();
        });
        ws.on("close", async (code, reason) => {
          const entry = { code, reason, count: ctx.count() };
          closes.push(entry);
          await ctx.storage.put("lastClose", entry);
        });
      },
    });
    ctx = registration.ctx;
    return { ctx, closes };
  }
  const a = makeRoom("room-a");
  const b = makeRoom("room-b");
  const a1 = platform.connectSocket("room-a", {
    request: wsUpgrade("https://actor.test/rooms/room-a"),
  }).client;
  const a2 = platform.connectSocket("room-a", {
    request: wsUpgrade("https://actor.test/rooms/room-a"),
  }).client;
  const b1 = platform.connectSocket("room-b", {
    request: wsUpgrade("https://actor.test/rooms/room-b"),
  }).client;
  await Promise.all([a1.ready, a2.ready, b1.ready]);
  await drainSocketPlatform(platform);
  assert.equal(a.ctx.count(), 2, "two sockets on room-a");
  assert.equal(b.ctx.count(), 1, "room-b has only its own socket");

  a1.send("count");
  await drainSocketPlatform(platform);
  assert.equal(a1.sent.at(-1).data, "2");

  // Broadcast from room-a reaches both room-a sockets only, returns sent count.
  a1.send("broadcast");
  await drainSocketPlatform(platform);
  assert.deepEqual(
    a1.sent.map((frame) => frame.data),
    ["2", "all:broadcast", "sent:2"],
  );
  assert.deepEqual(a2.sent.map((frame) => frame.data), ["all:broadcast"]);
  assert.deepEqual(b1.sent, [], "broadcast never crosses actor ids");

  b1.send("broadcast");
  await drainSocketPlatform(platform);
  assert.deepEqual(b1.sent.map((frame) => frame.data), ["all:broadcast", "sent:1"]);
  assert.equal(a1.sent.filter((f) => f.data === "all:broadcast").length, 1);

  // Binary broadcast frames are binary on every socket on this actor.
  a1.send("binary-broadcast");
  await drainSocketPlatform(platform);
  assert.equal(a2.sent.at(-1).binary, true);
  assert.deepEqual([...a2.sent.at(-1).data], [1, 2, 3]);

  // Application close 4000-4999 arrives exactly; socket excluded from count
  // before the actor close listener runs, and its storage write commits.
  a1.send("app-close");
  await drainSocketPlatform(platform);
  assert.deepEqual(a1.closed, { code: 4001, reason: "kicked", hadCloseFrame: true });
  assert.equal(a.ctx.count(), 1);
  assert.deepEqual(await a.ctx.storage.get("lastClose"), {
    code: 4001,
    reason: "kicked",
    count: 1,
  });

  // Normal close is 1000; a bare ws.close() surfaces as 1005 at the peer.
  const c1 = platform.connectSocket("room-a", {
    request: wsUpgrade("https://actor.test/rooms/room-a"),
  }).client;
  await c1.ready;
  c1.send("normal-close");
  await drainSocketPlatform(platform);
  assert.deepEqual(c1.closed, { code: WS_CLOSE_NORMAL, reason: "done", hadCloseFrame: true });
  const c2 = platform.connectSocket("room-a", {
    request: wsUpgrade("https://actor.test/rooms/room-a"),
  }).client;
  await c2.ready;
  c2.send("bare-close");
  await drainSocketPlatform(platform);
  assert.deepEqual(c2.closed, { code: WS_CLOSE_NO_CODE, reason: "", hadCloseFrame: true });

  // A client-initiated close runs the actor close listener and frees count.
  a2.close(1000, "bye");
  await drainSocketPlatform(platform);
  assert.equal(a.ctx.count(), 0);
  assert.ok(
    a.closes.some((entry) => entry.code === 1000 && entry.reason === "bye" && entry.count === 0),
    "close listener saw the socket already excluded from count()",
  );

  // An actor without webSocket() closes incoming sockets with 1011 and the
  // documented reason.
  platform.register("no-ws", {});
  const none = platform.connectSocket("no-ws", {
    request: wsUpgrade("https://actor.test/no-ws"),
  });
  assert.equal(none.ok, true);
  assert.deepEqual(none.client.closed, {
    code: WS_CLOSE_HANDLER_ERROR,
    reason: WS_NO_HANDLER_REASON,
    hadCloseFrame: true,
  });
  platform.stopTimers();

  // Local runtime exposes the socket context surface with no sockets.
  const dir = await mkdtemp(path.join(os.tmpdir(), "platform-rule-ws-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = createLocalRuntime({ file: path.join(dir, "root.json") });
  t.after(() => runtime.close());
  const local = runtime.define("socket-ctx", (ctx) => ({
    probe() {
      return { count: ctx.count(), sent: ctx.broadcast("x") };
    },
  }));
  assert.deepEqual(await local.call("probe"), { count: 0, sent: 0 });
});

test("platform rule: relay front door refuses non-GET upgrades and non-printable headers before auth or the room", async () => {
  const calls = [];
  const handler = createEdgeHandler({
    getConfig: async () => ({ secret: "relay-secret", pub: null }),
  });
  const env = {
    ROOMS: {
      idFromName(name) {
        return {
          async reserveJti(jti) {
            calls.push({ name, method: "reserveJti", jti });
            return { ok: true };
          },
          async fetch(req) {
            calls.push({ name, method: "fetch", url: req.url });
            return new Response("room", { status: 200 });
          },
        };
      },
    },
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const token = makeBrowserToken("relay-secret", {
    room: "room-a",
    user: "maya",
    exp: nowSec + 60,
    jti: "j1",
  });
  const protocolHeader = `ccv1, ${token}`;

  const post = await handler(
    new Request("https://relay.test/v1/browser/room-a", {
      method: "POST",
      headers: { Upgrade: "websocket", "sec-websocket-protocol": protocolHeader },
    }),
    env,
  );
  assert.equal(post.status, 400);
  assert.deepEqual(await post.json(), { ok: false, error: "upgrade_requires_get" });
  assert.equal(calls.length, 0, "non-GET upgrade never reaches auth or the room");

  const badHeader = await handler(
    new Request("https://relay.test/v1/browser/room-a", {
      method: "GET",
      headers: {
        Upgrade: "websocket",
        "sec-websocket-protocol": protocolHeader,
        "x-note": "caf\u00e9",
      },
    }),
    env,
  );
  assert.equal(badHeader.status, 400);
  assert.deepEqual(await badHeader.json(), { ok: false, error: "malformed_header" });
  assert.equal(calls.length, 0, "non-printable header refused before token check");

  const good = await handler(
    new Request("https://relay.test/v1/browser/room-a", {
      method: "GET",
      headers: { Upgrade: "websocket", "sec-websocket-protocol": protocolHeader },
    }),
    env,
  );
  assert.equal(good.status, 200);
  assert.deepEqual(calls.map((call) => call.method), ["reserveJti", "fetch"]);
});

test("platform rule: SQL binds cap at 2 MiB and 32,766 parameters, and env DB exec rejects extra args", async (t) => {
  assert.equal(SQL_MAX_PARAM_BYTES, 2 * 1024 * 1024);
  assert.equal(SQL_MAX_PARAMS, 32766);

  const platform = createActorPlatform();
  const store = platform.storageFor("sql-binds");
  store.sql.exec("CREATE TABLE t(v TEXT, b BLOB)");
  const atLimit = "a".repeat(SQL_MAX_PARAM_BYTES);
  store.sql.exec("INSERT INTO t(v) VALUES (?)", atLimit);
  assert.equal(
    store.sql.exec("SELECT v FROM t").toArray()[0].v.length,
    SQL_MAX_PARAM_BYTES,
    "exactly 2 MiB is accepted",
  );
  const tooBig = "a".repeat(SQL_MAX_PARAM_BYTES + 1);
  assert.throws(
    () => store.sql.exec("INSERT INTO t(v) VALUES (?)", tooBig),
    (error) =>
      error instanceof SqlParameterTooLargeError &&
      error.name === "SqlParameterTooLargeError",
  );
  assert.equal(
    store.sql.exec("SELECT count(*) AS c FROM t").toArray()[0].c,
    1,
    "a rejected oversized bind inserts nothing",
  );

  // Blobs (ArrayBuffer) follow the same cap and come back as ArrayBuffer.
  store.sql.exec("INSERT INTO t(b) VALUES (?)", new ArrayBuffer(SQL_MAX_PARAM_BYTES));
  const blob = store.sql.exec("SELECT b FROM t WHERE b IS NOT NULL").toArray()[0].b;
  assert.ok(blob instanceof ArrayBuffer);
  assert.equal(blob.byteLength, SQL_MAX_PARAM_BYTES);
  assert.throws(
    () => store.sql.exec("INSERT INTO t(b) VALUES (?)", new ArrayBuffer(SQL_MAX_PARAM_BYTES + 1)),
    SqlParameterTooLargeError,
  );

  // 32,766 bindings are within the rule; 32,767 fail before SQLite runs.
  assert.doesNotThrow(() => assertSqlBindings(new Array(SQL_MAX_PARAMS).fill(null)));
  assert.throws(
    () => store.sql.exec("SELECT 1", ...new Array(SQL_MAX_PARAMS + 1).fill(1)),
    /too many SQL variables/,
  );
  assert.throws(
    () => store.sql.exec("SELECT ?", ...new Array(SQL_MAX_PARAMS + 1).fill(1)),
    (error) => !(error instanceof SqlParameterTooLargeError),
  );

  // The actor SQL cursor is single-pass: partial iteration, then toArray
  // returns only the rest; a second toArray returns [].
  const cursor = store.sql.exec(
    "SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3",
  );
  const iterator = cursor[Symbol.iterator]();
  assert.deepEqual(iterator.next(), { value: { n: 1 }, done: false });
  assert.deepEqual(cursor.toArray(), [{ n: 2 }, { n: 3 }]);
  assert.deepEqual(cursor.toArray(), []);

  // env.<DB>.exec(query) takes no bound params; the SDK-shaped stand-in throws.
  const binding = createSqliteBinding(":memory:");
  t.after(() => binding.close());
  await binding.exec("create table t(x integer)");
  await assert.rejects(
    () => binding.exec("insert into t(x) values (?)", 1),
    /takes no bound params/,
  );

  // The local runtime exposes the same SQL surface and rules.
  const dir = await mkdtemp(path.join(os.tmpdir(), "platform-rule-sql-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = createLocalRuntime({ file: path.join(dir, "root.json") });
  t.after(() => runtime.close());
  const local = runtime.define("local-sql", (ctx) => ({
    async bind() {
      ctx.storage.sql.exec("CREATE TABLE b(v TEXT)");
      let name = null;
      try {
        ctx.storage.sql.exec(
          "INSERT INTO b(v) VALUES (?)",
          "x".repeat(SQL_MAX_PARAM_BYTES + 1),
        );
      } catch (error) {
        name = error?.name;
      }
      return {
        name,
        rows: ctx.storage.sql.exec("SELECT count(*) AS c FROM b").toArray()[0].c,
      };
    },
  }));
  assert.deepEqual(await local.call("bind"), {
    name: "SqlParameterTooLargeError",
    rows: 0,
  });
});

test("platform rule: transactionSync rolls back async/throwing callbacks without poisoning the turn, and raw transaction control is rejected", async (t) => {
  const platform = createActorPlatform();
  const store = platform.storageFor("sql-txn");
  store.sql.exec("CREATE TABLE accounts(id TEXT PRIMARY KEY, cents INTEGER)");
  store.sql.exec("INSERT INTO accounts VALUES ('a', 100), ('b', 0)");

  const returned = store.transactionSync(() => {
    store.sql.exec("UPDATE accounts SET cents = cents - ? WHERE id = ?", 25, "a");
    store.sql.exec("UPDATE accounts SET cents = cents + ? WHERE id = ?", 25, "b");
    return "moved";
  });
  assert.equal(returned, "moved");
  assert.deepEqual(store.sql.exec("SELECT id, cents FROM accounts ORDER BY id").toArray(), [
    { id: "a", cents: 75 },
    { id: "b", cents: 25 },
  ]);

  class Overdraft extends Error {}
  assert.throws(
    () =>
      store.transactionSync(() => {
        store.sql.exec("UPDATE accounts SET cents = cents - ? WHERE id = ?", 1000, "a");
        throw new Overdraft("overdraft");
      }),
    Overdraft,
  );
  assert.deepEqual(store.sql.exec("SELECT id, cents FROM accounts ORDER BY id").toArray(), [
    { id: "a", cents: 75 },
    { id: "b", cents: 25 },
  ]);

  assert.throws(
    () =>
      store.transactionSync(async () => {
        store.sql.exec("UPDATE accounts SET cents = 999 WHERE id = 'a'");
        await Promise.resolve();
        store.sql.exec("UPDATE accounts SET cents = 999 WHERE id = 'b'");
      }),
    (error) =>
      error instanceof SqlAsyncTransactionError &&
      error.name === "SqlAsyncTransactionError",
  );
  assert.deepEqual(
    store.sql.exec("SELECT id, cents FROM accounts ORDER BY id").toArray(),
    [
      { id: "a", cents: 75 },
      { id: "b", cents: 25 },
    ],
    "an async callback commits nothing",
  );

  // Raw transaction-control statements are rejected anywhere in the script,
  // before any statement runs; keywords in strings/comments are not statements.
  store.sql.exec("CREATE TABLE marker(v TEXT)");
  for (const statement of ["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT s", "RELEASE s"]) {
    assert.throws(
      () => store.sql.exec(statement),
      (error) =>
        error instanceof SqlTransactionControlError &&
        error.name === "SqlTransactionControlError",
    );
  }
  assert.throws(
    () => store.sql.exec("INSERT INTO marker VALUES ('x'); COMMIT"),
    (error) =>
      error instanceof SqlTransactionControlError && /COMMIT/.test(error.message),
  );
  assert.equal(store.sql.exec("SELECT count(*) AS c FROM marker").toArray()[0].c, 0);
  store.sql.exec("INSERT INTO marker VALUES ('BEGIN; COMMIT') -- ROLLBACK");
  assert.equal(store.sql.exec("SELECT count(*) AS c FROM marker").toArray()[0].c, 1);

  // A thrown transactionSync does not poison the actor turn (unlike a thrown
  // storage.transaction): writes after the caught throw still commit, while a
  // method that throws rolls back its SQL and KV writes.
  const dir = await mkdtemp(path.join(os.tmpdir(), "platform-rule-sqltxn-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = createLocalRuntime({ file: path.join(dir, "root.json") });
  t.after(() => runtime.close());
  const actor = runtime.define("local-txn", (ctx) => ({
    async run() {
      ctx.storage.sql.exec("CREATE TABLE t(v TEXT)");
      ctx.storage.sql.exec("INSERT INTO t(v) VALUES ('first')");
      let syncError = null;
      try {
        ctx.storage.transactionSync(() => {
          ctx.storage.sql.exec("INSERT INTO t(v) VALUES ('rolled-back')");
          throw new Error("stop");
        });
      } catch (error) {
        syncError = error;
      }
      let asyncError = null;
      try {
        ctx.storage.transactionSync(async () => {
          ctx.storage.sql.exec("INSERT INTO t(v) VALUES ('async-rolled-back')");
        });
      } catch (error) {
        asyncError = error;
      }
      await ctx.storage.put("after", "committed");
      return {
        syncError: syncError?.message,
        asyncError: asyncError?.name,
        rows: ctx.storage.sql
          .exec("SELECT v FROM t ORDER BY rowid")
          .toArray()
          .map((row) => row.v),
      };
    },
    async read() {
      return {
        after: await ctx.storage.get("after"),
        rows: ctx.storage.sql
          .exec("SELECT v FROM t ORDER BY rowid")
          .toArray()
          .map((row) => row.v),
      };
    },
    async fail() {
      ctx.storage.sql.exec("INSERT INTO t(v) VALUES ('failed-turn')");
      await ctx.storage.put("failed", true);
      throw new Error("boom");
    },
  }));
  assert.deepEqual(await actor.call("run"), {
    syncError: "stop",
    asyncError: "SqlAsyncTransactionError",
    rows: ["first"],
  });
  assert.deepEqual(await actor.call("read"), { after: "committed", rows: ["first"] });
  await assert.rejects(() => actor.call("fail"), /boom/);
  assert.deepEqual(
    await actor.call("read"),
    { after: "committed", rows: ["first"] },
    "a failed turn rolls back its SQL and KV writes",
  );
});

test("platform rule: SQL batch is atomic, foreign keys are on, and large integer reads throw RangeError", async (t) => {
  const platform = createActorPlatform();
  const store = platform.storageFor("sql-constraints");
  store.sql.exec("CREATE TABLE parent(id INTEGER PRIMARY KEY)");
  store.sql.exec(
    "CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))",
  );
  assert.throws(
    () => store.sql.exec("INSERT INTO child(id, parent_id) VALUES (1, 99)"),
    /FOREIGN KEY constraint failed/,
  );
  store.sql.exec("INSERT INTO parent(id) VALUES (1)");
  store.sql.exec("INSERT INTO child(id, parent_id) VALUES (1, 1)");
  store.sql.exec("CREATE TABLE big(n INTEGER)");
  store.sql.exec("INSERT INTO big(n) VALUES (9007199254740993)");
  assert.throws(
    () => store.sql.exec("SELECT n FROM big").toArray(),
    (error) =>
      error instanceof RangeError &&
      /too large to be represented as a JavaScript number/.test(error.message),
  );

  await withFakeEdge(async () => {
    await batchSql([
      { sql: "create table parent(id integer primary key)", params: [] },
      {
        sql: "create table child(id integer primary key, parent_id integer references parent(id))",
        params: [],
      },
    ]);
    await assert.rejects(
      () =>
        batchSql([
          { sql: "insert into child(id, parent_id) values (?, ?)", params: [1, 99] },
        ]),
      /FOREIGN KEY constraint failed/,
    );
    await batchSql([
      { sql: "insert into parent(id) values (?)", params: [1] },
      { sql: "insert into child(id, parent_id) values (?, ?)", params: [1, 1] },
    ]);
    assert.equal((await sql("select count(*) as c from child"))[0].c, 1);

    // One failing statement rolls back every earlier statement in the batch.
    await batchSql([
      { sql: "create table b(id integer primary key, name text unique)", params: [] },
    ]);
    await batchSql([
      { sql: "insert into b(id, name) values (?, ?)", params: [1, "one"] },
    ]);
    await assert.rejects(
      () =>
        batchSql([
          { sql: "insert into b(id, name) values (?, ?)", params: [2, "two"] },
          { sql: "insert into b(id, name) values (?, ?)", params: [2, "duplicate"] },
        ]),
      /UNIQUE constraint failed/,
    );
    assert.equal((await sql("select count(*) as c from b"))[0].c, 1);

    await batchSql([{ sql: "create table big(n integer)", params: [] }]);
    await batchSql([
      { sql: "insert into big(n) values (9007199254740993)", params: [] },
    ]);
    await assert.rejects(
      () => sql("select n from big"),
      /too large to be represented as a JavaScript number/,
    );

    // Bound value cap, parameter cap, and raw transaction control are refused
    // before SQL runs over the Edge SQLDB door as well.
    await assert.rejects(
      () => sql("select ? as v", ["x".repeat(SQL_MAX_PARAM_BYTES + 1)]),
      /SQL parameter too large/,
    );
    await assert.rejects(
      () => sql("select 1", new Array(SQL_MAX_PARAMS + 1).fill(1)),
      /too many SQL variables/,
    );
    await assert.rejects(() => sql("BEGIN"), /transaction-control|not allowed/i);
    await assert.rejects(
      () =>
        batchSql([
          { sql: "insert into b(id, name) values (?, ?)", params: [3, "three"] },
          { sql: "COMMIT", params: [] },
        ]),
      /transaction-control|not allowed/i,
    );
    assert.equal(
      (await sql("select count(*) as c from b"))[0].c,
      1,
      "a rejected batch ran nothing",
    );
  });
});

test("platform rule: absent storage.get is undefined and undefined values survive storage and local persistence", async (t) => {
  const NOW = 1_700_000_000_000;
  // storage.d.ts: get() resolves undefined for an absent key (not null); the
  // platform codec round-trips top-level/object/array undefined (SuperJSON
  // meta "undefined"), so put(key, undefined) stores an existing key.
  const platform = createActorPlatform({ start: NOW });
  const { ctx } = platform.register("undefined-check", {});
  assert.equal(await ctx.storage.get("missing"), undefined);
  await ctx.storage.put("u", undefined);
  assert.equal(await ctx.storage.get("u"), undefined);
  assert.deepEqual(
    [...(await ctx.storage.list())],
    [["u", undefined]],
    "an undefined value keeps its key in list()",
  );
  assert.equal(await ctx.storage.delete("u"), true, "delete reports the undefined-valued key existed");
  assert.equal(await ctx.storage.delete("u"), false);
  assert.equal(await ctx.storage.transaction(async (txn) => txn.get("missing")), undefined);
  await ctx.storage.transaction(async (txn) => {
    await txn.put("tu", undefined);
  });
  assert.equal(await ctx.storage.delete("tu"), true);
  platform.stopTimers();

  // Local stand-in: cloning and disk persistence keep undefined instead of
  // JSON dropping object keys or turning array slots into null.
  const dir = await mkdtemp(path.join(os.tmpdir(), "platform-rule-undefined-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "root.json");
  const first = createLocalRuntime({ file });
  const writer = first.define("undefined-local", ({ storage }) => ({
    async write() {
      await storage.put("u", undefined);
      await storage.put("nested", { a: undefined, list: [undefined, 1] });
    },
  }));
  await writer.call("write");
  first.close();

  const second = createLocalRuntime({ file });
  t.after(() => second.close());
  const reader = second.define("undefined-local", ({ storage }) => ({
    async read(key) {
      return await storage.get(key);
    },
    async has(key) {
      return (await storage.list()).has(key);
    },
    async remove(key) {
      return await storage.delete(key);
    },
  }));
  assert.equal(await reader.call("read", "missing"), undefined);
  assert.equal(await reader.call("has", "u"), true, "an undefined value persists as an existing key");
  assert.equal(await reader.call("read", "u"), undefined);
  assert.deepEqual(await reader.call("read", "nested"), { a: undefined, list: [undefined, 1] });
  assert.equal(await reader.call("remove", "u"), true);
  assert.equal(await reader.call("has", "u"), false);
});
