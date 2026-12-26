// F2: a refused or failed Call/Answer press leaves one call_press_refused log
// line and one audit row, with no phone numbers, without holding the reply.
import test from "node:test";
import assert from "node:assert/strict";
import { POST as callsPOST } from "../app/api/calls/route.js";
import { listAudit } from "../lib/auth.mjs";
import { recordCallPressRefusal } from "../lib/call-press.mjs";
import { resetRuntimeForTests } from "./helpers/center-harness.mjs";
import { signedInUser } from "./helpers/person.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(20);
  }
}

function callsRequest(body, cookie) {
  return new Request("http://localhost/api/calls", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function captureLogs() {
  const entries = [];
  const original = console.log;
  console.log = (line) => {
    try {
      entries.push(JSON.parse(String(line)));
    } catch {
      // ignore non-JSON lines
    }
  };
  return {
    entries,
    restore() {
      console.log = original;
    },
  };
}

test("a refused outbound press logs once and audits once with no phone number", async () => {
  await resetRuntimeForTests();
  const signed = await signedInUser({
    username: "refusal.admin",
    role: "admin",
    staffId: "agt_missing",
  });
  const logs = captureLogs();
  let response;
  try {
    response = await callsPOST(
      callsRequest({
        action: "outbound",
        agentId: "agt_missing",
        destination: "+14155550182",
      }, signed.cookie),
    );
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.match(body.error, /Unknown agent/);
    const line = await waitFor(() =>
      logs.entries.find((entry) => entry.msg === "call_press_refused"),
    );
    assert.equal(line.action, "outbound");
    assert.equal(line.agentId, "agt_missing");
    assert.equal(line.code, "NOT_FOUND");
    assert.equal(line.status, 404);
    assert.ok(line.ts, "log line carries a time");
    assert.equal(JSON.stringify(line).includes("4155550182"), false, "no destination in log");
    assert.equal(JSON.stringify(line).includes("+1"), false);

    const rows = await waitFor(async () => {
      const all = await listAudit();
      const found = all.filter((entry) => entry.action === "call.outbound_failed");
      return found.length ? found : null;
    });
    assert.equal(rows.length, 1, "exactly one audit row for the press");
    assert.match(rows[0].detail, /agent=agt_missing/);
    assert.match(rows[0].detail, /status=404/);
    assert.match(rows[0].detail, /code=NOT_FOUND/);
    assert.equal(JSON.stringify(rows[0]).includes("4155550182"), false, "no destination in audit");
    assert.ok(rows[0].created_at, "audit row carries a time");
    const refusedLogs = logs.entries.filter((entry) => entry.msg === "call_press_refused");
    assert.equal(refusedLogs.length, 1, "one log line for the press");
  } finally {
    logs.restore();
    await resetRuntimeForTests();
  }
});

test("a failed answer press logs once and audits once with action answer", async () => {
  await resetRuntimeForTests();
  const signed = await signedInUser({
    username: "refusal.answer.admin",
    role: "admin",
    staffId: "agt_maya",
  });
  const logs = captureLogs();
  try {
    const response = await callsPOST(
      callsRequest({ action: "answer", agentId: "agt_maya", callId: "call_missing" }, signed.cookie),
    );
    assert.equal(response.status, 404);
    const line = await waitFor(() =>
      logs.entries.find((entry) => entry.msg === "call_press_refused"),
    );
    assert.equal(line.action, "answer");
    assert.equal(line.agentId, "agt_maya");
    assert.equal(line.code, "NOT_FOUND");
    assert.equal(line.status, 404);
    const rows = await waitFor(async () => {
      const all = await listAudit();
      const found = all.filter((entry) => entry.action === "call.answer_failed");
      return found.length ? found : null;
    });
    assert.equal(rows.length, 1);
    assert.match(rows[0].detail, /agent=agt_maya/);
    assert.match(rows[0].detail, /status=404/);
    assert.equal(logs.entries.filter((entry) => entry.msg === "call_press_refused").length, 1);
  } finally {
    logs.restore();
    await resetRuntimeForTests();
  }
});

test("refused (403-style) presses use the refused audit action and never log synchronously", async () => {
  await resetRuntimeForTests();
  const logs = captureLogs();
  try {
    recordCallPressRefusal({
      viewer: { id: "local", role: "admin" },
      request: callsRequest({}),
      action: "answer",
      agentId: "agt_maya",
      status: 403,
      code: "FORBIDDEN",
      refused: true,
    });
    // The log and audit are scheduled, not written before the caller returns.
    assert.equal(logs.entries.some((entry) => entry.msg === "call_press_refused"), false);
    const line = await waitFor(() =>
      logs.entries.find((entry) => entry.msg === "call_press_refused"),
    );
    assert.equal(line.action, "answer");
    assert.equal(line.code, "FORBIDDEN");
    assert.equal(line.status, 403);
    const rows = await waitFor(async () => {
      const all = await listAudit();
      const found = all.filter((entry) => entry.action === "call.answer_refused");
      return found.length ? found : null;
    });
    assert.equal(rows.length, 1);
    assert.match(rows[0].detail, /status=403/);
    assert.match(rows[0].detail, /code=FORBIDDEN/);
    // Non-Call actions are ignored by the helper.
    recordCallPressRefusal({
      viewer: { id: "local", role: "admin" },
      request: callsRequest({}),
      action: "decline",
      agentId: "agt_maya",
      status: 403,
      code: "FORBIDDEN",
      refused: true,
    });
    await sleep(30);
    assert.equal(logs.entries.filter((entry) => entry.msg === "call_press_refused").length, 1);
  } finally {
    logs.restore();
    await resetRuntimeForTests();
  }
});
