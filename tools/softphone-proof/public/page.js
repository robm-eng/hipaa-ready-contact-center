// Proof page: microphone -> AudioWorklet capture -> WebSocket -> relay -> Telnyx,
// and Telnyx -> relay -> WebSocket -> AudioWorklet playback.
const hashParams = new URLSearchParams(location.hash.replace(/^#/, ""));
const roomId = hashParams.get("room") || "";
const token = hashParams.get("token") || "";
let txSeq = 0;

const statusEl = document.getElementById("status");
const muteBtn = document.getElementById("muteBtn");
const levelEl = document.getElementById("level");
const errorsEl = document.getElementById("errors");

const state = {
  roomId,
  openedAt: Date.now(),
  ready: false,
  wsOpen: false,
  wsOpenAt: null,
  wsCloseCode: null,
  wsClosedAt: null,
  wsProtocol: null,
  lastState: null,
  bye: null,
  firstRxAt: null,
  firstPlayAt: null,
  firstTxAt: null,
  rxCount: 0,
  txCount: 0,
  rxLenHist: {},
  rxWireLenHist: {},
  txLenHist: {},
  muted: false,
  muteClickAt: null,
  lastTxAtBeforeMute: null,
  txBeforeMute: 0,
  framesAfterMuteClick: 0,
  unmuteAt: null,
  firstTxAfterUnmuteAt: null,
  unmuteToTxMs: null,
  framesWhileMuted: 0,
  pingRttsMs: [],
  stalls: [],
  events: [],
  errors: [],
  rxFrames: [],
  txFrames: [],
  captureConstraints: null,
  trackSettings: null,
  lastPlaybackStats: null,
  syntax: {},
};

let audioCtx = null;
let captureNode = null;
let playbackNode = null;
let ws = null;
let pingSeq = 0;
let statsSeq = 0;
const pendingPings = new Map();
const pendingStats = new Map();
let statsReqId = 0;

function note(msg) {
  state.events.push({ at: Date.now(), msg });
  if (state.events.length > 500) state.events.shift();
  statusEl.textContent = msg;
}

function addError(msg) {
  state.errors.push(String(msg));
  errorsEl.textContent = state.errors.join("\n");
}

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function worst(arr) {
  if (!arr.length) return null;
  return Math.max(...arr);
}
function percentile(arr, p) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

function updateMuteButton() {
  muteBtn.textContent = state.muted ? "Unmute" : "Mute";
  levelEl.textContent = state.muted ? "Microphone muted (browser)" : "";
}

function setMuted(want) {
  const next = Boolean(want);
  if (next === state.muted) return { ok: true, muted: state.muted };
  if (!ws || ws.readyState !== WebSocket.OPEN) return { ok: false, error: "ws_not_open" };
  const now = performance.now();
  if (next) {
    state.muted = true;
    state.muteClickAt = now;
    state.txBeforeMute = state.txCount;
    state.lastTxAtBeforeMute = state.lastTxSentPerf != null ? state.lastTxSentPerf : null;
    state.framesAfterMuteClick = 0;
    state.framesWhileMuted = 0;
    ws.send(JSON.stringify({ t: "mute", on: true }));
  } else {
    state.muted = false;
    state.unmuteAt = now;
    state.firstTxAfterUnmuteAt = null;
    state.unmuteToTxMs = null;
    ws.send(JSON.stringify({ t: "mute", on: false }));
  }
  updateMuteButton();
  return { ok: true, muted: state.muted, atPerf: now };
}

function sendPing() {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error("ws_not_open")); return; }
    const id = ++pingSeq;
    const at = Date.now() + (id % 1000);
    const t0 = performance.now();
    pendingPings.set(at, { resolve, t0 });
    ws.send(JSON.stringify({ t: "ping", at }));
    setTimeout(() => {
      if (pendingPings.has(at)) {
        pendingPings.delete(at);
        reject(new Error("ping_timeout"));
      }
    }, 3000);
  });
}

async function pingRun(count = 20, gapMs = 50) {
  const rtts = [];
  for (let i = 0; i < count; i++) {
    try {
      const rtt = await sendPing();
      rtts.push(rtt);
      state.pingRttsMs.push(rtt);
    } catch (e) {
      state.errors.push("ping: " + String(e.message || e));
    }
    if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
  }
  return { count: rtts.length, rttsMs: rtts.map((x) => Number(x.toFixed(2))), medianMs: median(rtts), p95Ms: percentile(rtts, 0.95), worstMs: worst(rtts) };
}

