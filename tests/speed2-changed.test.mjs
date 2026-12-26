import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RelayCore } from "../relay/src/core.mjs";
import { RelayRoom } from "../relay/src/relay.mjs";
import { parseRelayMessage } from "../lib/softphone-client/protocol.mjs";
import { staffRoomId } from "../lib/softphone.mjs";

// These local Center tests use the legacy local viewer; person sign-in has its
// own test at the bottom of this file. Keep test:signin's global switch from
// changing their door.
process.env.CC_PERSON_LOGIN = "0";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeWs {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.handlers = {};
    this.closed = null;
  }
  on(event, fn) {
    (this.handlers[event] ||= []).push(fn);
    return this;
  }
  emit(event, ...args) {
    for (const fn of this.handlers[event] || []) fn(...args);
  }
  send(data) {
    if (this.readyState !== 1) throw new Error("send on closed socket");
    this.sent.push(String(data));
  }
  close(code, reason) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.emit("close", code);
  }
  recvJson(obj) {
    this.emit("message", JSON.stringify(obj), false);
  }
  textSent() {
    return this.sent.map((text) => {
      try { return JSON.parse(text); } catch { return text; }
    });
  }
}

function browserPayload(room, user, jti) {
  return { room, user, name: user, tab: "tab-1", jti, exp: Math.floor(Date.now() / 1000) + 60 };
}

test("speed2 B: relay changed notice is parsed as a small no-data message", () => {
  assert.deepEqual(parseRelayMessage('{"t":"changed"}'), { t: "changed" });
});

test("speed2 B: RelayCore coalesces changed notices to staff-room sockets only and never creates a room", async () => {
  const core = new RelayCore({ log: () => {} });
  const room = staffRoomId("agt_maya");
  const ws = new FakeWs();
  core.attachBrowser(room, ws, browserPayload(room, "agt_maya", "j1"));
  ws.sent.length = 0;

  assert.equal(core.notifyChanged(staffRoomId("agt_nobody")).sent, 0);
  assert.equal(core.rooms.has(staffRoomId("agt_nobody")), false, "no room is created for an idle staff socket");
  assert.equal(core.notifyChanged(room).queued, true);
  assert.equal(core.notifyChanged(room).coalesced, true, "a burst becomes one notice");
  await sleep(30);
  const changed = ws.textSent().filter((m) => m && m.t === "changed");
  assert.equal(changed.length, 1);
  assert.deepEqual(changed[0], { t: "changed" }, "no caller data in the notice");
  assert.equal(ws.textSent().some((m) => m && m.event && m.event !== "staff_connected"), false);
  assert.equal(core.getRoom(room).stats.appEvents.length, 0, "staff notice rooms send no site app events");

  const other = new FakeWs();
  const otherRoom = staffRoomId("agt_luis");
  core.attachBrowser(otherRoom, other, browserPayload(otherRoom, "agt_luis", "j2"));
  other.sent.length = 0;
  core.notifyChanged(room);
  await sleep(30);
  assert.equal(other.textSent().filter((m) => m && m.t === "changed").length, 0);
});

test("speed2 B: RelayRoom exposes notifyChanged as a tell-only room method", async () => {
  const roomName = staffRoomId("agt_maya");
  const room = new RelayRoom({ id: roomName }, { log: () => {} });
  const ws = new FakeWs();
  await room.webSocket(ws, new Request(`https://relay.test/v1/browser/${roomName}`, {
    headers: {
      "x-cc-role": "browser",
      "x-cc-payload": Buffer.from(JSON.stringify(browserPayload(roomName, "agt_maya", "j3"))).toString("base64url"),
    },
  }));
  ws.sent.length = 0;
  await room.notifyChanged();
  await sleep(30);
  assert.deepEqual(ws.textSent().filter((m) => m && m.t === "changed"), [{ t: "changed" }]);
});

