import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { SwarmController } from "../tools/swarm/controller.mjs";
import { generateCoverage, computeConfigFingerprint } from "../tools/swarm/coverage.mjs";
import {
  LiveTestGate,
  TelnyxGetOnlyClient,
  assertGetOnly,
  finishInterruptedCleanup,
  loadTelnyxKeyFromEnvFile,
  readLiveGate,
  recordRestoreJournal,
  redactRunnerOutput,
} from "../tools/swarm/live-gate.mjs";
import { calculateReadiness, generateReport, writeHumanChecklist } from "../tools/swarm/report.mjs";
import { createDashboardServer } from "../tools/swarm/dashboard.mjs";
import { deriveLocks } from "../tools/swarm/controller.mjs";
import { reconcile } from "../tools/swarm/reconcile.mjs";

const REPO_ROOT = process.cwd();

function tempController(options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "cc-swarm-test-"));
  const dbPath = path.join(root, "swarm.db");
  const controller = new SwarmController({
    root,
    dbPath,
    repoRoot: REPO_ROOT,
    seed: false,
    ...options,
  });
  return { root, dbPath, controller, cleanup: () => controller.close() };
}

function addSimpleTask(controller, id, extra = {}) {
  controller.addTask({
    id,
    title: `Task ${id}`,
    track: "A",
    priority: 1,
    kind: "code",
    write_scope: [],
    resources: [],
    author_model: "litellm/GLM-5.3",
    reviewer_model: "litellm/Kimi-K3",
    max_attempts: 3,
    ...extra,
  });
}

test("swarm DB has required tables and seeds the D1-D24 defect backlog", () => {
  const { controller, cleanup } = tempController({ seed: true });
  try {
    const tables = controller.store.db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map((r) => r.name);
    for (const name of [
      "tasks",
      "task_dependencies",
      "attempts",
      "workers",
      "leases",
      "locks",
      "evidence",
      "coverage",
      "test_resources",
      "restore_journal",
      "decisions",
      "usage",
    ]) {
      assert.ok(tables.includes(name), `missing table ${name}`);
    }
    const tasks = controller.store.listTasks();
    assert.equal(tasks.length >= 24, true);
    for (let i = 1; i <= 24; i++) {
      assert.ok(tasks.some((t) => t.id === `D${i}`), `missing D${i}`);
    }
    assert.ok(tasks.some((t) => t.id === "UI-RINGER"));
    const d1 = tasks.find((t) => t.id === "D1");
    assert.deepEqual(d1.write_scope.includes("lib/runtime.mjs"), true);
    assert.ok(deriveLocks(d1).includes("file:lib/runtime.mjs"));
  } finally {
    cleanup();
  }
});

test("atomic claims enforce 3 workers max, 2 writers max, and hot-file locks", () => {
  const { controller, cleanup } = tempController({ limits: { maxWorkers: 3, maxWriters: 2 } });
  try {
    addSimpleTask(controller, "T1", { priority: 1, write_scope: ["lib/a.mjs"], max_attempts: 1 });
    addSimpleTask(controller, "T2", { priority: 2, write_scope: ["lib/b.mjs"] });
    addSimpleTask(controller, "T3", { priority: 3, write_scope: ["lib/c.mjs"] });
    addSimpleTask(controller, "T4", { priority: 4, write_scope: [] });
    const w1 = controller.claimNext({ workerId: "w1", agent: "cc-backend" });
    const w2 = controller.claimNext({ workerId: "w2", agent: "cc-backend" });
    const w3 = controller.claimNext({ workerId: "w3", agent: "cc-scout" });
    assert.equal(w1.task.id, "T1");
    assert.equal(w2.task.id, "T2");
    assert.equal(w3.task.id, "T4", "writer cap should skip T3 and claim non-writer T4");
    assert.equal(controller.getTask("T3").status, "queued");
    assert.equal(controller.claimNext({ workerId: "w4", agent: "cc-backend" }), null);

    controller.failAttempt("w1", "simulated");
    const w4 = controller.claimNext({ workerId: "w4", agent: "cc-backend" });
    assert.equal(w4.task.id, "T3");
    assert.deepEqual(controller.store.listLocks().map((l) => l.resource).sort(), [
      "file:lib/b.mjs",
      "file:lib/c.mjs",
    ]);
  } finally {
    cleanup();
  }

  const { controller: c2, cleanup: cleanup2 } = tempController({ limits: { maxWorkers: 3, maxWriters: 2 } });
  try {
    addSimpleTask(c2, "H1", { priority: 1, write_scope: ["lib/call-engine.mjs"] });
    addSimpleTask(c2, "H2", { priority: 2, write_scope: ["lib/call-engine.mjs"] });
    const first = c2.claimNext({ workerId: "wa", agent: "cc-backend" });
    assert.equal(first.task.id, "H1");
    assert.equal(c2.claimNext({ workerId: "wb", agent: "cc-backend" }), null, "hot file must be exclusive");
  } finally {
    cleanup2();
  }
});

