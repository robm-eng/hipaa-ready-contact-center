import test from "node:test";
import assert from "node:assert/strict";
import {
  Presence,
  PRESENCE_INTERVAL_MS,
  normalizeMic,
  readTabId,
} from "../lib/softphone-client/presence.mjs";

function fakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    fire() {
      const entries = [...timers.entries()];
      assert.equal(entries.length, 1, "one heartbeat timer at a time");
      const [id, timer] = entries[0];
      timers.delete(id);
      timer.fn();
      return timer.ms;
    },
  };
}

function fakeFetch(responses = []) {
  const calls = [];
  const fetchImpl = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: init.method, body, keepalive: init.keepalive });
    const next = responses.length ? responses.shift() : { status: 200, body: { active: true } };
    if (next.throws) return Promise.reject(next.throws);
    return Promise.resolve({
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      json: async () => next.body,
    });
  };
  return { fetchImpl, calls };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("presence posts on start, every 20 s, and on changes only", async () => {
  const timers = fakeTimers();
  const { fetchImpl, calls } = fakeFetch();
  const statuses = [];
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-1",
    agentId: "agt_maya",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStatus: (s) => statuses.push(s),
  });
  presence.start({ ready: false, mic: "prompt" });
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, {
    tab: "tab-1",
    agentId: "agt_maya",
    ready: false,
    mic: "prompt",
    epoch: presence.epoch,
    seq: 1,
  });
  assert.equal(calls[0].url, "/api/softphone/presence");
  assert.equal(calls[0].method, "POST");
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers.values()][0].ms, PRESENCE_INTERVAL_MS);
  assert.equal(PRESENCE_INTERVAL_MS, 20000);
  assert.deepEqual(statuses[0], {
    active: true,
    unsupported: false,
    ready: false,
    agentId: "agt_maya",
  });

  presence.update({ ready: true, mic: "granted" });
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, {
    tab: "tab-1",
    agentId: "agt_maya",
    ready: true,
    mic: "granted",
    epoch: presence.epoch,
    seq: 2,
  });

  // Same values do not send again.
  presence.update({ ready: true, mic: "granted" });
  await flush();
  assert.equal(calls.length, 2);

  // Heartbeat fires every 20 s with the latest state.
  assert.equal(timers.fire(), 20000);
  await flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, {
    tab: "tab-1",
    agentId: "agt_maya",
    ready: true,
    mic: "granted",
    epoch: presence.epoch,
    seq: 3,
  });
  assert.equal(timers.timers.size, 1);

  presence.update({ ready: false });
  await flush();
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3].body, {
    tab: "tab-1",
    agentId: "agt_maya",
    ready: false,
    mic: "granted",
    epoch: presence.epoch,
    seq: 4,
  });

  presence.stop();
  assert.equal(timers.timers.size, 0);
});

test("other_tab answer is reported and takeover reclaims the phone", async () => {
  const timers = fakeTimers();
  const { fetchImpl, calls } = fakeFetch([
    { status: 200, body: { active: false, reason: "other_tab" } },
    { status: 200, body: { active: true } },
  ]);
  const statuses = [];
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-2",
    agentId: "agt_maya",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStatus: (s) => statuses.push(s),
  });
  presence.start({ ready: true, mic: "granted" });
  await flush();
  assert.deepEqual(statuses.at(-1), {
    active: false,
    reason: "other_tab",
    unsupported: false,
    ready: true,
    agentId: "agt_maya",
  });
  assert.equal(presence.active, false);

  const result = await presence.takeOver();
  assert.deepEqual(result, {
    active: true,
    ready: true,
    agentId: "agt_maya",
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, {
    tab: "tab-2",
    agentId: "agt_maya",
    ready: true,
    mic: "granted",
    takeover: true,
    epoch: presence.epoch,
    seq: 2,
  });
  assert.deepEqual(statuses.at(-1), {
    active: true,
    unsupported: false,
    ready: true,
    agentId: "agt_maya",
  });
  assert.equal(presence.active, true);

  presence.markOtherTab();
  assert.equal(statuses.at(-1).active, false);
  assert.equal(statuses.at(-1).reason, "other_tab");
  presence.stop();
});

test("missing presence route is tolerated and network errors keep last state", async () => {
  const timers = fakeTimers();
  const statuses = [];
  const errors = [];
  const { fetchImpl } = fakeFetch([
    { status: 404, body: {} },
    { status: 405, body: {} },
    { throws: new Error("offline") },
    { status: 200, body: { active: false, reason: "other_tab" } },
    { status: 200, body: { active: true } },
  ]);
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-3",
    agentId: "agt_maya",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStatus: (s) => statuses.push(s),
    onError: (e) => errors.push(e),
  });
  presence.start({ ready: true, mic: "granted" });
  await flush();
  assert.deepEqual(statuses.at(-1), {
    active: true,
    unsupported: true,
    ready: true,
    agentId: "agt_maya",
  });
  assert.equal(errors.length, 0);

  presence.update({ ready: false });
  await flush();
  assert.deepEqual(statuses.at(-1), {
    active: true,
    unsupported: true,
    ready: false,
    agentId: "agt_maya",
  });

  presence.update({ ready: true });
  await flush();
  assert.equal(errors.length, 1);
  assert.equal(presence.active, true, "network error keeps last known active state");

  presence.update({ mic: "denied" });
  await flush();
  assert.deepEqual(statuses.at(-1), {
    active: false,
    reason: "other_tab",
    unsupported: false,
    ready: true,
    agentId: "agt_maya",
  });
  presence.update({ mic: "granted" });
  await flush();
  assert.deepEqual(statuses.at(-1), {
    active: true,
    unsupported: false,
    ready: true,
    agentId: "agt_maya",
  });
  presence.stop();
});

