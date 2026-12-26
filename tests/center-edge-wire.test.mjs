// FIRST PRIORITY 1/2: the real @telnyx/edge-runtime 0.16.2 codec on every
// actor call (args + answer), storage put and SQL value, and the actor border
// answers: no shared objects, press result sent once, no slow deep clone.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  EDGE_RUNTIME_VERSION,
  SAME_AS_RESULT,
  actorAnswer,
  decode,
  encode,
  unshareAnswer,
  wireArgs,
  wireSqlBinding,
  wireValue,
} from "../lib/center/edge/wire.mjs";
import {
  createLocalRuntime,
  createLocalCenter,
  listenLocalCenter,
} from "../lib/center/edge/local.mjs";
import { createRemoteApp } from "../lib/center/edge/remote.mjs";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { PRESS_ACTIONS, fixtureFor, runPressTable } from "../scripts/press-table.mjs";
import { AudioRelay } from "../relay/src/index.ts";

const SECRET = "wire-test-center-secret-0123456789";
const NOW = 1_700_000_000_000;

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-edge-wire-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function isCircularAt(at) {
  return (error) =>
    error?.name === "CodecError" &&
    error?.kind === "circular" &&
    error?.message === `cannot encode circular reference at ${at}`;
}

function pressArgs(extra = {}) {
  return {
    sessionId: "sess_table",
    action: "call:own",
    event: { type: "call.answerQueued", callId: "call_queued", agentId: "agt_maya" },
    ...extra,
  };
}

test("real edge codec 0.16.2 rejects the raw press answer with the platform's exact error", async (t) => {
  assert.equal(EDGE_RUNTIME_VERSION, "0.16.2");
  const dir = await tempDir(t);
  const local = createLocalCenter({
    file: path.join(dir, "center.json"),
    secret: SECRET,
    clock: () => NOW,
  });
  t.after(() => local.close());
  const fixture = fixtureFor("Answer", { recordingOn: false });
  await local.core.submit({ type: "app.bootstrap", internal: true, records: fixture.records });
  // The old failure, reproduced with the real platform codec's exact text:
  // decision.stateResult is the same object as answer.result.
  const raw = await local.core.press(pressArgs({ sync: { since: 0, epoch: null } }));
  assert.equal(raw.ok, true, JSON.stringify(raw));
  assert.equal(raw.decision.stateResult, raw.result);
  assert.throws(
    () => encode(raw),
    isCircularAt(".decision.stateResult"),
    "the real codec rejects the raw press answer at the duplicated result",
  );
  // A plain shared object fails the same way, anywhere in the value.
  const shared = { n: 1 };
  assert.throws(() => wireValue({ first: shared, second: shared }), isCircularAt(".second"));
});

test("local runtime puts actor args, answers and storage through the real codec", async (t) => {
  const dir = await tempDir(t);
  const runtime = createLocalRuntime({ file: path.join(dir, "runtime.json") });
  t.after(() => runtime.close());
  const calls = [];
  const probe = runtime.define("probe", ({ storage }) => ({
    mark(value) {
      calls.push("mark");
      return { value };
    },
    echo(value) {
      return value;
    },
    sameAnswer() {
      const value = { n: 1 };
      return { first: value, second: value };
    },
    async putSame() {
      const value = { n: 1 };
      await storage.put("bad", { first: value, second: value });
      return true;
    },
    async putGood() {
      await storage.put("good", { at: new Date(1234), missing: undefined, text: "ok" });
      return storage.get("good");
    },
    nothing() {},
  }));

  // Shared args are refused before the method runs, with the exact error.
  const shared = { n: 1 };
  await assert.rejects(probe.call("mark", { first: shared, second: shared }), isCircularAt("[0].second"));
  assert.deepEqual(calls, [], "a bad argument never reaches the method");

  // Args cross the codec both ways: Date and undefined survive.
  const echoed = await probe.call("echo", { at: new Date(1234), missing: undefined, list: [1] });
  assert.ok(echoed.at instanceof Date);
  assert.equal(echoed.at.getTime(), 1234);
  assert.equal(echoed.missing, undefined);
  assert.deepEqual(echoed.list, [1]);

  // Shared answer objects are refused by the runtime's encode.
  await assert.rejects(probe.call("sameAnswer"), isCircularAt(".second"));

  // Shared storage values are refused by the same codec, before saving.
  await assert.rejects(probe.call("putSame"), isCircularAt(".second"));
  assert.equal(await probe.storage.get("bad"), undefined);

  // Good storage values round-trip through the codec.
  const good = await probe.call("putGood");
  assert.ok(good.at instanceof Date);
  assert.equal(good.missing, undefined);
  assert.equal(good.text, "ok");

  // undefined answers encode and decode like the platform does.
  assert.equal(await probe.call("nothing"), undefined);
});

