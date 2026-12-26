import { sql } from "./db.mjs";
import { telnyxConfig } from "./mode.mjs";
import { newId } from "./ids.mjs";
import { logger } from "./logger.mjs";
import { publish } from "./events.mjs";
import { checkStaffPhoneKnown } from "./staff-phone.mjs";
import {
  AI_TEST_NUMBER_MESSAGE,
  TEST_CALLER_REQUIRED_MESSAGE,
  TEST_CALL_RING_LIMIT_MESSAGE,
  TEST_RUN_CALLS_USED_MESSAGE,
} from "./refusal-messages.mjs";
import {
  TEST_RUN_MAX_DIALS_PER_CALL,
  activeTestNumbers,
  activeTestRun,
  currentTestRunRecord,
  isTestNumber,
  publicTestRun,
  setActiveTestRun,
  testRunLimits,
} from "./test-mode.mjs";
import { ensureApp } from "./center/app.mjs";

let testDialQueue = Promise.resolve();
let cleanupWarning = null;

export function resetTestRunStateForTests() {
  cleanupWarning = null;
  testDialQueue = Promise.resolve();
}

function parseJsonRow(row, field = "data") {
  const raw = row?.[field];
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function testRunFromRow(row) {
  const data = parseJsonRow(row) ?? {};
  return {
    id: row.id,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    maxCalls: Number(row.max_calls),
    calls: data.calls ?? {},
    previousPhones: data.previousPhones ?? {},
    previousSettingsEndpoint:
      typeof data.previousSettingsEndpoint === "string" ? data.previousSettingsEndpoint : "",
  };
}

async function adminSnapshot(app) {
  return (await app.ask("state", { viewer: { role: "admin" } })).snapshot;
}

async function testRunState(app) {
  const base = await app.ask("state", { viewer: { role: "admin" } });
  const settings = base.snapshot?.settings ?? {};
  const config = telnyxConfig();
  return {
    ...base,
    testRun: publicTestRun(),
    liveReady: Boolean(config.live && settings.connectionId && settings.fromNumber),
  };
}

export async function refreshTestRun() {
  const rows = await sql("select * from test_runs where ended_at is null order by started_at desc limit 1");
  const row = rows[0];
  if (!row) {
    setActiveTestRun(null);
    return null;
  }
  const run = testRunFromRow(row);
  setActiveTestRun(run);
  return run;
}

async function openTestRun() {
  await refreshTestRun();
  return activeTestRun();
}

async function saveTestRunData(run) {
  await sql("update test_runs set data = $1 where id = $2", [
    JSON.stringify({
      calls: run.calls,
      previousPhones: run.previousPhones,
      previousSettingsEndpoint: run.previousSettingsEndpoint ?? "",
    }),
    run.id,
  ]);
}

function refuseTestNumber(message) {
  return Object.assign(new Error(message), { status: 409, code: "TEST_RUN_REFUSED" });
}

// Checks and counts one dial to a test number. Dials are handled one at a time
// so two calls starting together cannot both take the last slot.
function reserveTestDial(call) {
  const attempt = testDialQueue.then(async () => {
    await refreshTestRun();
    const run = activeTestRun();
    if (!run) throw refuseTestNumber(AI_TEST_NUMBER_MESSAGE);
    // Only test calls may reach a test robot. A real caller never can.
    if (!call || !isTestNumber(call.caller_number)) {
      throw refuseTestNumber(TEST_CALLER_REQUIRED_MESSAGE);
    }
    const used = run.calls[call.id] ?? 0;
    if (!used && Object.keys(run.calls).length >= run.maxCalls) {
      throw refuseTestNumber(TEST_RUN_CALLS_USED_MESSAGE);
    }
    if (used >= TEST_RUN_MAX_DIALS_PER_CALL) {
      throw refuseTestNumber(TEST_CALL_RING_LIMIT_MESSAGE);
    }
    run.calls[call.id] = used + 1;
    await saveTestRunData(run);
  });
  testDialQueue = attempt.catch(() => {});
  return attempt;
}

// A dial may use a test number only after reserveTestDial has admitted and
// counted it in this same step. Callers pass the result to every later guard,
// so a run starting or stopping mid-flight cannot widen the exemption.
export async function admitTestDestination(destination, call) {
  if (!isTestNumber(destination)) return [];
  const run = await openTestRun();
  if (!run) return [];
  await reserveTestDial(call);
  return [destination];
}

export async function startTestRun(input = {}) {
  const app = await ensureApp();
  const { minutes, maxCalls } = testRunLimits(input);
  await refreshTestRun();
  await settleTestRun();
  await retryPendingTestCleanup();
  if (activeTestRun()) throw Object.assign(new Error("A test run is already on."), { status: 409 });
  const snap = await adminSnapshot(app);
  if ((snap.calls ?? []).some((call) => !["ended", "transferred"].includes(call.state))) {
    throw Object.assign(new Error("Finish every open call before starting a test run."), { status: 409 });
  }
  const now = Date.now();
  const previousSettingsEndpoint = snap.settings?.agentEndpoint ?? "";
  const run = {
    id: newId("test"),
    startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + minutes * 60_000).toISOString(),
    maxCalls,
    calls: {},
    previousPhones: Object.fromEntries(
      (snap.agents ?? []).map((agent) => [
        agent.id,
        { type: agent.endpoint_type, value: agent.endpoint_value ?? "" },
      ]),
    ),
    previousSettingsEndpoint,
  };
  try {
    await sql(
      "insert into test_runs (id, started_at, expires_at, max_calls, data, open_slot) values ($1, $2, $3, $4, $5, 1)",
      [
        run.id,
        run.startedAt,
        run.expiresAt,
        run.maxCalls,
        JSON.stringify({
          calls: {},
          previousPhones: run.previousPhones,
          previousSettingsEndpoint,
        }),
      ],
    );
  } catch (error) {
    if (/unique|constraint failed/i.test(String(error?.message ?? ""))) {
      await refreshTestRun().catch(() => {});
      throw Object.assign(new Error("A test run is already on."), { status: 409 });
    }
    throw error;
  }
  setActiveTestRun(run);
  logger.info("test_run_started", { minutes, maxCalls });
  publish({ type: "state", reason: "test_run" });
  return testRunState(app);
}