function requestStats() {
  return new Promise((resolve, reject) => {
    if (!playbackNode) { reject(new Error("playback_not_ready")); return; }
    const id = ++statsReqId;
    pendingStats.set(id, { resolve, reject });
    playbackNode.port.postMessage({ type: "stats", id });
    setTimeout(() => {
      if (pendingStats.has(id)) {
        pendingStats.delete(id);
        reject(new Error("stats_timeout"));
      }
    }, 3000);
  });
}

async function resetStats() {
  if (playbackNode) playbackNode.port.postMessage({ type: "resetStats" });
  state.pingRttsMs = [];
  state.stalls = [];
  await new Promise((r) => setTimeout(r, 30));
}

function stall(ms) {
  if (!playbackNode) return false;
  playbackNode.port.postMessage({ type: "stall", ms });
  state.stalls.push({ at: Date.now(), ms });
  return true;
}

function toBase64(bytes) {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

function dumpAudio(kind) {
  const arr = kind === "tx" ? state.txFrames : state.rxFrames;
  let total = 0;
  for (const f of arr) total += f.length;
  const all = new Uint8Array(total);
  let off = 0;
  for (const f of arr) { all.set(f, off); off += f.length; }
  return toBase64(all);
}

function clearAudioBuffers() {
  state.rxFrames = [];
  state.txFrames = [];
}

async function init() {
  if (!roomId || !token) {
    addError("missing room or token");
    note("invalid page parameters");
    return;
  }
  note("requesting microphone");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const track = stream.getAudioTracks()[0];
  state.captureConstraints = track && track.getConstraints ? track.getConstraints() : null;
  state.trackSettings = track && track.getSettings ? track.getSettings() : null;
  note("microphone ready; starting audio");
  audioCtx = new AudioContext();
  await audioCtx.resume();
  await audioCtx.audioWorklet.addModule("/capture-worklet.js");
  await audioCtx.audioWorklet.addModule("/playback-worklet.js");

  const src = audioCtx.createMediaStreamSource(stream);
  captureNode = new AudioWorkletNode(audioCtx, "capture-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  const zero = audioCtx.createGain();
  zero.gain.value = 0;
  src.connect(captureNode);
  captureNode.connect(zero);
  zero.connect(audioCtx.destination);

  playbackNode = new AudioWorkletNode(audioCtx, "playback-processor", {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  playbackNode.connect(audioCtx.destination);

  playbackNode.port.onmessage = (e) => {
    const m = e.data;
    if (!m || typeof m !== "object") return;
    if (m.type === "statsResult") {
      const p = pendingStats.get(m.id);
      if (p) {
        pendingStats.delete(m.id);
        state.lastPlaybackStats = m.stats;
        p.resolve(m.stats);
      }
    } else if (m.type === "playing" && !state.firstPlayAt) {
      state.firstPlayAt = m.wall;
    }
  };

  captureNode.port.onmessage = (e) => {
    const m = e.data;
    if (!m || m.type !== "frame") return;
    const bytes = m.data instanceof Uint8Array ? m.data : new Uint8Array(m.data);
    const nowPerf = performance.now();
    if (state.muted) {
      state.framesWhileMuted += 1;
      if (state.muteClickAt != null) state.framesAfterMuteClick += 1;
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (bytes.length !== 160) return;
    const frame = new Uint8Array(168);
    frame[0] = 1;
    frame[1] = 0;
    txSeq = (txSeq + 1) & 0xffff;
    const dv = new DataView(frame.buffer);
    dv.setUint16(2, txSeq, false);
    dv.setUint32(4, Date.now() >>> 0, false);
    frame.set(bytes, 8);
    try {
      ws.send(frame);
    } catch (err) {
      state.errors.push("tx_send: " + String(err.message || err).slice(0, 80));
      return;
    }
    state.txCount += 1;
    state.lastTxSentPerf = nowPerf;
    if (!state.firstTxAt) state.firstTxAt = Date.now();
    state.txLenHist[frame.length] = (state.txLenHist[frame.length] || 0) + 1;
    state.txFrames.push(bytes.slice());
    if (state.unmuteAt != null && state.firstTxAfterUnmuteAt == null) {
      state.firstTxAfterUnmuteAt = nowPerf;
      state.unmuteToTxMs = Number((nowPerf - state.unmuteAt).toFixed(2));
    }
  };

  const relayOverride = hashParams.get("relay") || "";
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const relayBase = relayOverride ? relayOverride.replace(/\/+$/, "") : `${proto}//${location.host}`;
  const wsUrl = `${relayBase}/v1/browser/${encodeURIComponent(roomId)}`;
  note("connecting");
  ws = new WebSocket(wsUrl, ["ccv1", token]);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    state.wsOpen = true;
    state.wsOpenAt = Date.now();
    state.wsProtocol = ws.protocol;
    state.ready = true;
    note("connected");
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === "pong") {
        const p = pendingPings.get(m.at);
        if (p) {
          pendingPings.delete(m.at);
          const rtt = performance.now() - p.t0;
          p.resolve(rtt);
        }
      } else if (m.t === "state") {
        state.lastState = m;
      } else if (m.t === "bye") {
        state.bye = m.reason || "bye";
        state.events.push({ at: Date.now(), msg: "bye:" + state.bye });
      }
      return;
    }
    const raw = new Uint8Array(ev.data);
    state.rxWireLenHist[raw.length] = (state.rxWireLenHist[raw.length] || 0) + 1;
    if (raw.length < 168 || raw[0] !== 1) { state.errors.push("bad_rx_frame_len_" + raw.length); return; }
    const bytes = raw.slice(8, 168);
    if (!state.firstRxAt) state.firstRxAt = Date.now();
    state.rxCount += 1;
    state.rxLenHist[bytes.length] = (state.rxLenHist[bytes.length] || 0) + 1;
    state.rxFrames.push(bytes.slice());
    if (playbackNode) {
      try { playbackNode.port.postMessage({ type: "frame", data: bytes }); } catch { /* ignore */ }
    }
  };
  ws.onclose = (ev) => {
    state.wsOpen = false;
    state.wsCloseCode = ev.code;
    state.wsClosedAt = Date.now();
    note("disconnected (" + ev.code + ")");
  };
  ws.onerror = () => {
    state.errors.push("ws_error");
    note("connection error");
  };
}

muteBtn.addEventListener("click", () => setMuted(!state.muted));

window.__proof = {
  ready: () => state.ready,
  state: () => ({
    roomId: state.roomId,
    openedAt: state.openedAt,
    ready: state.ready,
    wsOpen: state.wsOpen,
    wsOpenAt: state.wsOpenAt,
    wsCloseCode: state.wsCloseCode,
    wsClosedAt: state.wsClosedAt,
    wsProtocol: state.wsProtocol,
    lastState: state.lastState,
    bye: state.bye,
    firstRxAt: state.firstRxAt,
    firstPlayAt: state.firstPlayAt,
    firstTxAt: state.firstTxAt,
    rxCount: state.rxCount,
    txCount: state.txCount,
    rxLenHist: { ...state.rxLenHist },
    rxWireLenHist: { ...state.rxWireLenHist },
    txLenHist: { ...state.txLenHist },
    muted: state.muted,
    muteClickAt: state.muteClickAt,
    txBeforeMute: state.txBeforeMute,
    lastTxAtBeforeMute: state.lastTxAtBeforeMute,
    framesAfterMuteClick: state.framesAfterMuteClick,
    framesWhileMuted: state.framesWhileMuted,
    unmuteAt: state.unmuteAt,
    firstTxAfterUnmuteAt: state.firstTxAfterUnmuteAt,
    unmuteToTxMs: state.unmuteToTxMs,
    pingRttsMs: state.pingRttsMs.slice(),
    stalls: state.stalls.slice(),
    events: state.events.slice(),
    errors: state.errors.slice(),
    captureConstraints: state.captureConstraints,
    trackSettings: state.trackSettings,
    lastPlaybackStats: state.lastPlaybackStats,
  }),
  setMuted,
  mute: () => setMuted(true),
  unmute: () => setMuted(false),
  ping: sendPing,
  pingRun,
  stats: requestStats,
  resetStats,
  stall,
  dumpAudio,
  clearAudioBuffers,
  audioContextState: () => (audioCtx ? audioCtx.state : null),
  sampleRate: () => (audioCtx ? audioCtx.sampleRate : null),
};

init().catch((err) => {
  addError(String(err && err.message ? err.message : err));
  note("failed");
});