test("wireSqlBinding puts SQL bind values and result rows through the real codec", async () => {
  const seen = [];
  let nextResult = { results: [{ id: "row_1", at: new Date(5), missing: undefined }], success: true, meta: {} };
  let failBind = false;
  const fake = {
    prepare(text) {
      let params = [];
      const statement = {
        bind(...values) {
          if (failBind) throw new Error("bind should not be reached");
          params = values;
          seen.push({ text, params });
          return statement;
        },
        async all() {
          return { ...nextResult, results: [...nextResult.results] };
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        },
        async first() {
          return nextResult.results[0] ?? null;
        },
      };
      return statement;
    },
    async batch(statements) {
      return statements.map(() => ({ results: [], success: true, meta: {} }));
    },
    async exec() {
      return { count: 0 };
    },
  };
  const wired = wireSqlBinding(fake);
  assert.equal(wireSqlBinding(wired), wired, "wrapping twice is the same binding");

  const shared = { n: 1 };
  failBind = true;
  assert.throws(
    () => wired.prepare("insert into t values (?)").bind({ first: shared, second: shared }),
    isCircularAt(".second"),
  );
  failBind = false;

  const bound = wired.prepare("insert into t values (?)").bind(new Date(77), undefined, "x");
  await bound.run();
  assert.ok(seen[0].params[0] instanceof Date);
  assert.equal(seen[0].params[0].getTime(), 77);
  assert.equal(seen[0].params[1], undefined);
  assert.equal(seen[0].params[2], "x");

  const rows = await wired.prepare("select * from t").all();
  assert.ok(rows.results[0].at instanceof Date);
  assert.equal(rows.results[0].at.getTime(), 5);
  assert.equal(rows.results[0].missing, undefined);

  // A shared result row is refused by the real codec too.
  const rowShared = { n: 2 };
  nextResult = {
    results: [{ first: rowShared, second: rowShared }],
    success: true,
    meta: {},
  };
  await assert.rejects(wired.prepare("select 1").all(), isCircularAt(".results[0].second"));
});

