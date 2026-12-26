import test from "node:test";
import assert from "node:assert/strict";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import { LocalHold, createLocalHold, HOLD_RESUME_CAP_MS } from "../lib/softphone-client/local-hold.mjs";
import { encodeMediaFrame } from "../lib/softphone-client/protocol.mjs";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(check, timeoutMs = 3000, label = "condition") {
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
    devices: {
      microphones: [{ id: "mic-1", label: "Headset" }],
      speakers: [{ id: "spk-1", label: "Speakers" }],
    },
    micDeviceId: "mic-1",
    bufferMs: 60,
    stats: { lost: 0 },
    level: 0.25,
    incoming: [],
    onMedia: null,
    async activate() {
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
    capture(payload = new Uint8Array(160)) {
      this.onMedia?.(payload, 7, 1234);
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
  const tokenBodies = [];
  const sockets = [];
  const ended = [];
  const state = {
    tokenStatus: overrides.tokenStatus ?? 200,
  };
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      return { ok: true, status: 200, json: async () => ({ active: true }) };
    }
    if (url === "/api/softphone/token") {
      tokenBodies.push(body);
      if (state.tokenStatus !== 200) {
        return {
          ok: false,
          status: state.tokenStatus,
          json: async () => ({ error: "denied" }),
        };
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
    overrides.sessionStorage || memoryStorage({ "cc-softphone-tab": "tab-test" });
  const localStorage = overrides.localStorage || memoryStorage();
  const agentId = overrides.agentId === undefined ? "agt_maya" : overrides.agentId;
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
  return { client, engine, state, tokenBodies, sockets, ended, sessionStorage, localStorage };
}

function textFrames(socket) {
  return socket.sent.filter((item) => typeof item === "string");
}
function binaryFrames(socket) {
  return socket.sent.filter((item) => item instanceof Uint8Array);
}
function lastMute(socket) {
  const messages = textFrames(socket)
    .map((text) => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })
    .filter((message) => message?.t === "mute");
  return messages.at(-1)?.on;
}

async function connectedWorld(overrides = {}) {
  const w = world(overrides);
  await w.client.activate();
  await w.client.connect(overrides.callId || "call-hold");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  const socket = w.sockets[0];
  socket.accept();
  return { ...w, socket };
}

test("LocalHold controller: hold is immediate, resume waits for server bridged and relay off hold, capped at 5 s", () => {
  const ctl = createLocalHold();
  assert.ok(ctl instanceof LocalHold);
  assert.equal(ctl.localHold, false);

  // Hold pressed: local silence starts at once, before any server reply.
  assert.equal(ctl.pressHold(), true);
  assert.equal(ctl.localHold, true);
  // A failed hold request is undone only when the server does not say held.
  assert.equal(ctl.holdRequestFailed(), false);
  assert.equal(ctl.localHold, false);

  // While the server says held, a failed Resume request keeps silence.
  assert.equal(ctl.setServer(true, false, 100), true);
  assert.equal(ctl.holdRequestFailed(), true);
  // Resume: server says bridged but relay still says hold -> stay silent.
  assert.equal(ctl.setRelayMode("hold", 200), true);
  assert.equal(ctl.setServer(false, true, 1000), true);
  assert.equal(ctl.waiting, true);
  assert.equal(ctl.waitStartedAt, 1000);
  assert.equal(ctl.setRelayMode("talk", 1500), false);
  assert.equal(ctl.waiting, false);
  assert.equal(ctl.expire(9000), false);

  // Relay stops saying hold first: clears as soon as the server says bridged.
  ctl.reset();
  assert.equal(ctl.pressHold(), true);
  assert.equal(ctl.setServer(true, false, 100), true);
  assert.equal(ctl.setRelayMode("hold", 200), true);
  assert.equal(ctl.setServer(false, true, 1000), true);
  assert.equal(ctl.waiting, true);
  assert.equal(ctl.setRelayMode("talk", 1000), false);

  // Server bridges after relay already shows talk: clears immediately.
  ctl.reset();
  ctl.setRelayMode("talk", 10);
  assert.equal(ctl.pressHold(), true);
  assert.equal(ctl.setServer(false, true, 1000), false);
  assert.equal(ctl.waiting, false);

  // Five second cap so the phone can never stay silent for good.
  ctl.reset();
  ctl.setRelayMode("hold", 10);
  assert.equal(ctl.pressHold(), true);
  assert.equal(ctl.setServer(false, true, 1000), true);
  assert.equal(ctl.waiting, true);
  assert.equal(ctl.expire(1000 + HOLD_RESUME_CAP_MS - 1), false);
  assert.equal(ctl.localHold, true);
  assert.equal(ctl.expire(1000 + HOLD_RESUME_CAP_MS), true);
  assert.equal(ctl.localHold, false);
  assert.equal(ctl.waiting, false);
  assert.equal(ctl.expire(20000), false);

  // A supervisor or another tab changing hold follows the server state.
  ctl.reset();
  assert.equal(ctl.setRelayMode("hold", 1), false);
  assert.equal(ctl.setServer(true, false, 50), true);
  assert.equal(ctl.setServer(false, true, 100), true);
  assert.equal(ctl.setRelayMode("talk", 120), false);
  ctl.reset();
  assert.equal(ctl.localHold, false);
  assert.equal(ctl.serverHeld, false);
  assert.equal(ctl.waiting, false);
});

test("setLocalHold silences mic and playback at once, tells the relay, and keeps mute separate in every order", async () => {
  const { client, engine, socket, sessionStorage, tokenBodies } = await connectedWorld();
  assert.ok(tokenBodies.length === 1);
  assert.equal(engine.sending, true);
  assert.equal(engine.playing, true);
  assert.equal(engine.muted, false);

  // Local hold on its own never writes the saved per-call mute.
  client.setLocalHold(true);
  assert.equal(sessionStorage.getItem("cc-softphone-call-mute"), null);
  client.setLocalHold(false);
  assert.equal(sessionStorage.getItem("cc-softphone-call-mute"), null);

  // Mute, then Hold, then Resume: still muted.
  client.setMuted(true);
  assert.equal(engine.muted, true);
  assert.equal(lastMute(socket), true);
  assert.deepEqual(JSON.parse(sessionStorage.getItem("cc-softphone-call-mute")), {
    callId: "call-hold",
    muted: true,
  });

  // Hold silences this browser at once and tells the relay.
  assert.equal(client.setLocalHold(true), true);
  assert.equal(client.getState().localHold, true);
  assert.equal(engine.muted, true);
  assert.equal(engine.playing, false);
  assert.equal(lastMute(socket), true);
  // Incoming sound from the relay is dropped while held.
  const incomingBefore = engine.incoming.length;
  socket.deliverBinary(encodeMediaFrame(1, 100, new Uint8Array(160)));
  assert.equal(engine.incoming.length, incomingBefore);
  // Capture frames are dropped too while held.
  const binaryBefore = binaryFrames(socket).length;
  engine.capture(new Uint8Array(160));
  assert.equal(binaryFrames(socket).length, binaryBefore);

  // Resume: playback starts, but mute keeps the mic off and the relay told.
  assert.equal(client.setLocalHold(false), false);
  assert.equal(client.getState().localHold, false);
  assert.equal(engine.playing, true);
  assert.equal(engine.muted, true);
  assert.equal(lastMute(socket), true);
  assert.equal(client.getState().muted, true);
  assert.deepEqual(JSON.parse(sessionStorage.getItem("cc-softphone-call-mute")), {
    callId: "call-hold",
    muted: true,
  });
  // Capture works again, and when muted the engine gate still blocks it.
  engine.capture(new Uint8Array(160));
  assert.equal(binaryFrames(socket).length, binaryBefore);

  // Hold, Unmute while held, Resume: not muted after resume.
  client.setLocalHold(true);
  assert.equal(engine.playing, false);
  assert.equal(client.setMuted(false), false);
  // Local hold keeps the mic and relay silent even though mute was cleared.
  assert.equal(engine.muted, true);
  assert.equal(lastMute(socket), true);
  engine.capture(new Uint8Array(160));
  assert.equal(binaryFrames(socket).length, binaryBefore);
  client.setLocalHold(false);
  assert.equal(engine.muted, false);
  assert.equal(engine.playing, true);
  assert.equal(lastMute(socket), false);
  assert.equal(client.getState().muted, false);
  assert.deepEqual(JSON.parse(sessionStorage.getItem("cc-softphone-call-mute")), {
    callId: "call-hold",
    muted: false,
  });
  // Unmuted capture now reaches the relay socket.
  engine.capture(new Uint8Array(160));
  assert.equal(binaryFrames(socket).length, binaryBefore + 1);

  // Local hold after that still leaves the saved per-call mute untouched.
  client.setLocalHold(true);
  assert.deepEqual(JSON.parse(sessionStorage.getItem("cc-softphone-call-mute")), {
    callId: "call-hold",
    muted: false,
  });
  client.setLocalHold(false);
  assert.equal(client.getState().muted, false);

  client.destroy();
});

test("local hold before and across connect and reconnect keeps sound off until resume", async () => {
  const w = world();
  await w.client.activate();
  w.client.setLocalHold(true);
  assert.equal(w.client.getState().localHold, true);
  assert.equal(w.engine.muted, true);
  await w.client.connect("call-warm");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  const socket = w.sockets[0];
  socket.accept();
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.engine.muted, true);
  assert.equal(w.engine.playing, false);
  assert.equal(w.engine.sending, true);
  assert.equal(socket.sent[0], JSON.stringify({ t: "mute", on: true }));
  assert.equal(binaryFrames(socket).length, 0);
  socket.deliverBinary(encodeMediaFrame(1, 50, new Uint8Array(160)));
  assert.equal(w.engine.incoming.length, 0);

  // Reconnect while held: the new socket hears mute first and stays quiet.
  socket.drop(1006);
  await waitFor(() => w.sockets.length === 2, 3000, "reconnected socket");
  const second = w.sockets[1];
  second.accept();
  assert.equal(w.client.getState().status, "connected");
  assert.equal(second.sent[0], JSON.stringify({ t: "mute", on: true }));
  assert.equal(w.engine.muted, true);
  assert.equal(w.engine.playing, false);
  assert.equal(w.engine.sending, true);
  assert.equal(binaryFrames(second).length, 0);
  second.deliverBinary(encodeMediaFrame(2, 100, new Uint8Array(160)));
  assert.equal(w.engine.incoming.length, 0);

  // Resume after reconnect brings playback and capture back.
  w.client.setLocalHold(false);
  assert.equal(w.engine.playing, true);
  assert.equal(w.engine.muted, false);
  assert.equal(lastMute(second), false);
  w.engine.capture(new Uint8Array(160));
  assert.equal(binaryFrames(second).length, 1);
  w.client.destroy();
});

test("local hold with mute survives reconnect and keeps the relay told muted", async () => {
  const { client, engine, sockets, socket } = await connectedWorld({ callId: "call-mute-reconnect" });
  client.setMuted(true);
  client.setLocalHold(true);
  socket.drop(1006);
  await waitFor(() => sockets.length === 2, 3000, "reconnected socket");
  const second = sockets[1];
  second.accept();
  assert.equal(second.sent[0], JSON.stringify({ t: "mute", on: true }));
  assert.equal(engine.muted, true);
  assert.equal(engine.playing, false);
  assert.equal(client.getState().muted, true);
  assert.equal(client.getState().localHold, true);
  client.setLocalHold(false);
  assert.equal(engine.muted, true);
  assert.equal(engine.playing, true);
  assert.equal(lastMute(second), true);
  client.setMuted(false);
  assert.equal(engine.muted, false);
  assert.equal(lastMute(second), false);
  client.destroy();
});

test("local hold clears on call end, disconnect, take-over, and when a different call starts", async () => {
  // Disconnect.
  {
    const { client, engine } = await connectedWorld({ callId: "call-disconnect" });
    client.setLocalHold(true);
    assert.equal(client.getState().localHold, true);
    client.disconnect();
    assert.equal(client.getState().localHold, false);
    assert.equal(client.getState().muted, false);
    assert.equal(engine.muted, false);
    assert.equal(engine.playing, false);
    client.destroy();
  }
  // Call ended from the relay.
  {
    const { client, engine, socket, ended } = await connectedWorld({ callId: "call-ended" });
    client.setLocalHold(true);
    socket.deliverText({ t: "bye", reason: "ended" });
    assert.equal(client.getState().localHold, false);
    assert.equal(client.getState().muted, false);
    assert.equal(engine.muted, false);
    assert.equal(engine.playing, false);
    assert.equal(ended.length, 1);
    client.destroy();
  }
  // Taken over by another tab.
  {
    const { client, engine, socket } = await connectedWorld({ callId: "call-takeover" });
    client.setLocalHold(true);
    socket.drop(4001);
    assert.equal(client.getState().status, "other-tab");
    assert.equal(client.getState().localHold, false);
    assert.equal(client.getState().muted, false);
    assert.equal(engine.muted, false);
    assert.equal(engine.playing, false);
    client.destroy();
  }
  // A new call starts unmuted and not locally held.
  {
    const { client, engine, sockets, socket } = await connectedWorld({ callId: "call-old" });
    client.setLocalHold(true);
    await client.connect("call-new");
    await waitFor(() => sockets.length === 2, 2000, "new call socket");
    const next = sockets[1];
    assert.equal(client.getState().localHold, false);
    assert.equal(client.getState().muted, false);
    assert.equal(engine.muted, false);
    next.accept();
    assert.equal(next.sent.includes(JSON.stringify({ t: "mute", on: true })), false);
    assert.equal(engine.playing, true);
    client.destroy();
    assert.equal(socket.readyState, 3);
  }
  // A terminal token refusal during reconnect also clears local hold.
  {
    const { client, engine, state, socket } = await connectedWorld({ callId: "call-refuse" });
    client.setLocalHold(true);
    state.tokenStatus = 401;
    socket.drop(1006);
    await waitFor(() => client.getState().localHold === false, 2500, "terminal token resets local hold");
    assert.equal(client.getState().muted, false);
    assert.equal(engine.muted, false);
    assert.match(client.getState().error, /session ended/i);
    client.destroy();
  }
});

test("reload while held comes back quiet, and Resume keeps whatever mute says", async () => {
  // Reload while held, not muted.
  {
    const prefs = memoryStorage();
    const tab = memoryStorage({ "cc-softphone-tab": "tab-test" });
    const first = world({ localStorage: prefs, sessionStorage: tab });
    await first.client.activate();
    await first.client.connect("call-reload-hold");
    await waitFor(() => first.sockets.length === 1, 2000, "first socket");
    first.sockets[0].accept();
    first.client.setLocalHold(true);
    first.client.destroy();

    const reloaded = world({ localStorage: prefs, sessionStorage: tab });
    // The call bar asks for local hold before the hook has built the client.
    reloaded.client.setLocalHold(true);
    assert.equal(reloaded.client.getState().localHold, true);
    assert.equal(reloaded.engine.muted, true);
    assert.equal(reloaded.client.setActiveCall("call-reload-hold"), true);
    await waitFor(() => reloaded.sockets.length === 1, 2500, "reloaded socket");
    const socket = reloaded.sockets[0];
    assert.equal(reloaded.engine.muted, true);
    assert.equal(reloaded.engine.playing, false);
    socket.accept();
    assert.equal(reloaded.client.getState().status, "connected");
    assert.equal(socket.sent[0], JSON.stringify({ t: "mute", on: true }));
    assert.equal(reloaded.engine.muted, true);
    assert.equal(reloaded.engine.playing, false);
    socket.deliverBinary(encodeMediaFrame(1, 20, new Uint8Array(160)));
    assert.equal(reloaded.engine.incoming.length, 0);
    reloaded.engine.capture(new Uint8Array(160));
    assert.equal(binaryFrames(socket).length, 0);

    reloaded.client.setLocalHold(false);
    assert.equal(reloaded.engine.muted, false);
    assert.equal(reloaded.engine.playing, true);
    assert.equal(lastMute(socket), false);
    assert.equal(reloaded.client.getState().muted, false);
    reloaded.client.destroy();
  }

  // Reload while held and muted.
  {
    const prefs = memoryStorage();
    const tab = memoryStorage({ "cc-softphone-tab": "tab-test" });
    const first = world({ localStorage: prefs, sessionStorage: tab });
    await first.client.activate();
    await first.client.connect("call-reload-both");
    await waitFor(() => first.sockets.length === 1, 2000, "first socket");
    first.sockets[0].accept();
    first.client.setMuted(true);
    first.client.setLocalHold(true);
    first.client.destroy();

    const reloaded = world({ localStorage: prefs, sessionStorage: tab });
    reloaded.client.setLocalHold(true);
    assert.equal(reloaded.client.setActiveCall("call-reload-both"), true);
    await waitFor(() => reloaded.sockets.length === 1, 2500, "reloaded socket");
    const socket = reloaded.sockets[0];
    assert.equal(reloaded.client.getState().muted, true);
    assert.equal(reloaded.engine.muted, true);
    socket.accept();
    assert.equal(socket.sent[0], JSON.stringify({ t: "mute", on: true }));
    assert.equal(reloaded.engine.muted, true);
    assert.equal(reloaded.engine.playing, false);
    reloaded.engine.capture(new Uint8Array(160));
    assert.equal(binaryFrames(socket).length, 0);

    reloaded.client.setLocalHold(false);
    assert.equal(reloaded.client.getState().localHold, false);
    assert.equal(reloaded.client.getState().muted, true);
    assert.equal(reloaded.engine.playing, true);
    assert.equal(reloaded.engine.muted, true);
    assert.equal(lastMute(socket), true);
    reloaded.engine.capture(new Uint8Array(160));
    assert.equal(binaryFrames(socket).length, 0);

    reloaded.client.setMuted(false);
    assert.equal(reloaded.engine.muted, false);
    assert.equal(lastMute(socket), false);
    reloaded.engine.capture(new Uint8Array(160));
    assert.equal(binaryFrames(socket).length, 1);
    reloaded.client.destroy();
  }
});

test("Hold failure notice: the call comes back bridged, local hold lifts, and mic and speaker work again without a press", async () => {
  const { client, engine } = await connectedWorld();
  const ctl = createLocalHold();
  assert.equal(engine.muted, false);
  assert.equal(engine.playing, true);
  // Page presses Hold: local hold silences microphone and speaker at once.
  client.setLocalHold(true);
  ctl.pressHold();
  assert.equal(engine.muted, true, "microphone silenced at press");
  assert.equal(engine.playing, false, "speaker silenced at press");
  assert.equal(client.localHold, true);
  // Server saved held in one save, then the row fails for good and state returns
  // bridged with a changed notice; relay is talk and has no hold for Maya.
  ctl.setRelayMode("talk", 100);
  const lifted = !ctl.setServer(false, true, 200);
  assert.equal(lifted, true, "controller lifts local hold from the restored state");
  // CallBar applies the controller result without another press.
  client.setLocalHold(ctl.localHold);
  assert.equal(client.localHold, false);
  assert.equal(engine.muted, false, "microphone works again without a press");
  assert.equal(engine.playing, true, "speaker works again without a press");
  assert.equal(engine.sending, true, "capture is running again");
  client.destroy();
});