test("lease heartbeat extends expiry and expired leases are recovered", () => {
  let clock = 1_000_000;
  const { controller, cleanup } = tempController({
    now: () => clock,
    limits: { leaseTtlMs: 1000, maxWorkers: 3, maxWriters: 2 },
  });
  try {
    addSimpleTask(controller, "L1", { write_scope: ["lib/a.mjs"] });
    const claim = controller.claimNext({ workerId: "w1", agent: "cc-backend" });
    assert.ok(claim);
    clock += 800;
    controller.heartbeat("w1", clock);
    clock += 300; // past original expiry, before heartbeated expiry
    assert.equal(controller.recoverExpired(clock).length, 0);
    clock += 1000;
    const recovered = controller.recoverExpired(clock);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].taskId, "L1");
    assert.equal(recovered[0].nextStatus, "queued");
    assert.equal(controller.getTask("L1").failure_count, 1);
    assert.equal(controller.store.getWorker("w1").status, "dead");
    assert.equal(controller.store.listLocks().length, 0);
    const reclaim = controller.claimNext({ workerId: "w2", agent: "cc-backend" });
    assert.equal(reclaim.task.id, "L1");
    assert.equal(reclaim.attemptNo, 2);
  } finally {
    cleanup();
  }
});

test("three attempts max, RCA gate after two failures, and block after third", () => {
  const { controller, cleanup } = tempController();
  try {
    addSimpleTask(controller, "R1", { max_attempts: 3 });
    controller.claimNext({ workerId: "w1", agent: "cc-backend" });
    controller.failAttempt("w1", "first failure");
    assert.equal(controller.getTask("R1").status, "queued");
    controller.claimNext({ workerId: "w2", agent: "cc-backend" });
    controller.failAttempt("w2", "second failure");
    const afterTwo = controller.getTask("R1");
    assert.equal(afterTwo.failure_count, 2);
    assert.equal(afterTwo.requires_rca, true);
    assert.equal(controller.claimNext({ workerId: "w3", agent: "cc-backend" }), null, "RCA required before attempt 3");
    controller.store.updateTask("R1", { rca: "root cause identified", approach: "different approach" });
    const third = controller.claimNext({ workerId: "w4", agent: "cc-backend" });
    assert.equal(third.attemptNo, 3);
    controller.failAttempt("w4", "third failure");
    assert.equal(controller.getTask("R1").status, "blocked");
    assert.equal(controller.claimNext({ workerId: "w5", agent: "cc-backend" }), null);
  } finally {
    cleanup();
  }
});

test("circuit breaker pauses on unhealthy LiteLLM or failure spike and never falls back", async () => {
  const { controller, cleanup } = tempController();
  try {
    const bad = await controller.checkCircuitBreaker({ healthCheck: async () => false });
    assert.equal(bad.open, true);
    assert.equal(controller.getState(), "paused");
    assert.match(controller.store.getMeta("pause_reason"), /LiteLLM unreachable/);
    assert.equal(controller.claimNext({ workerId: "w1", agent: "cc-backend" }), null);
    const good = await controller.checkCircuitBreaker({ healthCheck: async () => true });
    assert.equal(good.open, false);
    assert.equal(controller.getState(), "active");
  } finally {
    cleanup();
  }
});