test("local Center actor border answers every method through the real codec", async (t) => {
  const dir = await tempDir(t);
  const local = createLocalCenter({
    file: path.join(dir, "center.json"),
    secret: SECRET,
    clock: () => NOW,
  });
  t.after(() => local.close());
  // local.mjs wraps the SQL binding it hands to actors too.
  const shared = { n: 1 };
  const fakeDb = {
    prepare() {
      return { bind() { return this; }, async all() { return { results: [] }; } };
    },
    async batch() { return []; },
  };
  const localWithDb = createLocalCenter({
    file: path.join(dir, "center-db.json"),
    secret: SECRET,
    clock: () => NOW,
    db: fakeDb,
  });
  t.after(() => localWithDb.close());
  assert.throws(
    () =>
      localWithDb.centerActor.env.DB.prepare("select 1").bind({ first: shared, second: shared }),
    isCircularAt(".second"),
  );

  const fixture = fixtureFor("Answer", { recordingOn: false });
  // Import / bootstrap through the actor call (args and answer on the wire).
  const imported = await local.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records: fixture.records,
  });
  assert.equal(imported.result.imported, true);
  wireValue(imported);

  // Press: decision.stateResult is the marker, never a second copy of result.
  const answer = await local.centerActor.call("press", pressArgs({ sync: { since: 0, epoch: null } }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.decision.stateResult, SAME_AS_RESULT);
  assert.ok(answer.decision.viewer, "viewer is still present once for the site");
  assert.notEqual(answer.decision.stateResult, answer.result);
  const decodedAnswer = wireValue(answer);
  assert.equal(decodedAnswer.decision.stateResult, SAME_AS_RESULT);

  // ask, changes (full, partial and unchanged), due, work, beginSend, markResult.
  const ask = await local.centerActor.call("ask", "pendingHistory", { count: true });
  assert.deepEqual(wireValue(ask), { count: 0 });

  const full = await local.centerActor.call("changes", 0, null);
  assert.equal(full.full, true);
  assert.ok(full.records && typeof full.records === "object");
  wireValue(full);

  const partial = await local.centerActor.call("changes", 0, full.epoch);
  assert.equal(partial.full, false);
  assert.equal(partial.changed, true);
  assert.equal(partial.epoch, full.epoch);
  wireValue(partial);

  const unchanged = await local.centerActor.call("changes", full.version, full.epoch);
  assert.equal(unchanged.full, false);
  assert.equal(unchanged.changed, false);
  wireValue(unchanged);

  const due = await local.centerActor.call("due", NOW);
  assert.ok(Array.isArray(due));
  wireValue(due);
  const work = await local.centerActor.call("work", NOW);
  assert.equal(typeof work, "object");
  wireValue(work);

  const records = local.core.read();
  const commandKey = Object.keys(records).find((key) => key.startsWith("cmd:"));
  assert.ok(commandKey, "the press saved a command row");
  const commandId = commandKey.slice("cmd:".length);
  const claimed = await local.centerActor.call("beginSend", commandId, NOW);
  assert.ok(claimed, "beginSend answers the claimed row");
  wireValue(claimed);
  const marked = await local.centerActor.call("markResult", commandId, { ok: true, result: { ok: true } }, NOW);
  assert.equal(marked.phase, "sent");
  wireValue(marked);

  // A refusal answer carries no decision and also encodes cleanly.
  const refused = await local.centerActor.call("press", {
    sessionId: "sess_table",
    action: "call:own",
    event: { type: "call.hold", callId: "call_missing", agentId: "agt_maya" },
    sync: { since: 0, epoch: null },
  });
  assert.equal(refused.ok, false);
  wireValue(refused);
});

test("test harness actor platform wires args, answers, storage and SQL through the real codec", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
  });
  t.after(() => world.close());

  // Storage put in the harness goes through the real codec.
  const shared = { n: 1 };
  const store = world.centerCtx.storage;
  await assert.rejects(store.put("same", { first: shared, second: shared }), isCircularAt(".second"));

  // Args to an actor call go through the real codec (bootstrap import shape).
  await assert.rejects(
    world.centerActor.submit({
      type: "app.bootstrap",
      internal: true,
      eventId: "wire_arg_probe",
      records: { first: shared, second: shared },
    }),
    isCircularAt("[0].records.second"),
  );

  const fixture = fixtureFor("Answer", { recordingOn: false });
  const imported = await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: fixture.records,
  });
  assert.equal(imported.result.imported, true);
  wireValue(imported);

  // Actor answer and sync answer both pass the harness encode.
  const answer = await world.centerActor.press(pressArgs({ sync: { since: 0, epoch: null } }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.decision.stateResult, SAME_AS_RESULT);
  wireValue(answer);
});

test("every press-table action succeeds through the signed remote door on the real codec", async () => {
  const rows = await runPressTable({
    samples: 1,
    doors: ["remote"],
    actions: PRESS_ACTIONS,
    recordingOn: false,
  });
  assert.equal(rows.length, PRESS_ACTIONS.length);
  assert.deepEqual(rows.map((row) => row.action), PRESS_ACTIONS);
  for (const row of rows) {
    assert.equal(row.door, "remote");
    assert.ok(row.bytes > 0, `${row.action} answered bytes`);
  }
});

