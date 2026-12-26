// Point 4 of connect-4: a press whose save happened answers ok even if the
// state question then fails, and a refused press (409) carries the current
// part of the state so the screen is right at once.
import test from "node:test";
import assert from "node:assert/strict";
import { permissionsForRole } from "../lib/roles.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.CC_PERSON_LOGIN;
delete process.env.CC_SESSION_SECRET;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.CENTER_URL;
delete process.env.CENTER_SECRET;

const { POST: callsPOST } = await import("../app/api/calls/route.js");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { press } = await import("../lib/center/press.mjs");
const { answerQuestion } = await import("../lib/center/questions.mjs");

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const ISO = (ms) => new Date(ms).toISOString();
const ADMIN = {
  id: "person_admin",
  name: "Admin",
  kind: "person",
  role: "admin",
  permissions: permissionsForRole([], "admin"),
  agentId: null,
};
const MAYA = "agt_maya";

function addLeg(records, callId, role, index) {
  const id = `leg_${callId}_${role}`;
  records[`leg:${id}`] = {
    id,
    work_item_id: callId,
    call_control_id: `cc_${callId}_${role}`,
    leg_role: role,
    state: "answered",
    endpoint_type: "pstn",
    endpoint_value:
      role === "customer"
        ? `+1415555${String(1000 + index).slice(-4)}`
        : `+1415555${String(5000 + index).slice(-4)}`,
    created_at: ISO(NOW - 600000),
    updated_at: ISO(NOW - 1000),
  };
}

