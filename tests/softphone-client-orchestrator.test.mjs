import test from "node:test";
import assert from "node:assert/strict";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import { decodeMediaFrame, encodeMediaFrame, MEDIA_FRAME_BYTES } from "../lib/softphone-client/protocol.mjs";
import {
  MIC_BLOCKED_MESSAGE,
  NO_MIC_MESSAGE,
} from "../lib/softphone-client/audio-engine.mjs";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(check, timeoutMs = 2000, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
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

class FakeSocket {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.binaryType = "blob";
    this.protocol = "ccv1";
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }
  send(data) {
    this.sent.push(data);
  }
  close(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
  }
  accept() {
    this.readyState = 1;
    this.protocol = "ccv1";
    this.onopen?.();
  }
  deliverText(object) {
    this.onmessage?.({ data: JSON.stringify(object) });
  }
  deliverBinary(frame) {
    const copy = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    this.onmessage?.({ data: copy });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
}

function fakeEngine() {
  return {
    active: false,
    muted: false,
    sending: false,
    playing: false,
    destroyed: false,
    failNext: null,
    devices: {
      microphones: [{ id: "mic-1", label: "Headset" }],
      speakers: [{ id: "spk-1", label: "Speakers" }],
    },
    micDeviceId: "mic-1",
    bufferMs: 60,
    stats: { lost: 0 },
    level: 0.25,
    activateCalls: [],
    incoming: [],
    async activate(preferred) {
      this.activateCalls.push(preferred);
      if (this.failNext) {
        const next = this.failNext;
        this.failNext = null;
        return next;
      }
      this.active = true;
      return { ok: true, mic: "granted", message: "" };
    },
    setMuted(on) {
      this.muted = Boolean(on);
      return this.muted;
    },
    startSending() {
      this.sending = true;
    },
    stopSending() {
      this.sending = false;
    },
    startPlayback() {
      this.playing = true;
    },
    stopPlayback() {
      this.playing = false;
    },
    handleIncoming(frame) {
      this.incoming.push(frame);
      return true;
    },
    async chooseMic(id) {
      if (id === "gone") {
        this.micDeviceId = "";
        this.onNotice("That microphone is not available. Using the default microphone.");
        return { ok: true, mic: "granted", fellBack: true, message: "That microphone is not available. Using the default microphone." };
      }
      this.micDeviceId = id;
      this.onNotice("");
      return { ok: true, mic: "granted", fellBack: false, message: "" };
    },
    async chooseSpeaker(id) {
      if (id === "bad") {
        this.onNotice("That speaker could not be used. Using the default speaker.");
        return { ok: false, message: "That speaker could not be used. Using the default speaker." };
      }
      this.onNotice("");
      return { ok: true, message: "" };
    },
    async refreshDevices() {
      return this.devices;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

function world(overrides = {}) {
  const presenceBodies = [];
  const tokenBodies = [];
  const sockets = [];
  const ended = [];
  const state = {
    presenceAnswer: { active: true },
    tokenStatus: 200,
    tokenError: "denied",
  };
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      presenceBodies.push(body);
      if (state.presenceStatus) {
        return { ok: false, status: state.presenceStatus, json: async () => ({}) };
      }
      const answer = body.takeover ? { active: true } : state.presenceAnswer;
      return { ok: true, status: 200, json: async () => answer };
    }
    if (url === "/api/softphone/token") {
      tokenBodies.push(body);
      if (state.tokenStatus !== 200) {
        return { ok: false, status: state.tokenStatus, json: async () => ({ error: state.tokenError }) };
      }
      const n = tokenBodies.length;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: "wss://relay.example/v1/browser/" + body.callId,
          token: "token-" + n,
          room: body.callId,
        }),
      };
    }
    throw new Error("Unexpected request " + url);
  };
  const engine = fakeEngine();
  const sessionStorage =
    overrides.sessionStorage ||
    memoryStorage({ "cc-softphone-tab": "tab-test" });
  const localStorage = overrides.localStorage || memoryStorage();
  const agentId =
    overrides.agentId === undefined ? "agt_maya" : overrides.agentId;
  const client = new SoftphoneClient({
    agentId,
    fetchImpl,
    engine,
    sessionStorage,
    localStorage,
    createSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    onCallEnded: (info) => ended.push(info),
  });
  return { client, engine, state, presenceBodies, tokenBodies, sockets, ended, sessionStorage, localStorage, agentId };
}

