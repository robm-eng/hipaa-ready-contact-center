import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { answerQuestion } from "../lib/center/questions.mjs";

function buildPlans() {
  return {
    "test.noop": () => ({ changes: {}, commands: [], result: { ok: true } }),
  };
}

test("personNames returns only id and name for active and removed people and needs audit:read", async () => {
  const store = new MemoryStore({
    records: {
      "person:p1": {
        id: "p1",
        username: "maya",
        display_name: "Maya Chen",
        role: "agent",
        active: true,
        password_hash: "secret-hash",
      },
      "person:p2": {
        id: "p2",
        username: "luis.removed",
        display_name: "Luis Removed",
        role: "agent",
        active: false,
        password_hash: "secret-hash",
      },
      "person:p3": { id: "p3", username: "no.name", role: "agent", active: true },
    },
    version: 1,
  });
  const center = await openCenter({ store, plans: buildPlans() });
  const ctx = { center };
  const answer = await answerQuestion(ctx, "personNames", {
    viewer: { role: "admin" },
    ids: ["p1", "p2", "missing", "p1"],
  });
  assert.deepEqual(answer, [
    { id: "p1", name: "Maya Chen" },
    { id: "p2", name: "Luis Removed" },
  ]);
  const fallback = await answerQuestion(ctx, "personNames", {
    viewer: { role: "supervisor", permissions: ["audit:read"] },
    ids: ["p3"],
  });
  assert.deepEqual(fallback, [{ id: "p3", name: "no.name" }]);
  await assert.rejects(
    answerQuestion(ctx, "personNames", {
      viewer: { role: "supervisor", permissions: ["state:full"] },
      ids: ["p1"],
    }),
    (error) => error.status === 403 && error.code === "FORBIDDEN",
  );
  await assert.rejects(
    answerQuestion(ctx, "personNames", { viewer: { role: "agent" }, ids: ["p1"] }),
    (error) => error.status === 403 && error.code === "FORBIDDEN",
  );
});

test("questions answer reads from Center records only", async () => {
  const store = new MemoryStore({
    records: {
      "call:c1": { id: "c1", state: "queued", queue_id: "q1" },
      "leg:l1": { id: "l1", work_item_id: "c1" },
      "agent:a1": { id: "a1", status: "Available" },
      "callback:cb1": { id: "cb1", status: "done", created_at: "2026-01-01T00:00:00Z" },
      "queue:q1": { id: "q1", name: "Intake" },
      "draft:c1:a1": { call_id: "c1", agent_id: "a1", notes: "call back", updated_at: "2026-01-01T00:00:00Z" },
      "session:s1": { id: "s1", user_id: "p1", expires_at: "2099-01-01T00:00:00Z" },
      "person:p1": { id: "p1", staff_id: "a1", username: "maya", active: true },
      settings: { mode: "demo" },
    },
    version: 2,
  });
  const center = await openCenter({ store, plans: buildPlans() });
  const ctx = { center };
  const call = await answerQuestion(ctx, "call", { callId: "c1" });
  assert.equal(call.state, "queued");
  assert.equal(await answerQuestion(ctx, "call", { callId: "missing" }), null);
  assert.equal((await answerQuestion(ctx, "agent", { agentId: "a1" })).status, "Available");
  assert.equal((await answerQuestion(ctx, "callback", { callbackId: "cb1" })).status, "done");
  assert.equal((await answerQuestion(ctx, "queue", { queueId: "q1" })).name, "Intake");
  const withLegs = await answerQuestion(ctx, "callWithLegs", { callId: "c1" });
  assert.equal(withLegs.legs.length, 1);
  const session = await answerQuestion(ctx, "session", { sessionId: "s1" });
  assert.equal(session.person.username, "maya");
  assert.equal(await answerQuestion(ctx, "session", { sessionId: "nope" }), null);
  const staff = await answerQuestion(ctx, "staffState", { personId: "p1" });
  assert.equal(staff.status, "Available");
  const state = await answerQuestion(ctx, "state", { viewer: { role: "admin" }, light: true });
  assert.equal(state.version, 2);
  assert.equal(state.light, true);
  const deps = await answerQuestion(ctx, "sendDeps", { callId: "c1" });
  assert.equal(deps.call.id, "c1");
  assert.equal(deps.legs.length, 1);
  assert.equal(deps.settings.mode, "demo");
  assert.deepEqual(await answerQuestion(ctx, "drafts", { viewer: { role: "agent", agentId: "a1" } }), [
    { call_id: "c1", agent_id: "a1", notes: "call back", updated_at: "2026-01-01T00:00:00Z" },
  ]);
  assert.deepEqual(await answerQuestion(ctx, "drafts", { viewer: { role: "agent", agentId: "other" } }), []);
  assert.deepEqual(await answerQuestion(ctx, "closedCallbacks", { viewer: { role: "admin" } }), [
    { id: "cb1", status: "done", created_at: "2026-01-01T00:00:00Z" },
  ]);
  assert.deepEqual(await answerQuestion(ctx, "closedCallbacks", { viewer: { role: "agent", agentId: "other" } }), []);
  const finished = await answerQuestion(ctx, "finishedState", { viewer: { role: "admin" } });
  assert.equal(finished.closedCallbacksCount, 1);
  const snapshot = await answerQuestion(ctx, "engineSnapshot");
  assert.ok(Array.isArray(snapshot.calls));
  await assert.rejects(answerQuestion(ctx, "nope"), { code: "CENTER_UNKNOWN_QUESTION", status: 400 });
});
