import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTOR_ORDER,
  ActorCallTimeoutError,
  ActorWaitOrderError,
  actorCallsStrict,
  actorClient,
  actorRank,
  actorStub,
  canWaitActor,
  hasActorBinding,
  setActorCallsStrict,
  tellActor,
  waitActor,
} from "../lib/center/edge/actor-calls.mjs";
import {
  CENTER_SQL_LOOK_TIMEOUT_MS,
  CHANGEOVER_LOOK_TIMEOUT_MS,
  createCenterCore,
} from "../lib/center/edge/core.mjs";
import { createLocalRuntime } from "../lib/center/edge/local.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));

test("one-way calls: order table allows only downward waited calls", () => {
  assert.deepEqual(ACTOR_ORDER, { front: 2, sender: 1, center: 0, room: 0 });
  for (const alias of ["site", "function", "relay", "http", "front"]) {
    assert.equal(actorRank(alias), 2, `${alias} is the front`);
  }
  assert.equal(actorRank("sender"), 1);
  assert.equal(actorRank("center"), 0);
  assert.equal(actorRank("room"), 0);
  assert.equal(actorRank("unknown"), null);

  const allowed = [
    ["front", "sender"],
    ["front", "center"],
    ["front", "room"],
    ["sender", "center"],
    ["sender", "room"],
    ["site", "center"],
    ["function", "sender"],
    ["relay", "room"],
  ];
  for (const [from, to] of allowed) {
    assert.equal(canWaitActor(from, to), true, `${from} -> ${to} is downward`);
  }
  const forbidden = [
    ["center", "sender"],
    ["center", "front"],
    ["center", "room"],
    ["center", "center"],
    ["room", "sender"],
    ["room", "center"],
    ["room", "front"],
    ["sender", "front"],
    ["sender", "sender"],
    ["front", "front"],
    ["front", "sender2"],
  ];
  for (const [from, to] of forbidden) {
    assert.equal(canWaitActor(from, to), false, `${from} -> ${to} is not downward`);
  }
});

test("one-way calls: strict upward wait throws without calling the stub; live logs and skips", async () => {
  const previous = setActorCallsStrict(true);
  try {
    assert.equal(actorCallsStrict(), true);
    let called = 0;
    const senderStub = {
      work() {
        called += 1;
        return { ok: true };
      },
    };
    await assert.rejects(
      () =>
        waitActor({
          from: "center",
          to: "sender",
          stub: senderStub,
          method: "work",
        }),
      (error) => {
        assert.ok(error instanceof ActorWaitOrderError);
        assert.equal(error.code, "ACTOR_WAIT_UPWARD");
        assert.equal(error.from, "center");
        assert.equal(error.to, "sender");
        assert.equal(error.method, "work");
        return true;
      },
    );
    assert.equal(called, 0, "strict upward wait never invokes the callee");

    // Downward waits still work and time out when the callee does not answer.
    const centerStub = {
      due(now) {
        return Promise.resolve({ ran: true, now });
      },
      hang() {
        return new Promise(() => {});
      },
    };
    assert.deepEqual(
      await waitActor({
        from: "sender",
        to: "center",
        stub: centerStub,
        method: "due",
        args: [7],
      }),
      { ran: true, now: 7 },
    );
    await assert.rejects(
      () =>
        waitActor({
          from: "sender",
          to: "center",
          stub: centerStub,
          method: "hang",
          timeoutMs: 20,
        }),
      (error) => error instanceof ActorCallTimeoutError && error.code === "ACTOR_CALL_TIMEOUT",
    );

    setActorCallsStrict(false);
    assert.equal(actorCallsStrict(), false);
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    let liveCalled = 0;
    const liveSender = {
      work() {
        liveCalled += 1;
        return {};
      },
    };
    try {
      const result = await waitActor({
        from: "center",
        to: "sender",
        stub: liveSender,
        method: "work",
      });
      assert.equal(result, undefined);
      assert.equal(liveCalled, 0, "live upward wait is skipped too");
    } finally {
      console.warn = realWarn;
    }
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], "actor_call_upward_skipped");
    assert.equal(warnings[0][1].code, "ACTOR_WAIT_UPWARD");
    assert.equal(warnings[0][1].from, "center");
    assert.equal(warnings[0][1].to, "sender");
    assert.equal(warnings[0][1].method, "work");
  } finally {
    setActorCallsStrict(previous);
  }
});