test("activate: one click starts the phone, presence reports ready and mic granted", async () => {
  const { client, engine, presenceBodies } = world();
  assert.equal(client.getState().status, "idle");
  assert.equal(client.getState().ready, false);
  const ok = await client.activate();
  assert.equal(ok, true);
  assert.equal(client.getState().status, "ready");
  assert.equal(client.getState().ready, true);
  assert.equal(client.getState().mic, "granted");
  assert.equal(engine.active, true);
  await flush();
  assert.equal(presenceBodies[0].tab, "tab-test");
  assert.equal(presenceBodies[0].agentId, "agt_maya");
  assert.equal(presenceBodies[0].ready, false);
  const last = presenceBodies.at(-1);
  const { epoch: lastEpoch, seq: lastSeq, ...lastRest } = last;
  assert.ok(lastEpoch);
  assert.equal(typeof lastSeq, "number");
  assert.deepEqual(lastRest, {
    tab: "tab-test",
    agentId: "agt_maya",
    ready: true,
    mic: "granted",
  });
  assert.deepEqual(client.getState().devices.microphones[0], { id: "mic-1", label: "Headset" });
  client.destroy();
});

test("activate failures show microphone blocked or no microphone found", async () => {
  const blocked = world();
  blocked.engine.failNext = { ok: false, kind: "denied", mic: "denied", message: MIC_BLOCKED_MESSAGE };
  assert.equal(await blocked.client.activate(), false);
  assert.equal(blocked.client.getState().status, "mic-blocked");
  assert.equal(blocked.client.getState().error, MIC_BLOCKED_MESSAGE);
  await flush();
  assert.equal(blocked.presenceBodies.at(-1).mic, "denied");
  assert.equal(blocked.presenceBodies.at(-1).ready, false);

  // Retry after the person allows the microphone.
  blocked.engine.failNext = null;
  assert.equal(await blocked.client.activate(), true);
  assert.equal(blocked.client.getState().status, "ready");
  assert.equal(blocked.client.getState().error, "");
  blocked.client.destroy();

  const missing = world();
  missing.engine.failNext = { ok: false, kind: "none", mic: "none", message: NO_MIC_MESSAGE };
  assert.equal(await missing.client.activate(), false);
  assert.equal(missing.client.getState().status, "no-mic");
  assert.equal(missing.client.getState().error, NO_MIC_MESSAGE);
  await flush();
  assert.equal(missing.presenceBodies.at(-1).mic, "none");
  missing.client.destroy();
});

test("connect joins the room with a token in the subprotocol and moves sound both ways", async () => {
  const { client, engine, sockets, tokenBodies } = world();
  await client.activate();
  const started = client.connect("call-1");
  assert.equal(client.getState().status, "connecting");
  await started;
  await waitFor(() => sockets.length === 1, 2000, "socket");
  assert.equal(tokenBodies.length, 1);
  assert.deepEqual(tokenBodies[0], {
    callId: "call-1",
    tab: "tab-test",
    agentId: "agt_maya",
  });
  const socket = sockets[0];
  assert.deepEqual(socket.protocols, ["ccv1", "token-1"]);
  assert.equal(socket.url, "wss://relay.example/v1/browser/call-1");
  assert.equal(socket.url.includes("token-1"), false, "token never in the address");

  socket.accept();
  assert.equal(client.getState().status, "connected");
  assert.equal(client.getState().ready, true);
  assert.equal(engine.sending, true);
  assert.equal(engine.playing, true);
  assert.equal(client.getState().callId, "call-1");

  // Capture -> relay frame: 160 PCMU bytes in the contract layout.
  const payload = new Uint8Array(160);
  for (let i = 0; i < 160; i++) payload[i] = (i * 3) & 0xff;
  engine.onMedia(payload, 7, 9000);
  const binary = socket.sent.find((item) => item instanceof Uint8Array);
  assert.ok(binary, "media frame sent");
  assert.equal(binary.length, MEDIA_FRAME_BYTES);
  const decoded = decodeMediaFrame(binary);
  assert.equal(decoded.seq, 7);
  assert.equal(decoded.clockMs, 9000);
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));

  // Relay -> playback: decoded frame handed to the audio engine.
  const incomingPayload = new Uint8Array(160).fill(0x7f);
  const incoming = encodeMediaFrame(33, 12345, incomingPayload);
  socket.deliverBinary(incoming);
  assert.equal(engine.incoming.length, 1);
  assert.equal(engine.incoming[0].seq, 33);
  assert.deepEqual(Array.from(engine.incoming[0].payload), Array.from(incomingPayload));

  // Relay state and pong update the snapshot.
  socket.deliverText({ t: "state", caller: "connected", mode: "talk", peers: [] });
  assert.equal(client.getState().relayState.caller, "connected");
  assert.equal(client.getState().relayState.mode, "talk");
  socket.deliverText({ t: "pong", at: Date.now() - 30 });
  const stats = client.getState().stats;
  assert.ok(stats.rttMs >= 25, "rtt measured");
  assert.equal(stats.bufferMs, 60);
  assert.equal(stats.lost, 0);

  client.disconnect();
  assert.equal(client.getState().status, "ready");
  assert.equal(client.getState().callId, null);
  assert.equal(
    client.getState().lastClose?.state,
    "call-ended",
    "a deliberate hangup is remembered as a close",
  );
  assert.equal(engine.sending, false);
  assert.equal(engine.playing, false);
  assert.equal(socket.readyState, 3);
  assert.equal(client.getState().stats.rttMs, null);
  await flush();
  assert.equal(client.getState().stats.rttMs, null);
  client.destroy();
});

