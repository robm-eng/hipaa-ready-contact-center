import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  getPublicStateForViewer,
  mutate,
  resetRuntimeForTests,
  runRetention,
  updateRoutingConfig,
} from "./helpers/center-harness.mjs";
import { GET as readinessGET } from "../app/health/readiness/route.js";

test("D20: retention purges old ended calls and redacts older caller details", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const createFinished = async (label, number, note, ageDays, now) => {
      const created = await mutate((engine) =>
        engine.enqueueInbound({
          queue_id: "q_intake",
          caller_label: label,
          caller_number: number,
        }),
      );
      const id = created.call.id;
      await mutate((engine) => engine.answerQueued("agt_maya", id));
      await mutate((engine) => engine.onAgentAnswered(id, `cc-${id}`));
      await mutate((engine) => engine.onBridged(id));
      await mutate((engine) => engine.hangup(id));
      const disposed = await mutate((engine) => {
        const call = engine.callById(id);
        call.ended_at = new Date(now - ageDays * 86400 * 1000).toISOString();
        call.updated_at = call.ended_at;
        call.wrap_notes = note;
        return engine.dispose(id, "Resolved", note);
      });
      return disposed.call;
    };
    const now = Date.now();
    const first = await createFinished("Old Caller", "+14155550181", "old private notes", 40, now);
    const second = await createFinished("Recent Caller", "+14155550182", "private notes", 10, now);

    const result = await runRetention(now);
    assert.equal(result.purged_calls, 1);
    assert.equal(result.redacted_calls, 1);
    const stored = await sql("select call_id, caller_number, caller_label, call_data from call_history");
    assert.equal(stored.some((row) => row.call_id === first.id), false);
    const keptRow = stored.find((row) => row.call_id === second.id);
    assert.ok(keptRow);
    const kept = JSON.parse(keptRow.call_data);
    assert.equal(keptRow.caller_number, "[redacted]");
    assert.equal(keptRow.caller_label, "Caller");
    assert.equal(kept.caller_number, "[redacted]");
    assert.equal(kept.caller_label, "Caller");
    assert.equal(kept.wrap_notes, null);
  } finally {
    await resetRuntimeForTests();
  }
});

test("D20: light polling omits legs, contacts, faxes and endpoint details", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const viewer = { role: "admin", kind: "operator" };
    const full = await getPublicStateForViewer(viewer);
    assert.ok(Array.isArray(full.snapshot.contacts));
    const light = await getPublicStateForViewer(viewer, { light: true });
    assert.equal(light.light, true);
    assert.equal(light.snapshot.contacts, undefined);
    assert.equal(light.snapshot.legs, undefined);
    assert.equal(light.snapshot.routes, undefined);
    assert.equal(light.faxes, undefined);
    assert.ok(light.snapshot.agents.every((agent) => agent.endpoint_value === undefined));
  } finally {
    await resetRuntimeForTests();
  }
});

test("D20: agent-scoped state hides other staff, unrelated calls, and caller numbers", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const call = (
      await mutate((engine) =>
        engine.startOutbound({ agentId: "agt_luis", destination: "+14155550181" }),
      )
    ).call;
    const state = await getPublicStateForViewer({ role: "agent", agentId: "agt_maya" });
    assert.deepEqual(state.snapshot.agents.map((a) => a.id), ["agt_maya"]);
    assert.equal(state.snapshot.calls.some((item) => item.id === call.id), false);
    assert.deepEqual(state.snapshot.contacts, []);
    assert.deepEqual(state.snapshot.routes, []);
    assert.ok(state.faxes.length === 0);
    for (const item of state.snapshot.calls) {
      assert.equal(item.caller_number === "[redacted]" || item.agent_id === "agt_maya" || item.offered_agent_id === "agt_maya", true);
    }
  } finally {
    await resetRuntimeForTests();
  }
});

