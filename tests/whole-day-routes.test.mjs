import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { doorModes } from "./helpers/door.mjs";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { GET as meGET } from "../app/api/auth/me/route.js";
import { GET as peopleGET, POST as peoplePOST } from "../app/api/people/route.js";
import { GET as setupGET, POST as setupPOST } from "../app/api/telnyx/setup/route.js";
import { GET as stateGET } from "../app/api/state/route.js";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";
import { POST as callsPOST } from "../app/api/calls/route.js";
import { POST as callPOST } from "../app/api/calls/[id]/route.js";
import {
  GET as callbacksGET,
  POST as callbacksPOST,
} from "../app/api/callbacks/route.js";
import { closeApp, ensureApp } from "../lib/center/app.mjs";
import { listAuditForTests, resetPeopleForTests } from "../lib/people.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "whole-day-setup-pass";
const ADMIN_PASSWORD = "whole-day-admin-pass";
const SUPERVISOR_PASSWORD = "whole-day-supervisor-pass";
const AGENT_PASSWORD_1 = "whole-day-maya-pass-1";
const AGENT_PASSWORD_2 = "whole-day-maya-pass-2";
const saved = {
  personLogin: process.env.CC_PERSON_LOGIN,
  sessionSecret: process.env.CC_SESSION_SECRET,
  operatorPassword: process.env.CC_OPERATOR_PASSWORD,
  centerUrl: process.env.CENTER_URL,
  centerSecret: process.env.CENTER_SECRET,
  apiKey: process.env.TELNYX_API_KEY,
  publicKey: process.env.TELNYX_PUBLIC_KEY,
};

