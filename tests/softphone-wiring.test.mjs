import test from "node:test";
import assert from "node:assert/strict";
import { Presence } from "../lib/softphone-client/presence.mjs";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import { desk } from "../components/workspace/model.mjs";
import { offerWaiting } from "./helpers/offer.mjs";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

test("presence sends the chosen agentId and releases the old one", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ active: true }) };
  };
  const timers = { ids: 0, setTimer: () => ++timers.ids, clearTimer: () => {} };
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-1",
    agentId: "agt_maya",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  presence.start({ ready: false, mic: "prompt" });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls[0].body.agentId, "agt_maya");
  presence.update({ ready: true, mic: "granted" });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.at(-1).body.agentId, "agt_maya");
  assert.equal(calls.at(-1).body.ready, true);
  await presence.release();
  await new Promise((r) => setImmediate(r));
  const last = calls.at(-1).body;
  assert.equal(last.agentId, "agt_maya");
  assert.equal(last.ready, false);
});

test("client passes agentId to token requests and switches agents in order", async () => {
  const presenceLog = [];
  let presenceOptions = null;
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/token") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: "wss://relay.example/v1/browser/" + body.callId,
          token: "token-1",
          room: body.callId,
        }),
      };
    }
    throw new Error("Unexpected request " + url);
  };
  const engine = {
    devices: { microphones: [], speakers: [] },
    micDeviceId: "",
    bufferMs: 60,
    stats: { lost: 0 },
    level: 0,
    async activate() {
      return { ok: true, mic: "granted", message: "" };
    },
    setMuted(on) {
      return Boolean(on);
    },
    startSending() {},
    startPlayback() {},
    stopSending() {},
    stopPlayback() {},
    handleIncoming() {},
    destroy() {},
  };
  const tokenBodies = [];
  const client = new SoftphoneClient({
    agentId: "agt_maya",
    engine,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-test" }),
    localStorage: memoryStorage(),
    fetchImpl: async (url, init) => {
      if (url === "/api/softphone/token") {
        tokenBodies.push(JSON.parse(init.body));
      }
      return fetchImpl(url, init);
    },
    createPresence: (options) => {
      presenceOptions = options;
      // Client passes agentId through to the presence factory.
      return {
        agentId: options.agentId,
        log: presenceLog,
        start(initial) {
          presenceLog.push(["start", this.agentId, initial.ready]);
        },
        stop() {},
        update(patch) {
          presenceLog.push(["update", this.agentId, patch.ready]);
        },
        takeOver() {
          return Promise.resolve({ active: true });
        },
        markOtherTab() {},
        release() {
          presenceLog.push(["release", this.agentId]);
          return Promise.resolve();
        },
      };
    },
    createSocket: () => ({
      send() {},
      close() {},
    }),
  });
  assert.equal(client.agentId, "agt_maya");
  assert.equal(await client.activate(), true);
  assert.equal(presenceOptions.agentId, "agt_maya");
  presenceLog.length = 0;
  await client.setAgent("agt_luis");
  assert.equal(client.agentId, "agt_luis");
  assert.deepEqual(presenceLog[0], ["release", "agt_maya"]);
  assert.equal(presenceLog[1][0], "start");
  assert.equal(presenceLog[1][1], "agt_luis");
  assert.equal(presenceLog.at(-1)[0], "update");
  assert.equal(presenceLog.at(-1)[1], "agt_luis");
  await client.setAgent("agt_luis");
  await client.setAgent("agt_priya");
  assert.deepEqual(presenceLog[3], ["release", "agt_luis"]);
  await client.connect("call-1");
  assert.equal(tokenBodies.length, 1);
  assert.equal(tokenBodies[0].callId, "call-1");
  assert.equal(tokenBodies[0].agentId, "agt_priya");
  client.destroy();
});

test("desk treats browser softphone staff as ready with no staff phone saved", () => {
  const base = {
    agents: [
      {
        id: "agt_maya",
        kind: "agent",
        display_name: "Maya",
        status: "Available",
        endpoint_value: "",
        skills: [{ skill: "intake" }],
      },
    ],
    legs: [],
    contacts: [],
    queues: [],
    calls: [
      {
        id: "call-1",
        state: "queued",
        queue_id: "q1",
        skill: "intake",
        direction: "inbound",
        created_at: "2026-12-23T12:00:00.000Z",
        offered_agent_id: "agt_maya",
      },
    ],
    settings: {},
    testRun: null,
  };
  const legacy = desk(
    { mode: "demo", snapshot: base },
    "agt_maya",
  );
  assert.equal(legacy.reason, "Set up phone");
  assert.equal(legacy.softphone, false);
  const browser = desk(
    { mode: "demo", softphone: { enabled: true }, snapshot: base },
    "agt_maya",
  );
  assert.equal(browser.reason, "");
  assert.equal(browser.softphone, true);
  assert.equal(browser.offer?.id, "call-1");
});