test("release stops the heartbeat and tells the server this tab is not ready", async () => {
  const timers = fakeTimers();
  const { fetchImpl, calls } = fakeFetch();
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-4",
    agentId: "agt_maya",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  presence.start({ ready: true, mic: "granted" });
  await flush();
  await presence.release();
  assert.equal(timers.timers.size, 0);
  assert.equal(presence.running, false);
  assert.equal(calls.length, 2);
  // release:true asks the server to delete this tab's presence row so a
  // reopen within a minute does not say "open in another tab".
  assert.deepEqual(calls[1].body, {
    tab: "tab-4",
    agentId: "agt_maya",
    ready: false,
    mic: "granted",
    release: true,
    epoch: presence.epoch,
    seq: 2,
  });
  assert.equal(calls[1].keepalive, true);
});

test("changing the chosen person turns the old one off before starting the new one", async () => {
  const timers = fakeTimers();
  const calls = [];
  let holdOld = false;
  let releaseOld;
  const oldAnswered = new Promise((resolve) => {
    releaseOld = resolve;
  });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ body, keepalive: init.keepalive });
    if (holdOld && body.agentId === "agt_maya" && body.ready === false) {
      await oldAnswered;
    }
    return { ok: true, status: 200, json: async () => ({ active: true }) };
  };
  const statuses = [];
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-5",
    agentId: "agt_maya",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onStatus: (s) => statuses.push(s),
  });
  presence.start({ ready: true, mic: "granted" });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(statuses.length, 1);

  holdOld = true;
  const switching = presence.setAgentId("agt_luis");
  await flush();
  // Only the old person's ready:false has gone out; the new person has not
  // been announced yet.
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, {
    tab: "tab-5",
    agentId: "agt_maya",
    ready: false,
    mic: "granted",
    epoch: presence.epoch,
    seq: 2,
  });
  assert.equal(calls[1].keepalive, true);
  assert.equal(presence.running, false);
  assert.equal(
    calls.some((call) => call.body.agentId === "agt_luis"),
    false,
    "new person waits for the old person to be off",
  );
  // No late callback from the old person's answer.
  assert.equal(statuses.length, 1);

  holdOld = false;
  releaseOld();
  await switching;
  assert.ok(calls.length >= 3, "new person's heartbeat started");
  assert.equal(calls[2].body.agentId, "agt_luis");
  assert.equal(calls[2].body.seq, 3);
  assert.equal(calls[2].body.epoch, presence.epoch);
  assert.equal(calls[2].body.ready, false);
  assert.equal(calls[2].body.mic, "granted");
  assert.equal(presence.running, true);
  assert.equal(timers.timers.size, 1);

  // The client sync after the switch turns the new person ready.
  presence.update({ ready: true, mic: "granted" });
  await flush();
  assert.deepEqual(calls.at(-1).body, {
    tab: "tab-5",
    agentId: "agt_luis",
    ready: true,
    mic: "granted",
    epoch: presence.epoch,
    seq: 4,
  });

  // Heartbeat and release both carry the new person.
  timers.fire();
  await flush();
  assert.deepEqual(calls.at(-1).body, {
    tab: "tab-5",
    agentId: "agt_luis",
    ready: true,
    mic: "granted",
    epoch: presence.epoch,
    seq: 5,
  });
  await presence.release();
  assert.deepEqual(calls.at(-1).body, {
    tab: "tab-5",
    agentId: "agt_luis",
    ready: false,
    mic: "granted",
    release: true,
    epoch: presence.epoch,
    seq: 6,
  });
  assert.equal(calls.at(-1).keepalive, true);
});

test("changing the chosen person before the phone starts only changes the next presence", async () => {
  const timers = fakeTimers();
  const { fetchImpl, calls } = fakeFetch();
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-6",
    agentId: "agt_maya",
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  await presence.setAgentId("agt_luis");
  assert.equal(calls.length, 0);
  presence.start({ ready: false, mic: "prompt" });
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, {
    tab: "tab-6",
    agentId: "agt_luis",
    ready: false,
    mic: "prompt",
    epoch: presence.epoch,
    seq: 1,
  });
  presence.stop();
});

test("tab id stays the same for the tab and mic values are normalized", () => {
  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
  };
  const first = readTabId(storage);
  assert.ok(first.length > 0);
  assert.equal(readTabId(storage), first);
  assert.equal(normalizeMic("denied"), "denied");
  assert.equal(normalizeMic("bogus"), "prompt");
  assert.equal(normalizeMic(undefined), "prompt");
  // Broken storage still produces an id.
  const broken = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.ok(readTabId(broken).length > 0);
});
