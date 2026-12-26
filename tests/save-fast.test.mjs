import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { productionPlans } from "../lib/center/plans.mjs";
import { ActorStore } from "../lib/center/edge/storage.mjs";
import { personFixture } from "./helpers/person.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };

async function spyCenter() {
  const signIn = personFixture({ username: "save.admin", role: "admin", staffId: "agt_maya" });
  const base = new MemoryStore({
    records: { ...seedCallRecords(SEED), ...signIn.records },
  });
  let written = [];
  const store = {
    load: () => base.load(),
    commit: async (changed, options) => {
      written = Object.keys(changed);
      return base.commit(changed, options);
    },
  };
  let now = Date.now();
  const center = await openCenter({ store, plans: productionPlans(), clock: () => now });
  return { center, written: () => written, fields: signIn.fields };
}

function printed(label, keys) {
  const kinds = keys.map((key) => key.replace(/:[^.]+$/, ""));
  console.log(`save-fast rows ${label}: ${keys.length} [${kinds.join(", ")}]`);
}

test("save-fast 2: prints which records Answer, call.hold and call.unhold write", async () => {
  const { center, written, fields } = await spyCenter();
  await center.submit({
    type: "call.enqueueInbound",
    ...fields,
    input: { caller_number: "+12125550100", destination_number: "+12028675300", queue_id: "q_intake" },
  });
  const callId = Object.keys(center.read()).find((key) => key.startsWith("call:")).slice(5);

  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId, ...fields });
  const answerRows = written();
  printed("answer", answerRows);
  assert.deepEqual(
    answerRows.map((key) => key.split(":")[0]).sort(),
    ["agent", "call", "cmd", "leg", "meta"],
  );

  await center.submit({
    type: "call.onAgentAnswered",
    internal: true,
    sessionId: callId,
    callControlId: "agent-cc-1",
  });
  await center.submit({
    type: "call.onBridged",
    internal: true,
    sessionId: callId,
    callControlId: "cust-cc-1",
  });

  await center.submit({ type: "call.hold", callId, ...fields });
  const holdRows = written();
  printed("call.hold", holdRows);
  assert.deepEqual(
    holdRows.map((key) => key.split(":")[0]).sort(),
    ["call", "cmd", "meta"],
  );

  await center.submit({ type: "call.confirmControl", internal: true, callId, control: "hold", ok: true });
  await center.submit({ type: "call.unhold", callId, ...fields });
  const unholdRows = written();
  printed("call.unhold", unholdRows);
  assert.deepEqual(
    unholdRows.map((key) => key.split(":")[0]).sort(),
    ["call", "cmd", "meta"],
  );
});

test("save-fast 2: ActorStore drops writes whose content is unchanged", async () => {
  const map = new Map();
  let puts = 0;
  let deletes = 0;
  const storage = {
    async get(key) {
      return map.get(key);
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      const keys = [...map.keys()].filter((key) => key.startsWith(prefix)).sort().slice(0, limit);
      return new Map(keys.map((key) => [key, map.get(key)]));
    },
    async transaction(fn) {
      return fn({
        get: async (key) => map.get(key),
        put: async (key, value) => {
          puts += 1;
          map.set(key, value);
        },
        delete: async (key) => {
          deletes += 1;
          map.delete(key);
        },
      });
    },
  };
  const store = new ActorStore({ storage });
  await store.load();
  const first = await store.commit({ "call:c1": { id: "c1", n: 1 }, "a": { x: 1 } }, { expectedVersion: 0 });
  assert.equal(first.version, 1);
  assert.equal(puts, 3, "two records plus the version key");

  puts = 0;
  // Same content, different key order: nothing is put, the version stays.
  const again = await store.commit(
    { "call:c1": { n: 1, id: "c1" }, "a": { x: 1 } },
    { expectedVersion: 1 },
  );
  assert.equal(again.version, 1);
  assert.equal(puts, 0, "unchanged content is not written");

  // Mixed: only the changed record and the version key are written.
  const mixed = await store.commit(
    { "call:c1": { n: 1, id: "c1" }, "a": { x: 2 }, "b": { y: 3 } },
    { expectedVersion: 1 },
  );
  assert.equal(mixed.version, 2);
  assert.equal(puts, 3, "changed record a, new record b, version key");

  puts = 0;
  deletes = 0;
  const missing = await store.commit({ "never:there": null }, { expectedVersion: 2 });
  assert.equal(missing.version, 2);
  assert.equal(deletes, 0, "deleting an absent record writes nothing");

  await assert.rejects(
    store.commit({ "a": { x: 2 } }, { expectedVersion: 0 }),
    (error) => error?.code === "CENTER_VERSION_CONFLICT",
  );
  assert.equal(puts, 0, "version check still happens before writes");
});