function baseRecords() {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  records[`agent:${MAYA}`] = {
    ...(records[`agent:${MAYA}`] ?? { id: MAYA }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550101",
    skills: [{ skill: "intake", proficiency: 9 }],
  };
  records["call:call_queued"] = {
    id: "call_queued",
    state: "queued",
    direction: "inbound",
    queue_id: "q_intake",
    skill: "intake",
    caller_label: "Queued Caller",
    caller_number: "+14155550181",
    created_at: ISO(NOW - 5000),
    queue_entered_at: ISO(NOW - 5000),
    updated_at: ISO(NOW - 5000),
    offered_agent_id: MAYA,
    disposition: null,
  };
  addLeg(records, "call_queued", "customer", 0);
  return records;
}

function answerBody() {
  return JSON.stringify({
    action: "answer",
    callId: "call_queued",
    agentId: MAYA,
  });
}

function answerRequest() {
  return new Request("http://127.0.0.1:3100/api/calls", {
    method: "POST",
    headers: { host: "127.0.0.1:3100", "content-type": "application/json" },
    body: answerBody(),
  });
}

class CountingStore extends MemoryStore {
  constructor(options) {
    super(options);
    this.commits = 0;
  }
  async commit(changed, options) {
    this.commits += 1;
    return super.commit(changed, options);
  }
}

test("a save followed by a failed state question answers ok with no state", async (t) => {
  const store = new CountingStore({ records: baseRecords(), version: 1 });
  const app = await openApp({ store, clock: () => NOW, start: false });
  t.after(() => closeApp());
  let asked = [];
  const ctx = {
    center: app.center,
    historyStore: app.historyStore,
    async answerQuestion(inner, name, args) {
      asked.push(name);
      if (name === "state") throw new Error("state build failed");
      return answerQuestion(inner, name, args);
    },
  };
  store.commits = 0;
  const res = await press(ctx, {
    viewer: ADMIN,
    agentId: MAYA,
    event: { type: "call.answerQueued", callId: "call_queued", agentId: MAYA },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.status, 200);
  assert.equal(res.state, null, "no state is answered, not a failure");
  assert.equal(res.code, null);
  assert.equal(res.message, null);
  assert.deepEqual(asked, ["state"], "the failed question was the state question");
  assert.equal(store.commits, 1, "the save happened exactly once");
  const saved = app.center.read()["call:call_queued"];
  assert.equal(saved.state, "agent_ringing");
  assert.equal(saved.agent_id, MAYA);
});

test("the press route answers 200 ok without a state when the save succeeded", async (t) => {
  const store = new CountingStore({ records: baseRecords(), version: 1 });
  const app = await openApp({ store, clock: () => NOW, start: false });
  t.after(() => closeApp());
  const realPress = app.press.bind(app);
  app.press = (args) =>
    press(
      {
        center: app.center,
        historyStore: app.historyStore,
        async answerQuestion(inner, name, innerArgs) {
          if (name === "state") throw new Error("state build failed");
          return answerQuestion(inner, name, innerArgs);
        },
      },
      args,
    );
  try {
    store.commits = 0;
    const response = await callsPOST(answerRequest());
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(store.commits, 1);
    assert.equal(app.center.read()["call:call_queued"].state, "agent_ringing");
  } finally {
    app.press = realPress;
  }
});

test("a refused press (409) carries the current part of the state", async (t) => {
  const store = new CountingStore({ records: baseRecords(), version: 1 });
  const app = await openApp({ store, clock: () => NOW, start: false });
  t.after(() => closeApp());

  // Refused before the turn by request shape (a bad transfer target).
  const beforeTurn = await press(
    { center: app.center, historyStore: app.historyStore, answerQuestion },
    {
      viewer: ADMIN,
      agentId: MAYA,
      event: {
        type: "transfer.start",
        callId: "call_queued",
        target: { kind: "agent", id: "" },
      },
    },
  );
  assert.equal(beforeTurn.ok, false);
  assert.equal(beforeTurn.status, 409);
  assert.equal(beforeTurn.code, "not_ready");
  assert.equal(beforeTurn.state?.partial, true, "refusal carries the changed part");
  assert.equal(beforeTurn.state.version, app.version);
  assert.deepEqual(
    beforeTurn.state.snapshot.calls.map((call) => call.id),
    ["call_queued"],
  );
  assert.equal(beforeTurn.state.snapshot.calls[0].state, "queued");

  // First Answer saves; a second Answer is refused inside the turn (409).
  const first = await press(
    { center: app.center, historyStore: app.historyStore, answerQuestion },
    {
      viewer: ADMIN,
      agentId: MAYA,
      limits: { bytes: 1 },
      event: { type: "call.answerQueued", callId: "call_queued", agentId: MAYA },
    },
  );
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = await press(
    { center: app.center, historyStore: app.historyStore, answerQuestion },
    {
      viewer: ADMIN,
      agentId: MAYA,
      limits: { bytes: 1 },
      event: { type: "call.answerQueued", callId: "call_queued", agentId: MAYA },
    },
  );
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
  assert.equal(second.state?.partial, true);
  assert.equal(second.state.version, app.version);
  assert.equal(second.state.version, first.state.version);
  assert.equal(second.state.snapshot.calls[0].id, "call_queued");
  assert.equal(second.state.snapshot.calls[0].state, "agent_ringing");
  assert.equal(second.state.snapshot.calls[0].agent_id, MAYA);
});

test("a route refusal (409) brings the current part of the state", async (t) => {
  const store = new CountingStore({ records: baseRecords(), version: 1 });
  const app = await openApp({ store, clock: () => NOW, start: false });
  t.after(() => closeApp());
  const first = await callsPOST(answerRequest());
  assert.equal(first.status, 200, await first.clone().text());
  const versionAfterFirst = app.version;
  const second = await callsPOST(answerRequest());
  assert.equal(second.status, 409, await second.clone().text());
  const body = await second.json();
  assert.equal(body.state?.partial, true, "refusal body carries the current part");
  assert.equal(body.state.version, versionAfterFirst);
  assert.deepEqual(
    body.state.snapshot.calls.map((call) => call.id),
    ["call_queued"],
  );
  assert.equal(body.state.snapshot.calls[0].state, "agent_ringing");
  assert.equal(body.state.snapshot.calls[0].agent_id, MAYA);
});