test("author cannot mark done; different-model reviewer acceptance stores evidence", () => {
  const { controller, cleanup } = tempController();
  try {
    addSimpleTask(controller, "V1", { status: "review", author_model: "litellm/GLM-5.3" });
    assert.throws(
      () =>
        controller.acceptTask("V1", {
          reviewerModel: "litellm/GLM-5.3",
          verdict: "pass",
          summary: "self review",
        }),
      /different model/,
    );
    assert.equal(controller.getTask("V1").status, "review");
    const accepted = controller.acceptTask("V1", {
      reviewerModel: "litellm/Kimi-K3",
      verdict: "pass",
      summary: "Independent review passed",
      evidencePath: "/tmp/evidence.json",
      resource: "api:POST /api/calls",
      testId: "V1-review",
      commitSha: "abc1234",
      configFingerprint: "fp1",
    });
    assert.equal(accepted.status, "passed");
    const evidence = controller.store.listEvidence({ task_id: "V1" });
    assert.equal(evidence.length, 1);
    assert.notEqual(evidence[0].reviewer_model, evidence[0].author_model);
    assert.equal(evidence[0].reviewer_verdict, "pass");
    assert.equal(evidence[0].commit_sha, "abc1234");
  } finally {
    cleanup();
  }
});

test("file locks cover each write path and hot files", () => {
  const locks = deriveLocks({ write_scope: ["lib/runtime.mjs", "tests/x.test.mjs"], resources: ["number:+12028675300"] });
  assert.deepEqual(locks, ["file:lib/runtime.mjs", "file:tests/x.test.mjs", "resource:number:+12028675300"]);
});

test("coverage inventory is generated from code/config with per-number and per-agent-phone rows", async () => {
  const { controller, cleanup } = tempController();
  try {
    const summary = await generateCoverage(controller, { repoRoot: REPO_ROOT });
    assert.equal(summary.fingerprint.length, 16);
    assert.ok(summary.generated > 1000, `expected >1000 rows, got ${summary.generated}`);
    const rows = controller.store.listCoverage();
    const byResource = new Map(rows.map((r) => [r.resource, r]));
    const live = byResource.get("number:+12028675300");
    assert.ok(live, "live inbound number row missing");
    assert.equal(live.phone_number, "+12028675300");
    const protectedRow = byResource.get("number:+12028675304");
    assert.ok(protectedRow);
    assert.equal(protectedRow.status, "NOT_APPLICABLE");
    assert.match(protectedRow.reason, /Never touch/);
    assert.ok(byResource.get("agent_phone:agt_maya"));
    assert.equal(byResource.get("agent_phone:agt_maya").status, "BLOCKED");
    assert.match(byResource.get("agent_phone:agt_maya").reason, /real staff phone/i);
    const fictionalNumber = [...byResource.values()].find(
      (row) => row.resource_type === "phone_number" && /555/.test(row.phone_number || ""),
    );
    assert.ok(fictionalNumber, "expected a fictional 555 inventory row");
    assert.equal(fictionalNumber.status, "NOT_APPLICABLE");
    assert.match(fictionalNumber.reason, /Fictional 555/);
    assert.ok(byResource.get("agent:agt_maya"));
    assert.ok(byResource.get("queue:q_intake"));
    assert.ok(byResource.get("api:POST /api/calls"));
    assert.ok(byResource.get("webhook:POST /api/telnyx/voice/webhook"));
    assert.ok(byResource.get("ivr:1"));
    assert.ok(byResource.get("ivr:4"));
    assert.ok(byResource.get("role:admin"));
    assert.ok(byResource.get("assistant:assistant-00000000-0000-4000-8000-000000000021"));
    assert.ok(byResource.get("page:/"));
    assert.ok(byResource.get("page:/work"));
    assert.equal(byResource.get("page:/preview").status, "NOT_APPLICABLE");
    assert.match(byResource.get("page:/preview").reason, /UI_PREVIEW/);
    assert.ok([...byResource.keys()].some((k) => k.startsWith("journey:")));
    assert.equal(byResource.has("journey:browser"), false);

    // Evidence recorded against a different fingerprint becomes STALE on regeneration.
    controller.recordEvidence({
      resource: "api:POST /api/calls",
      test_id: "unit-calls",
      status: "PASSED",
      type: "unit",
      commit_sha: "oldcommit",
      config_fingerprint: "oldfingerprint",
      expected: "200",
      actual: "200",
      evidence_path: "/tmp/x.json",
    });
    const second = await generateCoverage(controller, { repoRoot: REPO_ROOT });
    assert.ok(second.stale >= 1);
    const staleRow = controller.store.db
      .prepare("select status from coverage where resource = ? and test_id = 'unit-calls'")
      .get("api:POST /api/calls");
    assert.equal(staleRow.status, "STALE");
    assert.notEqual(await computeConfigFingerprint(REPO_ROOT), "oldfingerprint");
  } finally {
    cleanup();
  }
});