test("dropped socket reconnects with a fresh token and resumes sound", async () => {
  const { client, engine, sockets, tokenBodies } = world();
  await client.activate();
  await client.connect("call-2");
  await waitFor(() => sockets.length === 1, 2000, "first socket");
  sockets[0].accept();
  assert.equal(client.getState().status, "connected");

  sockets[0].drop(1006);
  assert.equal(client.getState().status, "reconnecting");
  assert.equal(engine.sending, false);
  assert.equal(engine.playing, false);

  await waitFor(() => sockets.length === 2, 3000, "second socket");
  assert.equal(tokenBodies.length, 2);
  assert.deepEqual(tokenBodies[1], {
    callId: "call-2",
    tab: "tab-test",
    agentId: "agt_maya",
  });
  assert.deepEqual(sockets[1].protocols, ["ccv1", "token-2"]);
  assert.equal(client.getState().status, "reconnecting");

  sockets[1].accept();
  assert.equal(client.getState().status, "connected");
  assert.equal(engine.sending, true);
  assert.equal(engine.playing, true);
  assert.equal(client.getState().callId, "call-2");
  client.destroy();
});

test("close 4000 ends the call, close 4001 shows other tab and Use it here recovers", async () => {
  const w = world();
  await w.client.activate();
  await w.client.connect("call-3");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  w.sockets[0].accept();

  w.sockets[0].drop(4000);
  assert.equal(w.client.getState().status, "ready");
  assert.equal(w.client.getState().error, "");
  assert.equal(w.client.getState().callId, null);
  assert.equal(w.engine.sending, false);
  assert.equal(w.ended.at(-1).reason, "ended");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(w.sockets.length, 1, "never reconnects after 4xxx");

  await w.client.connect("call-4");
  await waitFor(() => w.sockets.length === 2, 2000, "second call socket");
  w.sockets[1].accept();
  w.sockets[1].drop(4001);
  assert.equal(w.client.getState().status, "other-tab");
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.client.getState().callId, null);
  assert.equal(w.ended.at(-1).reason, "taken_over");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(w.sockets.length, 2, "never reconnects after 4001");

  const took = await w.client.takeOver();
  assert.equal(took, true);
  assert.equal(w.client.getState().status, "ready");
  const takeoverBody = w.presenceBodies.find((body) => body.takeover === true);
  assert.ok(takeoverBody);
  assert.equal(takeoverBody.agentId, "agt_maya");
  w.client.destroy();
});

test("changing the chosen person turns off the old one, starts the new one, and tokens use the new person", async () => {
  const w = world();
  await w.client.activate();
  await flush();
  assert.equal(w.presenceBodies.at(-1).agentId, "agt_maya");
  const before = w.presenceBodies.length;

  await w.client.setAgentId("agt_luis");
  const after = w.presenceBodies.slice(before);
  assert.ok(after.length >= 2);
  const firstEpoch = w.presenceBodies[0].epoch;
  const { epoch: offEpoch, seq: offSeq, ...offRest } = after[0];
  assert.equal(offEpoch, firstEpoch);
  assert.equal(typeof offSeq, "number");
  assert.deepEqual(offRest, {
    tab: "tab-test",
    agentId: "agt_maya",
    ready: false,
    mic: "granted",
  });
  const firstNew = after.findIndex((body) => body.agentId === "agt_luis");
  assert.ok(firstNew > 0, "old person is turned off before the new person starts");
  assert.equal(after[firstNew].ready, false);
  const last = after.at(-1);
  const { epoch: newEpoch, seq: newSeq, ...newRest } = last;
  assert.equal(newEpoch, firstEpoch);
  assert.ok(newSeq > offSeq);
  assert.deepEqual(newRest, {
    tab: "tab-test",
    agentId: "agt_luis",
    ready: true,
    mic: "granted",
  });

  await w.client.connect("call-9");
  await waitFor(() => w.tokenBodies.length === 1, 2000, "token request");
  assert.deepEqual(w.tokenBodies[0], {
    callId: "call-9",
    tab: "tab-test",
    agentId: "agt_luis",
  });
  w.client.destroy();
});