test("site remote resolves the same-as-result marker on a pressPart answer", async (t) => {
  const dir = await tempDir(t);
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: SECRET,
  });
  t.after(() => local.stop());
  const fixture = fixtureFor("status", { recordingOn: false });
  // Enough staff records that the site answer estimate picks the small
  // pressPart state instead of the full snapshot.
  for (let i = 0; i < 200; i += 1) {
    fixture.records[`agent:dummy_${i}`] = {
      id: `dummy_${i}`,
      display_name: `Dummy Staff ${i}`,
      status: "Available",
    };
  }
  await local.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records: fixture.records,
  });
  const remote = createRemoteApp({ url: local.url, secret: SECRET });
  const answer = await remote.press({
    sessionId: "sess_table",
    action: "call:own",
    event: {
      type: "call.startOutbound",
      input: {
        agentId: "agt_maya",
        destination: "+14155550142",
        callerLabel: "Fictional Caller",
      },
    },
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(
    answer.state?.partial,
    true,
    `the answer carried the small pressPart state: ${JSON.stringify(answer.state).slice(0, 200)}`,
  );
  const newCallId = answer.result?.call?.id;
  assert.ok(newCallId);
  const ids = (answer.state.snapshot?.calls ?? []).map((call) => call.id);
  assert.ok(
    ids.includes(newCallId),
    "the site built the partial state from the resolved result, not the marker string",
  );
});

test("actorAnswer removes shared objects without deep cloning unique big subtrees", (t) => {
  // A press-shaped answer: result is duplicated once in decision.stateResult,
  // and the state is one large unique subtree.
  const bigState = [];
  for (let i = 0; i < 4000; i += 1) {
    bigState.push({ id: `row_${i}`, text: "x".repeat(120), nested: { n: i } });
  }
  const shared = { ok: true, call: { id: "call_1" } };
  const raw = {
    ok: true,
    status: 200,
    result: shared,
    state: { rows: bigState, viewer: { id: "person_table" } },
    decision: { stateKind: "full", viewer: { id: "person_table" }, payload: {}, stateResult: shared },
  };

  const started = performance.now();
  const shaped = actorAnswer(raw);
  const elapsed = performance.now() - started;

  assert.equal(shaped.decision.stateResult, SAME_AS_RESULT);
  assert.equal(shaped.result, shared, "unique result is kept by reference");
  assert.equal(shaped.state, raw.state, "unique big state is never deep-cloned");
  assert.equal(shaped.state.rows, bigState, "unique big rows keep their reference");
  // The shaped answer encodes cleanly and still carries the big state.
  const decoded = decode(encode(shaped));
  assert.equal(decoded.state.rows.length, 4000);
  assert.equal(decoded.decision.stateResult, SAME_AS_RESULT);

  // Shared subtrees are copied per occurrence, unique ones stay by reference.
  const second = { shared: true };
  const unique = { keep: true };
  const withShared = unshareAnswer({ a: second, b: second, unique });
  assert.notEqual(withShared.a, withShared.b);
  assert.deepEqual(withShared.a, { shared: true });
  assert.equal(withShared.unique, unique);
  t.diagnostic(`actorAnswer ${elapsed.toFixed(2)} ms for ${JSON.stringify(raw).length} byte answer`);
});

test("AudioRelay room actor answers encode on the real codec", async (t) => {
  const stored = new Map();
  const ctx = {
    id: "call-wire-room",
    storage: {
      async get(key) {
        return stored.get(key);
      },
      async put(key, value) {
        stored.set(key, value);
      },
    },
  };
  const env = {
    APP_PUBLIC_URL: "https://app.test",
    SECRETS: {
      async get() {
        return "";
      },
    },
  };
  const warn = console.warn;
  console.warn = () => {};
  t.after(() => {
    console.warn = warn;
  });
  const relay = new AudioRelay(ctx, env);
  const reserved = await relay.reserveJti("jti-wire-1", Math.floor(NOW / 1000) + 60);
  wireValue(reserved);
  const stats = await relay.stats();
  wireValue(stats);
  const control = await relay.applyControl({ v: 1, talk: ["staff"] });
  wireValue(control);
  for (let i = 0; i < 20; i += 1) {
    if (!relay.saveRunning && relay.pendingSave === null) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  if (stored.has("room")) wireValue(stored.get("room"));
});