// --- Softphone inbound offer ringing (review blocking fault 1) ---
import { createCallEngine } from "../lib/call-engine.mjs";
import { ringOfferFor } from "../lib/ringer.mjs";
import { callBarState } from "../components/workspace/model.mjs";

function softEngine() {
  const engine = createCallEngine({ settings: { softphone: true, mode: "demo" } });
  const ready = (agentId) =>
    engine.setBrowserPresence(agentId, {
      tab: `tab-${agentId}`,
      ready: true,
      mic: "granted",
      lastSeenMs: Date.now(),
    });
  return { engine, ready };
}

function ringInbound(engine) {
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-1",
  });
  offerWaiting(engine, Date.now());
  return queued.call.id;
}

const spState = (snapshot) => ({
  mode: "demo",
  softphone: { enabled: true },
  snapshot,
});

test("a ringing browser offer is the offer, not an active call (offered, answered, bridged)", () => {
  const { engine, ready } = softEngine();
  ready("agt_maya");
  const callId = ringInbound(engine);
  const snap = engine.snapshot();
  const call = snap.calls.find((c) => c.id === callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.offered_agent_id, "agt_maya");
  assert.equal(call.staff_audio, "browser");

  const d = desk(spState(snap), "agt_maya");
  assert.equal(d.softphone, true);
  assert.equal(d.offer?.id, callId);
  assert.equal(d.offer?.caller_label, "Fictional caller");
  assert.equal(d.stage?.id, callId);
  assert.equal(d.call, undefined);
  assert.equal(d.wrap, undefined);
  assert.equal(d.reason, "");
  assert.equal(callBarState(d.stage, { offered: true, softphone: true }), "Incoming call");
  // The ringer offers the same call, only to this person.
  assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" })?.id, callId);
  assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_luis" }), null);

  // Answered: the call becomes this person's active call and stops ringing.
  engine.answerQueued("agt_maya", callId);
  const answeredSnap = engine.snapshot();
  const da = desk(spState(answeredSnap), "agt_maya");
  assert.equal(da.offer, undefined);
  assert.equal(da.call?.id, callId);
  assert.equal(da.call?.state, "agent_answered");
  assert.equal(da.reason, "Call in progress");
  assert.equal(callBarState(da.call, { offered: false, softphone: true }), "Connecting");
  assert.equal(ringOfferFor({ snapshot: answeredSnap, agentId: "agt_maya" }), null);

  // Stream started: connected.
  engine.onStreamStarted(callId);
  const bridgedSnap = engine.snapshot();
  const db = desk(spState(bridgedSnap), "agt_maya");
  assert.equal(db.call?.state, "bridged");
  assert.equal(db.offer, undefined);
  assert.equal(callBarState(db.call, { offered: false, softphone: true }), "Connected");
  assert.equal(ringOfferFor({ snapshot: bridgedSnap, agentId: "agt_maya" }), null);
});

test("release mode: declining a ringing browser offer moves it to the next ready person", () => {
  const prev = process.env.CC_BUSY_LINES;
  process.env.CC_BUSY_LINES = "0";
  try {
    const { engine, ready } = softEngine();
    ready("agt_maya");
    ready("agt_luis");
    const queued = engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Fictional caller",
      caller_number: "+14155548181",
      call_control_id: "cust-cc-release",
    });
    assert.equal(queued.call.state, "agent_ringing");
    assert.equal(queued.call.offered_agent_id, "agt_maya");
    const declined = engine.rejectQueued("agt_maya", queued.call.id);
    assert.equal(declined.call.state, "agent_ringing");
    assert.equal(declined.call.offered_agent_id, "agt_luis");
    assert.equal(declined.call.agent_id, "agt_luis");
    assert.deepEqual(declined.call.declined_agent_ids, ["agt_maya"]);
    assert.equal(declined.nextAgentId, "agt_luis");
    const snap = engine.snapshot();
    assert.equal(snap.agents.find((a) => a.id === "agt_maya").status, "Available");
    assert.equal(snap.agents.find((a) => a.id === "agt_luis").status, "Busy");
    assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_luis" })?.id, queued.call.id);
    assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" }), null);
  } finally {
    if (prev === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prev;
  }
});