test("live-test gate is closed by default, enforces caps/expiry/numbers, and GET-only runner redacts", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cc-gate-test-"));
  const gatePath = path.join(dir, "live-test.json");
  try {
    assert.equal(readLiveGate(gatePath, Date.now()).open, false);
    const valid = {
      approvedNumbers: ["+12028675300"],
      approvedDestinations: ["+12028675302"],
      maxCalls: 1,
      maxMinutes: 5,
      maxConcurrentCalls: 1,
      spendingCap: 1,
      expiry: new Date(Date.now() + 3600_000).toISOString(),
    };
    writeFileSync(gatePath, JSON.stringify(valid));
    assert.equal(readLiveGate(gatePath, Date.now()).open, true);
    const gate = new LiveTestGate(gatePath, () => Date.now());
    assert.equal(gate.authorizeCall({ fromNumber: "+12028675300", toNumber: "+12028675300" }).allowed, false);
    const first = gate.reserveCall({ fromNumber: "+12028675300", toNumber: "+12028675302" });
    assert.equal(first.allowed, true);
    assert.equal(gate.authorizeCall({ fromNumber: "+12028675300", toNumber: "+12028675302" }).allowed, false);
    gate.releaseCall(0);
    writeFileSync(gatePath, JSON.stringify({ ...valid, maxCalls: 10, approvedNumbers: ["+12028675304"] }));
    const protectedGate = readLiveGate(gatePath, Date.now());
    assert.equal(protectedGate.open, false);
    assert.match(protectedGate.reason, /protected number/);
    writeFileSync(gatePath, JSON.stringify({ ...valid, expiry: new Date(Date.now() - 1000).toISOString() }));
    assert.equal(readLiveGate(gatePath, Date.now()).open, false);

    assert.throws(() => assertGetOnly("POST"), /GET-only/);
    const client = new TelnyxGetOnlyClient({
      apiKey: "test-key-not-real",
      fetchImpl: async (url, init) => {
        assert.equal(init.method, "GET");
        return new Response(JSON.stringify({ data: [{ id: "1", phone_number: "+12028675300" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const result = await client.get("/phone_numbers");
    assert.equal(result.ok, true);
    assert.match(result.redacted, /\+1\*\*\*\*\*\*5300/);
    assert.doesNotMatch(result.redacted, /\+12028675300/);
    const redacted = redactRunnerOutput('{"Authorization":"Bearer secret-value","phone":"+12028675300"}');
    assert.doesNotMatch(redacted, /secret-value/);
    assert.doesNotMatch(redacted, /\+12028675300/);

    const envPath = path.join(dir, ".env");
    writeFileSync(envPath, 'OTHER=x\nTELNYX_API_KEY="test-temp-key"\n');
    assert.equal(loadTelnyxKeyFromEnvFile(envPath), "test-temp-key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET-only runner inventories every endpoint with GET and reconcile stays read-only", async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "cc-reconcile-test-"));
  const previousKey = process.env.TELNYX_API_KEY;
  const { controller, cleanup } = tempController();
  try {
    delete process.env.TELNYX_API_KEY;
    const calls = [];
    const fetchImpl = async (url, init) => {
      assert.equal(init.method, "GET");
      calls.push(String(url));
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/phone_numbers")) {
        const page = Number(parsed.searchParams.get("page[number]") || 1);
        const size = Number(parsed.searchParams.get("page[size]") || 250);
        const all = [
          { id: "n1", phone_number: "+12028675300" },
          { id: "n2", phone_number: "+12028675303" },
          { id: "n3", phone_number: "+12028675304" },
        ];
        return new Response(
          JSON.stringify({
            data: all.slice((page - 1) * size, page * size),
            meta: { total_pages: Math.ceil(all.length / size), page_number: page, page_size: size },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname.endsWith("/connections")) {
        return new Response(JSON.stringify({ data: [{ id: "c1" }, { id: "c2" }] }), { status: 200 });
      }
      if (parsed.pathname.endsWith("/ai/assistants")) {
        return new Response(JSON.stringify({ data: [{ id: "a1" }] }), { status: 200 });
      }
      if (parsed.pathname.endsWith("/call_control_applications")) {
        return new Response(JSON.stringify({ data: [{ id: "cca1" }] }), { status: 200 });
      }
      if (parsed.pathname.endsWith("/active_calls")) {
        const data = parsed.pathname.includes("/connections/cca1/")
          ? [{ call_control_id: "active-1" }]
          : [];
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      throw new Error(`unexpected GET ${url}`);
    };
    const client = new TelnyxGetOnlyClient({ apiKey: "test-key-not-real", fetchImpl });
    const numbered = await client.listNumbers({ pageSize: 2 });
    assert.equal(numbered.ok, true);
    assert.equal(numbered.numbers.length, 3);
    assert.equal(calls.length, 2);
    calls.length = 0;
    const inv = await client.inventory();
    assert.equal(inv.ok, true);
    assert.equal(inv.numbers, 3);
    assert.equal(inv.applications, 2);
    assert.equal(inv.callControlApplications, 1);
    assert.equal(inv.assistants, 1);
    assert.equal(inv.activeCalls, 1);
    assert.ok(calls.some((url) => url.includes("/connections/cca1/active_calls")));
    assert.ok(calls.length >= 5);
    assert.ok(calls.every((url) => url.startsWith("https://api.telnyx.com/v2/")));

    let fetched = false;
    const closed = await reconcile(controller, {
      liveReadOnly: false,
      fetchImpl: async () => {
        fetched = true;
        throw new Error("closed gate must not fetch");
      },
    });
    assert.equal(closed.gate, "closed");
    assert.equal(fetched, false);
    assert.match(closed.summary, /Live-test gate: CLOSED/);
    assert.match(closed.summary, /GET-only Telnyx inventory not run/);

    const envFile = path.join(tempRoot, ".env");
    writeFileSync(envFile, "TELNYX_API_KEY=test-key-not-real\n");
    calls.length = 0;
    const evidenceDir = path.join(tempRoot, "evidence");
    const live = await reconcile(controller, {
      liveReadOnly: true,
      fetchImpl,
      envFile,
      evidenceDir,
    });
    assert.equal(live.gate, "closed");
    assert.match(live.summary, /GET-only inventory: ok=true/);
    assert.ok(calls.length >= 4);
    assert.ok(calls.every((url) => url.startsWith("https://api.telnyx.com/v2/")));
    const files = readdirSync(evidenceDir);
    assert.equal(files.length, 1);
    const evidenceText = readFileSync(path.join(evidenceDir, files[0]), "utf8");
    assert.equal(evidenceText.includes("test-key-not-real"), false);
    assert.equal(evidenceText.includes("+12028675300"), false);
    assert.match(evidenceText, /"mode": "GET-only readonly"/);
  } finally {
    if (previousKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = previousKey;
    rmSync(tempRoot, { recursive: true, force: true });
    cleanup();
  }
});

test("GET-only active calls tolerate a failing call control app and fail when every app fails", async () => {
  const client = new TelnyxGetOnlyClient({
    apiKey: "test-key-not-real",
    fetchImpl: async (url, init) => {
      assert.equal(init.method, "GET");
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/connections/cca1/active_calls")) {
        return new Response(JSON.stringify({ data: [{ call_control_id: "active-1" }] }), { status: 200 });
      }
      if (parsed.pathname.endsWith("/connections/cca2/active_calls")) {
        return new Response(JSON.stringify({ errors: [{ detail: "no webhook url" }] }), { status: 422 });
      }
      throw new Error(`unexpected GET ${url}`);
    },
  });
  const partial = await client.listActiveCalls([{ id: "cca1" }, { id: "cca2" }]);
  assert.equal(partial.ok, true);
  assert.equal(partial.status, 200);
  assert.equal(partial.data.length, 1);
  assert.equal(partial.applications_checked, 2);

  const failing = new TelnyxGetOnlyClient({
    apiKey: "test-key-not-real",
    fetchImpl: async (url, init) => {
      assert.equal(init.method, "GET");
      return new Response(JSON.stringify({ errors: [{ detail: "bad app" }] }), { status: 422 });
    },
  });
  const allFailed = await failing.listActiveCalls([{ id: "cca1" }, { id: "cca2" }]);
  assert.equal(allFailed.ok, false);
  assert.equal(allFailed.status, 422);
  assert.deepEqual(allFailed.data, []);
});

test("restore journal records before changes, restores intended config, flags conflicts", async () => {
  const { controller, cleanup } = tempController();
  try {
    const runId = "run-1";
    recordRestoreJournal(controller, {
      runId,
      resourceType: "assistant",
      resourceId: "assistant-test",
      originalConfig: { id: "assistant-test", state: "original" },
      intendedConfig: { id: "assistant-test", state: "detached" },
      changedResources: [{ id: "assistant-test", state: "in_call" }],
    });
    const restored = [];
    const result = await finishInterruptedCleanup(controller, {
      reRead: async () => ({ id: "assistant-test", state: "in_call" }),
      restore: async (id, intended) => restored.push({ id, intended }),
    });
    assert.equal(result[0].status, "cleaned");
    assert.equal(restored.length, 1);
    assert.equal(restored[0].intended.state, "detached");

    recordRestoreJournal(controller, {
      runId: "run-2",
      resourceType: "assistant",
      resourceId: "assistant-2",
      originalConfig: { state: "original" },
      intendedConfig: { state: "detached" },
      changedResources: [],
    });
    const result2 = await finishInterruptedCleanup(controller, {
      reRead: async () => ({ state: "changed-by-someone-else" }),
      restore: async () => {
        throw new Error("must not restore on conflict");
      },
    });
    assert.equal(result2[0].status, "conflict");
    assert.equal(controller.store.listRestoreJournal().at(-1).conflict, 1);
    assert.equal(calculateReadiness(controller).stages["Cleanup verified"].status, "not_ready");

    recordRestoreJournal(controller, {
      runId: "run-3",
      resourceType: "assistant",
      resourceId: "assistant-3",
      originalConfig: { state: "original" },
      intendedConfig: { state: "detached" },
      changedResources: [],
    });
    const result3 = await finishInterruptedCleanup(controller, {});
    assert.equal(result3[0].status, "pending_no_handler");
    assert.equal(controller.store.listRestoreJournal().at(-1).status, "pending");
    assert.equal(calculateReadiness(controller).stages["Cleanup verified"].status, "not_ready");
  } finally {
    cleanup();
  }
});

test("report and human checklist are generated with required sections and honest readiness", async () => {
  const { root, controller, cleanup } = tempController();
  try {
    await generateCoverage(controller, { repoRoot: REPO_ROOT });
    writeHumanChecklist(controller);
    const report = generateReport(controller);
    assert.equal(report.path, path.join(root, "reports", "latest.md"));
    const text = readFileSync(report.path, "utf8");
    for (const heading of [
      "What each worker is doing",
      "What is broken or blocked",
      "What was never tested",
      "Status per phone number and agent phone",
      "Assistants still assigned",
      "Configuration drift",
      "Outstanding cleanup",
      "Token use",
      "Last verified commit",
      "What needs the owner",
    ]) {
      assert.ok(text.includes(heading), `report missing ${heading}`);
    }
    assert.match(text, /\+12028675300/);
    const checklist = readFileSync(path.join(root, "reports", "HUMAN_CHECKLIST.md"), "utf8");
    assert.match(checklist, /AWAITING_HUMAN_VERIFICATION/);
    const readiness = calculateReadiness(controller);
    assert.equal(readiness.stages["Human accepted"].status, "not_ready");
    assert.equal(readiness.stages["Deployment ready"].status, "blocked");
    assert.ok(readiness.stages["Production-equivalent passed"].status !== "ready");
    assert.equal(readiness.note.includes("No agent may declare it"), true);
  } finally {
    cleanup();
  }
});

test("dashboard is read-only and binds to localhost with JSON and HTML views", async () => {
  const { root, dbPath, controller, cleanup } = tempController();
  try {
    addSimpleTask(controller, "DASH1");
    controller.close();
    const server = createDashboardServer({ root, dbPath });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const status = await fetch(`http://127.0.0.1:${port}/api/status`);
      assert.equal(status.status, 200);
      const body = await status.json();
      assert.equal(body.state, "active");
      const post = await fetch(`http://127.0.0.1:${port}/api/status`, { method: "POST" });
      assert.equal(post.status, 405);
      const html = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(html.status, 200);
      assert.match(await html.text(), /Read-only/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    // controller was closed before dashboard test
    try {
      cleanup();
    } catch {
      // ignore double close
    }
  }
});

test("six OpenCode swarm agents use litellm models and deny Telnyx/OpenClaw MCP", async () => {
  const expected = {
    "cc-orchestrator": "litellm/GLM-5.3",
    "cc-backend": "litellm/GLM-5.3",
    "cc-frontend": "litellm/Kimi-K3",
    "cc-reviewer": "litellm/Kimi-K3",
    "cc-qa": "litellm/DeepSeek-V4.1-Flash",
    "cc-scout": "litellm/GLM-5.3-Flash",
  };
  for (const [name, model] of Object.entries(expected)) {
    const file = path.join(REPO_ROOT, ".opencode", "agents", `${name}.md`);
    assert.equal(existsSync(file), true, `missing agent file ${name}`);
    const text = readFileSync(file, "utf8");
    assert.match(text, new RegExp(`model:\\s*${model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(text, /action:\s*telnyx_\*/);
    assert.match(text, /action:\s*openclaw_\*/);
    assert.match(text, /effect:\s*deny/);
    assert.match(text, /opencode_list_mcp_resources/);
    assert.match(text, /opencode_read_mcp_resource/);
  }
  const reviewer = readFileSync(path.join(REPO_ROOT, ".opencode", "agents", "cc-reviewer.md"), "utf8");
  assert.match(reviewer, /action:\s*edit[\s\S]*?effect:\s*deny/);
});

test("CLI exposes status, pause/resume, tasks, coverage, reconcile, report, costs, readiness", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cc-swarm-cli-"));
  const env = { ...process.env, CC_SWARM_ROOT: root, CC_SWARM_DB_PATH: path.join(root, "swarm.db") };
  const run = (...args) =>
    spawnSync(process.execPath, [path.join(REPO_ROOT, "tools", "swarm", "cli.mjs"), ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
  try {
    const init = run("init");
    assert.equal(init.status, 0, init.stderr);
    const status = run("status", "--json");
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).state, "active");
    const pause = run("pause", "test pause");
    assert.equal(pause.status, 0, pause.stderr);
    assert.equal(JSON.parse(run("status", "--json").stdout).state, "paused");
    assert.equal(run("resume").status, 0);
    const tasks = run("tasks", "--json");
    assert.equal(tasks.status, 0, tasks.stderr);
    assert.ok(JSON.parse(tasks.stdout).tasks.length >= 24);
    const agents = run("agents", "--json");
    assert.equal(agents.status, 0, agents.stderr);
    assert.equal(JSON.parse(agents.stdout).agents.length, 6);
    const coverage = run("coverage", "--json");
    assert.equal(coverage.status, 0, coverage.stderr);
    assert.ok(JSON.parse(coverage.stdout).summary.total > 1000);
    const reconcile = run("reconcile", "--json");
    assert.equal(reconcile.status, 0, reconcile.stderr);
    assert.equal(JSON.parse(reconcile.stdout).gate, "closed");
    const report = run("report");
    assert.equal(report.status, 0, report.stderr);
    assert.ok(existsSync(path.join(root, "reports", "latest.md")));
    assert.ok(existsSync(path.join(root, "reports", "HUMAN_CHECKLIST.md")));
    assert.equal(run("costs", "--json").status, 0);
    assert.equal(run("readiness", "--json").status, 0);
    assert.equal(run("audit", "--json").status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("controller integrates accepted task worktrees only within write scope and respects paused tracks", () => {
  const tempRepo = mkdtempSync(path.join(os.tmpdir(), "cc-swarm-repo-"));
  const root = mkdtempSync(path.join(os.tmpdir(), "cc-swarm-int-"));
  const git = (args, cwd = tempRepo) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  try {
    git(["init", "-b", "swarm/integration"]);
    git(["config", "user.name", "test"]);
    git(["config", "user.email", "test@example.test"]);
    mkdirSync(path.join(tempRepo, "lib"), { recursive: true });
    writeFileSync(path.join(tempRepo, "lib", "a.mjs"), "export const a = 1;\n");
    writeFileSync(path.join(tempRepo, "lib", "b.mjs"), "export const b = 1;\n");
    writeFileSync(path.join(tempRepo, ".gitignore"), "node_modules\n.data\n");
    git(["add", "-A"]);
    git(["commit", "-m", "initial"]);

    const controller = new SwarmController({
      root,
      dbPath: path.join(root, "swarm.db"),
      repoRoot: tempRepo,
      seed: false,
    });
    try {
      const add = (id, extra = {}) =>
        controller.addTask({
          id,
          title: `Task ${id}`,
          track: "A",
          priority: 1,
          kind: "code",
          write_scope: ["lib/a.mjs"],
          resources: [],
          author_model: "litellm/GLM-5.3",
          reviewer_model: "litellm/Kimi-K3",
          max_attempts: 3,
          ...extra,
        });

      // Happy path: worker edits allowed file, review passes, controller integrates.
      add("INT1");
      const claim = controller.claimNext({ workerId: "w1", agent: "cc-backend" });
      assert.equal(claim.task.id, "INT1");
      const worktree1 = path.join(root, "task-INT1-w1");
      const branch1 = "swarm/task-INT1-w1";
      git(["worktree", "add", "-b", branch1, worktree1, "HEAD"]);
      controller.attachWorkerProcess("w1", { worktree: worktree1, branch: branch1, port: 3101 });
      writeFileSync(path.join(worktree1, "lib", "a.mjs"), "export const a = 2;\n");
      controller.submitForReview("w1", { summary: "updated a" });
      controller.acceptTask("INT1", {
        reviewerModel: "litellm/Kimi-K3",
        verdict: "pass",
        summary: "reviewed",
        evidencePath: "/tmp/int1.json",
      });
      const integrated = controller.integrateTask("INT1");
      assert.equal(integrated.integrated, true);
      assert.deepEqual(integrated.changed, ["lib/a.mjs"]);
      assert.equal(readFileSync(path.join(tempRepo, "lib", "a.mjs"), "utf8"), "export const a = 2;\n");
      assert.equal(controller.getTask("INT1").commit_sha, integrated.integrationCommit);
      assert.ok(
        controller.store.listAudit().some((entry) => entry.event_type === "task_integrated" && entry.task_id === "INT1"),
      );

      // Out-of-scope change is refused and the integration branch is untouched.
      add("INT2");
      const claim2 = controller.claimNext({ workerId: "w2", agent: "cc-backend" });
      assert.equal(claim2.task.id, "INT2");
      const worktree2 = path.join(root, "task-INT2-w2");
      const branch2 = "swarm/task-INT2-w2";
      git(["worktree", "add", "-b", branch2, worktree2, "HEAD"]);
      controller.attachWorkerProcess("w2", { worktree: worktree2, branch: branch2, port: 3102 });
      writeFileSync(path.join(worktree2, "lib", "b.mjs"), "export const b = 2;\n");
      controller.submitForReview("w2", { summary: "edited wrong file" });
      controller.acceptTask("INT2", {
        reviewerModel: "litellm/Kimi-K3",
        verdict: "pass",
        summary: "reviewed",
        evidencePath: "/tmp/int2.json",
      });
      const headBefore = git(["rev-parse", "HEAD"]);
      assert.throws(
        () => controller.integrateTask("INT2"),
        (error) => error.code === "OUT_OF_SCOPE_CHANGES" && /lib\/b\.mjs/.test(error.message),
      );
      assert.equal(git(["rev-parse", "HEAD"]), headBefore);

      // A task must be accepted before it can be integrated.
      add("INT3", { status: "review" });
      assert.throws(() => controller.integrateTask("INT3"), (error) => error.code === "TASK_NOT_ACCEPTED");

      // Paused tracks never integrate (owner paused Track C for the UI redesign).
      add("UIP", { track: "C", status: "review" });
      controller.acceptTask("UIP", {
        reviewerModel: "litellm/Kimi-K3",
        verdict: "pass",
        summary: "reviewed",
        evidencePath: "/tmp/uip.json",
      });
      controller.pauseTrack("C", "redesign pending");
      assert.throws(
        () => controller.integrateTask("UIP"),
        (error) => error.code === "TRACK_PAUSED",
      );
      controller.resumeTrack("C");
    } finally {
      controller.close();
    }
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
