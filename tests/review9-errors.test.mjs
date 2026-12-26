// Priority 3: a failed Center answer is logged with its error text and code
// (never call data), and when the change was saved the site does not tell
// staff it was refused: it resyncs, repeats the same press id and gives back
// the saved answer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { centerFetch, resetHostedConfigLog } from "../lib/center/edge/http.mjs";
import { signControlHeaders } from "../relay/src/contract.mjs";
import { REQUEST_NOT_SENT_MESSAGE } from "../lib/refusal-messages.mjs";

const REQUEST_NOT_CONFIRMED_MESSAGE =
  "That could not be confirmed. Check the refreshed status before retrying.";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const { POST: callsPOST } = await import("../app/api/calls/route.js");
const { closeApp, ensureApp } = await import("../lib/center/app.mjs");
const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { createUserSessionToken } = await import("../lib/operator-gate.mjs");

const SECRET = "s".repeat(32);
const CENTER_SECRET = "review9-errors-center-secret";
const NOW = Date.now();
const ISO = (ms) => new Date(ms).toISOString();

function withHostedEnv(t) {
  const keys = ["CENTER_SECRET", "TELNYX_API_KEY", "APP_PUBLIC_URL"];
  const previous = {};
  for (const key of keys) previous[key] = process.env[key];
  process.env.CENTER_SECRET = SECRET;
  process.env.TELNYX_API_KEY = "test-key";
  process.env.APP_PUBLIC_URL = "https://cc.test";
  resetHostedConfigLog();
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    resetHostedConfigLog();
  });
}

