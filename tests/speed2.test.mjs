import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "0";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { createRemoteApp } = await import("../lib/center/edge/remote.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { signControlHeaders } = await import("../relay/src/contract.mjs");
const { POST: callsPOST } = await import("../app/api/calls/route.js");
const { closeApp, ensureApp } = await import("../lib/center/app.mjs");
const { createUserSessionToken } = await import("../lib/operator-gate.mjs");
const { centerFetch, resetHostedConfigLog } = await import("../lib/center/edge/http.mjs");
const { personFixture } = await import("./helpers/person.mjs");

const SECRET = "speed2-center-secret";
const NOW = Date.now();
const ISO = (ms) => new Date(ms).toISOString();

async function browserCallCenter(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-speed2-"));
  const savedRelay = process.env.CENTER_RELAY_URL;
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  let local;
  try {
    local = await listenLocalCenter({
      file: path.join(dir, "center.json"),
      secret: SECRET,
      ...options,
    });
  } finally {
    if (savedRelay === undefined) delete process.env.CENTER_RELAY_URL;
    else process.env.CENTER_RELAY_URL = savedRelay;
  }
  t.after(async () => {
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const signIn = personFixture({ username: "speed2.admin", role: "admin", staffId: "agt_maya" });
  const records = {
    ...seedCallRecords({
      settings: { autoRing: true, softphone: true, mode: "demo" },
    }),
    ...signIn.records,
  };
  await local.core.submit({ type: "app.bootstrap", internal: true, records });
  await local.core.submit({
    type: "call.setBrowserPresence",
    internal: true,
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: Date.now(),
  });
  await local.core.submit({
    type: "call.enqueueInbound",
    ...signIn.fields,
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  let stored = (await local.core.changes(0)).records;
  const callId = Object.keys(stored)
    .filter((key) => key.startsWith("call:"))
    .map((key) => key.slice(5))[0];
  await local.core.submit({ type: "call.answerQueued", agentId: "agt_maya", callId, ...signIn.fields });
  await local.core.submit({ type: "call.onStreamStarted", internal: true, callId });
  stored = (await local.core.changes(0)).records;
  assert.equal(stored[`call:${callId}`].state, "bridged");
  return { local, callId, signIn };
}

function signedLocalPost(local, pathname, body) {
  const raw = JSON.stringify(body);
  return local.server.fetch(
    new Request(`http://local${pathname}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signControlHeaders(SECRET, raw, Math.floor(Date.now() / 1000)),
      },
      body: raw,
    }),
  );
}

const VIEWER = { id: "local", name: "Local operator", kind: "local", role: "admin", agentId: null };

test("speed2 A: hosted Answer press tells the room without waiting and wakes the sender", async () => {
  const saved = {
    secret: process.env.CENTER_SECRET,
    key: process.env.TELNYX_API_KEY,
    url: process.env.APP_PUBLIC_URL,
  };
  const hostedSecretValue = "speed2-hosted-center-secret-0123456789abcdef";
  process.env.CENTER_SECRET = hostedSecretValue;
  process.env.TELNYX_API_KEY = "test-key-speed2-hosted";
  process.env.APP_PUBLIC_URL = "https://center.example.test";
  resetHostedConfigLog();
  const roomCalls = [];
  const kicks = [];
  const sound = [
    {
      room: "call_answer",
      body: {
        v: 11,
        talk: ["agt_maya"],
        consult: [],
        listen: [],
        hold: false,
        waiting: false,
        speaking: false,
        end: false,
      },
      v: 11,
      id: "cmd_1",
      control: null,
      callId: "call_answer",
    },
  ];
  const env = {
    CENTER: {
      idFromName: () => ({
        async press() {
          return {
            ok: true,
            status: 200,
            result: { ok: true, call: { id: "call_answer", state: "agent_answered" } },
            state: { ok: true },
            agentId: "agt_maya",
            sound,
            timing: {
              method: 2,
              storageCalls: 1,
              storageMs: 1,
              sqlCalls: 0,
              sqlMs: 0,
              writes: 3,
              writeMs: 1,
            },
          };
        },
        async resync() {
          return { ok: true };
        },
        async confirmSound() {
          throw new Error("Answer must not confirm a control");
        },
      }),
    },
    SENDER: {
      idFromName: () => ({
        kick() {
          kicks.push(Date.now());
          return Promise.resolve();
        },
      }),
    },
    ROOMS: {
      idFromName: (room) => ({
        applyControl(body) {
          roomCalls.push({ room, body });
          return new Promise(() => {});
        },
      }),
    },
  };
  try {
    const raw = JSON.stringify({
      viewer: VIEWER,
      agentId: "agt_maya",
      event: { type: "call.answerQueued", agentId: "agt_maya", callId: "call_answer" },
    });
    const startedAt = performance.now();
    const response = await centerFetch(
      new Request("http://center.test/press", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signControlHeaders(hostedSecretValue, raw, Math.floor(Date.now() / 1000)),
        },
        body: raw,
      }),
      env,
    );
    const body = await response.json();
    const elapsed = performance.now() - startedAt;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.ok(elapsed < 130, `hosted Answer press did not await the room (${elapsed.toFixed(1)} ms)`);
    assert.ok(body.timing.sound < 50, `sound timing is the tell only (${body.timing.sound} ms)`);
    assert.deepEqual(roomCalls, [{ room: "call_answer", body: sound[0].body }]);
    assert.equal(kicks.length, 1, "sender was woken");
    assert.equal(body.timing.storageCalls, 1, "actor timing fields stay in the front timing");
    assert.equal("sound" in (body.result ?? {}), false, "sound stayed out of the press result");
  } finally {
    for (const [name, value] of [
      ["CENTER_SECRET", saved.secret],
      ["TELNYX_API_KEY", saved.key],
      ["APP_PUBLIC_URL", saved.url],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("speed2 A: browser Hold and Resume each take one save; the sender brings the same row and a duplicate does nothing", async (t) => {
  const executed = [];
  const applied = [];
  const seenV = new Map();
  const applyRoom = (room, body) => {
    const top = seenV.get(room) ?? 0;
    if (Number(body?.v) <= top) return { status: 200, body: { ok: true, ignored: true } };
    seenV.set(room, Number(body.v));
    applied.push({ room, body });
    return { status: 200, body: { ok: true, v: body.v } };
  };
  let txCount = 0;
  const { local, callId, signIn } = await browserCallCenter(t, {
    rooms: {
      idFromName(room) {
        return {
          applyControl(body) {
            return applyRoom(room, body);
          },
        };
      },
    },
    execute: async (row) => {
      executed.push(row);
      if (row.kind === "relay_control" || row.kind === "relay_warm") {
        applyRoom(row.callId, row.body);
        return { relay: true, version: row.v };
      }
      return { ok: true };
    },
  });
  const originalTx = local.centerStorage.transaction.bind(local.centerStorage);
  local.centerStorage.transaction = (...args) => {
    txCount += 1;
    return originalTx(...args);
  };

  const holdResponse = await signedLocalPost(local, "/press", {
    sessionId: signIn.sessionId,
    event: { type: "call.hold", callId },
    sync: { since: 0, epoch: null },
  });
  const holdBody = await holdResponse.json();
  assert.equal(holdResponse.status, 200, JSON.stringify(holdBody));
  const heldCall = holdBody.result?.sync?.records?.[`call:${callId}`];
  assert.equal(heldCall?.state, "held", "press answer already says held");
  assert.equal(heldCall?.hold_pending, null);
  assert.equal(heldCall?.control_state?.hold, "confirmed");
  assert.equal("sound" in holdBody.result, false);
  assert.equal(txCount, 1, "Hold press made one save/turn");
  assert.equal(holdBody.timing.storageCalls, 1, "one awaited storage write");
  const afterHold = (await local.core.changes(0)).records;
  const holdRows = Object.values(afterHold).filter(
    (row) => row?.kind === "relay_control" && row.control === "hold" && row.callId === callId,
  );
  assert.equal(holdRows.length, 1, "one saved Hold row");
  assert.equal(applied.filter((x) => x.body.hold === true).length, 1, "room told once at press");
  await local.senderIdle();
  assert.equal(
    executed.filter((row) => row.control === "hold").length,
    1,
    "the sender brought the saved Hold row",
  );
  assert.equal(
    applied.filter((x) => x.body.hold === true).length,
    1,
    "the duplicate row was ignored by the room version",
  );
  const sentHold = (await local.core.changes(0)).records[`cmd:${holdRows[0].id}`] ?? holdRows[0];
  assert.equal((await local.core.changes(0)).records[`cmd:${holdRows[0].id}`]?.phase, "sent");
  assert.equal((await local.core.changes(0)).records[`call:${callId}`]?.state, "held");

  const beforeUnhold = txCount;
  const unholdResponse = await signedLocalPost(local, "/press", {
    sessionId: signIn.sessionId,
    event: { type: "call.unhold", callId },
    sync: { since: 0, epoch: null },
  });
  const unholdBody = await unholdResponse.json();
  assert.equal(unholdResponse.status, 200, JSON.stringify(unholdBody));
  const bridgedCall = unholdBody.result?.sync?.records?.[`call:${callId}`];
  assert.equal(bridgedCall?.state, "bridged", "press answer already says bridged again");
  assert.equal(bridgedCall?.hold_pending, null);
  assert.equal(bridgedCall?.control_state?.hold, "confirmed");
  assert.equal(txCount, beforeUnhold + 1, "Resume press made one save/turn");
  const afterUnhold = (await local.core.changes(0)).records;
  const unholdRows = Object.values(afterUnhold).filter(
    (row) => row?.kind === "relay_control" && row.control === "unhold" && row.callId === callId,
  );
  assert.equal(unholdRows.length, 1, "one saved Resume row");
  assert.ok(Number(unholdRows[0].v) > Number(holdRows[0].v), "Resume has a newer version");
  assert.equal(applied.filter((x) => x.body.hold === false).length, 1, "room told once at press");
  await local.senderIdle();
  assert.equal(
    executed.filter((row) => row.control === "unhold").length,
    1,
    "the sender brought the saved Resume row",
  );
  assert.equal(
    applied.filter((x) => x.body.hold === false).length,
    1,
    "duplicate Resume row ignored",
  );
  const finalCall = (await local.core.changes(0)).records[`call:${callId}`];
  assert.equal(finalCall.state, "bridged");
  assert.equal(finalCall.control_state.hold, "confirmed");
});

test("speed2 A: a silent Room never slows a Hold press; state is held in one save and the sender still sends the row", async (t) => {
  const executed = [];
  const { local, callId, signIn } = await browserCallCenter(t, {
    rooms: {
      idFromName(room) {
        return {
          applyControl() {
            return new Promise(() => {});
          },
        };
      },
    },
    execute: async (row) => {
      executed.push(row);
      if (row.kind === "relay_control" || row.kind === "relay_warm") {
        return { relay: true, version: row.v };
      }
      return { ok: true };
    },
  });

  const startedAt = performance.now();
  const response = await signedLocalPost(local, "/press", {
    sessionId: signIn.sessionId,
    event: { type: "call.hold", callId },
    sync: { since: 0, epoch: null },
  });
  const body = await response.json();
  const elapsed = performance.now() - startedAt;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(elapsed < 300, `press did not wait for the silent room (${elapsed.toFixed(1)} ms)`);
  assert.ok(body.timing?.sound < 100, "sound time is the tell only");
  const heldCall = body.result?.sync?.records?.[`call:${callId}`];
  assert.equal(heldCall?.state, "held", "one save already says held");
  assert.equal(heldCall?.hold_pending, null);
  assert.equal(heldCall?.control_state?.hold, "confirmed");
  assert.equal(body.timing.writes >= 2, true);
  assert.equal(body.timing.storageCalls, 1);

  await local.senderIdle();
  const sentHold = executed.find(
    (row) => row.kind === "relay_control" && row.control === "hold",
  );
  assert.ok(sentHold, "the sender ran the hold row when the room gave no answer");
  assert.equal((await local.core.changes(0)).records[`call:${callId}`].state, "held");
});

test("speed2 C: front press answer sends timing numbers back", async (t) => {
  const { local, callId, signIn } = await browserCallCenter(t, {
    rooms: {
      idFromName(room) {
        return {
          applyControl(body) {
            return { status: 200, body: { ok: true, v: body?.v ?? null } };
          },
        };
      },
    },
    execute: async (row) => ({ relay: true, version: row.v }),
  });
  const response = await signedLocalPost(local, "/press", {
    sessionId: signIn.sessionId,
    event: { type: "call.hold", callId },
    sync: { since: 0, epoch: null },
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(body.timing && typeof body.timing === "object", "front timing in /press answer");
  for (const key of [
    "front",
    "center",
    "method",
    "storageCalls",
    "storageMs",
    "sqlCalls",
    "sqlMs",
    "writes",
    "writeMs",
    "sound",
  ]) {
    assert.equal(typeof body.timing[key], "number", `${key} is a number`);
    assert.ok(Number.isFinite(body.timing[key]) && body.timing[key] >= 0);
  }
  assert.equal(body.timing.storageCalls, 1, "one awaited storage round trip (the write)");
  assert.equal(body.timing.sqlCalls, 0, "no SQL round trip on a hold press");
  assert.ok(body.timing.writes >= 2, "one durable write carrying every changed key");
  assert.equal("timing" in (body.result ?? {}), false, "actor timing numbers stay off the site result");
});

test("speed2 C: a warm press makes one transaction, no alarm calls, no loads", async (t) => {
  const { local, callId, signIn } = await browserCallCenter(t, {
    rooms: {
      idFromName(room) {
        return {
          applyControl(body) {
            return { status: 200, body: { ok: true, v: body?.v ?? null } };
          },
        };
      },
    },
    execute: async (row) => ({ relay: true, version: row.v }),
  });
  const calls = { transaction: 0, get: 0, list: 0, getAlarm: 0, setAlarm: 0, deleteAlarm: 0 };
  for (const name of ["transaction", "get", "list", "getAlarm", "setAlarm", "deleteAlarm"]) {
    const original = local.centerStorage[name].bind(local.centerStorage);
    local.centerStorage[name] = (...args) => {
      calls[name] += 1;
      return original(...args);
    };
  }
  const result = await local.core.press({
    sessionId: signIn.sessionId,
    event: { type: "call.hold", callId },
    sync: { since: 0, epoch: null },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(calls.transaction, 1, "one durable write");
  assert.equal(calls.get + calls.list, 0, "state stays in memory; no storage reads on a warm press");
  assert.equal(calls.getAlarm + calls.setAlarm + calls.deleteAlarm, 0, "no awaited alarm");
  assert.ok(result.timing.method >= 0);
  assert.equal(result.timing.storageCalls, 1);
  assert.ok(result.timing.writes >= 2);
  assert.ok(result.timing.writeMs >= 0);
});

function pressRecords() {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  records["person:person_press"] = {
    id: "person_press",
    username: "press.admin",
    display_name: "Press Admin",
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
  };
  records["session:sess_press"] = {
    id: "sess_press",
    user_id: "person_press",
    created_at: ISO(NOW - 1000),
    expires_at: ISO(NOW + 12 * 60 * 60 * 1000),
    idle_at: ISO(NOW - 1000),
    revoked_at: null,
  };
  records["agent:agt_maya"] = {
    ...(records["agent:agt_maya"] ?? { id: "agt_maya" }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550199",
  };
  records["call:call_press"] = {
    id: "call_press",
    state: "queued",
    direction: "inbound",
    queue_id: "q_intake",
    caller_label: "Press Caller",
    caller_number: "+14155550181",
    created_at: ISO(NOW - 1000),
    queue_entered_at: ISO(NOW - 1000),
    offered_agent_id: "agt_maya",
    skill: "intake",
    disposition: null,
  };
  return records;
}

test("speed2 C: site press answer has a numbers-only Server-Timing header with all parts", async () => {
  const saved = {
    personLogin: process.env.CC_PERSON_LOGIN,
    sessionSecret: process.env.CC_SESSION_SECRET,
    url: process.env.CENTER_URL,
    centerSecret: process.env.CENTER_SECRET,
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-speed2-site-"));
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "speed2-route-secret";
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: SECRET,
    clock: () => NOW,
  });
  try {
    await local.core.submit({ type: "app.bootstrap", internal: true, records: pressRecords() });
    process.env.CENTER_URL = local.url;
    process.env.CENTER_SECRET = SECRET;
    await closeApp();
    await ensureApp();
    const cookie = `cc_access_session=${encodeURIComponent(
      createUserSessionToken(
        { sessionId: "sess_press", expiresAtMs: NOW + 12 * 60 * 60 * 1000 },
        process.env,
      ),
    )}`;
    const response = await callsPOST(
      new Request("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({ action: "answer", callId: "call_press", agentId: "agt_maya" }),
      }),
    );
    assert.equal(response.status, 200, await response.clone().text());
    const header = response.headers.get("server-timing");
    assert.ok(header, "Server-Timing header present");
    const parts = header.split(",").map((part) => part.trim());
    const metrics = {};
    for (const part of parts) {
      assert.match(part, /^[a-z][a-z-]*;dur=[0-9]+(\.[0-9]+)?$/, `numbers only: ${part}`);
      const [name, dur] = part.split(";dur=");
      metrics[name] = Number(dur);
    }
    for (const name of [
      "site-total",
      "session-check",
      "center-trip",
      "front-total",
      "center",
      "center-method",
      "storage-count",
      "storage-ms",
      "sql-count",
      "sql-ms",
      "write-count",
      "write-ms",
      "sound-delivery",
      "page-build",
    ]) {
      assert.equal(typeof metrics[name], "number", `${name} present`);
      assert.ok(Number.isFinite(metrics[name]) && metrics[name] >= 0);
    }
  } finally {
    await closeApp();
    await local.stop();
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
  }
});