test("declined and missed browser offers stop ringing and show the notice", () => {
  // Decline with nobody else ready: caller waits, Maya is free and told.
  {
    const { engine, ready } = softEngine();
    ready("agt_maya");
    const callId = ringInbound(engine);
    engine.rejectQueued("agt_maya", callId);
    const snap = engine.snapshot();
    const d = desk(spState(snap), "agt_maya");
    assert.equal(d.offer, undefined);
    assert.equal(d.call, undefined);
    assert.equal(d.stage, undefined);
    assert.equal(d.reason, "");
    assert.equal(d.agent.softphone_notice?.code, "declined");
    assert.equal(d.agent.softphone_notice?.message, "You declined the call.");
    assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" }), null);
  }
  // Decline with Luis ready: offer moves to Luis; ring follows the offer.
  {
    const { engine, ready } = softEngine();
    ready("agt_maya");
    ready("agt_luis");
    const callId = ringInbound(engine);
    engine.rejectQueued("agt_maya", callId);
    offerWaiting(engine, Date.now());
    const snap = engine.snapshot();
    assert.equal(desk(spState(snap), "agt_maya").offer, undefined);
    assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" }), null);
    assert.equal(desk(spState(snap), "agt_luis").offer?.id, callId);
    assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_luis" })?.id, callId);
    assert.equal(
      desk(spState(snap), "agt_maya").agent.softphone_notice?.message,
      "You declined the call.",
    );
  }
  // Missed after 25 s: caller moves on to the next ready person.
  {
    const { engine, ready } = softEngine();
    ready("agt_maya");
    ready("agt_luis");
    const callId = ringInbound(engine);
    engine.expireSoftphone(Date.now() + 25001);
    offerWaiting(engine, Date.now() + 25001);
    const snap = engine.snapshot();
    const d = desk(spState(snap), "agt_maya");
    assert.equal(d.offer, undefined);
    assert.equal(d.call, undefined);
    assert.equal(d.agent.softphone_notice?.code, "missed_call");
    assert.equal(d.agent.softphone_notice?.message, "You missed a call.");
    assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" }), null);
    assert.equal(desk(spState(snap), "agt_luis").offer?.id, callId);
    assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_luis" })?.id, callId);
  }
});

test("an outgoing softphone call is the active call, shows Calling, and does not ring", () => {
  const { engine, ready } = softEngine();
  ready("agt_maya");
  const started = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550123",
    callerLabel: "Fictional outbound contact",
  });
  const callId = started.call.id;
  const snap = engine.snapshot();
  const d = desk(spState(snap), "agt_maya");
  assert.equal(d.offer, undefined);
  assert.equal(d.call?.id, callId);
  assert.equal(d.call?.state, "customer_dialing");
  assert.equal(d.reason, "Call in progress");
  assert.equal(callBarState(d.call, { offered: false, softphone: true }), "Calling");
  assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" }), null);

  engine.onCustomerAnswered(callId, "cust-cc-out");
  const answeredSnap = engine.snapshot();
  const da = desk(spState(answeredSnap), "agt_maya");
  assert.equal(da.call?.state, "agent_answered");
  assert.equal(callBarState(da.call, { offered: false, softphone: true }), "Connecting");
  assert.equal(ringOfferFor({ snapshot: answeredSnap, agentId: "agt_maya" }), null);
});

test("the old staff-phone path keeps its active ringing call and never treats it as browser offer", () => {
  const legacy = {
    id: "call-legacy",
    state: "agent_ringing",
    direction: "inbound",
    queue_id: "q_intake",
    skill: "intake",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    created_at: "2026-12-23T12:00:00.000Z",
    queue_entered_at: "2026-12-23T12:00:00.000Z",
    staff_audio: null,
  };
  const snap = {
    agents: [
      {
        id: "agt_maya",
        kind: "agent",
        display_name: "Maya Chen",
        status: "Busy",
        endpoint_value: "+14155550101",
        skills: [{ skill: "intake" }],
      },
    ],
    legs: [],
    contacts: [],
    queues: [],
    calls: [legacy],
    callbacks: [],
    settings: {},
  };
  // Old path: no softphone flag -> ringing call is the active call (Hang up),
  // not an offer, and the ringer does not sound.
  const oldDesk = desk({ mode: "demo", snapshot: snap }, "agt_maya");
  assert.equal(oldDesk.call?.id, "call-legacy");
  assert.equal(oldDesk.offer, undefined);
  assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" }), null);
});

test("caller hangs up while the browser offer rings: ring stops and notice shows", () => {
  const { engine, ready } = softEngine();
  ready("agt_maya");
  const callId = ringInbound(engine);
  engine.hangup(callId, { actor: "caller" });
  const snap = engine.snapshot();
  const d = desk(spState(snap), "agt_maya");
  assert.equal(d.offer, undefined);
  assert.equal(d.call, undefined);
  assert.equal(d.agent.softphone_notice?.code, "caller_hangup");
  assert.equal(d.agent.softphone_notice?.message, "The caller hung up.");
  assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" }), null);
});
