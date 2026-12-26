import test from "node:test";
import assert from "node:assert/strict";
import { checkStaffPhoneKnown } from "../lib/staff-phone.mjs";
import { destinationCheck } from "../lib/routing.mjs";
import { checkDialDestination } from "../lib/center/dial-checks.mjs";
import { signedInUser } from "./helpers/person.mjs";
import { POST as testRunPOST } from "../app/api/test-run/route.js";
import {
  ensureRuntime,
  getEngine,
  getPublicState,
  mutate,
  submitEvent,
  processQueueTick,
  refreshTestRun,
  resetRuntimeForTests,
  saveTelnyxSettings,
  startTestRun,
  stopTestRun,
} from "./helpers/center-harness.mjs";
import { activeTestNumbers, isTestNumber } from "../lib/test-mode.mjs";
import { sql } from "../lib/db.mjs";

const CUSTOMER = "+12028675302";
const STAFF = "+12028675303";
const OTHER_APP = "+12028675304";
const REAL = "+12025550143".replace("555", "867");

async function live(run) {
  const key = process.env.TELNYX_API_KEY;
  const realFetch = globalThis.fetch;
  const dials = [];
  process.env.TELNYX_API_KEY = "test-key";
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url);
    const body = options.body ? JSON.parse(options.body) : null;
    if (/\/calls$/.test(path) || /actions\/transfer$/.test(path)) dials.push(body.to);
    const data = path.includes("phone_numbers")
      ? [{ phone_number: STAFF, connection_name: "ai-assistant-staff" }]
      : path.includes("active_calls")
        ? []
        : { id: "conf_1", call_control_id: `cc_${dials.length}` };
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    await saveTelnyxSettings({ connectionId: "conn_1", fromNumber: "+12028675300" });
    await run(dials);
  } finally {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = key;
  }
}

const inbound = (from) =>
  mutate((engine) =>
    engine.enqueueInbound({ caller_number: from, queue_id: "q_intake", call_control_id: `in_${from}` }),
  );
const answer = (id) => mutate((engine) => engine.answerQueued("agt_maya", id));
const maya = () => getEngine().snapshot().agents.find((agent) => agent.id === "agt_maya");

test("with no run open, both test numbers stay refused everywhere", () =>
  live(async () => {
    assert.deepEqual(activeTestNumbers(), []);
    for (const number of [CUSTOMER, STAFF, OTHER_APP]) {
      assert.equal(destinationCheck(number, { mode: "live" }).ok, false);
    }
    await assert.rejects(() => saveTelnyxSettings({ agentEndpoint: STAFF }), /one of our AI test numbers/);
    await assert.rejects(() => stopTestRun(), /No test run/);
  }));

test("a run allows only the two exact numbers", () =>
  live(async () => {
    const state = await startTestRun();
    assert.equal(state.testRun.active, true);
    assert.equal(state.testRun.maxCalls, 30);
    assert.equal(destinationCheck(CUSTOMER, { mode: "live" }).ok, true);
    assert.equal(destinationCheck(STAFF, { mode: "live" }).ok, true);
    assert.equal(destinationCheck(OTHER_APP, { mode: "live" }).ok, false);
    assert.equal(destinationCheck("+13125550199", { mode: "live" }).ok, false);
    const numbers = [{ phone_number: REAL, connection_name: "ai-assistant-x" }];
    assert.equal(
      checkStaffPhoneKnown(REAL, { mode: "live", numbers, testNumbers: activeTestNumbers() }).ok,
      false,
    );
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    assert.equal(maya().endpoint_value, STAFF);
    await assert.rejects(() => startTestRun(), /already on/);
  }));

test("limits cannot be raised", () =>
  live(async () => {
    for (const input of [{ minutes: 121 }, { maxCalls: 31 }, { minutes: 0 }, { maxCalls: 1.5 }]) {
      await assert.rejects(() => startTestRun(input), /whole number/);
    }
  }));