test("one-way calls: actorStub, tellActor and actorClient share one home", async () => {
  assert.equal(hasActorBinding(null), false);
  assert.equal(hasActorBinding({}), false);
  assert.equal(hasActorBinding((name) => ({ name })), true);
  assert.equal(
    hasActorBinding({ get(name) { return { name }; } }),
    true,
  );
  assert.deepEqual(actorStub({ get: (name) => ({ name }) }, "center"), { name: "center" });

  let syncCalls = 0;
  let asyncCalls = 0;
  const stub = {
    syncThrow() {
      syncCalls += 1;
      throw new Error("sync failure");
    },
    asyncReject() {
      asyncCalls += 1;
      return Promise.reject(new Error("async failure"));
    },
    missingTarget: "not a function",
  };
  assert.equal(
    tellActor({ from: "center", to: "sender", stub, method: "syncThrow" }),
    false,
    "a sync throw is caught; the tell did not start",
  );
  assert.equal(
    tellActor({ from: "center", to: "sender", stub, method: "asyncReject" }),
    true,
    "an async rejection is caught without failing the caller",
  );
  assert.equal(syncCalls, 1);
  assert.equal(asyncCalls, 1);
  assert.equal(
    tellActor({ from: "center", to: "sender", stub, method: "missingTarget" }),
    false,
  );
  assert.equal(
    tellActor({ from: "center", to: "sender", stub: null, method: "syncThrow" }),
    false,
  );
  await new Promise((resolve) => setTimeout(resolve, 5));

  const previous = setActorCallsStrict(true);
  try {
    const calls = [];
    const centerStub = {
      submit(event) {
        calls.push(event.type);
        return { type: event.type };
      },
      work() {
        return { hasCommands: false };
      },
    };
    const center = actorClient({
      from: "sender",
      to: "center",
      binding: { idFromName: () => centerStub },
      name: "center",
    });
    assert.deepEqual(await center.submit({ type: "sender.test" }), {
      type: "sender.test",
    });
    assert.deepEqual(calls, ["sender.test"]);

    let called = 0;
    const senderStub = {
      work() {
        called += 1;
        return {};
      },
    };
    const wrongWay = actorClient({
      from: "center",
      to: "sender",
      binding: { get: () => senderStub },
      name: "sender",
    });
    await assert.rejects(
      () => wrongWay.work(),
      (error) => error.code === "ACTOR_WAIT_UPWARD",
    );
    assert.equal(called, 0);
  } finally {
    setActorCallsStrict(previous);
  }
});

test("one-way static guard: actor stubs are made only in actor-calls.mjs", () => {
  const roots = ["lib", "relay/src", "app", "scripts"];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (/\.(mjs|js|ts|tsx)$/.test(entry)) files.push(full);
    }
  };
  for (const root of roots) walk(path.join(REPO, root));

  const home = path.join(REPO, "lib/center/edge/actor-calls.mjs");
  const outside = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const rel = path.relative(REPO, file);
    if (file !== home) {
      assert.doesNotMatch(
        source,
        /\.idFromName\s*\(/,
        `${rel} calls idFromName outside actor-calls.mjs`,
      );
      const matches = source.match(/\bidFromName\b/g) ?? [];
      if (matches.length > 0) {
        outside.push({ rel, count: matches.length, source });
      }
    }
  }
  // The local stand-in only declares binding shapes named idFromName; it never
  // calls one. No other app file mentions the name.
  assert.deepEqual(
    outside.map((entry) => entry.rel),
    ["lib/center/edge/local.mjs"],
  );
  assert.equal(outside[0].count, 2);
  assert.equal(outside[0].source.includes("idFromName(name)"), true);
  assert.equal(outside[0].source.includes("idFromName(room)"), true);
});