async function restoreTestRunEndpoints(app, run) {
  const snap = await adminSnapshot(app);
  const { mode } = telnyxConfig();
  const numbers = [];
  for (const agent of snap.agents ?? []) {
    if (!isTestNumber(agent.endpoint_value)) continue;
    const before = run.previousPhones?.[agent.id];
    const usable =
      before?.value &&
      !isTestNumber(before.value) &&
      checkStaffPhoneKnown(before.value, { mode, numbers }).ok;
    if (usable) {
      await app.submit({
        type: "call.setAgentEndpoint",
        internal: true,
        agentId: agent.id,
        endpointType: before.type,
        endpointValue: before.value,
      });
    } else {
      await app.submit({ type: "call.clearAgentEndpoint", internal: true, agentId: agent.id });
    }
  }
  if (isTestNumber(snap.settings?.agentEndpoint)) {
    const previous = run.previousSettingsEndpoint ?? "";
    const usable =
      previous &&
      !isTestNumber(previous) &&
      checkStaffPhoneKnown(previous, { mode, numbers }).ok;
    await app.submit({
      type: "call.updateSettings",
      internal: true,
      patch: { agentEndpoint: usable ? previous : "" },
    });
  }
}

const CLEANUP_WARNING_INTERVAL_MS = 60_000;

function cleanupStageError(error, stage) {
  if (!error || typeof error !== "object") return error;
  if (error.cleanupStage) return error;
  try {
    error.cleanupStage = stage;
    return error;
  } catch {
    return Object.assign(new Error("test_run_cleanup_failed"), {
      code: error.code ?? null,
      status: error.status ?? null,
      cleanupStage: stage,
    });
  }
}