test("a test caller reaches staff AI, a real caller never does", () =>
  live(async (dials) => {
    await startTestRun();
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    const real = await inbound(REAL);
    await assert.rejects(() => answer(real.call.id), /not from an AI test number/);
    assert.deepEqual(dials, []);
    const fake = await inbound(CUSTOMER);
    await mutate((engine) => engine.setAgentStatus("agt_maya", "Available")).catch(() => {});
    await answer(fake.call.id);
    assert.deepEqual(dials, [STAFF]);
    assert.equal((await getPublicState()).testRun.callsUsed, 1);
  }));

test("the call limit is enforced and then closes the run", () =>
  live(async (dials) => {
    await startTestRun({ maxCalls: 1 });
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    const first = await inbound(CUSTOMER);
    await answer(first.call.id);
    await mutate((engine) => engine.failCall(first.call.id, "test"));
    await processQueueTick();
    const state = await getPublicState();
    assert.equal(state.testRun.active, false);
    assert.deepEqual(dials, [STAFF]);
    const [row] = await sql("select ended_reason from test_runs");
    assert.equal(row.ended_reason, "call_limit");
  }));

test("expiry refuses at once, clears AI phones and puts a real phone back", () =>
  live(async (dials) => {
    await saveTelnyxSettings({ agentEndpoint: REAL });
    await startTestRun({ minutes: 1 });
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    const call = await inbound(CUSTOMER);
    await sql("update test_runs set expires_at = $1", [new Date(Date.now() - 1000).toISOString()]);
    await assert.rejects(() => answer(call.call.id), /one of our AI test numbers/);
    assert.deepEqual(dials, []);
    await processQueueTick();
    assert.equal(maya().endpoint_value, REAL);
    const [row] = await sql("select ended_reason from test_runs");
    assert.equal(row.ended_reason, "expired");
    const [settingsRow] = await sql("select value from center_records where key = 'settings'");
    assert.equal(JSON.parse(settingsRow.value).agentEndpoint, REAL);
    assert.equal(destinationCheck(CUSTOMER, { mode: "live" }).ok, false);
  }));

test("a run stopped in the database is refused even if memory says it is open", () =>
  live(async (dials) => {
    await startTestRun();
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    const call = await inbound(CUSTOMER);
    await sql("update test_runs set ended_at = $1", [new Date().toISOString()]);
    await assert.rejects(() => answer(call.call.id), /one of our AI test numbers/);
    assert.deepEqual(dials, []);
    assert.equal(await refreshTestRun(), null);
  }));

test("stopping clears a test phone when there is no usable phone to restore", () =>
  live(async () => {
    await startTestRun();
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    const { state } = await stopTestRun();
    assert.equal(state.testRun.active, false);
    assert.equal(maya().endpoint_value, "");
    assert.equal(state.snapshot.agents.some((agent) => isTestNumber(agent.endpoint_value)), false);
    assert.equal(state.snapshot.settings.agentEndpoint, "");
  }));

test("a test run cannot start with an open call", () =>
  live(async (dials) => {
    await inbound(CUSTOMER);
    await assert.rejects(() => startTestRun(), /Finish every open call/);
    assert.equal(await refreshTestRun(), null);
    assert.deepEqual(dials, []);
  }));

test("callbacks: a real caller's callback cannot reach the staff AI, a test caller's callback is counted", () =>
  live(async (dials) => {
    await startTestRun();
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    const created = await submitEvent({
      type: "callbacks:create",
      phone: REAL,
      name: "Real caller",
      lineId: "q_intake",
    });
    const realCallback = created.state.snapshot.callbacks.find((item) => item.phone === REAL);
    await assert.rejects(
      () =>
        submitEvent({
          type: "callbacks:claim",
          callbackId: realCallback.id,
          agentId: "agt_maya",
        }),
      /not from an AI test number/,
    );
    assert.deepEqual(dials, []);
    const testCreate = await submitEvent({
      type: "callbacks:create",
      phone: CUSTOMER,
      name: "AI caller",
      lineId: "q_intake",
    });
    const testCallback = testCreate.state.snapshot.callbacks.find((item) => item.phone === CUSTOMER);
    const started = await submitEvent({
      type: "callbacks:claim",
      callbackId: testCallback.id,
      agentId: "agt_maya",
    });
    const startedCallback = started.state.snapshot.callbacks.find(
      (item) => item.id === testCallback.id,
    );
    assert.equal(startedCallback.status, "calling");
    assert.equal((await getPublicState()).testRun.callsUsed, 1);
    assert.deepEqual(dials, [STAFF]);
  }));