test("agent id chosen before the phone starts is used for presence and tokens", async () => {
  const w = world({ agentId: null });
  const started = await w.client.setAgentId("agt_luis");
  assert.equal(started, undefined);
  assert.equal(w.presenceBodies.length, 0);
  await w.client.activate();
  await flush();
  assert.ok(w.presenceBodies.length >= 2);
  assert.ok(w.presenceBodies.every((body) => body.agentId === "agt_luis"));
  await w.client.connect("call-10");
  await waitFor(() => w.tokenBodies.length === 1, 2000, "token request");
  assert.deepEqual(w.tokenBodies[0], {
    callId: "call-10",
    tab: "tab-test",
    agentId: "agt_luis",
  });
  w.client.destroy();
});

test("reconnect keeps the person the call started with after working as changes", async () => {
  const w = world();
  await w.client.activate();
  await w.client.connect("call-11");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  w.sockets[0].accept();
  assert.equal(w.tokenBodies[0].agentId, "agt_maya");

  await w.client.setAgentId("agt_luis");
  w.sockets[0].drop(1006);
  assert.equal(w.client.getState().status, "reconnecting");
  await waitFor(() => w.sockets.length === 2, 3000, "second socket");
  assert.deepEqual(w.tokenBodies[1], {
    callId: "call-11",
    tab: "tab-test",
    agentId: "agt_maya",
  });
  // New presence still belongs to the new person.
  assert.equal(w.presenceBodies.at(-1).agentId, "agt_luis");
  w.client.destroy();
});

test("token refusal stops connecting and explains what happened", async () => {
  const w = world();
  w.state.tokenStatus = 403;
  await w.client.activate();
  await w.client.connect("call-5");
  await waitFor(() => w.tokenBodies.length === 1, 2000, "token request");
  await waitFor(() => w.client.getState().status === "ready", 2000, "back to ready");
  assert.equal(w.client.getState().error, "You can no longer take this call.");
  assert.equal(w.client.getState().callId, null);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(w.tokenBodies.length, 1, "terminal token refusal does not retry");
  assert.equal(w.sockets.length, 0);
  w.client.destroy();
});

test("another tab answering presence shows other-tab; Use it here takes over", async () => {
  const w = world();
  w.state.presenceAnswer = { active: false, reason: "other_tab" };
  const ok = await w.client.activate();
  assert.equal(ok, true);
  await flush();
  assert.equal(w.client.getState().status, "other-tab");
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.presenceBodies[0].ready, false);

  w.state.presenceAnswer = { active: true };
  const took = await w.client.takeOver();
  assert.equal(took, true);
  assert.equal(w.client.getState().status, "ready");
  assert.equal(w.client.getState().ready, true);
  assert.ok(w.presenceBodies.some((body) => body.takeover === true));
  w.client.destroy();
});