test("one-way static guard: Center background work is downward and ensureAlarm stays a tell", () => {
  const senderWiring = readFileSync(
    path.join(REPO, "lib/center/edge/sender-wiring.mjs"),
    "utf8",
  );
  const centerActor = readFileSync(
    path.join(REPO, "lib/center/edge/center-actor.ts"),
    "utf8",
  );
  const callMap = readFileSync(path.join(REPO, "golive/CALL-MAP.md"), "utf8");

  // Sender is higher than Center: Sender awaits Center.background and
  // Center.backgroundResult; the reverse wait is forbidden.
  assert.equal(canWaitActor("sender", "center"), true);
  assert.equal(canWaitActor("center", "sender"), false);
  assert.match(
    senderWiring,
    /await center\.background\(/,
    "Sender awaits Center.background",
  );
  assert.match(
    senderWiring,
    /await center\.backgroundResult\(/,
    "Sender awaits Center.backgroundResult",
  );

  // Center tells Sender ensureAlarm without waiting, and never waits on the
  // Sender anywhere (no wait circle).
  const tell = centerActor.match(/function tellSenderEnsureAlarm[\s\S]*?\n}/);
  assert.ok(tell, "tellSenderEnsureAlarm found");
  assert.match(tell[0], /tellActor\(\{/);
  assert.match(tell[0], /method: "ensureAlarm"/);
  assert.doesNotMatch(tell[0], /\bawait\b/, "ensureAlarm is a tell, never awaited");
  assert.doesNotMatch(centerActor, /\bwaitActor\b/, "Center never makes a waited actor call");

  // The call map names the new hops and the tell.
  assert.match(callMap, /Center\.background` \/ `Center\.backgroundResult/);
  assert.match(callMap, /Sender\.ensureAlarm/);
});

test("one-way static guard: Center and Room never await an own-site fetch", () => {
  const centerActor = readFileSync(
    path.join(REPO, "lib/center/edge/center-actor.ts"),
    "utf8",
  );
  const core = readFileSync(path.join(REPO, "lib/center/edge/core.mjs"), "utf8");
  for (const [name, source] of [
    ["center-actor.ts", centerActor],
    ["core.mjs", core],
  ]) {
    assert.doesNotMatch(source, /\bfetch\s*\(/, `${name} has a fetch call`);
  }

  const roomCore = readFileSync(path.join(REPO, "relay/src/core.mjs"), "utf8");
  const start = roomCore.indexOf("  postAppEvent(room, event, user = null, extra = {}) {");
  assert.ok(start >= 0, "postAppEvent found");
  const end = roomCore.indexOf("\n  // ---- outbound queues", start);
  assert.ok(end > start, "postAppEvent block found");
  const postAppEvent = roomCore.slice(start, end);
  assert.doesNotMatch(postAppEvent, /\bawait\b[^\n;]*deliverAppEvent/);
  assert.match(
    postAppEvent,
    /this\.deliverAppEvent\(room, rec, event, body\)\.catch\(\(\) => \{\}\)/,
    "Room app event delivery is backgrounded with errors caught",
  );
  assert.doesNotMatch(roomCore, /\bawait\s+[^\n;]*postAppEvent\s*\(/);

  const relayIndex = readFileSync(path.join(REPO, "relay/src/index.ts"), "utf8");
  assert.doesNotMatch(relayIndex, /\bfetchImpl\b/);
  assert.doesNotMatch(relayIndex, /\bawait\s+fetch\s*\(/);
  assert.match(relayIndex, /private _room\(\): Promise<any>/);
  assert.match(relayIndex, /await this\.ctx\.storage\.get\("room"\)/);
});

test("one-way Center: a slow SQL changeover look is cut off at the limit and resumes later", async () => {
  assert.equal(CHANGEOVER_LOOK_TIMEOUT_MS, 2000);
  assert.ok(CHANGEOVER_LOOK_TIMEOUT_MS <= 2000, "Center SQL look hard limit is 2 s");

  class FakeStorage {
    constructor() {
      this.map = new Map();
      this.alarm = null;
    }
    async get(key) {
      return this.map.get(key);
    }
    async put(key, value) {
      this.map.set(key, value);
    }
    async delete(key) {
      return this.map.delete(key);
    }
    async list({ prefix = "", startAfter, limit = 1000 } = {}) {
      const keys = [...this.map.keys()]
        .filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
        .sort()
        .slice(0, limit);
      return new Map(keys.map((key) => [key, this.map.get(key)]));
    }
    async transaction(fn) {
      const txn = {
        get: async (key) => this.map.get(key),
        put: async (key, value) => this.map.set(key, value),
        delete: async (key) => this.map.delete(key),
        list: async (options) => this.list(options),
      };
      return await fn(txn);
    }
    async getAlarm() {
      return this.alarm;
    }
    async setAlarm(at) {
      this.alarm = Number(at);
    }
    async deleteAlarm() {
      this.alarm = null;
    }
  }

  let looks = 0;
  const hangingDb = {
    prepare() {
      looks += 1;
      return {
        bind() {
          return {
            all() {
              return new Promise(() => {});
            },
            run() {
              return new Promise(() => {});
            },
          };
        },
      };
    },
    async batch() {
      return [];
    },
  };

  const storage = new FakeStorage();
  const core = createCenterCore({
    storage,
    clock: () => 1_000_000,
    changeoverLookTimeoutMs: 30,
    env: {
      DB: hangingDb,
      CC_PERSON_LOGIN: "0",
      COPY_OF_LIVE: "0",
      CC_TRANSFERS: "0",
      CC_BUSY_LINES: "0",
    },
  });
  const started = Date.now();
  const first = await core.runDue(1_000_000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `slow look cut off (${elapsed} ms)`);
  assert.equal(looks, 1);
  assert.equal(first.changeover, undefined, "timed-out look returns nothing this turn");
  const nextAt = 1_000_000 + 15_000;
  assert.equal(first.nextAt, nextAt, "next look is scheduled 15 s later");
  assert.equal(storage.alarm, nextAt, "Center alarm follows the next look");

  // An unrelated due turn before the next look must not restart the SQL call.
  const second = await core.runDue(1_001_000);
  assert.equal(looks, 1, "no SQL look before the scheduled next look");
  assert.equal(second.changeover.ran, false);
  assert.equal(second.changeover.nextAt, nextAt);
});

test("one-way Center: a slow history SQL look is cut off at the 2 s rule", async () => {
  assert.equal(CENTER_SQL_LOOK_TIMEOUT_MS, 2000);
  assert.equal(CHANGEOVER_LOOK_TIMEOUT_MS, CENTER_SQL_LOOK_TIMEOUT_MS);
  const storage = {
    map: new Map(),
    alarm: null,
    async get(key) { return this.map.get(key); },
    async put(key, value) { this.map.set(key, value); },
    async delete(key) { return this.map.delete(key); },
    async list({ prefix = "", startAfter, limit = 1000 } = {}) {
      const keys = [...this.map.keys()]
        .filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
        .sort()
        .slice(0, limit);
      return new Map(keys.map((key) => [key, this.map.get(key)]));
    },
    async transaction(fn) {
      const txn = {
        get: async (key) => this.map.get(key),
        put: async (key, value) => this.map.set(key, value),
        delete: async (key) => this.map.delete(key),
        list: async (options) => this.list(options),
      };
      return await fn(txn);
    },
    async getAlarm() { return this.alarm; },
    async setAlarm(at) { this.alarm = Number(at); },
    async deleteAlarm() { this.alarm = null; },
  };
  let reads = 0;
  const hanging = () => {
    reads += 1;
    return new Promise(() => {});
  };
  const historyStore = {
    read: hanging,
    readAll: hanging,
    readFiltered: hanging,
    readWindow: hanging,
    query: async () => [],
  };
  const core = createCenterCore({
    storage,
    clock: () => 1_000_000,
    historyStore,
    sqlLookTimeoutMs: 30,
    env: {
      CC_PERSON_LOGIN: "0",
      COPY_OF_LIVE: "0",
      CC_TRANSFERS: "0",
      CC_BUSY_LINES: "0",
    },
  });
  const started = Date.now();
  const refused = await core.press({
    viewer: { id: "op_admin", name: "Operator", role: "admin", agentId: null },
    event: { type: "draft.save", callId: "call_missing", notes: "test" },
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `slow history look cut off (${elapsed} ms)`);
  assert.equal(reads, 1);
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 404);
  assert.equal(refused.message, "Unknown call");
});

test("one-way local runtime: a wait circle fails at once and names the calls", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-oneway-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "root.json");
  const runtime = createLocalRuntime({ file });
  t.after(() => runtime.close());

  let center;
  let sender;
  sender = runtime.define("sender", () => ({
    async work() {
      return await center.call("due");
    },
  }));
  center = runtime.define("center", () => ({
    async alarm() {
      return await sender.call("work");
    },
    async due() {
      return "due";
    },
  }));

  await assert.rejects(
    () => center.call("alarm"),
    (error) => {
      assert.equal(error.code, "ACTOR_CALL_CYCLE");
      assert.equal(
        error.message,
        "center.alarm waits for sender.work waits for center.due (actor call wait cycle)",
      );
      return true;
    },
  );
  assert.equal(runtime.cycleError?.code, "ACTOR_CALL_CYCLE");
  await assert.rejects(
    () => sender.call("work"),
    (error) => error.code === "ACTOR_CALL_CYCLE",
    "a dead runtime rejects later calls with the circle error",
  );
});