test("a real caller stays refused when a run starts around the same time", () =>
  live(async (dials) => {
    await inbound(REAL);
    getEngine().setAgentEndpoint("agt_maya", "pstn", STAFF);
    const results = await Promise.allSettled([
      startTestRun(),
      answer(getEngine().snapshot().calls[0].id),
    ]);
    // Whichever operation runs first, the real caller never dials a test number.
    assert.equal(results[1].status, "rejected");
    assert.equal(dials.includes(STAFF), false);
    assert.equal(dials.includes(CUSTOMER), false);
    if (results[0].status === "fulfilled") await stopTestRun();
    assert.equal(destinationCheck(STAFF, { mode: "live" }).ok, false);
  }));

test("two simultaneous starts leave one open run", () =>
  live(async () => {
    const results = await Promise.allSettled([
      startTestRun({ minutes: 5 }),
      startTestRun({ minutes: 5 }),
    ]);
    assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
    const rejected = results.filter((item) => item.status === "rejected");
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0].reason?.message), /already on/);
    const rows = await sql("select id from test_runs where ended_at is null");
    assert.equal(rows.length, 1);
    const { state } = await stopTestRun();
    assert.equal(state.testRun.active, false);
    assert.equal(await refreshTestRun(), null);
    const [{ n }] = await sql("select count(*) as n from test_runs where ended_at is null");
    assert.equal(Number(n), 0);
  }));

test("cleanup retries after a mid-restore failure and still removes test endpoints", () =>
  live(async () => {
    await saveTelnyxSettings({ agentEndpoint: REAL });
    await startTestRun({ minutes: 5 });
    await saveTelnyxSettings({ agentEndpoint: STAFF });
    await sql(
      `create trigger if not exists block_restore before update on center_records
       when new.key = 'agent:agt_maya' and new.value like '%${REAL}%'
       begin select raise(abort, 'restore_blocked'); end`,
    );
    try {
      await assert.rejects(() => stopTestRun(), /restore_blocked|SQL/i);
      const [row] = await sql("select ended_at, cleanup_done_at from test_runs order by started_at desc limit 1");
      assert.ok(row.ended_at);
      assert.equal(row.cleanup_done_at, null);
      assert.equal(maya().endpoint_value, STAFF);
      const [stored] = await sql("select value from center_records where key = 'agent:agt_maya'");
      assert.equal(JSON.parse(stored.value).endpoint_value, STAFF);
      assert.equal((await getPublicState()).testRun.active, false);
    } finally {
      await sql("drop trigger if exists block_restore");
    }
    await processQueueTick();
    assert.equal(maya().endpoint_value, REAL);
    const [row] = await sql("select cleanup_done_at from test_runs order by started_at desc limit 1");
    assert.ok(row.cleanup_done_at);
    const [stored] = await sql("select value from center_records where key = 'agent:agt_maya'");
    assert.equal(JSON.parse(stored.value).endpoint_value, REAL);
    assert.equal(destinationCheck(CUSTOMER, { mode: "live" }).ok, false);
  }));

test("cleanup retry failures log once with safe fields and reset after success", () =>
  live(async () => {
    const warnings = [];
    const originalLog = console.log;
    console.log = (line) => {
      try {
        const entry = JSON.parse(line);
        if (entry?.msg === "test_run_cleanup_failed") warnings.push(entry);
      } catch {
        // Ignore non-JSON output.
      }
    };
    try {
      await sql("alter table test_runs rename to test_runs_tmp");
      await processQueueTick();
      await processQueueTick();
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].stage, "query");
      assert.ok(warnings[0].code);
      assert.equal("message" in warnings[0], false);
      await sql("alter table test_runs_tmp rename to test_runs");
      await processQueueTick();
      await sql("alter table test_runs rename to test_runs_tmp");
      await processQueueTick();
      assert.equal(warnings.length, 2);
    } finally {
      console.log = originalLog;
      await sql("alter table test_runs_tmp rename to test_runs").catch(() => {});
    }
  }));

