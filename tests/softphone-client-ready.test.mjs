import test from "node:test";
import assert from "node:assert/strict";
import { Presence } from "../lib/softphone-client/presence.mjs";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import { desk, phoneReason, reasonText } from "../components/workspace/model.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label = "condition") {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await sleep(2);
  }
  throw new Error("Timed out waiting for " + label);
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function fakeEngine() {
  return {
    muted: false,
    devices: { microphones: [], speakers: [] },
    micDeviceId: "",
    bufferMs: 0,
    stats: { lost: 0 },
    level: 0,
    async activate() {
      return { ok: true, mic: "granted", message: "" };
    },
    setMuted(on) {
      this.muted = Boolean(on);
    },
    startSending() {},
    stopSending() {},
    startPlayback() {},
    stopPlayback() {},
    handleIncoming() {},
    destroy() {},
  };
}

// Screenshot-free test world: presence requests are recorded and ready:true
// requests can be held so tests control when the site answers.
function makeCtx() {
  const requests = [];
  const held = [];
  let holdReady = 0;
  let fixed = null;
  const answers = [];
  let seq = 0;
  const fetchImpl = async (url, init) => {
    if (url === "/api/softphone/presence") {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.ready === true && holdReady > 0) {
        holdReady -= 1;
        return new Promise((resolve) => {
          held.push({
            body,
            resolve: (answer) =>
              resolve({
                ok: true,
                status: 200,
                json: async () => answer || { active: true },
              }),
          });
        });
      }
      const next = fixed || answers.shift() || { active: true };
      return { ok: true, status: 200, json: async () => next };
    }
    if (url === "/api/softphone/token") {
      seq += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: "wss://relay.example/v1/browser/call",
          token: "t-" + seq,
          room: "call",
        }),
      };
    }
    throw new Error("Unexpected request " + url);
  };
  class FakeSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.sent = [];
    }
    send(data) {
      this.sent.push(data);
    }
    close() {}
  }
  const client = new SoftphoneClient({
    agentId: "agt_maya",
    fetchImpl,
    engine: fakeEngine(),
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-1" }),
    localStorage: memoryStorage(),
    createSocket: (url, protocols) => new FakeSocket(url, protocols),
  });
  return {
    client,
    requests,
    held,
    answers,
    answerAll(answer) {
      fixed = answer;
    },
    holdReady(n = 1) {
      holdReady = n;
    },
  };
}

function fakeState() {
  return {
    mode: "demo",
    softphone: { enabled: true },
    snapshot: {
      calls: [],
      agents: [
        {
          id: "agt_maya",
          kind: "staff",
          display_name: "Maya Chen",
          status: "Available",
          skills: [{ skill: "intake" }],
          endpoint_value: "",
        },
      ],
      queues: [],
    },
  };
}

test("phone shows starting and blocks calls until the site answers active for ready:true", async () => {
  const ctx = makeCtx();
  try {
    ctx.holdReady(1);
    const activating = ctx.client.activate();
    await waitFor(() => ctx.held.length === 1, "held ready:true request");
    assert.equal(ctx.held[0].body.ready, true);
    assert.equal(ctx.client.getState().status, "starting");
    assert.equal(ctx.client.getState().ready, false);
    const starting = { status: "starting", ready: false, mic: "granted" };
    assert.equal(phoneReason(starting), "Starting phone");
    assert.equal(desk(fakeState(), "agt_maya", starting).reason, "Starting phone");
    assert.match(reasonText("Starting phone"), /starting/i);

    ctx.held[0].resolve({ active: true });
    assert.equal(await activating, true);
    assert.equal(ctx.client.getState().status, "ready");
    assert.equal(ctx.client.getState().ready, true);
    const ready = { status: "ready", ready: true, mic: "granted" };
    assert.equal(phoneReason(ready), "");
    assert.equal(desk(fakeState(), "agt_maya", ready).reason, "");
  } finally {
    ctx.client.destroy();
  }
});

test("other_tab answer keeps the phone not ready; Use it here confirms again", async () => {
  const ctx = makeCtx();
  try {
    ctx.answerAll({ active: false, reason: "other_tab" });
    await ctx.client.activate();
    assert.equal(ctx.client.getState().status, "other-tab");
    assert.equal(ctx.client.getState().ready, false);
    const other = { status: "other-tab", ready: false, mic: "granted" };
    assert.equal(phoneReason(other), "Phone in another tab");
    assert.equal(desk(fakeState(), "agt_maya", other).reason, "Phone in another tab");

    ctx.answerAll({ active: true });
    assert.equal(await ctx.client.takeOver(), true);
    assert.equal(ctx.client.getState().status, "ready");
    assert.equal(ctx.client.getState().ready, true);
    const takeover = ctx.requests.find((body) => body.takeover === true);
    assert.ok(takeover);
    assert.equal(takeover.ready, true);
  } finally {
    ctx.client.destroy();
  }
});

