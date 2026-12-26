// The press reply never carries the raw held records used to build the page
// state, and the held overlay still goes through the viewer's read scope.
import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.CC_PERSON_LOGIN;
delete process.env.CC_SESSION_SECRET;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.CENTER_URL;
delete process.env.CENTER_SECRET;
process.env.CENTER_RELAY_URL = "https://relay.example.test";

const { POST: callsPOST } = await import("../app/api/calls/route.js");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { answerQuestion } = await import("../lib/center/questions.mjs");
const { applyPressState, press } = await import("../lib/center/press.mjs");

const NOW = Date.now();
const VIEWER = { id: "local", name: "Local operator", kind: "local", role: "admin", agentId: null };

function seed() {
  return seedCallRecords({
    settings: { autoRing: true, softphone: true, mode: "demo" },
  });
}

async function makeApp(t, records = seed()) {
  const store = new MemoryStore({ records, version: 1 });
  const app = await openApp({ store, clock: () => NOW, start: false });
  t.after(() => closeApp());
  await app.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: NOW,
  });
  await app.submit({
    type: "call.enqueueInbound",
    internal: true,
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const recordsNow = (await app.center.changes(0, null)).records;
  const callId = Object.keys(recordsNow).find((key) => key.startsWith("call:")).slice(5);
  const ctx = {
    center: app.center,
    historyStore: app.historyStore,
    answerQuestion,
    clock: () => NOW,
  };
  return { app, ctx, callId };
}

function hasHeldFields(value) {
  if (!value || typeof value !== "object") return false;
  return (
    Object.hasOwn(value, "changed") ||
    Object.hasOwn(value, "held") ||
    hasHeldFields(value.state)
  );
}

test("press reply strips changed and held on every path", async (t) => {
  const { ctx, callId } = await makeApp(t);
  const answer = await press(ctx, {
    viewer: VIEWER,
    agentId: "agt_maya",
    event: { type: "call.answerQueued", agentId: "agt_maya", callId },
    pressId: "press-strip-answer",
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.unsaved, true);
  assert.equal(
    answer.state.snapshot.calls.find((call) => call.id === callId)?.state,
    "agent_answered",
  );
  assert.equal(Object.hasOwn(answer, "changed"), false, "no raw changed records");
  assert.equal(Object.hasOwn(answer, "held"), false, "no held records");

  const other = await press(ctx, {
    viewer: VIEWER,
    agentId: "agt_luis",
    event: { type: "agent.status", agentId: "agt_luis", status: "Away" },
  });
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.equal(Object.hasOwn(other, "changed"), false);
  assert.equal(Object.hasOwn(other, "held"), false);

  const stubCtx = {
    center: {
      version: 1,
      read: () => ({}),
      records: () => ({}),
      savedRecords: () => ({}),
      submit: async () => ({}),
      subscribe: () => () => {},
    },
    answerQuestion: async () => ({ version: 1, snapshot: { calls: [], legs: [], agents: [], callbacks: [] } }),
  };
  const noKind = {
    ok: true,
    status: 200,
    unsaved: true,
    pressId: "press-no-kind",
    changed: { "call:call_queued": { id: "call_queued" } },
    held: { "call:call_queued": { id: "call_queued" } },
    state: null,
  };
  await applyPressState(stubCtx, { answer: noKind, stateKind: null });
  assert.equal(Object.hasOwn(noKind, "changed"), false, "no stateKind strips changed");
  assert.equal(Object.hasOwn(noKind, "held"), false, "no stateKind strips held");

  const refused = {
    ok: false,
    status: 403,
    code: "FORBIDDEN",
    message: "no",
    changed: { "call:call_queued": { id: "call_queued" } },
    held: { "call:call_queued": { id: "call_queued" } },
    state: null,
    agentId: "agt_maya",
    version: 1,
  };
  await applyPressState(stubCtx, {
    answer: refused,
    stateKind: "pressPart",
    viewer: VIEWER,
    payload: {},
    stateResult: null,
  });
  assert.equal(Object.hasOwn(refused, "changed"), false, "refusal strips changed");
  assert.equal(Object.hasOwn(refused, "held"), false, "refusal strips held");
});

test("the held overlay goes through the same viewer filter", async (t) => {
  const records = seed();
  records.settings = {
    ...(records.settings ?? {}),
    connectionId: "conn_secret_123",
    fromNumber: "+12028675300",
  };
  records["callback:cb_luis"] = {
    id: "cb_luis",
    agent_id: "agt_luis",
    queue_id: "q_intake",
    phone: "+14155559999",
    name: "Private Luis Caller",
    status: "pending",
    created_at: new Date(NOW - 1000).toISOString(),
  };
  const { ctx, callId, app } = await makeApp(t, records);
  const maya = {
    id: "viewer_maya",
    name: "Maya",
    kind: "user",
    role: "agent",
    agentId: "agt_maya",
  };
  const reply = await press(ctx, {
    viewer: maya,
    agentId: "agt_maya",
    event: { type: "call.answerQueued", agentId: "agt_maya", callId },
    pressId: "press-viewer-scope",
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(Object.hasOwn(reply, "changed"), false);
  assert.equal(reply.state.viewer.agentId, "agt_maya");
  assert.equal(reply.state.snapshot.calls.some((call) => call.id === callId), true);
  assert.equal(reply.state.snapshot.contacts.length, 0);
  assert.equal(reply.state.snapshot.routes.length, 0);
  assert.deepEqual(
    reply.state.snapshot.agents.map((agent) => agent.id),
    ["agt_maya"],
  );
  assert.equal(reply.state.snapshot.settings.connectionId, undefined);
  assert.equal(reply.state.snapshot.settings.fromNumber, undefined);
  assert.equal(reply.state.snapshot.callbacks.some((row) => row.id === "cb_luis"), false);
  const text = JSON.stringify(reply.state);
  assert.equal(text.includes("conn_secret_123"), false);
  assert.equal(text.includes("Private Luis Caller"), false);
  assert.equal(text.includes("+14155559999"), false);
  assert.equal(text.includes("password_hash"), false);

  for (const role of ["clinician", "receptionist"]) {
    const answer = {
      ok: true,
      status: 200,
      unsaved: true,
      pressId: `press-${role}`,
      agentId: "agt_maya",
      result: null,
      changed: { [`call:${callId}`]: { id: callId, state: "agent_answered", caller_number: "+12125550100" } },
      held: { [`call:${callId}`]: { id: callId, state: "agent_answered", caller_number: "+12125550100" } },
      state: null,
      version: app.center.version,
    };
    const out = await applyPressState(ctx, {
      answer,
      stateKind: "full",
      viewer: { id: `view_${role}`, name: role, kind: "user", role, agentId: null },
      payload: {},
      stateResult: null,
    });
    assert.equal(Object.hasOwn(out, "changed"), false);
    assert.equal(Object.hasOwn(out, "held"), false);
    assert.equal(out.state.snapshot.calls.length, 0, `${role} sees no calls through the overlay`);
    assert.equal(JSON.stringify(out.state).includes("+12125550100"), false);
  }
});

test("process route JSON has no changed or held for Answer and another press", async (t) => {
  const { callId } = await makeApp(t);
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  const answerResponse = await callsPOST(
    new Request("http://127.0.0.1:3100/api/calls", {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "answer", callId, agentId: "agt_maya" }),
    }),
  );
  const answer = await answerResponse.json();
  assert.equal(answerResponse.status, 200, JSON.stringify(answer));
  assert.equal(hasHeldFields(answer), false, "Answer route reply has no changed/held");
  assert.equal(JSON.stringify(answer).includes('"changed":'), false);
  assert.equal(/"held":\s*\{/.test(JSON.stringify(answer)), false);

  const otherResponse = await callsPOST(
    new Request("http://127.0.0.1:3100/api/calls", {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "simulate_inbound",
        queueId: "q_intake",
        callerNumber: "+12125550177",
        callerLabel: "Second Caller",
      }),
    }),
  );
  const other = await otherResponse.json();
  assert.equal(otherResponse.status, 200, JSON.stringify(other));
  assert.equal(hasHeldFields(other), false, "other press route reply has no changed/held");
  assert.equal(JSON.stringify(other).includes('"changed":'), false);
  assert.equal(/"held":\s*\{/.test(JSON.stringify(other)), false);
});

test("hosted route JSON has no changed or held for Answer and another press", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
  const { closeApp, ensureApp } = await import("../lib/center/app.mjs");
  const saved = {
    personLogin: process.env.CC_PERSON_LOGIN,
    sessionSecret: process.env.CC_SESSION_SECRET,
    url: process.env.CENTER_URL,
    centerSecret: process.env.CENTER_SECRET,
    relay: process.env.CENTER_RELAY_URL,
    db: process.env.CC_LOCAL_DB_PATH,
  };
  process.env.CC_LOCAL_DB_PATH = ":memory:";
  delete process.env.CC_PERSON_LOGIN;
  delete process.env.CC_SESSION_SECRET;
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-answer-first-reply-"));
  const secret = "answer-first-reply-center-secret";
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret,
    clock: () => NOW,
  });
  try {
    await local.core.submit({
      type: "app.bootstrap",
      internal: true,
      records: seedCallRecords({ settings: { autoRing: true, softphone: true, mode: "demo" } }),
    });
    await local.core.submit({
      type: "call.setBrowserPresence",
      agentId: "agt_maya",
      patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now: NOW,
    });
    await local.core.submit({
      type: "call.enqueueInbound",
      input: {
        caller_number: "+12125550100",
        destination_number: "+12028675300",
        queue_id: "q_intake",
      },
    });
    const before = await local.core.changes(0);
    const callId = Object.keys(before.records).find((key) => key.startsWith("call:")).slice(5);
    process.env.CENTER_URL = local.url;
    process.env.CENTER_SECRET = secret;
    await closeApp();
    await ensureApp();
    const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
    const answerResponse = await callsPOST(
      new Request("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "answer", callId, agentId: "agt_maya" }),
      }),
    );
    const answer = await answerResponse.json();
    assert.equal(answerResponse.status, 200, JSON.stringify(answer));
    assert.equal(hasHeldFields(answer), false, "hosted Answer reply has no changed/held");
    assert.equal(JSON.stringify(answer).includes('"changed":'), false);
    assert.equal(/"held":\s*\{/.test(JSON.stringify(answer)), false);
    assert.equal(answer.heldPress?.pressId != null, true);
    assert.equal(
      answer.snapshot.calls.find((call) => call.id === callId)?.state,
      "agent_answered",
    );
    assert.equal(answer.version, before.version, "page copy keeps the saved version");
    const otherResponse = await callsPOST(
      new Request("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "simulate_inbound",
          queueId: "q_intake",
          callerNumber: "+12125550177",
          callerLabel: "Second Caller",
        }),
      }),
    );
    const other = await otherResponse.json();
    assert.equal(otherResponse.status, 200, JSON.stringify(other));
    assert.equal(hasHeldFields(other), false, "hosted other press reply has no changed/held");
    assert.equal(JSON.stringify(other).includes('"changed":'), false);
    assert.equal(/"held":\s*\{/.test(JSON.stringify(other)), false);
    await local.senderIdle?.();
  } finally {
    await closeApp();
    await local.stop();
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ["CC_PERSON_LOGIN", saved.personLogin],
      ["CC_SESSION_SECRET", saved.sessionSecret],
      ["CENTER_URL", saved.url],
      ["CENTER_SECRET", saved.centerSecret],
      ["CENTER_RELAY_URL", saved.relay],
      ["CC_LOCAL_DB_PATH", saved.db],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