test("test-run route requires an admin session", async () => {
  const previous = {
    TELNYX_API_KEY: process.env.TELNYX_API_KEY,
    TELNYX_PUBLIC_KEY: process.env.TELNYX_PUBLIC_KEY,
    CC_OPERATOR_PASSWORD: process.env.CC_OPERATOR_PASSWORD,
  };
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  process.env.CC_OPERATOR_PASSWORD = "test-run-route-password-1";
  const request = (cookie, body) =>
    new Request("http://127.0.0.1:3100/api/test-run", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3100",
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  try {
    await resetRuntimeForTests();
    const unauth = await testRunPOST(request(null, { action: "start" }));
    assert.equal(unauth.status, 401);
    const agent = await signedInUser({
      username: "route.agent",
      displayName: "Route Agent",
      role: "agent",
      agentId: "agt_maya",
    });
    const denied = await testRunPOST(request(agent.cookie, { action: "start" }));
    assert.equal(denied.status, 403);
    const admin = await signedInUser({ username: "route.admin", role: "admin" });
    const adminCookie = admin.cookie;
    const started = await testRunPOST(
      request(adminCookie, { action: "start", minutes: 5, maxCalls: 3 }),
    );
    assert.equal(started.status, 200);
    const startedBody = await started.json();
    assert.equal(startedBody.testRun.active, true);
    assert.equal(startedBody.testRun.maxCalls, 3);
    const stopped = await testRunPOST(request(adminCookie, { action: "stop" }));
    assert.equal(stopped.status, 200);
    assert.equal((await stopped.json()).testRun.active, false);
  } finally {
    await resetRuntimeForTests();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("only an administrator role has settings:write", async () => {
  const { roleCan } = await import("../lib/auth.mjs");
  assert.equal(roleCan("agent", "settings:write"), false);
  assert.equal(roleCan("supervisor", "settings:write"), false);
  assert.equal(roleCan("admin", "settings:write"), true);
});

test("copy mode allows only COPY_ALLOWED_NUMBERS on the live dial path", async () => {
  const previous = {
    COPY_OF_LIVE: process.env.COPY_OF_LIVE,
    COPY_ALLOWED_NUMBERS: process.env.COPY_ALLOWED_NUMBERS,
  };
  const options = {
    client: null,
    mode: "live",
    call: null,
    knownNumbers: [],
    admitTestDestination: async () => [],
  };
  try {
    delete process.env.COPY_OF_LIVE;
    delete process.env.COPY_ALLOWED_NUMBERS;
    await assert.rejects(() => checkDialDestination({ to: CUSTOMER }, options), /AI test/i);
    assert.equal(destinationCheck(CUSTOMER, { mode: "live" }).ok, false);
    process.env.COPY_OF_LIVE = "1";
    process.env.COPY_ALLOWED_NUMBERS = `${STAFF},${CUSTOMER}`;
    assert.equal(destinationCheck(CUSTOMER, { mode: "live" }).ok, true);
    assert.equal(destinationCheck(STAFF, { mode: "live" }).ok, true);
    assert.equal(destinationCheck(OTHER_APP, { mode: "live" }).ok, false);
    assert.equal(await checkDialDestination({ to: CUSTOMER }, options), CUSTOMER);
    assert.equal(await checkDialDestination({ to: STAFF }, options), STAFF);
    await assert.rejects(() => checkDialDestination({ to: OTHER_APP }, options));
    process.env.COPY_ALLOWED_NUMBERS = STAFF;
    await assert.rejects(() => checkDialDestination({ to: CUSTOMER }, options), /AI test/i);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