after(async () => {
  resetPeopleForTests();
  await closeApp();
  for (const [key, value] of [
    ["CC_PERSON_LOGIN", saved.personLogin],
    ["CC_SESSION_SECRET", saved.sessionSecret],
    ["CC_OPERATOR_PASSWORD", saved.operatorPassword],
    ["CENTER_URL", saved.centerUrl],
    ["CENTER_SECRET", saved.centerSecret],
    ["TELNYX_API_KEY", saved.apiKey],
    ["TELNYX_PUBLIC_KEY", saved.publicKey],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  resetPeopleForTests();
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "whole-day-session-secret";
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function clearHistoryTables() {
  const { sql } = await import("../lib/db.mjs");
  for (const table of ["call_history", "call_history_legs", "audit_log"]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

// Remote door: the Center runs in the local stand-in actor runtime behind its
// signed HTTP door (the scripts/center-local.mjs path), with the real demo
// executor and the real history writer draining into SQLite.
async function openRemoteDay() {
  const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
  const { SqliteHistoryStore } = await import("../lib/history/store.mjs");
  const { createHistoryWriter } = await import("../lib/history/writer.mjs");
  const { seedCallRecords } = await import("../lib/center/calls.mjs");
  const { executeSavedCommand } = await import("../lib/center/execute.mjs");
  const { scheduleCenterDemo, clearCenterDemoTimers } = await import(
    "../lib/center/demo.mjs"
  );
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-whole-day-"));
  const secret = "whole-day-center-secret";
  const historyStore = new SqliteHistoryStore();
  let remote = null;
  const historyWriter = createHistoryWriter({
    center: {
      submit: (event) => remote.centerActor.call("submit", event),
      ask: (name, args) => remote.centerActor.call("ask", name, args),
    },
    store: historyStore,
    clock: () => Date.now(),
  });
  const demoTimers = new Map();
  const demoTarget = {
    submit: (event) => remote.centerActor.call("submit", event),
    sender: { running: true },
    demoTimers,
  };
  remote = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret,
    historyStore,
    autoAlarm: true,
    autoSender: true,
    dueHooks: [historyWriter.due],
    execute: async (row) => {
      const deps = await remote.centerActor.call("ask", "sendDeps", {
        callId: row.callId,
      });
      const outcome = await executeSavedCommand(row, {
        client: null,
        call: deps?.call ?? null,
        legs: deps?.legs ?? [],
        settings: deps?.settings ?? {},
        liveReady: false,
        knownNumbers: [],
      });
      if (outcome?.simulated === true) {
        await scheduleCenterDemo(demoTarget, row, outcome);
      }
      return outcome;
    },
  });
  await remote.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records: seedCallRecords({
      settings: {
        mode: "demo",
        softphone: false,
        autoRing: false,
        requireAcceptance: true,
      },
    }),
  });
  process.env.CENTER_URL = remote.url;
  process.env.CENTER_SECRET = secret;
  return {
    remote,
    historyStore,
    async cleanup() {
      clearCenterDemoTimers(demoTarget);
      delete process.env.CENTER_URL;
      delete process.env.CENTER_SECRET;
      await closeApp();
      await remote.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function waitFor(fn, label, timeoutMs = 60000, describe = null) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) {
      const detail = typeof describe === "function" ? ` (${describe()})` : "";
      throw new Error(`timed out waiting for ${label}${detail}`);
    }
    await sleep(25);
  }
}

function req(path, { method = "GET", cookie, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  return new Request(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

function assertNoSecrets(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  assert.equal(text.includes("password_hash"), false, `${label} leaked password_hash`);
  assert.equal(text.includes("password_salt"), false, `${label} leaked password_salt`);
}

async function addPerson(adminCookie, body) {
  const response = await peoplePOST(
    req("/api/people", { method: "POST", cookie: adminCookie, body }),
  );
  const data = await response.json();
  assertNoSecrets(data, `people ${body.kind} reply`);
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}

async function signIn(username, password) {
  const response = await signInPOST(
    req("/api/auth/sign-in", { method: "POST", body: { username, password } }),
  );
  const data = await response.json();
  assertNoSecrets(data, "sign-in reply");
  return { response, data, cookie: cookieFrom(response) };
}

async function changePassword(cookie, newPassword) {
  const response = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie,
      body: { new_password: newPassword },
    }),
  );
  const data = await response.json();
  assertNoSecrets(data, "change-password reply");
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}

async function simulateInbound(cookie) {
  const response = await callsPOST(
    req("/api/calls", {
      method: "POST",
      cookie,
      body: {
        action: "simulate_inbound",
        queueId: "q_intake",
        callerLabel: "Whole Day Caller",
        callerNumber: "+14155550181",
      },
    }),
  );
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  const call = data.snapshot.calls.find(
    (item) => item.state === "queued" && item.queue_id === "q_intake",
  );
  assert.ok(call, "simulate_inbound returned a queued intake call");
  return call.id;
}

async function answerCall(cookie, callId) {
  const response = await callsPOST(
    req("/api/calls", {
      method: "POST",
      cookie,
      body: { action: "answer", callId },
    }),
  );
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  const app = await ensureApp();
  return waitFor(
    async () => {
      const call = await app.ask("call", { callId });
      return call?.state === "bridged" ? call : null;
    },
    `call ${callId} bridged`,
  );
}

for (const mode of doorModes()) {
test(`whole day through the routes (${mode} door): first admin, staff setup, reset mid-call, removal mid-call`, async (t) => {
  await clearHistoryTables();
  if (mode === "remote") {
    const door = await openRemoteDay();
    t.after(() => door.cleanup());
  }
  const setupResponse = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: SETUP_PASSWORD,
        username: "avery.admin",
        display_name: "Avery Admin",
        password: ADMIN_PASSWORD,
      },
    }),
  );
  const setupData = await setupResponse.json();
  assertNoSecrets(setupData, "first-admin reply");
  assert.equal(setupResponse.status, 200, JSON.stringify(setupData));
  const adminCookie = cookieFrom(setupResponse);
  assert.ok(adminCookie);

  const supervisorCreated = await addPerson(adminCookie, {
    kind: "create",
    username: "luis.ortega",
    display_name: "Luis Ortega",
    role: "supervisor",
    staff_id: "agt_luis",
  });
  const supervisorTemp = supervisorCreated.temp_password;
  const supervisorPerson = supervisorCreated.people.find(
    (person) => person.username === "luis.ortega",
  );
  assert.ok(supervisorTemp);
  assert.ok(supervisorPerson);

  const agentCreated = await addPerson(adminCookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  const firstTemp = agentCreated.temp_password;
  const agentPerson = agentCreated.people.find((person) => person.username === "maya.chen");
  assert.ok(firstTemp);
  assert.ok(agentPerson);

  const peopleList = await peopleGET(req("/api/people", { cookie: adminCookie }));
  const peopleData = await peopleList.json();
  assertNoSecrets(peopleData, "people list");
  assert.equal(peopleList.status, 200);
  assert.equal(JSON.stringify(peopleData).includes(firstTemp), false);
  assert.equal(JSON.stringify(peopleData).includes(supervisorTemp), false);

  // Supervisor first sign-in: temp password, then must choose a new one.
  const supervisorFirst = await signIn("luis.ortega", supervisorTemp);
  assert.equal(supervisorFirst.response.status, 200, JSON.stringify(supervisorFirst.data));
  assert.equal(supervisorFirst.data.next, "change_password");
  const supervisorBlocked = await setupGET(
    req("/api/telnyx/setup", { cookie: supervisorFirst.cookie }),
  );
  assert.equal(supervisorBlocked.status, 403);
  assert.equal((await supervisorBlocked.json()).code, "PASSWORD_CHANGE_REQUIRED");
  await changePassword(supervisorFirst.cookie, SUPERVISOR_PASSWORD);
  const supervisorMe = await meGET(
    req("/api/auth/me", { cookie: supervisorFirst.cookie }),
  );
  assert.equal(supervisorMe.status, 200);
  assert.equal((await supervisorMe.json()).must_change_password, false);

  // Supervisor is not an admin and cannot open Setup or manage people.
  const supervisorPeople = await peopleGET(
    req("/api/people", { cookie: supervisorFirst.cookie }),
  );
  assert.equal(supervisorPeople.status, 403);
  assert.equal((await supervisorPeople.json()).code, "FORBIDDEN");
  const supervisorSetup = await setupGET(
    req("/api/telnyx/setup", { cookie: supervisorFirst.cookie }),
  );
  assert.equal(supervisorSetup.status, 403);
  assert.equal((await supervisorSetup.json()).code, "FORBIDDEN");
  const supervisorSetupSave = await setupPOST(
    req("/api/telnyx/setup", {
      method: "POST",
      cookie: supervisorFirst.cookie,
      body: {},
    }),
  );
  assert.equal(supervisorSetupSave.status, 403);
  assert.equal((await supervisorSetupSave.json()).code, "FORBIDDEN");

  // Agent first sign-in: temp password, cannot take a call until changed.
  const agentFirst = await signIn("maya.chen", firstTemp);
  assert.equal(agentFirst.response.status, 200, JSON.stringify(agentFirst.data));
  assert.equal(agentFirst.data.next, "change_password");
  const beforeChange = await callsPOST(
    req("/api/calls", {
      method: "POST",
      cookie: agentFirst.cookie,
      body: { action: "simulate_inbound", queueId: "q_intake" },
    }),
  );
  assert.equal(beforeChange.status, 403);
  assert.equal((await beforeChange.json()).code, "PASSWORD_CHANGE_REQUIRED");
  await changePassword(agentFirst.cookie, AGENT_PASSWORD_1);
  let agentCookie = agentFirst.cookie;
  let agentMe = await meGET(req("/api/auth/me", { cookie: agentCookie }));
  assert.equal(agentMe.status, 200);
  let agentMeData = await agentMe.json();
  assert.equal(agentMeData.signed_in, true);
  assert.equal(agentMeData.must_change_password, false);

  // First call: inbound, answered and bridged.
  const firstCallId = await simulateInbound(agentCookie);
  const firstCall = await answerCall(agentCookie, firstCallId);
  assert.equal(firstCall.agent_id, "agt_maya");
  assert.ok(firstCall.connected_at);

  // Admin resets the agent while the call is live.
  const reset = await addPerson(adminCookie, {
    kind: "reset",
    person_id: agentPerson.id,
  });
  const resetTemp = reset.temp_password;
  assert.ok(resetTemp);
  assert.notEqual(resetTemp, firstTemp);
  assert.deepEqual(reset.reset_staff_ids, ["agt_maya"]);

  // The old session gets finishing grace only: /me says finishing, not signed out.
  agentMe = await meGET(req("/api/auth/me", { cookie: agentCookie }));
  assert.equal(agentMe.status, 200);
  agentMeData = await agentMe.json();
  assert.equal(agentMeData.signed_in, true);
  assert.equal(agentMeData.finishing, true);

  const hangup = await callPOST(
    req(`/api/calls/${firstCallId}`, {
      method: "POST",
      cookie: agentCookie,
      body: { action: "hangup" },
    }),
    { params: Promise.resolve({ id: firstCallId }) },
  );
  assert.equal(hangup.status, 200, await hangup.text());

  const dispose = await callPOST(
    req(`/api/calls/${firstCallId}`, {
      method: "POST",
      cookie: agentCookie,
      body: { action: "dispose", disposition: "Resolved", notes: "Finished after reset" },
    }),
    { params: Promise.resolve({ id: firstCallId }) },
  );
  const disposeData = await dispose.json();
  assert.equal(dispose.status, 200, JSON.stringify(disposeData));

  const app = await ensureApp();
  const finishedFirst = await app.ask("callWithLegs", { callId: firstCallId });
  assert.equal(finishedFirst?.call?.state, "ended");
  assert.equal(finishedFirst?.call?.disposition, "Resolved");
  assert.equal((await app.ask("agent", { agentId: "agt_maya" }))?.status, "Available");

  // Once the wrap-up is done the reset session is over.
  agentMe = await meGET(req("/api/auth/me", { cookie: agentCookie }));
  assert.equal(agentMe.status, 401);
  assert.equal((await agentMe.json()).code, "SESSION_REVOKED");

  // Sign in again with the reset temp password and choose a new one.
  const agentAgain = await signIn("maya.chen", resetTemp);
  assert.equal(agentAgain.response.status, 200, JSON.stringify(agentAgain.data));
  assert.equal(agentAgain.data.next, "change_password");
  const previousCookie = agentCookie;
  agentCookie = agentAgain.cookie;
  await changePassword(agentCookie, AGENT_PASSWORD_2);
  agentMe = await meGET(req("/api/auth/me", { cookie: agentCookie }));
  assert.equal(agentMe.status, 200);
  agentMeData = await agentMe.json();
  assert.equal(agentMeData.signed_in, true);
  assert.equal(agentMeData.must_change_password, false);
  const oldSession = await meGET(req("/api/auth/me", { cookie: previousCookie }));
  assert.equal(oldSession.status, 401);
  assert.equal((await oldSession.json()).code, "SESSION_REVOKED");

  // One callback through the routes: Maya creates it on her line and cancels it.
  const callbacksBefore = await (
    await callbacksGET(req("/api/callbacks", { cookie: agentCookie }))
  ).json();
  const callbackIdsBefore = new Set(
    (callbacksBefore.callbacks ?? []).map((item) => item.id),
  );
  const callbackCreate = await callbacksPOST(
    req("/api/callbacks", {
      method: "POST",
      cookie: agentCookie,
      body: {
        action: "create",
        phone: "+14155550177",
        name: "Whole Day Callback",
        reason: "Asked for a callback",
        lineId: "q_intake",
      },
    }),
  );
  const callbackCreateData = await callbackCreate.json();
  assert.equal(callbackCreate.status, 200, JSON.stringify(callbackCreateData));
  // Agent-scoped snapshots redact unassigned callback phones and names.
  const createdCallback = callbackCreateData.snapshot.callbacks.find(
    (item) => !callbackIdsBefore.has(item.id),
  );
  assert.ok(createdCallback);
  assert.equal(createdCallback.status, "pending");
  assert.equal(createdCallback.queue_id ?? createdCallback.line_id, "q_intake");
  const callbackClose = await callbacksPOST(
    req("/api/callbacks", {
      method: "POST",
      cookie: agentCookie,
      body: { action: "close", callbackId: createdCallback.id, reason: "cancelled" },
    }),
  );
  const callbackCloseData = await callbackClose.json();
  assert.equal(callbackClose.status, 200, JSON.stringify(callbackCloseData));
  assert.equal(
    callbackCloseData.snapshot.callbacks.some((item) => item.id === createdCallback.id),
    false,
  );
  assert.equal((await app.ask("callback", { callbackId: createdCallback.id }))?.status, "cancelled");

  // Second call: inbound, answered and bridged.
  const secondCallId = await simulateInbound(agentCookie);
  const secondCall = await answerCall(agentCookie, secondCallId);
  assert.equal(secondCall.agent_id, "agt_maya");

  // One transfer through the routes: Maya starts a straight transfer to an
  // outside number and cancels it, leaving the caller bridged with Maya.
  const transferStart = await callPOST(
    req(`/api/calls/${secondCallId}`, {
      method: "POST",
      cookie: agentCookie,
      body: {
        action: "start",
        kind: "send_straight",
        target: { kind: "outside", number: "+14155550166" },
      },
    }),
    { params: Promise.resolve({ id: secondCallId }) },
  );
  const transferStartData = await transferStart.json();
  assert.equal(transferStart.status, 200, JSON.stringify(transferStartData));
  let transferCall = await app.ask("call", { callId: secondCallId });
  assert.equal(
    transferCall.transfer?.state,
    "dialing",
    JSON.stringify({ transfer: transferCall.transfer, state: transferCall.state }),
  );
  assert.equal(transferCall.transfer?.from, "agt_maya");
  assert.equal(transferCall.transfer?.to, "+14155550166");
  const transferId = transferCall.transfer.id;
  const transferCancel = await callPOST(
    req(`/api/calls/${secondCallId}`, {
      method: "POST",
      cookie: agentCookie,
      body: { action: "cancel", transferId },
    }),
    { params: Promise.resolve({ id: secondCallId }) },
  );
  const transferCancelData = await transferCancel.json();
  assert.equal(transferCancel.status, 200, JSON.stringify(transferCancelData));
  transferCall = await app.ask("call", { callId: secondCallId });
  assert.equal(transferCall.transfer, null);
  assert.equal(transferCall.state, "bridged");
  assert.equal(transferCall.agent_id, "agt_maya");

  // Admin removes the agent while the call is live.
  const removed = await addPerson(adminCookie, {
    kind: "remove",
    person_id: agentPerson.id,
  });
  assert.deepEqual(removed.removed_staff_ids, ["agt_maya"]);

  const returned = await waitFor(
    async () => {
      const record = await app.ask("call", { callId: secondCallId });
      return record?.state === "queued" && record.agent_id === null ? record : null;
    },
    "live call returned to the line",
  );
  assert.equal(returned.offered_agent_id, null);
  assert.equal(returned.line_id ?? returned.queue_id, "q_intake");
  assert.ok(
    Array.isArray(returned.avoid_agent_ids) &&
      returned.avoid_agent_ids.includes("agt_maya"),
    "returned call avoids the removed staff member",
  );

  // The removed person is stopped at once and their next press never lands.
  const removedMe = await meGET(req("/api/auth/me", { cookie: agentCookie }));
  assert.equal(removedMe.status, 401);
  assert.equal((await removedMe.json()).code, "ACCESS_ENDED");

  const refusedControl = await callPOST(
    req(`/api/calls/${secondCallId}`, {
      method: "POST",
      cookie: agentCookie,
      body: { action: "hangup" },
    }),
    { params: Promise.resolve({ id: secondCallId }) },
  );
  assert.equal(refusedControl.status, 401);
  assert.equal((await refusedControl.json()).code, "ACCESS_ENDED");

  const refusedAnswer = await callsPOST(
    req("/api/calls", {
      method: "POST",
      cookie: agentCookie,
      body: { action: "answer", callId: secondCallId },
    }),
  );
  assert.equal(refusedAnswer.status, 401);
  assert.equal((await refusedAnswer.json()).code, "ACCESS_ENDED");

  const stillQueued = await app.ask("call", { callId: secondCallId });
  assert.equal(stillQueued?.state, "queued");
  assert.equal(stillQueued?.agent_id, null);
  assert.ok(stillQueued?.avoid_agent_ids.includes("agt_maya"));

  // The admin still sees the caller waiting and the audit trail keeps every step.
  const adminStateResponse = await stateGET(req("/api/state", { cookie: adminCookie }));
  assert.equal(adminStateResponse.status, 200);
  const adminState = await adminStateResponse.json();
  assert.equal(
    adminState.snapshot.calls.some(
      (call) => call.id === secondCallId && call.state === "queued" && call.agent_id === null,
    ),
    true,
  );

  const audit = await waitFor(
    () => {
      const rows = listAuditForTests();
      const actions = new Set(rows.map((row) => row.action));
      const secondCallSteps = ["call.start", "call.cancel"].every((action) =>
        rows.some((row) => row.action === action && row.resource === secondCallId),
      );
      return [
        "user.created",
        "auth.login",
        "user.password_changed",
        "user.reset",
        "user.removed",
        "access.removed_from_call",
        "callback.create",
        "callback.close",
        "call.start",
        "call.cancel",
      ].every((action) => actions.has(action)) && secondCallSteps
        ? rows
        : null;
    },
    "audit rows",
    60000,
    () => {
      const rows = listAuditForTests();
      const actions = new Set(rows.map((row) => row.action));
      const missing = [
        "user.created",
        "auth.login",
        "user.password_changed",
        "user.reset",
        "user.removed",
        "access.removed_from_call",
        "callback.create",
        "callback.close",
        "call.start",
        "call.cancel",
      ].filter((action) => !actions.has(action));
      const secondCallSteps = ["call.start", "call.cancel"].filter(
        (action) =>
          !rows.some((row) => row.action === action && row.resource === secondCallId),
      );
      return `missing actions: ${missing.join(", ") || "none"}; missing second-call steps: ${secondCallSteps.join(", ") || "none"}; rows: ${rows.map((row) => `${row.action}@${row.resource ?? ""}`).join(" | ")}`;
    },
  );
  assert.ok(audit.some((row) => row.action === "callback.create"));
  assert.ok(audit.some((row) => row.action === "callback.close"));
  assert.ok(audit.some((row) => row.action === "call.start" && row.resource === secondCallId));
  assert.ok(audit.some((row) => row.action === "call.cancel" && row.resource === secondCallId));
  assert.ok(
    audit.some(
      (row) => row.action === "access.removed_from_call" && row.resource === secondCallId,
    ),
  );
  assert.equal(audit.filter((row) => row.action === "user.reset").length, 1);
  assert.equal(audit.filter((row) => row.action === "user.removed").length, 1);
  const auditText = JSON.stringify(audit);
  for (const secret of [
    SETUP_PASSWORD,
    ADMIN_PASSWORD,
    SUPERVISOR_PASSWORD,
    AGENT_PASSWORD_1,
    AGENT_PASSWORD_2,
    firstTemp,
    supervisorTemp,
    resetTemp,
  ]) {
    assert.equal(auditText.includes(secret), false, "audit rows contain no passwords");
  }
});
}