test("switching the chosen person starts unconfirmed and a late old answer is ignored", async () => {
  const ctx = makeCtx();
  try {
    await ctx.client.activate();
    assert.equal(ctx.client.getState().status, "ready");

    ctx.holdReady(1);
    const switching = ctx.client.setAgentId("agt_luis");
    await waitFor(() => ctx.held.length === 1, "new person's ready request");
    assert.equal(ctx.held[0].body.agentId, "agt_luis");
    assert.equal(ctx.held[0].body.ready, true);
    assert.equal(ctx.client.getState().status, "starting");
    assert.equal(ctx.client.getState().ready, false);
    // A late answer for the old person must not confirm the new one.
    ctx.client._onPresence({ active: false, reason: "other_tab", ready: false, agentId: "agt_maya" });
    assert.equal(ctx.client.getState().status, "starting");

    ctx.held[0].resolve({ active: true });
    await switching;
    await waitFor(() => ctx.client.getState().status === "ready", "new person ready");
    assert.equal(ctx.client.getState().ready, true);
  } finally {
    ctx.client.destroy();
  }
});

test("losing the microphone resets readiness until the site confirms again", async () => {
  const ctx = makeCtx();
  try {
    await ctx.client.activate();
    assert.equal(ctx.client.getState().status, "ready");
    ctx.client.engine.onMicState("denied", "Microphone access is blocked.");
    assert.equal(ctx.client.getState().status, "mic-blocked");
    assert.equal(ctx.client.getState().ready, false);
    ctx.holdReady(1);
    ctx.client.engine.onMicState("granted", "");
    assert.equal(ctx.client.getState().status, "starting");
    assert.equal(ctx.client.getState().ready, false);
    await waitFor(() => ctx.held.length === 1, "held ready request after mic return");
    assert.equal(ctx.held[0].body.ready, true);
    ctx.held[0].resolve({ active: true });
    await waitFor(() => ctx.client.getState().status === "ready", "ready after confirm");
  } finally {
    ctx.client.destroy();
  }
});

test("refreshPresence resends the current state now and returns the answer", async () => {
  const ctx = makeCtx();
  try {
    await ctx.client.activate();
    const before = ctx.requests.length;
    const answer = await ctx.client.refreshPresence();
    assert.deepEqual(answer, { active: true, ready: true, agentId: "agt_maya" });
    assert.equal(ctx.requests.length, before + 1);
    const { epoch: resentEpoch, seq: resentSeq, ...resentRest } = ctx.requests.at(-1);
    assert.equal(resentEpoch, ctx.requests[0].epoch);
    assert.ok(resentSeq > ctx.requests[0].seq);
    assert.deepEqual(resentRest, {
      tab: "tab-1",
      agentId: "agt_maya",
      ready: true,
      mic: "granted",
    });
  } finally {
    ctx.client.destroy();
  }
});

test("presence start and update return promises; release prefers a beacon with release:true", async () => {
  const calls = [];
  const beacons = [];
  const timers = new Map();
  let id = 0;
  const presence = new Presence({
    fetchImpl: (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), keepalive: init.keepalive });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ active: true }),
      });
    },
    beacon: (url, blob) => {
      beacons.push({ url, blob });
      return true;
    },
    tabId: "tab-9",
    agentId: "agt_maya",
    setTimer: (fn, ms) => {
      id += 1;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (timerId) => timers.delete(timerId),
  });
  assert.equal((await presence.start({ ready: false, mic: "prompt" })).active, true);
  assert.equal(calls.length, 1);
  const updated = await presence.update({ ready: true, mic: "granted" });
  assert.equal(updated.active, true);
  assert.equal(updated.ready, true);
  assert.equal(updated.agentId, "agt_maya");
  assert.equal(calls.length, 2);
  const resent = await presence.resend();
  assert.equal(resent.active, true);
  assert.equal(calls.length, 3);
  const { epoch: resentEpoch, seq: resentSeq, ...resentRest } = calls.at(-1).body;
  assert.equal(resentEpoch, calls[0].body.epoch);
  assert.equal(resentSeq, 3);
  assert.deepEqual(resentRest, {
    tab: "tab-9",
    agentId: "agt_maya",
    ready: true,
    mic: "granted",
  });

  await presence.release();
  assert.equal(timers.size, 0);
  assert.equal(calls.length, 3, "beacon replaces fetch when available");
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].url, "/api/softphone/presence");
  assert.equal(beacons[0].blob.type, "application/json");
  const sent = JSON.parse(await beacons[0].blob.text());
  const { epoch: releaseEpoch, seq: releaseSeq, ...releaseRest } = sent;
  assert.equal(releaseEpoch, calls[0].body.epoch);
  assert.equal(releaseSeq, 4);
  assert.deepEqual(releaseRest, {
    tab: "tab-9",
    agentId: "agt_maya",
    ready: false,
    mic: "granted",
    release: true,
  });
});