function signedPost(pathname, payload) {
  const raw = JSON.stringify(payload);
  return new Request(`https://cc-center.test${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...signControlHeaders(SECRET, raw) },
    body: raw,
  });
}

function fakeErrorEnv({ pressError, submitError }) {
  const stub = {
    async press() {
      throw pressError;
    },
    async submit() {
      throw submitError;
    },
    async resync() {},
  };
  return {
    CENTER: { idFromName: () => stub },
    SENDER: { idFromName: () => ({ kick() {} }) },
    ROOMS: null,
  };
}

test("relay /press and /submit 500 answers log the error text and code, never call data", async (t) => {
  withHostedEnv(t);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args);
  };
  t.after(() => {
    console.warn = originalWarn;
  });
  const pressError = Object.assign(
    new Error("cannot encode circular reference at .decision.stateResult"),
    { code: "ACTOR_WIRE_REJECTED" },
  );
  const submitError = Object.assign(new Error("actor flush failed at .state"), {
    code: "ACTOR_FLUSH_FAILED",
  });
  const env = fakeErrorEnv({ pressError, submitError });
  const callData = {
    sessionId: "sess_relay_err",
    action: "call:own",
    event: {
      id: "evt_relay_err_1",
      type: "call.answerQueued",
      callId: "call_relay_err",
      agentId: "agt_maya",
      caller_number: "+14155550181",
      caller_label: "Fictional Relay Caller",
      notes: "private note text",
    },
  };

  const press = await centerFetch(signedPost("/press", callData), env);
  assert.equal(press.status, 500);
  const pressBody = await press.json();
  assert.equal(pressBody.error, pressError.message);
  assert.equal(pressBody.code, "ACTOR_WIRE_REJECTED");
  const pressLog = warnings.find((args) => args[0] === "center_request_failed");
  assert.ok(pressLog, "relay /press 500 writes one log line");
  const fields = pressLog[1];
  assert.equal(fields.path, "/press");
  assert.equal(fields.status, 500);
  assert.equal(fields.code, "ACTOR_WIRE_REJECTED");
  assert.equal(fields.errorText, pressError.message);
  const pressLogText = JSON.stringify(pressLog);
  assert.equal(pressLogText.includes("4155550181"), false, "no caller number in log");
  assert.equal(pressLogText.includes("Fictional Relay Caller"), false, "no caller name in log");
  assert.equal(pressLogText.includes("private note text"), false, "no notes in log");

  const submit = await centerFetch(
    signedPost("/submit", {
      event: {
        id: "evt_relay_err_2",
        type: "call.answerQueued",
        callId: "call_relay_err",
        caller_number: "+14155550182",
        notes: "more private notes",
      },
    }),
    env,
  );
  assert.equal(submit.status, 500);
  const submitBody = await submit.json();
  assert.equal(submitBody.error, submitError.message);
  assert.equal(submitBody.code, "ACTOR_FLUSH_FAILED");
  const submitLog = warnings.find(
    (args) => args[0] === "center_request_failed" && args[1]?.path === "/submit",
  );
  assert.ok(submitLog, "relay /submit 500 writes one log line");
  assert.equal(submitLog[1].errorText, submitError.message);
  assert.equal(submitLog[1].code, "ACTOR_FLUSH_FAILED");
  const submitLogText = JSON.stringify(submitLog);
  assert.equal(submitLogText.includes("4155550182"), false, "no caller number in log");
  assert.equal(submitLogText.includes("more private notes"), false, "no notes in log");
});

function pressRecords() {
  return {
    settings: { softphone: false, autoRing: false, mode: "demo" },
    "person:person_err": {
      id: "person_err",
      username: "error.admin",
      display_name: "Error Admin",
      role: "admin",
      staff_id: "agt_maya",
      active: true,
      password_hash: "hash",
      password_salt: "salt",
      must_change_password: false,
      auth_source: "password",
      version: 1,
      created_at: ISO(NOW - 1000),
      updated_at: ISO(NOW - 1000),
    },
    "session:sess_err": {
      id: "sess_err",
      user_id: "person_err",
      created_at: ISO(NOW - 1000),
      expires_at: ISO(NOW + 12 * 60 * 60 * 1000),
      idle_at: ISO(NOW - 1000),
      revoked_at: null,
    },
    "queue:q_intake": { id: "q_intake", name: "Intake", enabled: true },
    "agent:agt_maya": {
      id: "agt_maya",
      display_name: "Maya Chen",
      role_label: "Intake Coordinator",
      status: "Available",
      endpoint_type: "pstn",
      endpoint_value: "+14155550199",
      skills: [{ skill: "intake", proficiency: 9 }],
    },
    "call:call_err": {
      id: "call_err",
      state: "queued",
      direction: "inbound",
      queue_id: "q_intake",
      caller_label: "Error Caller",
      caller_number: "+14155550181",
      created_at: ISO(NOW - 1000),
      queue_entered_at: ISO(NOW - 1000),
      offered_agent_id: "agt_maya",
      skill: "intake",
      disposition: null,
    },
  };
}

function answerRequest(cookie) {
  return new Request("http://127.0.0.1:3100/api/calls", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ action: "answer", callId: "call_err", agentId: "agt_maya" }),
  });
}

async function openRemoteSite(t) {
  const saved = {
    personLogin: process.env.CC_PERSON_LOGIN,
    sessionSecret: process.env.CC_SESSION_SECRET,
    url: process.env.CENTER_URL,
    centerSecret: process.env.CENTER_SECRET,
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-review9-errors-"));
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "review9-errors-session-secret";
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: CENTER_SECRET,
    clock: () => NOW,
  });
  await local.core.submit({ type: "app.bootstrap", internal: true, records: pressRecords() });
  let stateSaves = 0;
  const realTransaction = local.centerStorage.transaction.bind(local.centerStorage);
  local.centerStorage.transaction = (fn) => {
    const keys = [];
    return realTransaction(async (txn) => {
      const put = txn.put.bind(txn);
      const del = txn.delete.bind(txn);
      txn.put = async (key, value) => {
        keys.push(String(key));
        return put(key, value);
      };
      txn.delete = async (key) => {
        keys.push(String(key));
        return del(key);
      };
      return fn(txn);
    }).then((result) => {
      if (
        keys.some(
          (key) =>
            key !== "r:meta" &&
            key !== "__center_version" &&
            !key.startsWith("r:cmd:"),
        )
      ) {
        stateSaves += 1;
      }
      return result;
    });
  };
  process.env.CENTER_URL = local.url;
  process.env.CENTER_SECRET = CENTER_SECRET;
  await closeApp();
  const cookie = `cc_access_session=${encodeURIComponent(
    createUserSessionToken(
      { sessionId: "sess_err", expiresAtMs: NOW + 12 * 60 * 60 * 1000 },
      process.env,
    ),
  )}`;
  t.after(async () => {
    await closeApp().catch(() => {});
    await local.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ["CC_PERSON_LOGIN", saved.personLogin],
      ["CC_SESSION_SECRET", saved.sessionSecret],
      ["CENTER_URL", saved.url],
      ["CENTER_SECRET", saved.centerSecret],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return {
    local,
    cookie,
    get stateSaves() {
      return stateSaves;
    },
    resetSaves() {
      stateSaves = 0;
    },
  };
}

function captureSiteLogs(t) {
  const entries = [];
  const original = console.log;
  console.log = (line) => {
    try {
      entries.push(JSON.parse(String(line)));
    } catch {
      // Other console output is not a log line.
    }
  };
  t.after(() => {
    console.log = original;
  });
  return entries;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(10);
  }
}

test("a press saved before a failed answer resyncs, repeats the same id and gives the saved answer", async (t) => {
  const site = await openRemoteSite(t);
  const REAL_FETCH = globalThis.fetch;
  const events = [];
  let savedVersion = null;
  let pressCount = 0;
  const fakeFetch = async (url, init = {}) => {
    const href = String(url);
    if (href.endsWith("/press")) {
      pressCount += 1;
      const body = JSON.parse(init.body);
      events.push({ kind: "press", eventId: body.event?.id, since: body.sync?.since });
      const forwarded = await REAL_FETCH(url, init);
      const text = await forwarded.text();
      if (pressCount === 1) {
        savedVersion = (await site.local.core.changes(0)).version;
        events[events.length - 1].saved = true;
        return new Response(
          JSON.stringify({
            ok: false,
            error: "cannot encode circular reference at .decision.stateResult",
            code: null,
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(text, {
        status: forwarded.status,
        headers: { "content-type": "application/json" },
      });
    }
    if (href.endsWith("/changes")) events.push({ kind: "changes" });
    return REAL_FETCH(url, init);
  };
  globalThis.fetch = fakeFetch;
  await closeApp();
  await ensureApp({ fetchImpl: fakeFetch });
  t.after(() => {
    globalThis.fetch = REAL_FETCH;
  });

  site.resetSaves();
  const response = await callsPOST(answerRequest(site.cookie));
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(body.snapshot, "the saved answer carries the refreshed state");
  const call = (body.snapshot.calls ?? []).find((row) => row.id === "call_err");
  assert.ok(call, "the call is in the answered state");
  assert.notEqual(call.state, "queued", "the saved Answer is shown");
  assert.equal(pressCount, 2, "one failed attempt and one repeat");
  const pressEvents = events.filter((event) => event.kind === "press");
  assert.equal(pressEvents[0].eventId, pressEvents[1].eventId, "same press id on repeat");
  const firstPressAt = events.findIndex((event) => event.kind === "press");
  const secondPressAt = events.findIndex(
    (event, index) => index > firstPressAt && event.kind === "press",
  );
  assert.ok(
    events
      .slice(firstPressAt + 1, secondPressAt)
      .some((event) => event.kind === "changes"),
    "the site resynced and read the version before repeating",
  );
  assert.equal(
    pressEvents[1].since,
    savedVersion,
    "the repeat carries the version read after the save",
  );
  assert.equal(site.stateSaves, 1, "Center saved the press once");
});

test("a saved press whose answers keep failing is not reported as not sent, and keeps the saved state", async (t) => {
  const site = await openRemoteSite(t);
  const logs = captureSiteLogs(t);
  const REAL_FETCH = globalThis.fetch;
  const events = [];
  const fakeFetch = async (url, init = {}) => {
    const href = String(url);
    if (href.endsWith("/press")) {
      const body = JSON.parse(init.body);
      events.push({ kind: "press", eventId: body.event?.id, since: body.sync?.since });
      const forwarded = await REAL_FETCH(url, init);
      await forwarded.text();
      return new Response(
        JSON.stringify({
          ok: false,
          error: "cannot encode circular reference at .decision.stateResult",
          code: null,
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }
    if (href.endsWith("/changes")) events.push({ kind: "changes" });
    return REAL_FETCH(url, init);
  };
  globalThis.fetch = fakeFetch;
  await closeApp();
  await ensureApp({ fetchImpl: fakeFetch });
  t.after(() => {
    globalThis.fetch = REAL_FETCH;
  });

  site.resetSaves();
  const response = await callsPOST(answerRequest(site.cookie));
  const body = await response.json();
  assert.equal(response.status, 500);
  assert.equal(body.code, "CENTER_HTTP_500");
  assert.notEqual(
    body.error,
    REQUEST_NOT_SENT_MESSAGE,
    "saved change is not reported as not sent",
  );
  assert.equal(body.error, REQUEST_NOT_CONFIRMED_MESSAGE);
  assert.match(body.error, /could not be confirmed/i);
  const presses = events.filter((event) => event.kind === "press");
  assert.equal(presses.length, 2, "one repeat with the same press id");
  assert.equal(presses[0].eventId, presses[1].eventId);
  const firstPressAt = events.findIndex((event) => event.kind === "press");
  const secondPressAt = events.findIndex(
    (event, index) => index > firstPressAt && event.kind === "press",
  );
  assert.ok(
    events
      .slice(firstPressAt + 1, secondPressAt)
      .some((event) => event.kind === "changes"),
    "the site resynced before the repeat",
  );
  assert.ok(
    events.slice(secondPressAt + 1).some((event) => event.kind === "changes"),
    "the site resynced again after the repeat failed",
  );
  assert.equal(site.stateSaves, 1, "Center saved the press once");
  const logLine = await waitFor(() =>
    logs.find((entry) => entry.msg === "call_press_refused"),
  );
  assert.equal(logLine.action, "answer");
  assert.equal(logLine.code, "CENTER_HTTP_500");
  assert.equal(logLine.status, 500);
  assert.equal(
    logLine.errorMessage,
    "cannot encode circular reference at .decision.stateResult",
    "the site logs the error message, not only the code",
  );
  assert.equal(JSON.stringify(logLine).includes("4155550181"), false, "no caller number in log");
  const state = await (await ensureApp()).ask("state", { sessionId: "sess_err", light: true });
  const call = (state.snapshot.calls ?? []).find((row) => row.id === "call_err");
  assert.ok(call, "the resynced copy keeps the saved call");
  assert.notEqual(call.state, "queued", "the saved Answer is visible after the resync");
});

test("relay answer failure text is redacted before logging if it echoes a phone number", async (t) => {
  withHostedEnv(t);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args);
  };
  t.after(() => {
    console.warn = originalWarn;
  });
  const error = Object.assign(new Error("cannot reach +14155550183 at sip:desk@example.com"), {
    code: "ACTOR_WIRE_REJECTED",
  });
  const env = fakeErrorEnv({ pressError: error, submitError: error });
  const response = await centerFetch(signedPost("/press", { sessionId: "sess_1" }), env);
  assert.equal(response.status, 500);
  const log = warnings.find((args) => args[0] === "center_request_failed");
  assert.ok(log);
  assert.equal(JSON.stringify(log).includes("4155550183"), false);
  assert.equal(JSON.stringify(log).includes("desk@example.com"), false);
  assert.match(log[1].errorText, /\[redacted-phone\]/);
  assert.equal(log[1].code, "ACTOR_WIRE_REJECTED");
});