test("D12/D23: routing config is editable and persists, and queue wait helpers work", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const state = await updateRoutingConfig({
      route: {
        phone_number: "+12028675300",
        label: "Main intake line",
        greeting: "Welcome to Contact Center.",
        queue_map: { "1": "q_intake", "2": "q_referral" },
        default_queue: "q_intake",
        priority: 2,
        enabled: true,
      },
      queue: { id: "q_intake", max_wait_seconds: 120, overflow_queue_id: "q_referral", hold_message: "Please hold." },
      dispositions: ["Resolved", "Callback scheduled"],
      settings: { retentionDays: 14 },
    });
    const routes = state.snapshot.routes;
    const route = routes.find((item) => item.phone_number === "+12028675300");
    assert.equal(route.label, "Main intake line");
    assert.equal(state.snapshot.queues.find((q) => q.id === "q_intake").max_wait_seconds, 120);
    assert.deepEqual(state.snapshot.dispositions, ["Resolved", "Callback scheduled"]);
    assert.equal(state.snapshot.settings.retentionDays, 14);
    const rows = await sql("select value from center_records where key = $1", [
      "route:+12028675300",
    ]);
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0].value).label, "Main intake line");
  } finally {
    await resetRuntimeForTests();
  }
});

test("D24: readiness reports storage and config health honestly", async () => {
  const previousDb = process.env.CC_LOCAL_DB_PATH;
  const previousKey = process.env.TELNYX_API_KEY;
  const previousPublic = process.env.TELNYX_PUBLIC_KEY;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  const tmp = `${process.env.TMPDIR || "/tmp"}/aie-readiness-${process.pid}.sqlite`;
  try {
    process.env.CC_LOCAL_DB_PATH = tmp;
    await ensureRuntime();
    const okRes = await readinessGET();
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.checks.storage.ok, true);

    // In-memory storage is not durable and must fail readiness.
    process.env.CC_LOCAL_DB_PATH = ":memory:";
    const memRes = await readinessGET();
    assert.equal(memRes.status, 503);
    const memBody = await memRes.json();
    assert.equal(memBody.ok, false);
    assert.equal(memBody.checks.storage.ok, false);
    assert.equal(memBody.checks.storage.reason, "storage_not_durable");

    // Live mode without TELNYX_PUBLIC_KEY fails closed.
    process.env.CC_LOCAL_DB_PATH = tmp;
    process.env.TELNYX_API_KEY = "test-key";
    delete process.env.TELNYX_PUBLIC_KEY;
    const liveRes = await readinessGET();
    assert.equal(liveRes.status, 503);
    const liveBody = await liveRes.json();
    assert.equal(liveBody.checks.config.ok, false);
    assert.equal(liveBody.checks.config.reason, "public_key_missing");
  } finally {
    if (previousDb === undefined) delete process.env.CC_LOCAL_DB_PATH;
    else process.env.CC_LOCAL_DB_PATH = previousDb;
    if (previousKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = previousKey;
    if (previousPublic === undefined) delete process.env.TELNYX_PUBLIC_KEY;
    else process.env.TELNYX_PUBLIC_KEY = previousPublic;
    await resetRuntimeForTests();
  }
});

test("D24: readiness treats an Edge SQLDB binding as durable writable storage without blocking the probe", async () => {
  const previousKey = process.env.TELNYX_API_KEY;
  const previousPublic = process.env.TELNYX_PUBLIC_KEY;
  const previousBindings = process.env.TELNYX_RUNTIME_BINDINGS;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  process.env.TELNYX_RUNTIME_BINDINGS = JSON.stringify([
    { type: "sqldb", binding: "DB", namespace_id: "test-namespace", actor_type: "telnyx_sqldb" },
  ]);
  try {
    // The shallow probe skips the SQLDB RPC so a platform startup check cannot
    // block on the database actor; the binding itself counts as durable storage.
    const res = await readinessGET(new Request("https://desk.example.test/health/readiness"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.checks.storage.ok, true);
    assert.equal(body.checks.storage.detail.kind, "edge-sqldb");
    assert.equal(body.checks.storage_writable.ok, true);
    assert.equal(body.checks.migrations, undefined);
  } finally {
    if (previousKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = previousKey;
    if (previousPublic === undefined) delete process.env.TELNYX_PUBLIC_KEY;
    else process.env.TELNYX_PUBLIC_KEY = previousPublic;
    if (previousBindings === undefined) delete process.env.TELNYX_RUNTIME_BINDINGS;
    else process.env.TELNYX_RUNTIME_BINDINGS = previousBindings;
  }
});