test("mute stops the engine at once, tells the relay, survives reconnect and a same-call reload, and new calls start unmuted", async () => {
  const prefs = memoryStorage();
  const tab = memoryStorage({ "cc-softphone-tab": "tab-test" });
  const first = world({ localStorage: prefs, sessionStorage: tab });
  await first.client.activate();
  await first.client.connect("call-6");
  await waitFor(() => first.sockets.length === 1, 2000, "socket");
  const socket = first.sockets[0];
  socket.accept();
  first.client.setMuted(true);
  assert.equal(first.engine.muted, true);
  assert.equal(first.client.getState().muted, true);
  assert.ok(socket.sent.includes(JSON.stringify({ t: "mute", on: true })));
  // Mute is remembered per tab and per call, never as a browser preference.
  assert.equal(prefs.getItem("cc-softphone-muted"), null);
  assert.deepEqual(JSON.parse(tab.getItem("cc-softphone-call-mute")), {
    callId: "call-6",
    muted: true,
  });

  // Reconnect on the same call replays mute.
  socket.drop(1006);
  await waitFor(() => first.sockets.length === 2, 3000, "reconnected socket");
  const second = first.sockets[1];
  second.accept();
  assert.ok(second.sent.includes(JSON.stringify({ t: "mute", on: true })));

  // A fresh page (reload) that rejoins the same call keeps mute, and mute is
  // the first thing the new relay socket hears.
  const reloaded = world({ localStorage: prefs, sessionStorage: tab });
  assert.equal(reloaded.client.getState().muted, false);
  reloaded.client.setActiveCall("call-6");
  await waitFor(() => reloaded.sockets.length === 1, 2000, "reloaded socket");
  assert.equal(reloaded.client.getState().muted, true);
  assert.equal(reloaded.engine.muted, true);
  reloaded.sockets[0].accept();
  assert.equal(
    reloaded.sockets[0].sent[0],
    JSON.stringify({ t: "mute", on: true }),
  );
  reloaded.client.setMuted(false);
  assert.equal(reloaded.engine.muted, false);
  assert.equal(reloaded.client.getState().muted, false);
  assert.ok(reloaded.sockets[0].sent.includes(JSON.stringify({ t: "mute", on: true })));
  assert.ok(reloaded.sockets[0].sent.includes(JSON.stringify({ t: "mute", on: false })));
  // A new call always starts unmuted.
  reloaded.client.disconnect();
  await reloaded.client.connect("call-7");
  await waitFor(() => reloaded.sockets.length === 2, 2000, "new call socket");
  reloaded.sockets[1].accept();
  assert.equal(reloaded.client.getState().muted, false);
  assert.equal(reloaded.engine.muted, false);
  assert.equal(reloaded.sockets[1].sent.includes(JSON.stringify({ t: "mute", on: true })), false);
  reloaded.client.destroy();

  // A new call on the same client always starts unmuted.
  first.client.disconnect();
  await first.client.connect("call-new");
  await waitFor(() => first.sockets.length === 3, 2000, "new call socket");
  const third = first.sockets[2];
  third.accept();
  assert.equal(first.client.getState().muted, false);
  assert.equal(first.engine.muted, false);
  assert.equal(third.sent.includes(JSON.stringify({ t: "mute", on: true })), false);
  first.client.destroy();

  // A fresh page that ignores an old stored muted preference starts unmuted.
  const stalePrefs = memoryStorage({ "cc-softphone-muted": "1" });
  const fresh = world({ localStorage: stalePrefs });
  assert.equal(fresh.client.getState().muted, false);
  assert.equal(fresh.engine.muted, false);
  await fresh.client.activate();
  await fresh.client.connect("call-8");
  await waitFor(() => fresh.sockets.length === 1, 2000, "fresh socket");
  fresh.sockets[0].accept();
  assert.equal(fresh.sockets[0].sent.includes(JSON.stringify({ t: "mute", on: true })), false);
  assert.equal(fresh.client.getState().muted, false);
  fresh.client.destroy();
});

test("device choice is remembered and an unavailable choice falls back with a notice", async () => {
  const prefs = memoryStorage();
  const w = world({ localStorage: prefs });
  await w.client.activate();
  await w.client.chooseMic("mic-2");
  assert.equal(w.client.getState().selectedMic, "mic-2");
  assert.equal(prefs.getItem("cc-softphone-mic"), "mic-2");

  const fallback = await w.client.chooseMic("gone");
  assert.equal(fallback.fellBack, true);
  assert.equal(w.client.getState().selectedMic, "");
  assert.equal(prefs.getItem("cc-softphone-mic"), null);
  assert.match(w.client.getState().notice, /default microphone/i);

  const speaker = await w.client.chooseSpeaker("spk-2");
  assert.equal(speaker.ok, true);
  assert.equal(w.client.getState().selectedSpeaker, "spk-2");
  assert.equal(prefs.getItem("cc-softphone-speaker"), "spk-2");
  const badSpeaker = await w.client.chooseSpeaker("bad");
  assert.equal(badSpeaker.ok, false);
  assert.equal(w.client.getState().selectedSpeaker, "");
  assert.match(w.client.getState().notice, /default speaker/i);
  w.client.destroy();
});

test("relay bye ends the call and relay state is exposed to the lead", async () => {
  const w = world();
  await w.client.activate();
  await w.client.connect("call-8");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  w.sockets[0].accept();
  w.sockets[0].deliverText({ t: "state", caller: "connected", mode: "talk", peers: [{ user: "u2", name: "Luis" }] });
  assert.equal(w.client.getState().relayState.peers.length, 1);
  w.sockets[0].deliverText({ t: "bye", reason: "ended" });
  assert.equal(w.client.getState().status, "ready");
  assert.equal(w.client.getState().callId, null);
  assert.equal(w.ended.at(-1).reason, "ended");
  w.client.destroy();
});