// A transient SQLDB error can fail the pending-cleanup check on every queue
// tick. Log the failure once per minute per error shape with only safe fields
// (stage, code, status) instead of flooding logs with redacted messages.
function logCleanupRetryFailure(error) {
  const now = Date.now();
  const code = error?.code ?? null;
  const status = error?.status ?? null;
  const stage = error?.cleanupStage ?? null;
  const last = cleanupWarning;
  if (
    last &&
    now - last.at < CLEANUP_WARNING_INTERVAL_MS &&
    last.code === code &&
    last.status === status &&
    last.stage === stage
  ) {
    return;
  }
  cleanupWarning = { at: now, code, status, stage };
  logger.warn("test_run_cleanup_failed", { code, status, stage });
}

// A cleanup that failed midway stays recorded on the closed run and is retried
// on later ticks until every test endpoint is gone.
export async function retryPendingTestCleanup() {
  const app = await ensureApp();
  let rows;
  try {
    rows = await sql(
      "select * from test_runs where ended_at is not null and cleanup_done_at is null order by ended_at limit 1",
    );
  } catch (error) {
    throw cleanupStageError(error, "query");
  }
  const row = rows[0];
  if (!row) {
    cleanupWarning = null;
    return null;
  }
  const run = testRunFromRow(row);
  try {
    await restoreTestRunEndpoints(app, run);
    await sql("update test_runs set cleanup_done_at = $1 where id = $2", [new Date().toISOString(), row.id]);
  } catch (error) {
    throw cleanupStageError(error, "restore");
  }
  logger.info("test_run_cleanup_completed", { runId: row.id });
  cleanupWarning = null;
  publish({ type: "state", reason: "test_run_cleanup" });
  return row.id;
}

// Closes the run first so no new dial can use a test number, then takes the
// test numbers off every staff member. A person's own phone goes back; a
// blocked one is cleared, never restored.
async function finishTestRun(app, reason) {
  const run = currentTestRunRecord();
  if (!run) return null;
  await sql(
    "update test_runs set ended_at = $1, ended_reason = $2, open_slot = null where id = $3 and ended_at is null",
    [new Date().toISOString(), reason, run.id],
  );
  setActiveTestRun(null);
  await restoreTestRunEndpoints(app, run);
  await sql("update test_runs set cleanup_done_at = $1 where id = $2", [new Date().toISOString(), run.id]);
  logger.info("test_run_ended", { reason, calls: Object.keys(run.calls).length });
  publish({ type: "state", reason: "test_run" });
  return run.id;
}

export async function stopTestRun(reason = "stopped") {
  const app = await ensureApp();
  await refreshTestRun();
  let runId = await finishTestRun(app, reason);
  if (!runId) runId = await retryPendingTestCleanup();
  if (!runId) throw Object.assign(new Error("No test run is on."), { status: 409 });
  return { runId, state: await testRunState(app) };
}

// Ends a run that has passed its time, or used its calls and finished them all.
export async function settleTestRun(now = Date.now(), { retryCleanup = true } = {}) {
  const run = currentTestRunRecord();
  if (!run) {
    if (retryCleanup) {
      await retryPendingTestCleanup().catch(logCleanupRetryFailure);
    }
    return;
  }
  if (!activeTestRun(now)) {
    const app = await ensureApp();
    await finishTestRun(app, "expired");
    return;
  }
  const ids = Object.keys(run.calls);
  if (ids.length < run.maxCalls) return;
  const app = await ensureApp();
  const snap = await adminSnapshot(app);
  const open = ids.some((id) => {
    const call = (snap.calls ?? []).find((item) => item.id === id);
    return call && !["ended", "transferred"].includes(call.state);
  });
  if (!open) await finishTestRun(app, "call_limit");
}