async function localCenterWithRelay(t, options = {}) {
  const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
  const { seedCallRecords } = await import("../lib/center/calls.mjs");
  const { personFixture } = await import("./helpers/person.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-speed2-changed-"));
  const relay = new RelayCore({ log: () => {} });
  const rooms = {
    idFromName(room) {
      return {
        applyControl(body) { return { status: 200, body: { ok: true, v: body?.v ?? null } }; },
        notifyChanged() { return relay.notifyChanged(room); },
      };
    },
  };
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: "speed2-changed-secret",
    rooms,
    execute: async (row) => ({ relay: true, version: row.v }),
    ...options,
  });
  t.after(async () => {
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const signIn = personFixture({ username: "speed2b.admin", role: "admin", staffId: "agt_maya" });
  await local.core.submit({
    type: "app.bootstrap",
    internal: true,
    records: {
      ...seedCallRecords({ settings: { autoRing: true, softphone: true, mode: "demo" } }),
      ...signIn.records,
    },
  });
  await local.core.submit({
    type: "call.setBrowserPresence",
    internal: true,
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: Date.now(),
  });
  return { local, relay, dir, signIn };
}

test("speed2 B: Center offer and caller hang-up reach the staff socket at once; measured latency", async (t) => {
  const { local, relay, signIn } = await localCenterWithRelay(t);
  const room = staffRoomId("agt_maya");
  const ws = new FakeWs();
  const notices = [];
  relay.attachBrowser(room, ws, browserPayload(room, "agt_maya", "j1"));
  ws.sent.length = 0;
  const originalSend = ws.send.bind(ws);
  ws.send = (data) => {
    originalSend(data);
    try {
      const msg = JSON.parse(String(data));
      if (msg?.t === "changed") notices.push(performance.now());
    } catch {}
  };

  const offerAt = performance.now();
  await local.core.submit({
    type: "call.enqueueInbound",
    ...signIn.fields,
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const records = (await local.core.changes(0)).records;
  const callKey = Object.keys(records).find((k) => k.startsWith("call:"));
  assert.ok(callKey);
  const callId = callKey.slice(5);
  assert.equal(records[callKey].offered_agent_id, "agt_maya");
  const afterSubmit = performance.now();
  while (notices.length < 1 && performance.now() - afterSubmit < 1000) await sleep(2);
  assert.equal(notices.length, 1, "one coalesced changed notice for the offer");
  const offerLatency = notices[0] - offerAt;
  assert.ok(offerLatency < 500, `offer notice is prompt (${offerLatency.toFixed(1)} ms)`);

  const call = records[callKey];
  const leg = Array.isArray(call.legs) ? call.legs.find((l) => l.leg_role === "customer") ?? call.legs[0] : null;
  const callControlId = leg?.call_control_id ?? call.call_control_id ?? "customer-cc";
  const hangupAt = performance.now();
  await local.core.submit({
    type: "call.hangupReceived",
    internal: true,
    callControlId,
    hangupCause: "normal_clearing",
    clientState: { role: "customer", sessionId: callId },
  });
  const hangupDone = performance.now();
  while (notices.length < 2 && performance.now() - hangupDone < 1000) await sleep(2);
  assert.equal(notices.length, 2, "one changed notice for the caller hang-up");
  const hangupLatency = notices[1] - hangupAt;
  const after = (await local.core.changes(0)).records;
  assert.equal(after[`call:${callId}`], undefined);
  assert.ok(after[`history:${callId}`]);
  assert.ok(hangupLatency < 500, `hang-up notice is prompt (${hangupLatency.toFixed(1)} ms)`);
  console.log(
    `speed2 B measured notice latency: offer ${offerLatency.toFixed(1)} ms, caller hang-up ${hangupLatency.toFixed(1)} ms`,
  );
});

test("speed2 B: two tabs of the same staff person keep their own notice socket and neither takes the other over", async () => {
  const core = new RelayCore({ log: () => {} });
  const room = staffRoomId("agt_maya");
  const one = new FakeWs();
  const two = new FakeWs();
  core.attachBrowser(room, one, browserPayload(room, "agt_maya", "j-tab-1"));
  core.attachBrowser(room, two, browserPayload(room, "agt_maya", "j-tab-2"));
  assert.equal(one.closed, null, "first tab is not replaced by the second");
  assert.equal(two.closed, null);
  assert.equal(one.textSent().length, 0, "staff notice rooms send no initial state");
  assert.equal(two.textSent().length, 0);
  core.notifyChanged(room);
  await sleep(30);
  for (const ws of [one, two]) {
    assert.deepEqual(ws.textSent().filter((m) => m && m.t === "changed"), [{ t: "changed" }]);
  }
});

test("speed2 B: changed staff extraction covers offers, transfers, callbacks, drafts and agents", async () => {
  const { staffForChangedRecords } = await import("../lib/center/change-staff.mjs");
  const offer = staffForChangedRecords([
    { key: "call:c1", before: null, after: { offered_agent_id: "agt_maya", agent_id: null } },
  ]);
  assert.deepEqual(offer.staff, ["agt_maya"]);
  assert.equal(offer.allStaff, false);
  const hangup = staffForChangedRecords([
    {
      key: "history:c1",
      before: { call: { agent_id: "agt_maya", transfer: { to: "agt_luis", target: { id: "agt_priya" } } } },
      after: { call: { agent_id: "agt_maya" } },
    },
  ]);
  assert.deepEqual(hangup.staff.sort(), ["agt_luis", "agt_maya", "agt_priya"]);
  const callback = staffForChangedRecords([
    { key: "callback:k1", before: null, after: { agent_id: "agt_luis" } },
  ]);
  assert.deepEqual(callback.staff, ["agt_luis"]);
  const draft = staffForChangedRecords([{ key: "draft:d1", before: null, after: { agent_id: "agt_maya" } }]);
  assert.deepEqual(draft.staff, ["agt_maya"]);
  const agent = staffForChangedRecords([{ key: "agent:agt_priya", before: null, after: { id: "agt_priya" } }]);
  assert.deepEqual(agent.staff, ["agt_priya"]);
  const global = staffForChangedRecords([{ key: "settings:main", before: null, after: { autoRing: true } }]);
  assert.deepEqual(global.staff, []);
  assert.equal(global.allStaff, true);
});

test("speed2 B: Center tell for changed pages is tell-only and swallows a missing or throwing room", async () => {
  const { tellChangedStaff } = await import("../lib/center/edge/changed-notice.mjs");
  const told = [];
  const binding = (name) => ({
    notifyChanged() {
      told.push(name);
      return Promise.reject(new Error("room down"));
    },
  });
  assert.deepEqual(tellChangedStaff(binding, { staff: ["agt_maya", "agt_maya", "agt_luis"] }), [
    staffRoomId("agt_maya"),
    staffRoomId("agt_luis"),
  ]);
  await sleep(5);
  assert.deepEqual(told, [staffRoomId("agt_maya"), staffRoomId("agt_luis")]);
  assert.deepEqual(tellChangedStaff(null, { staff: ["agt_maya"] }), [staffRoomId("agt_maya")]);
  assert.deepEqual(tellChangedStaff(binding, { staff: [] }), []);
});

test("speed2 B: local Center changes publish a small state changed event for open pages", async () => {
  const { openApp, closeApp } = await import("../lib/center/app.mjs");
  const { MemoryStore } = await import("../lib/center/store.mjs");
  const { subscribe } = await import("../lib/events.mjs");
  const { seedCallRecords } = await import("../lib/center/calls.mjs");
  const store = new MemoryStore({
    records: seedCallRecords({ settings: { autoRing: true, softphone: false, mode: "demo" } }),
  });
  const app = await openApp({ store, start: false });
  const events = [];
  const unsubscribe = subscribe((event) => events.push(event));
  try {
    await app.submit({
      type: "call.setBrowserPresence",
      internal: true,
      agentId: "agt_maya",
      patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now: Date.now(),
    });
    assert.ok(events.some((e) => e.type === "state" && e.reason === "changed"));
  } finally {
    unsubscribe();
    await closeApp();
  }
});

test("speed2 B: staff notice client connects, reacts to changed, retries a close, and stops on a refused token", async () => {
  const { startStaffNotice } = await import("../lib/softphone-client/staff-notice.mjs");
  const sockets = [];
  class FakeSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.closed = null;
      sockets.push(this);
    }
    close(code) {
      this.closed = code;
    }
  }
  const timers = new Map();
  let timerSeq = 0;
  const setTimer = (fn) => {
    const id = ++timerSeq;
    timers.set(id, fn);
    return id;
  };
  const clearTimer = (id) => timers.delete(id);
  const calls = [];
  let fetchStatus = 200;
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (fetchStatus !== 200) {
      return { ok: false, status: fetchStatus, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        url: `ws://relay.test/v1/browser/${encodeURIComponent(staffRoomId("agt_maya"))}`,
        token: `tok-${calls.length}`,
        room: staffRoomId("agt_maya"),
      }),
    };
  };
  const changes = [];
  const notice = startStaffNotice({
    agentId: "agt_maya",
    tab: "tab-1",
    fetchImpl,
    WebSocketCtor: FakeSocket,
    setTimer,
    clearTimer,
    onChanged: () => changes.push(1),
  });
  await sleep(0);
  assert.equal(calls[0].url, "/api/softphone/staff-token");
  assert.deepEqual(calls[0].body, { agentId: "agt_maya", tab: "tab-1" });
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].protocols[0], "ccv1");
  assert.equal(sockets[0].protocols[1], "tok-1");
  sockets[0].onopen();
  sockets[0].onmessage({ data: '{"t":"changed"}' });
  sockets[0].onmessage({ data: '{"t":"pong","at":1}' });
  assert.equal(changes.length, 1);
  sockets[0].onclose();
  const retry = [...timers.values()].at(-1);
  assert.ok(retry, "a closed socket schedules a retry");
  retry();
  await sleep(0);
  assert.equal(sockets.length, 2, "retry opens a fresh socket with a fresh token");
  notice.stop();
  assert.equal(notice.stopped, true);
  assert.equal(sockets[1].closed, 1000);

  fetchStatus = 403;
  const refusedChanges = [];
  const refused = startStaffNotice({
    agentId: "agt_maya",
    tab: "tab-1",
    fetchImpl,
    WebSocketCtor: FakeSocket,
    setTimer,
    clearTimer,
    onChanged: () => refusedChanges.push(1),
  });
  await sleep(0);
  assert.equal(refused.stopped, true, "a refused token stops retrying");
  refused.stop();
});

