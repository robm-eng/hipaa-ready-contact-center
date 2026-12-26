import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { signedInUser } from "./helpers/person.mjs";
import { listAudit } from "../lib/auth.mjs";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  getPublicState,
  mutate,
  resetRuntimeForTests,
} from "./helpers/center-harness.mjs";
import { POST as callPOST } from "../app/api/calls/[id]/route.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(25);
  }
}

// Edge SQLDB emulator with one serialized write lane where state-save batches
// and insert/update/delete queries (including audit inserts) each cost writeMs.
async function startFakeEdge() {
  const db = new DatabaseSync(":memory:");
  let writeMs = 0;
  const queryMs = 5;
  let failNextBatchPattern = null;
  let failNextBatchRemaining = 0;
  let failNextQueryPattern = null;
  const rpcLog = [];
  let laneTail = Promise.resolve();
  const enqueueLane = (fn) => {
    const run = laneTail.then(fn, fn);
    laneTail = run.catch(() => {});
    return run;
  };
  const server = createServer(async (req, res) => {
    const receivedAt = performance.now();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const rpc = body?.json?.[0];
    const kind = rpc?.kind ?? "unknown";
    const sqlText = String(rpc?.sql ?? "");
    const queryIsWrite =
      kind === "query" && /^\s*(insert|update|delete|replace|create|drop|alter)\b/i.test(sqlText);
    const isWrite = kind === "batch" || kind === "exec" || queryIsWrite;
    const send = (result) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ json: [result] }));
    };
    await enqueueLane(async () => {
      const startedAt = performance.now();
      const entry = {
        kind,
        sql: sqlText,
        params: rpc?.params ?? null,
        statements: kind === "batch" ? (rpc.statements ?? []).map((s) => s.sql) : [],
        receivedAt,
        startedAt,
        waitMs: startedAt - receivedAt,
        sendAt: 0,
        finishedAt: 0,
        isWrite,
      };
      rpcLog.push(entry);
      try {
        await sleep(isWrite ? writeMs : queryMs);
        if (!rpc) throw new Error("missing rpc");
        if (kind === "batch") {
          const statements = rpc.statements ?? [];
          if (
            failNextBatchPattern &&
            failNextBatchRemaining > 0 &&
            statements.some((s) => failNextBatchPattern.test(s.sql))
          ) {
            failNextBatchRemaining -= 1;
            if (failNextBatchRemaining <= 0) failNextBatchPattern = null;
            throw new Error("simulated batch failure");
          }
          db.exec("begin immediate");
          try {
            const batch = statements.map((s) => {
              const statement = db.prepare(s.sql);
              const before = Number(db.prepare("select total_changes() as c").get().c);
              let results = [];
              if (statement.columns().length > 0) results = statement.all(...(s.params ?? []));
              else statement.run(...(s.params ?? []));
              const after = Number(db.prepare("select total_changes() as c").get().c);
              return { results, meta: { changes: after - before } };
            });
            db.exec("commit");
            entry.sendAt = performance.now();
            send({ batch });
          } catch (error) {
            try {
              db.exec("rollback");
            } catch {
              // ignore rollback failure
            }
            throw error;
          }
        } else if (kind === "query") {
          if (failNextQueryPattern && failNextQueryPattern.test(sqlText)) {
            failNextQueryPattern = null;
            throw new Error("simulated query failure");
          }
          const statement = db.prepare(rpc.sql);
          const results = statement.all(...(rpc.params ?? []));
          entry.sendAt = performance.now();
          send({ results, meta: { changes: 0 } });
        } else if (kind === "exec") {
          db.exec(rpc.sql);
          entry.sendAt = performance.now();
          send({ count: 1, duration: 0 });
        } else {
          throw new Error(`unknown rpc kind: ${rpc.kind}`);
        }
      } catch (error) {
        entry.sendAt = performance.now();
        send({ error: String(error?.message ?? error).slice(0, 200) });
      } finally {
        entry.finishedAt = performance.now();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    db,
    rpcLog,
    url: `http://127.0.0.1:${port}`,
    setWriteMs(ms) {
      writeMs = ms;
    },
    clearLog() {
      rpcLog.length = 0;
    },
    failNextBatchMatching(pattern, times = 1) {
      failNextBatchPattern = pattern instanceof RegExp ? pattern : new RegExp(pattern);
      failNextBatchRemaining = times;
    },
    failNextQueryMatching(pattern) {
      failNextQueryPattern = pattern instanceof RegExp ? pattern : new RegExp(pattern);
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

async function withFakeEdge(run) {
  const fake = await startFakeEdge();
  const previous = {
    bindings: process.env.TELNYX_RUNTIME_BINDINGS,
    router: process.env.EC_SQLDB_ROUTER_URL,
    password: process.env.CC_OPERATOR_PASSWORD,
    key: process.env.TELNYX_API_KEY,
    publicKey: process.env.TELNYX_PUBLIC_KEY,
  };
  process.env.TELNYX_RUNTIME_BINDINGS = JSON.stringify([
    {
      type: "sqldb",
      binding: "DB",
      namespace_id: `safety-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      actor_type: "telnyx_sqldb",
    },
  ]);
  process.env.EC_SQLDB_ROUTER_URL = fake.url;
  process.env.CC_OPERATOR_PASSWORD = "safety-operator-password";
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    const signed = await signedInUser({
      username: "safety.admin",
      role: "admin",
      staffId: "agt_maya",
    });
    await run(fake, signed.cookie);
  } finally {
    await resetRuntimeForTests().catch(() => {});
    for (const [name, value] of [
      ["TELNYX_RUNTIME_BINDINGS", previous.bindings],
      ["EC_SQLDB_ROUTER_URL", previous.router],
      ["CC_OPERATOR_PASSWORD", previous.password],
      ["TELNYX_API_KEY", previous.key],
      ["TELNYX_PUBLIC_KEY", previous.publicKey],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fake.close();
  }
}

function controlRequest(cookie, callId, body) {
  return new Request(`http://127.0.0.1:3100/api/calls/${callId}`, {
    method: "POST",
    headers: { host: "127.0.0.1:3100", "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
}

async function startBridgedCall() {
  const queued = await mutate((engine) =>
    engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Safety Test",
      caller_number: "+14155550181",
      reason: "Safety test",
    }),
  );
  const callId = queued.state.snapshot.calls.find((call) => call.state === "queued").id;
  await mutate((engine) => engine.answerQueued("agt_maya", callId));
  for (let i = 0; i < 80; i += 1) {
    const snapshot = (await getPublicState()).snapshot;
    if (snapshot.calls.find((call) => call.id === callId)?.state === "bridged") return callId;
    await sleep(25);
  }
  throw new Error("call did not reach bridged");
}

async function stopBackground() {
  const app = await ensureRuntime();
  app.sender?.stop?.();
  app.ticker?.stop?.();
}

function holdState(call) {
  return {
    state: call.state,
    holdPending: call.hold_pending ?? null,
    control: call.control_state?.hold ?? null,
  };
}

test("call control saves state before replying, then its audit row lands without blocking the reply", async () => {
  await withFakeEdge(async (fake, cookie) => {
    const callId = await startBridgedCall();
    await stopBackground();
    await sleep(50);
    fake.setWriteMs(150);
    fake.clearLog();
    const response = await callPOST(controlRequest(cookie, callId, { action: "hold" }), {
      params: Promise.resolve({ id: callId }),
    });
    const responseAt = performance.now();
    assert.equal(response.status, 200);
    const body = await response.json();
    const call = body.snapshot.calls.find((item) => item.id === callId);
    // Hold waits for the call service to confirm; the saved turn records the
    // requested hold before the route replies.
    assert.deepEqual(holdState(call), {
      state: "bridged",
      holdPending: "hold",
      control: "pending",
    });
    const stored = await sql("select value from center_records where key = $1", [`call:${callId}`]);
    assert.equal(JSON.parse(stored[0].value).hold_pending, "hold");

    // Save-first Center turn: the state save (center_records + version bump)
    // commits before the route replies, with no legacy runtime snapshot rows.
    const save = fake.rpcLog.find(
      (entry) =>
        entry.kind === "batch" &&
        entry.finishedAt > 0 &&
        entry.statements.some((statement) => /insert\s+into\s+center_records/i.test(statement)) &&
        entry.statements.some((statement) => /update\s+center_version/i.test(statement)),
    );
    assert.ok(save, "hold saved one Center batch");
    assert.ok(save.finishedAt <= responseAt, "state save finished before the reply");
    assert.equal(
      fake.rpcLog.some((entry) =>
        [...entry.statements, entry.sql].some((statement) => /runtime_calls/i.test(statement)),
      ),
      false,
      "no legacy runtime_calls snapshot write",
    );

    // Audit runs after the saved turn; it must land without holding the reply.
    await waitFor(async () =>
      (await listAudit()).some((entry) => entry.action === "call.hold") ? true : null,
    );
  });
});

test("a failed state save returns an error, reloads the saved state, and a retry can save", async () => {
  await withFakeEdge(async (fake, cookie) => {
    const callId = await startBridgedCall();
    await stopBackground();
    await sleep(50);
    fake.setWriteMs(60);
    fake.clearLog();
    const versionBefore = (await sql("select version from center_version where id = 'main'"))[0].version;
    fake.failNextBatchMatching(/insert\s+into\s+center_records/i);
    const failed = await callPOST(controlRequest(cookie, callId, { action: "hold" }), {
      params: Promise.resolve({ id: callId }),
    });
    assert.equal(failed.status, 500);
    // The failed save never reports success and leaves the stored call
    // bridged with no pending hold; the Center reloads from the store.
    const afterFailure = (await getPublicState()).snapshot.calls.find(
      (call) => call.id === callId,
    );
    assert.deepEqual(holdState(afterFailure), {
      state: "bridged",
      holdPending: null,
      control: null,
    });
    const rows = await sql("select value from center_records where key = $1", [`call:${callId}`]);
    const storedAfterFailure = JSON.parse(rows[0].value);
    assert.equal(storedAfterFailure.state, "bridged");
    assert.equal(storedAfterFailure.hold_pending ?? null, null);
    assert.equal(
      (await sql("select version from center_version where id = 'main'"))[0].version,
      versionBefore,
      "failed save did not advance the saved version",
    );
    await waitFor(async () =>
      (await listAudit()).some((entry) => entry.action === "call.hold_failed") ? true : null,
    );

    const retried = await callPOST(controlRequest(cookie, callId, { action: "hold" }), {
      params: Promise.resolve({ id: callId }),
    });
    assert.equal(retried.status, 200);
    const body = await retried.json();
    const retriedCall = body.snapshot.calls.find((call) => call.id === callId);
    assert.deepEqual(holdState(retriedCall), {
      state: "bridged",
      holdPending: "hold",
      control: "pending",
    });
    const stored = JSON.parse(
      (await sql("select value from center_records where key = $1", [`call:${callId}`]))[0].value,
    );
    assert.equal(stored.hold_pending, "hold");
    assert.equal(
      (await sql("select version from center_version where id = 'main'"))[0].version,
      versionBefore + 1,
      "retry saved one new version",
    );
    const entries = await waitFor(async () => {
      const list = await listAudit();
      return list.some((entry) => entry.action === "call.hold") ? list : null;
    });
    assert.ok(entries.some((entry) => entry.action === "call.hold"), "successful action is audited");
  });
});

test("a lost audit row is logged and never breaks the user's call control", async () => {
  await withFakeEdge(async (fake, cookie) => {
    const callId = await startBridgedCall();
    await stopBackground();
    await sleep(50);
    fake.setWriteMs(60);
    fake.clearLog();
    // Audit writes are direct queries after the saved turn; fail the audit
    // insert so the lost-row isolation path runs.
    fake.failNextQueryMatching(/insert\s+into\s+audit_log/i);
    const logs = [];
    const originalLog = console.log;
    console.log = (line) => {
      logs.push(String(line));
    };
    let response;
    try {
      response = await callPOST(controlRequest(cookie, callId, { action: "hold" }), {
        params: Promise.resolve({ id: callId }),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(holdState(body.snapshot.calls.find((call) => call.id === callId)), {
        state: "bridged",
        holdPending: "hold",
        control: "pending",
      });
      await waitFor(
        () => logs.some((line) => line.includes('"audit_write_failed"')),
        3000,
      );
    } finally {
      console.log = originalLog;
    }
    const snapshot = (await getPublicState()).snapshot;
    assert.deepEqual(holdState(snapshot.calls.find((call) => call.id === callId)), {
      state: "bridged",
      holdPending: "hold",
      control: "pending",
    });
    const entries = await listAudit();
    assert.equal(entries.some((entry) => entry.action === "call.hold"), false);
    assert.equal(entries.some((entry) => entry.action === "call.hold_failed"), false);
    const warnings = logs
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((entry) => entry?.msg === "audit_write_failed");
    assert.ok(warnings.length >= 1, "audit failure was logged");
  });
});

test("audit rows sanitize and redact an untrusted action string", async () => {
  await withFakeEdge(async (_fake, cookie) => {
    const response = await callPOST(controlRequest(cookie, "missing-call", { action: "+14155550182" }), {
      params: Promise.resolve({ id: "missing-call" }),
    });
    assert.equal(response.status, 404);
    // Audit rows ride the write lane in the background, so wait for the batch.
    const failed = await waitFor(async () => {
      const entries = await listAudit();
      return entries.find(
        (entry) => entry.resource === "missing-call" && entry.action?.endsWith("_failed"),
      );
    });
    assert.ok(failed, "failed call control audited");
    assert.equal(failed.action.includes("4155550182"), false);
    assert.equal(/\+?\d{7,}/.test(failed.action), false);
    assert.match(failed.action, /^call\.[a-z0-9_]+_failed$/);
  });
});