test("speed2 B: staff notice token route returns a signed staff-room address and refuses guests", async () => {
  const {
    verifyBrowserToken,
    staffRoomId,
  } = await import("../lib/softphone.mjs");
  const { createUserSessionToken: makeSession } = await import("../lib/operator-gate.mjs");
  const { POST: staffTokenPOST } = await import("../app/api/softphone/staff-token/route.js");
  const { closeApp, ensureApp } = await import("../lib/center/app.mjs");
  const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
  const { seedCallRecords } = await import("../lib/center/calls.mjs");
  const saved = {};
  for (const key of [
    "CC_PERSON_LOGIN",
    "CC_SESSION_SECRET",
    "CENTER_URL",
    "CENTER_SECRET",
    "SOFTPHONE_RELAY_URL",
    "SOFTPHONE_RELAY_SECRET",
    "SOFTPHONE",
    "TELNYX_API_KEY",
    "TELNYX_PUBLIC_KEY",
  ]) saved[key] = process.env[key];
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-speed2-staff-token-"));
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  let local;
  try {
    process.env.CC_PERSON_LOGIN = "1";
    process.env.CC_SESSION_SECRET = "speed2-staff-token-secret";
    process.env.SOFTPHONE_RELAY_URL = "https://relay.example.test";
    process.env.SOFTPHONE_RELAY_SECRET = "speed2-relay-secret";
    delete process.env.SOFTPHONE;
    delete process.env.TELNYX_API_KEY;
    delete process.env.TELNYX_PUBLIC_KEY;
    local = await listenLocalCenter({
      file: path.join(dir, "center.json"),
      secret: "speed2-staff-center-secret",
      clock: () => now,
    });
    const records = seedCallRecords({ settings: { autoRing: true, softphone: true, mode: "demo" } });
    records["person:person_staff"] = {
      id: "person_staff",
      username: "staff.admin",
      display_name: "Staff Admin",
      role: "admin",
      staff_id: "agt_maya",
      active: true,
      password_hash: "hash",
      password_salt: "salt",
      must_change_password: false,
      auth_source: "password",
      version: 1,
      created_at: iso(now - 1000),
      updated_at: iso(now - 1000),
    };
    records["session:sess_staff"] = {
      id: "sess_staff",
      user_id: "person_staff",
      created_at: iso(now - 1000),
      expires_at: iso(now + 12 * 60 * 60 * 1000),
      idle_at: iso(now - 1000),
      revoked_at: null,
    };
    await local.core.submit({ type: "app.bootstrap", internal: true, records });
    process.env.CENTER_URL = local.url;
    process.env.CENTER_SECRET = "speed2-staff-center-secret";
    await closeApp();
    await ensureApp();
    const cookie = `cc_access_session=${encodeURIComponent(
      makeSession(
        { sessionId: "sess_staff", expiresAtMs: now + 12 * 60 * 60 * 1000 },
        process.env,
      ),
    )}`;
    const req = (headers = {}) =>
      new Request("http://127.0.0.1:3100/api/softphone/staff-token", {
        method: "POST",
        headers: { host: "127.0.0.1:3100", "content-type": "application/json", ...headers },
        body: JSON.stringify({ agentId: "agt_maya", tab: "tab-1" }),
      });
    let response = await staffTokenPOST(req());
    assert.equal(response.status, 401);
    response = await staffTokenPOST(req({ cookie }));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.room, staffRoomId("agt_maya"));
    assert.equal(body.url, `wss://relay.example.test/v1/browser/${encodeURIComponent(staffRoomId("agt_maya"))}`);
    const verified = verifyBrowserToken(body.token, {
      secret: "speed2-relay-secret",
      room: staffRoomId("agt_maya"),
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.user, "agt_maya");
    assert.equal(verified.payload.tab, "tab-1");
    assert.equal(JSON.stringify(body).includes("speed2-relay-secret"), false);
  } finally {
    await closeApp();
    if (local) await local.stop();
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
