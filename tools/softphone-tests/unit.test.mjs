// Fast checks for the softphone test tools themselves. Behavior only: gate
// refusals, codec/audio math, transcript matching, delay stats, relay token
// auth, fixture routing (not ready -> no offer, decline -> next ready person)
// and the live runner's refusals. No Chrome, no live calls.
// Run: node --test tools/softphone-tests/unit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import crypto from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const config = require("./config.cjs");
const audio = require("./audio.cjs");
const checks = require("./checks.cjs");
const relayMod = require("./local/standin-relay.cjs");
const delayLib = require("./delay-lib.cjs");
const { createFakeTelnyx } = require("./local/fake-telnyx.cjs");
const { createFixtureApp } = require("./local/fake-app.cjs");

function tmpDir(prefix = "sp-unit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function gateObject(overrides = {}) {
  return {
    open: true,
    approvedNumbers: [...config.ALLOWED_NUMBERS],
    approvedDestinations: [...config.ALLOWED_NUMBERS],
    maxCalls: 10,
    maxMinutes: 60,
    maxConcurrentCalls: 2,
    spendingCap: 5,
    maxMinutesPerCall: 5,
    expiry: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

async function appLogin(appUrl, username) {
  const res = await fetch(appUrl + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "local-test-password" }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.getSetCookie()[0].split(";")[0];
  return { cookie, json: await res.json() };
}

async function apiJson(appUrl, cookie, method, apiPath, body) {
  const res = await fetch(appUrl + apiPath, {
    method,
    headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json: json || {} };
}

// ---- config ---------------------------------------------------------------
test("version 1 has nine enabled live tests (four v1 calls + controls + reload + times + delay + busy), busy defaults to 2 lanes x 1 wave", () => {
  const enabled = config.enabledTests();
  assert.deepEqual(
    enabled.map((t) => t.id),
    ["incoming-answer", "incoming-caller-hangup", "incoming-decline", "outgoing", "controls", "reload", "times", "delay", "busy"],
  );
  for (const t of enabled) {
    assert.equal(t.version, 1);
    if (t.id === "delay") assert.equal(t.calls, 2);
    else if (t.id === "times") assert.equal(t.calls, 2);
    else if (t.id !== "busy") assert.equal(t.calls, 1);
    assert.ok(fs.existsSync(path.join(HERE, "tests", t.file)), "missing test script " + t.file);
  }
  const busy = enabled.find((t) => t.id === "busy");
  assert.equal(busy.requiresRealApp, true);
  assert.equal(busy.calls, 2);
  assert.equal(busy.maxSeconds, 260);
  assert.equal(enabled.reduce((n, t) => n + t.calls, 0), 12);
  assert.ok(enabled.reduce((n, t) => n + t.calls, 0) <= config.HARD_CAPS.maxCalls);
  assert.equal(config.TESTS.length, 16);
  // controls, reload and busy need the real app locally but are visible to the live runner.
  for (const id of ["controls", "reload", "busy"]) {
    assert.equal(config.enabledTests().some((t) => t.id === id), true);
    assert.equal(config.enabledTests(2, { local: true, realApp: false }).some((t) => t.id === id), false);
    assert.equal(config.enabledTests(2, { local: true, realApp: true }).some((t) => t.id === id), true);
  }
});

test("version 2 local tests are only enabled for local real-app rehearsals", () => {
  const local = config.enabledTests(2, { local: true, realApp: true });
  assert.deepEqual(
    local.map((t) => t.id),
    [
      "incoming-answer",
      "incoming-caller-hangup",
      "incoming-decline",
      "outgoing",
      "controls",
      "reload",
      "times",
      "delay",
      "busy",
      "v2-mute",
      "v2-reload",
      "v2-reload-timeout",
      "v2-hold",
      "v2-reload-hold",
      "v2-keypad",
    ],
  );
  for (const t of local) {
    assert.ok(fs.existsSync(path.join(HERE, "tests", t.file)), "missing test script " + t.file);
  }
  for (const id of ["v2-mute", "v2-reload", "v2-reload-timeout", "v2-hold", "v2-reload-hold", "v2-keypad"]) {
    assert.equal(config.enabledTests(2, { local: true, realApp: false }).some((t) => t.id === id), false);
    assert.equal(config.enabledTests(2, { local: false, realApp: true }).some((t) => t.id === id), false);
    const live = config.enabledTests();
    assert.equal(live.some((t) => t.id === id), false);
  }
  assert.equal(config.enabledTests().length, 9);
  assert.equal(config.enabledTests(2, { local: true, realApp: false }).length, 4);
});

test("gate reader refuses closed, expired and over-cap gates", () => {
  const dir = tmpDir();
  const file = path.join(dir, "live-test.json");
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject()));
  assert.equal(config.readGate(file).open, true);

  fs.writeFileSync(file, JSON.stringify(gateObject({ open: false })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ expiry: new Date(Date.now() - 1000).toISOString() })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ expiry: new Date(Date.now() + 72 * 3600 * 1000).toISOString() })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ maxCalls: config.HARD_CAPS.maxCalls + 1 })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ spendingCap: config.HARD_CAPS.spendingCap + 1 })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ maxConcurrentCalls: 5 })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ maxMinutesPerCall: 10 })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ approvedNumbers: [...config.ALLOWED_NUMBERS, "+12125550199"] })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ approvedNumbers: [...config.ALLOWED_NUMBERS, config.PROTECTED_NUMBER] })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ approvedNumbers: [config.CALLER_FROM] })));
  assert.equal(config.readGate(file).open, false);

  fs.writeFileSync(file, JSON.stringify(gateObject({ maxConcurrentCalls: 4 })));
  const ok = config.readGate(file);
  assert.equal(ok.open, true);
  assert.equal(ok.gate.maxConcurrentCalls, 4);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("phone number helpers and usage estimate", () => {
  assert.equal(config.isE164("+12028675300"), true);
  assert.equal(config.isE164("12028675300"), false);
  assert.equal(config.isE164("+12028675300x"), false);
  const masked = config.maskNumber("+12028675300");
  assert.equal(masked, "***5300");
  assert.ok(!masked.includes("202867"));
  const now = Date.now();
  const state = {
    testRun: { startedAt: new Date(now - 600000).toISOString() },
    snapshot: {
      calls: [
        { state: "ended", created_at: new Date(now - 300000).toISOString(), updated_at: new Date(now - 240000).toISOString() },
        { state: "ended", created_at: new Date(now - 200000).toISOString(), updated_at: new Date(now - 140000).toISOString() },
      ],
    },
  };
  const est = config.estimateUsage(state, now);
  assert.equal(est.callsUsed, 2);
  assert.equal(est.minutes, 2);
  assert.equal(est.estCostUsd, 0.34);
});

// ---- audio codec / WAV / loudness ----------------------------------------
test("PCMU round trip keeps a sine wave close and silence near zero", () => {
  const n = 1600;
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 8000);
  const pcmu = audio.floatToPcmu(samples);
  assert.equal(pcmu.length, n);
  const back = audio.pcmuToFloat(pcmu);
  let err = 0;
  let power = 0;
  for (let i = 0; i < n; i++) {
    err += (back[i] - samples[i]) ** 2;
    power += samples[i] ** 2;
  }
  const snrDb = 10 * Math.log10(power / err);
  assert.ok(snrDb > 25, "PCMU SNR too low: " + snrDb);
  const quiet = audio.pcmuToFloat(audio.silenceFrame());
  for (const v of quiet) assert.ok(Math.abs(v) < 0.01, "silence frame should decode near zero");
});

test("WAV write/read, resample and loudness measurements", () => {
  const dir = tmpDir();
  const file = path.join(dir, "tone.wav");
  const rate = 16000;
  const samples = new Float32Array(rate);
  for (let i = 0; i < rate; i++) samples[i] = 0.4 * Math.sin((2 * Math.PI * 500 * i) / rate);
  audio.writeWav(file, samples, rate);
  const wav = audio.readWav(file);
  assert.equal(wav.sampleRate, rate);
  assert.equal(wav.samples.length, samples.length);
  assert.ok(Math.abs(wav.samples[100] - samples[100]) < 0.001);
  const at8k = audio.resample(wav.samples, rate, 8000);
  assert.equal(at8k.length, 8000);
  const frames = audio.wavToPcmuFrames(file);
  assert.ok(frames.length >= 45);
  assert.ok(frames.every((f) => f.length === audio.FRAME_BYTES));
  const loudDb = audio.frameRmsDb(frames.slice(5, 15));
  for (const db of loudDb) assert.ok(db > -20, "tone should be loud: " + db);
  const quietFrames = Array.from({ length: 10 }, () => audio.silenceFrame());
  for (const db of audio.frameRmsDb(quietFrames)) assert.ok(db < -60);
  const windows = audio.windowRmsDb(wav.samples, rate, 100);
  assert.ok(windows.length >= 8);
  assert.ok(windows.every((w) => w.db > -20));
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- checks ---------------------------------------------------------------
test("marker matching needs at least two unguessable words", () => {
  const hit = checks.markerHits("my word is Redwood, silver... kettle!", "redwood silver kettle");
  assert.equal(hit.ok, true);
  assert.deepEqual(hit.hits, ["redwood", "silver", "kettle"]);
  assert.equal(checks.markerHits("redwood only", "redwood silver kettle").ok, false);
  assert.equal(checks.markerHits("redwood silver", "redwood silver kettle").ok, true);
  assert.equal(checks.containsMarker("Pelican Copper Marigold", "pelican copper marigold"), true);
  assert.equal(checks.containsMarker("something else", "pelican copper marigold"), false);
});

test("marker matching can accept one of three words when a caller asks", () => {
  const phrase = "pelican copper marigold";
  assert.equal(checks.markerHits("copper only", phrase).ok, false);
  assert.equal(checks.markerHits("copper only", phrase, { minWords: 1 }).ok, true);
  assert.equal(checks.markerHits("", phrase, { minWords: 1 }).ok, false);
  assert.equal(checks.markerHits("unrelated words", phrase, { minWords: 1 }).ok, false);
});

test("near-sound phrase accepts 'can you make a rocket' only for canyon maple rocket", () => {
  const marker = "canyon maple rocket";
  const heard = "I staff word if can you make a rocket can you make a rocket can you hear me clearly";
  const hit = checks.markerHits(heard, marker);
  assert.equal(hit.ok, true);
  assert.deepEqual(hit.hits, ["canyon", "maple", "rocket"]);
  assert.equal(checks.containsMarker("So, can you make a rocket?", marker), true);
  assert.equal(checks.markerHits("Can you make a rocket?", marker).ok, true);
  // Keyed to that phrase only: other markers never accept it.
  assert.equal(checks.markerHits(heard, "redwood silver kettle").ok, false);
  assert.equal(checks.markerHits(heard, "jungle amber pencil").ok, false);
  // The full sequence is required, in order and unbroken.
  assert.equal(checks.markerHits("can you make rocket", marker).ok, false);
  assert.equal(checks.markerHits("rocket make you can", marker).ok, false);
  assert.equal(checks.markerHits("can you make a rocket", "redwood silver kettle").ok, false);
  assert.equal(checks.markerHits("can you", marker).ok, false);
  // Silence and one stray word never match.
  assert.equal(checks.markerHits("", marker).ok, false);
  assert.equal(checks.markerHits("   ...   ", marker).ok, false);
  assert.equal(checks.markerHits("rocket", marker).ok, false);
  assert.equal(checks.markerHits("can you make a", marker).ok, false);
  // Normal marker-word matching still works for canyon/maple/rocket.
  const normal = checks.markerHits("canyon and maple today", marker);
  assert.equal(normal.ok, true);
  assert.deepEqual(normal.hits, ["canyon", "maple"]);
});

test("loudness, silence thresholds and transcript windows", () => {
  const sampleRate = 16000;
  const loud = new Float32Array(sampleRate);
  for (let i = 0; i < loud.length; i++) loud[i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / sampleRate);
  const quiet = new Float32Array(sampleRate);
  const loudL = checks.loudnessOfSamples(loud, sampleRate);
  assert.equal(checks.isAudible(loudL), true);
  assert.equal(checks.isSilent(loudL), false);
  const quietL = checks.loudnessOfSamples(quiet, sampleRate);
  assert.equal(checks.isSilent(quietL), true);
  assert.equal(checks.isAudible(quietL), false);

  // Playback chunks: one loud second at t=1000, silence elsewhere.
  const chunks = [
    { t: 0, rate: sampleRate, samples: quiet.subarray(0, 16000) },
    { t: 1000, rate: sampleRate, samples: loud.subarray(0, 16000) },
  ];
  const play = checks.playbackLoudness(chunks, { fromMs: 900, toMs: 2100 });
  assert.equal(checks.isAudible(play), true);
  assert.ok(play.maxDb > -25);
  const inGap = checks.playbackLoudness(chunks, { fromMs: 3000, toMs: 4200 });
  assert.equal(checks.isSilent(inGap), true);

  // Caller-received frames: loud frames inside the window, quiet outside it.
  const loudFrames = [];
  for (let i = 0; i < 50; i++) loudFrames.push({ t: 1000 + i * 20, pcmu: audio.floatToPcmu(loud.subarray(i * 160, i * 160 + 160)) });
  loudFrames.push({ t: 4000, pcmu: audio.silenceFrame() });
  const framesLoud = checks.framesLoudness(loudFrames, { fromMs: 900, toMs: 2200 });
  assert.equal(checks.isAudible(framesLoud), true);
  assert.equal(framesLoud.loudBins, 10);
  const framesQuiet = checks.framesLoudness(loudFrames, { fromMs: 3000, toMs: 3400 });
  assert.equal(checks.isSilent(framesQuiet), true);

  const msgs = checks.normalizeMessages([
    { role: "assistant", text: "hello there", sent_at: new Date(1000).toISOString(), ended_at: new Date(1500).toISOString() },
    { role: "user", text: "redwood silver kettle", sent_at: new Date(5000).toISOString(), ended_at: new Date(6500).toISOString() },
  ]);
  assert.equal(msgs.length, 2);
  assert.equal(checks.messagesInWindow(msgs, { fromMs: 4000, toMs: 8000, role: "user" }).length, 1);
  assert.equal(checks.messagesInWindow(msgs, { fromMs: 4000, toMs: 8000, role: "assistant" }).length, 0);
  assert.equal(checks.transcriptTextInWindow(msgs, { fromMs: 4000, toMs: 8000 }), "redwood silver kettle");
});

test("delay stats, ws arrival jitter and click onset", () => {
  const s = checks.stats([5, 1, 3, 2, 100]);
  assert.equal(s.n, 5);
  assert.equal(s.median, 3);
  assert.equal(s.max, 100);
  assert.equal(s.min, 1);
  const ws = checks.wsArrivalStats([
    { recvAt: 1000, clock: 1000 },
    { recvAt: 1020, clock: 1020 },
    { recvAt: 1041, clock: 1041 },
  ]);
  assert.equal(ws.n, 3);
  assert.equal(ws.jitter.median, 1);
  assert.equal(ws.gaps.max, 21);
  const tone = new Float32Array(4800); // 100 ms at 48k
  for (let i = 0; i < tone.length; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 48000);
  const quiet = new Float32Array(4800);
  const chunks = [
    { t: 0, rate: 48000, samples: quiet },
    { t: 500, rate: 48000, samples: tone },
  ];
  const click = checks.findClickOnset(chunks, 480, { searchMs: 1000 });
  assert.equal(click.found, true);
  assert.ok(click.latencyMs >= 0 && click.latencyMs < 200, "click latency " + click.latencyMs);
  assert.equal(checks.findClickOnset([{ t: 0, rate: 48000, samples: quiet }], 0, { searchMs: 500 }).found, false);
});

test("clean-end check flags open calls, missing wrap-up, active test mode and open sockets", () => {
  const goodState = {
    testRun: { active: false },
    snapshot: {
      calls: [{ state: "ended", connected_at: new Date().toISOString(), disposition: "Resolved" }],
      agents: [
        { id: "agt_maya", status: "Available" },
        { id: "agt_luis", status: "Available" },
        { id: "agt_priya", status: "Available" },
        { id: "agt_owen", status: "Away" },
      ],
    },
  };
  const goodFake = { calls: [{ ended: true, state: "ended", streamOpen: false }] };
  const goodRoom = { ended: true, browsers: [{ open: false }], telnyx: { connected: false } };
  assert.equal(checks.checkCleanEnd({ state: goodState, fake: goodFake, relayRoom: goodRoom }).ok, true);

  const openCall = structuredClone(goodState);
  openCall.snapshot.calls = [{ state: "bridged" }];
  assert.match(checks.checkCleanEnd({ state: openCall }).problems.join(" "), /still open/);
  const noWrap = structuredClone(goodState);
  noWrap.snapshot.calls = [{ state: "ended", connected_at: new Date().toISOString(), disposition: null }];
  assert.match(checks.checkCleanEnd({ state: noWrap }).problems.join(" "), /wrap-up/);
  const busy = structuredClone(goodState);
  busy.snapshot.agents[0].status = "Busy";
  assert.match(checks.checkCleanEnd({ state: busy }).problems.join(" "), /not Available/);
  const testRun = structuredClone(goodState);
  testRun.testRun.active = true;
  assert.match(checks.checkCleanEnd({ state: testRun }).problems.join(" "), /test mode/);
  assert.match(
    checks.checkCleanEnd({ state: goodState, fake: { calls: [{ ended: false, state: "ringing", streamOpen: true }] } }).problems.join(" "),
    /not ended/,
  );
  assert.match(
    checks.checkCleanEnd({ state: goodState, relayRoom: { ended: true, browsers: [{ open: true }], telnyx: { connected: true } } }).problems.join(" "),
    /browser socket/,
  );
});

test("default gate path is cc-swarm/live-test.json (the loop's gate)", () => {
  const out = spawnSync(process.execPath, ["-e", "console.log(require('./config.cjs').GATE_PATH)"], {
    cwd: HERE,
    env: { ...process.env, SOFTPHONE_GATE: "" },
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), path.join(config.CC_SWARM, "live-test.json"));
});

test("live noOpenLines checks the Telnyx account itself, not only app state", async () => {
  const savedEnv = {};
  for (const k of ["SOFTPHONE_APP_URL", "SOFTPHONE_LOCAL", "SOFTPHONE_FAKE_TELNYX_URL"]) savedEnv[k] = process.env[k];
  const origReadGate = config.readGate;
  const liveOps = require("./live/live-ops.cjs");
  const origInspect = liveOps.inspectAccountActiveCalls;
  try {
    process.env.SOFTPHONE_APP_URL = "http://127.0.0.1:9";
    delete process.env.SOFTPHONE_LOCAL;
    delete process.env.SOFTPHONE_FAKE_TELNYX_URL;
    config.readGate = () => ({ open: true, gate: { ...gateObject() } });
    const scenario = require("./scenario.cjs");
    const ctx = scenario.createContext({ id: "unit-no-open-lines", maxSeconds: 5 });
    ctx.appState = async () => ({
      testRun: { active: false },
      snapshot: {
        calls: [{ state: "ended", connected_at: new Date().toISOString(), disposition: "Resolved" }],
        agents: [
          { id: "agt_maya", status: "Available" },
          { id: "agt_luis", status: "Available" },
          { id: "agt_priya", status: "Available" },
        ],
      },
    });
    let calls = 0;
    liveOps.inspectAccountActiveCalls = async () => {
      calls += 1;
      return calls === 1
        ? { ok: true, totalActive: 1, checked: [{ label: "line:****5300", count: 1 }], activeCallControlIds: ["cc-1"] }
        : { ok: true, totalActive: 0, checked: [{ label: "line:****5300", count: 0 }], activeCallControlIds: [] };
    };
    const ok = await ctx.noOpenLines({ staffs: [], accountWaitMs: 400 });
    assert.equal(ok.ok, true, JSON.stringify(ok.problems));
    assert.equal(ok.account.totalActive, 0);
    assert.ok(calls >= 2, "waited for the account check to clear");

    liveOps.inspectAccountActiveCalls = async () => ({
      ok: true,
      totalActive: 1,
      checked: [{ label: "line:****5300", count: 1 }],
      activeCallControlIds: ["cc-1"],
    });
    const bad = await ctx.noOpenLines({ staffs: [], accountWaitMs: 30 });
    assert.equal(bad.ok, false);
    assert.match(bad.problems.join(" "), /Telnyx account active calls not 0/);
  } finally {
    config.readGate = origReadGate;
    liveOps.inspectAccountActiveCalls = origInspect;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ---- relay tokens + real socket auth --------------------------------------
test("relay browser tokens check signature, room and expiry", () => {
  const secret = crypto.randomBytes(24).toString("hex");
  const payload = { room: "call_1", user: "agt_maya", name: "Maya", tab: "tab1", exp: Math.floor(Date.now() / 1000) + 60, jti: "j1" };
  const token = relayMod.signBrowserToken(secret, payload);
  assert.equal(relayMod.verifyBrowserToken(secret, token, "call_1").ok, true);
  assert.equal(relayMod.verifyBrowserToken(secret, token, "call_2").reason, "wrong_room");
  assert.equal(relayMod.verifyBrowserToken(secret, token + "x", "call_1").reason, "bad_signature");
  assert.equal(relayMod.verifyBrowserToken("other-secret", token, "call_1").reason, "bad_signature");
  const expired = relayMod.signBrowserToken(secret, { ...payload, exp: Math.floor(Date.now() / 1000) - 10 });
  assert.equal(relayMod.verifyBrowserToken(secret, expired, "call_1").reason, "expired");
  const sig1 = relayMod.controlSignature(secret, '{"v":1}', 1000);
  const sig2 = relayMod.controlSignature(secret, '{"v":2}', 1000);
  assert.equal(sig1.sig.length, 64);
  assert.notEqual(sig1.sig, sig2.sig);
  assert.match(relayMod.telnyxUrlFor("http://127.0.0.1:9", secret, "room 1"), /^ws:\/\/127\.0\.0\.1:9\/v1\/telnyx\/room%201\?exp=\d+&k=[0-9a-f]+$/);
});

test("stand-in relay refuses a bad token and accepts a signed browser token", async () => {
  const secret = crypto.randomBytes(24).toString("hex");
  const port = await freePort();
  const relay = relayMod.createStandinRelay({ secret, port, host: "127.0.0.1", quiet: true });
  await relay.listen();
  try {
    const url = `ws://127.0.0.1:${port}/v1/browser/call_bad`;
    const bad = await new Promise((resolve) => {
      const ws = new WebSocket(url, ["ccv1", "not.a.token"]);
      let opened = false;
      ws.addEventListener("open", () => {
        opened = true;
      });
      ws.addEventListener("error", () => {});
      ws.addEventListener("close", () => resolve({ opened }));
      setTimeout(() => resolve({ opened, timeout: true }), 2000);
    });
    assert.equal(bad.opened, false, "bad token must not open a browser audio socket");

    const room = "call_ok";
    const token = relayMod.signBrowserToken(secret, {
      room,
      user: "agt_maya",
      name: "Maya",
      tab: "tab1",
      exp: Math.floor(Date.now() / 1000) + 60,
      jti: "j-ok",
    });
    const opened = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/browser/${room}`, ["ccv1", token]);
      ws.addEventListener("open", () => resolve(ws));
      ws.addEventListener("error", (e) => reject(new Error("ws error: " + (e.message || "failed"))));
      setTimeout(() => reject(new Error("ws open timeout")), 3000);
    });
    // Same token a second time must be refused (single use).
    const reuse = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/browser/${room}`, ["ccv1", token]);
      let ok = false;
      ws.addEventListener("open", () => {
        ok = true;
      });
      ws.addEventListener("error", () => {});
      ws.addEventListener("close", () => resolve({ ok }));
      setTimeout(() => resolve({ ok, timeout: true }), 1500);
    });
    assert.equal(reuse.ok, false, "reused token must be refused");

    let stats = await (await fetch(`http://127.0.0.1:${port}/local/stats`)).json();
    assert.equal(stats.rooms[room].browsers.length, 1);
    assert.equal(stats.rooms[room].browsers[0].open, true);
    // Stand-in room shape matches the live relay /v1/rooms/:id/stats fields.
    assert.equal(typeof stats.rooms[room].hold, "boolean", "top-level hold");
    assert.ok(Array.isArray(stats.rooms[room].talk), "top-level talk");
    assert.equal(typeof stats.rooms[room].telnyxConnected, "boolean", "top-level telnyxConnected");
    assert.equal(typeof stats.rooms[room].stats?.holdFramesSent, "number", "stats.holdFramesSent");
    opened.close();
    await new Promise((r) => setTimeout(r, 200));
    stats = await (await fetch(`http://127.0.0.1:${port}/local/stats`)).json();
    assert.equal(stats.rooms[room].browsers[0].open, false);

    await fetch(`http://127.0.0.1:${port}/local/reset`, { method: "POST", body: "{}" });
    stats = await (await fetch(`http://127.0.0.1:${port}/local/stats`)).json();
    assert.deepEqual(stats.rooms, {});
  } finally {
    await relay.close();
  }
});

// ---- fixture app + fake Telnyx + relay together ---------------------------
async function startStack() {
  const secret = crypto.randomBytes(24).toString("hex");
  const relayPort = await freePort();
  const fakePort = await freePort();
  const appPort = await freePort();
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  const fakeUrl = `http://127.0.0.1:${fakePort}`;
  const appUrl = `http://127.0.0.1:${appPort}`;
  const relay = relayMod.createStandinRelay({ secret, port: relayPort, host: "127.0.0.1", appUrl, quiet: true });
  const fake = createFakeTelnyx({ appUrl, port: fakePort, host: "127.0.0.1", quiet: true });
  const app = createFixtureApp({ relayUrl, relaySecret: secret, fakeTelnyxUrl: fakeUrl, port: appPort, host: "127.0.0.1", quiet: true });
  await relay.listen();
  await fake.listen();
  await app.listen();
  return {
    relay,
    fake,
    app,
    appUrl,
    fakeUrl,
    relayUrl,
    async close() {
      await app.close();
      await fake.close();
      await relay.close();
    },
  };
}

test("incoming call is not offered to an unready person, offered to the first ready one, and declines move on", async () => {
  const { app, fake, relay, appUrl, fakeUrl, relayUrl, close } = await startStack();
  try {
    const maya = await appLogin(appUrl, "sp_maya");
    const luis = await appLogin(appUrl, "sp_luis");
    const priya = await appLogin(appUrl, "sp_priya");

    // 1. Inbound rings in, nobody ready -> call waits in line, no offer.
    const placed = await (
      await fetch(fakeUrl + "/local/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ caller: "caller_a" }),
      })
    ).json();
    assert.ok(placed.callControlId);
    await new Promise((r) => setTimeout(r, 250));
    let state = (await apiJson(appUrl, maya.cookie, "GET", "/api/state")).json;
    let call = state.snapshot.calls[0];
    assert.equal(call.state, "queued");
    assert.equal(call.offered_agent_id, null, "nobody ready -> not offered");

    // 2. Maya has the page open but the microphone is blocked -> still not offered.
    await apiJson(appUrl, maya.cookie, "POST", "/api/softphone/presence", { tab: "t-maya", ready: false, mic: "denied" });
    await new Promise((r) => setTimeout(r, 150));
    state = (await apiJson(appUrl, maya.cookie, "GET", "/api/state")).json;
    assert.equal(state.snapshot.calls[0].offered_agent_id, null, "blocked mic -> not offered");

    // 3. Maya's microphone is ready -> offered to Maya.
    const pres = await apiJson(appUrl, maya.cookie, "POST", "/api/softphone/presence", { tab: "t-maya", ready: true, mic: "granted" });
    assert.equal(pres.json.active, true);
    state = (await apiJson(appUrl, maya.cookie, "GET", "/api/state")).json;
    call = state.snapshot.calls[0];
    assert.equal(call.offered_agent_id, "agt_maya");
    const fakeCalls1 = (await (await fetch(fakeUrl + "/local/calls")).json()).calls;
    assert.equal(fakeCalls1.length, 1);
    assert.equal(fakeCalls1[0].state, "ringing", "caller is still in line, not dropped");

    // 4. Luis also gets ready; the call is not offered to both at once.
    await apiJson(appUrl, luis.cookie, "POST", "/api/softphone/presence", { tab: "t-luis", ready: true, mic: "granted" });
    await new Promise((r) => setTimeout(r, 150));
    state = (await apiJson(appUrl, luis.cookie, "GET", "/api/state")).json;
    assert.equal(state.snapshot.calls[0].offered_agent_id, "agt_maya", "one offer at a time");

    // 5. Maya declines -> caller stays and is offered to Luis next.
    const dec = await apiJson(appUrl, maya.cookie, "POST", "/api/calls", { action: "decline", callId: call.id });
    assert.equal(dec.status, 200);
    call = dec.json.snapshot.calls[0];
    assert.deepEqual(call.declined_agent_ids, ["agt_maya"]);
    assert.equal(call.offered_agent_id, "agt_luis");
    assert.equal(call.state, "queued");
    const fakeCalls2 = (await (await fetch(fakeUrl + "/local/calls")).json()).calls;
    assert.equal(fakeCalls2.length, 1, "same caller leg, not a new call");
    assert.equal(fakeCalls2[0].ended, false, "caller not dropped after decline");

    // 6. Token is only given to the offered person (Luis), not Maya or Priya.
    const tokMaya = await apiJson(appUrl, maya.cookie, "POST", "/api/softphone/token", { callId: call.id, tab: "t-maya" });
    assert.equal(tokMaya.status, 403);
    const tokPriya = await apiJson(appUrl, priya.cookie, "POST", "/api/softphone/token", { callId: call.id, tab: "t-priya" });
    assert.equal(tokPriya.status, 403);
    const tokLuis = await apiJson(appUrl, luis.cookie, "POST", "/api/softphone/token", { callId: call.id, tab: "t-luis" });
    assert.equal(tokLuis.status, 200);
    assert.match(tokLuis.json.url, /^ws:\/\/127\.0\.0\.1:\d+\/v1\/browser\//);
    assert.ok(tokLuis.json.token.length > 40);

    // 7. Outbound call is refused until the person's microphone is ready.
    const noMic = await apiJson(appUrl, priya.cookie, "POST", "/api/calls", { action: "outbound", destination: config.CALLER_FROM });
    assert.equal(noMic.status, 409);
    assert.equal(noMic.json.code, "NOT_READY");
    assert.match(noMic.json.error, /microphone/i);
    await apiJson(appUrl, priya.cookie, "POST", "/api/softphone/presence", { tab: "t-priya", ready: true, mic: "granted" });
    const dial = await apiJson(appUrl, priya.cookie, "POST", "/api/calls", { action: "outbound", destination: config.CALLER_FROM });
    assert.equal(dial.status, 200);
    const outbound = dial.json.snapshot.calls.find((c) => c.direction === "outbound");
    assert.equal(outbound.caller_number, config.CALLER_FROM);
    assert.equal(outbound.agent_id, "agt_priya");

    // 8. Fixture local reset clears calls/presence for the next test (and
    // signs everyone out, so sign in again before reading state).
    await fetch(appUrl + "/local/reset", { method: "POST", body: "{}" });
    await fetch(fakeUrl + "/local/reset", { method: "POST", body: "{}" });
    await fetch(relayUrl + "/local/reset", { method: "POST", body: "{}" });
    const maya2 = await appLogin(appUrl, "sp_maya");
    state = (await apiJson(appUrl, maya2.cookie, "GET", "/api/state")).json;
    assert.equal(state.snapshot.calls.length, 0);
    assert.equal(state.testRun.active, false);
  } finally {
    await close();
  }
});

test("an unanswered offer moves to the next ready person; nobody ready keeps the caller waiting", async () => {
  const prev = process.env.SOFTPHONE_NO_ANSWER_MS;
  process.env.SOFTPHONE_NO_ANSWER_MS = "450";
  const { appUrl, fakeUrl, close } = await startStack();
  try {
    const maya = await appLogin(appUrl, "sp_maya");
    const luis = await appLogin(appUrl, "sp_luis");
    const place = async (caller) =>
      (
        await fetch(fakeUrl + "/local/inbound", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ caller }),
        })
      ).json();
    const getState = async () => (await apiJson(appUrl, maya.cookie, "GET", "/api/state")).json;
    const until = async (fn, timeoutMs = 4000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 60));
      }
      throw new Error("condition not met in time");
    };

    // Both ready: the first offer goes to Maya, then the no-answer timeout
    // moves the same caller to Luis (Maya is not offered it again first).
    await apiJson(appUrl, maya.cookie, "POST", "/api/softphone/presence", { tab: "t-maya", ready: true, mic: "granted" });
    await apiJson(appUrl, luis.cookie, "POST", "/api/softphone/presence", { tab: "t-luis", ready: true, mic: "granted" });
    await place("caller_a");
    let call = await until(async () => {
      const st = await getState();
      const c = st.snapshot.calls[0];
      return c && c.offered_agent_id ? c : null;
    });
    assert.equal(call.offered_agent_id, "agt_maya");
    call = await until(async () => {
      const st = await getState();
      const c = st.snapshot.calls[0];
      return c && c.offered_agent_id === "agt_luis" ? c : null;
    });
    assert.deepEqual(call.declined_agent_ids, ["agt_maya"], "unanswered offer counts as declined");
    assert.equal(call.state, "queued");
    const fake1 = (await (await fetch(fakeUrl + "/local/calls")).json()).calls;
    assert.equal(fake1.length, 1, "same caller leg");
    assert.equal(fake1[0].ended, false, "caller stays in line after no answer");

    // Nobody ready: the second caller just waits, no offer at all.
    await apiJson(appUrl, maya.cookie, "POST", "/api/agent", { status: "Away" });
    await apiJson(appUrl, luis.cookie, "POST", "/api/agent", { status: "Away" });
    await place("caller_b");
    const waiting = await until(async () => {
      const st = await getState();
      return st.snapshot.calls.find((c) => c.caller_number === config.CALLER_FROM && c.id !== call.id) || null;
    });
    await new Promise((r) => setTimeout(r, 900));
    const after = await getState();
    const stillWaiting = after.snapshot.calls.find((c) => c.id === waiting.id);
    assert.equal(stillWaiting.state, "queued");
    assert.equal(stillWaiting.offered_agent_id, null, "nobody ready -> caller waits with no offer");
    const fake2 = (await (await fetch(fakeUrl + "/local/calls")).json()).calls;
    assert.equal(fake2.length, 2);
    assert.ok(fake2.every((c) => !c.ended), "both callers still waiting, neither dropped");
  } finally {
    if (prev === undefined) delete process.env.SOFTPHONE_NO_ANSWER_MS;
    else process.env.SOFTPHONE_NO_ANSWER_MS = prev;
    await close();
  }
});

// ---- live runner refusals (no live calls) ---------------------------------
function runRunner(args, env, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const clean = { ...process.env };
    delete clean.TELNYX_API_KEY;
    delete clean.SOFTPHONE_LOCAL;
    delete clean.SOFTPHONE_FAKE_TELNYX_URL;
    delete clean.SOFTPHONE_APP_URL;
    const child = spawn(process.execPath, [path.join(HERE, "runner.cjs"), ...args], {
      cwd: HERE,
      env: { ...clean, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

test("runner refuses when the live gate is missing or closed", async () => {
  const dir = tmpDir();
  const env = { SOFTPHONE_CC_SWARM: dir, SOFTPHONE_GATE: path.join(dir, "loop", "live-test.json"), TELNYX_API_KEY: "fictional-test-key" };
  const out = await runRunner([], env);
  assert.equal(out.timedOut, false);
  assert.equal(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stdout, /^REFUSED: live-test gate closed/);
  assert.ok(!out.stdout.includes("fictional-test-key"), "runner must never print the key");

  fs.mkdirSync(path.join(dir, "loop"), { recursive: true });
  fs.writeFileSync(path.join(dir, "loop", "live-test.json"), JSON.stringify({ open: false, expiry: new Date(Date.now() + 3600e3).toISOString() }));
  const closed = await runRunner(["--execute"], env);
  assert.equal(closed.status, 2);
  assert.match(closed.stdout, /^REFUSED:/);
});

test("runner dry run lists the plan only when lines are clear; refuses when a call is active", async () => {
  const dir = tmpDir();
  const gateDir = path.join(dir, "loop");
  fs.mkdirSync(gateDir, { recursive: true });
  fs.writeFileSync(path.join(gateDir, "live-test.json"), JSON.stringify(gateObject({ maxCalls: 12, spendingCap: 12, maxConcurrentCalls: 4 })));

  let activeCount = 0;
  const api = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/v2/call_control_applications") {
      res.end(JSON.stringify({ data: [{ id: "app-fake", application_name: "Fake Call Control" }] }));
      return;
    }
    if (url.pathname === "/v2/phone_numbers") {
      res.end(JSON.stringify({ data: [{ phone_number: url.searchParams.get("filter[phone_number]"), connection_id: "conn-fake" }] }));
      return;
    }
    if (url.pathname.startsWith("/v2/connections/")) {
      const data = Array.from({ length: activeCount }, (_, i) => ({ call_control_id: "cc-fake-" + i }));
      res.end(JSON.stringify({ data }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  const apiUrl = `http://127.0.0.1:${api.address().port}/v2`;
  const env = {
    SOFTPHONE_CC_SWARM: dir,
    SOFTPHONE_GATE: path.join(gateDir, "live-test.json"),
    SOFTPHONE_TELNYX_API_BASE: apiUrl,
    TELNYX_API_KEY: "fictional-test-key-do-not-print",
    SOFTPHONE_APP_URL: "http://127.0.0.1:9",
  };
  try {
    const blocked = await runRunner([], { ...env, TELNYX_API_KEY: "" });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stdout, /^REFUSED: TELNYX_API_KEY is not set/);

    const dry = await runRunner([], env);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Lines clear: 2 connection\(s\) checked, 0 active calls/);
    assert.match(dry.stdout, /incoming-answer/);
    assert.match(dry.stdout, /incoming-caller-hangup/);
    assert.match(dry.stdout, /incoming-decline/);
    assert.match(dry.stdout, /outgoing/);
    assert.match(dry.stdout, /controls/);
    assert.match(dry.stdout, /reload/);
    assert.match(dry.stdout, /busy/);
    assert.match(dry.stdout, /Planned version 1 tests \(9, 12 calls/);
    assert.match(dry.stdout, /Dry run only: no calls placed/);
    assert.ok(!dry.stdout.includes("fictional-test-key-do-not-print"));
    assert.ok(!dry.stdout.includes("+12028675300"), "full numbers are masked in runner output");
    assert.ok(!fs.existsSync(path.join(dir, "evidence")), "dry run must not write evidence");

    activeCount = 1;
    const busy = await runRunner(["--execute"], env);
    assert.equal(busy.status, 2);
    assert.match(busy.stdout, /^REFUSED: could not confirm the lines are clear \(2 active/);
  } finally {
    await new Promise((r) => api.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("live test scripts refuse to run when the gate is closed", () => {
  const dir = tmpDir();
  const env = { ...process.env };
  delete env.TELNYX_API_KEY;
  delete env.SOFTPHONE_LOCAL;
  delete env.SOFTPHONE_FAKE_TELNYX_URL;
  const res = spawnSync(process.execPath, [path.join(HERE, "tests", "t-incoming-answer.cjs")], {
    cwd: HERE,
    env: { ...env, SOFTPHONE_CC_SWARM: dir, SOFTPHONE_GATE: path.join(dir, "missing.json"), SOFTPHONE_APP_URL: "http://127.0.0.1:9" },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(res.status, 1);
  const line = res.stdout.split("\n").find((l) => l.startsWith("SOFTPHONE_RESULT "));
  assert.ok(line, "test should print a structured result even when refusing");
  const result = JSON.parse(line.slice("SOFTPHONE_RESULT ".length));
  assert.equal(result.ok, false);
  assert.match(result.problems.join(" "), /live-test gate closed/);
  assert.match(res.stdout, /FAIL/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("crossTalkProblems catches another staff marker in a caller's ear and missing own marker", () => {
  const ownOk = checks.crossTalkProblems({
    staffHeardText: `caller said ${config.CALLERS.caller_a.phrase} twice`,
    callerHeardText: `staff said ${config.STAFF.maya.marker}`,
    staffKey: "maya",
    callerKey: "caller_a",
  });
  assert.deepEqual(ownOk, []);
  // Planted failure: Maya's caller hears Luis instead of Maya.
  const problems = checks.crossTalkProblems({
    staffHeardText: `caller said ${config.CALLERS.caller_a.phrase}`,
    callerHeardText: `staff said ${config.STAFF.luis.marker}`,
    staffKey: "maya",
    callerKey: "caller_a",
  });
  assert.ok(problems.includes("caller heard another staff marker luis"), problems.join("; "));
  assert.ok(problems.includes("caller did not hear own staff marker maya"), problems.join("; "));
});

test("stand-in relay hold delay: reserves version, applies hold later, newer control/end cancels it", async () => {
  const secret = crypto.randomBytes(24).toString("hex");
  const port = await freePort();
  const relay = relayMod.createStandinRelay({ secret, port, host: "127.0.0.1", quiet: true, holdDelayMs: 180 });
  await relay.listen();
  const base = `http://127.0.0.1:${port}`;
  const control = async (room, body) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const sig = relayMod.hmacHex(secret, `${ts}.${raw}`);
    const res = await fetch(`${base}/v1/rooms/${room}/control`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cc-ts": String(ts), "x-cc-sig": sig },
      body: raw,
    });
    return res.status;
  };
  const roomStats = async (room) => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = relayMod.hmacHex(secret, `${ts}.`);
    const res = await fetch(`${base}/v1/rooms/${room}/stats`, { headers: { "x-cc-ts": String(ts), "x-cc-sig": sig } });
    return res.json();
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const room = "call_delay";
    assert.equal(await control(room, { v: 1, talk: ["agt_maya"], consult: [], listen: [], hold: false, end: false }), 200);
    let st = await roomStats(room);
    assert.equal(st.hold, false);
    assert.deepEqual(st.talk, ["agt_maya"]);
    assert.equal(st.v, 1);

    // Delayed hold: the version is reserved right away; the old talk state stays.
    assert.equal(await control(room, { v: 2, talk: [], consult: [], listen: [], hold: true, end: false }), 200);
    st = await roomStats(room);
    assert.equal(st.v, 2, "version reserved while hold waits");
    assert.equal(st.hold, false, "hold not applied yet");
    assert.deepEqual(st.talk, ["agt_maya"], "talk kept until hold applies");

    // A repeat of the reserved version is ignored while waiting.
    assert.equal(await control(room, { v: 2, talk: [], consult: [], listen: [], hold: true, end: false }), 200);
    await sleep(280);
    st = await roomStats(room);
    assert.equal(st.hold, true, "hold applied after the delay");
    assert.deepEqual(st.talk, []);

    // Newer control replaces a pending delayed hold.
    assert.equal(await control(room, { v: 3, talk: ["agt_maya"], consult: [], listen: [], hold: false, end: false }), 200);
    assert.equal(await control(room, { v: 4, talk: [], consult: [], listen: [], hold: true, end: false }), 200);
    assert.equal(await control(room, { v: 5, talk: ["agt_maya"], consult: [], listen: [], hold: false, end: false }), 200);
    await sleep(280);
    st = await roomStats(room);
    assert.equal(st.v, 5);
    assert.equal(st.hold, false, "newer control cancelled the pending hold");
    assert.deepEqual(st.talk, ["agt_maya"]);

    // End cancels a pending delayed hold too.
    assert.equal(await control(room, { v: 6, talk: [], consult: [], listen: [], hold: true, end: false }), 200);
    assert.equal(await control(room, { v: 7, talk: [], consult: [], listen: [], hold: false, end: true }), 200);
    await sleep(280);
    st = await roomStats(room);
    assert.equal(st.ended, true);
    assert.equal(st.hold, false, "ended room did not apply the cancelled hold");

    // Runtime hold delay setter through /local/hold-delay.
    const setRes = await (await fetch(`${base}/local/hold-delay`, { method: "POST", body: JSON.stringify({ ms: 2000 }) })).json();
    assert.equal(setRes.ms, 2000);
    assert.equal(relay.setHoldDelayMs(-5), 0);
    assert.equal(relay.setHoldDelayMs(999999), 30000);
  } finally {
    await relay.close();
  }
});

test("quiet check ignores only a sentence the click cut in half", () => {
  const { cutOffByClick } = require("./checks.cjs");
  const marker = "redwood silver kettle";
  const click = 10000;
  assert.equal(cutOffByClick({ ts: 8000, endTs: 11700, text: "My staff word is redwood silver --" }, click, marker), true);
  assert.equal(cutOffByClick({ ts: 8000, endTs: 11700, text: "My staff word is redwood silver kettle." }, click, marker), false);
  assert.equal(cutOffByClick({ ts: 10100, endTs: 11700, text: "redwood silver --" }, click, marker), false);
  assert.equal(cutOffByClick({ ts: 8000, endTs: 13000, text: "redwood silver --" }, click, marker), false);
  assert.equal(cutOffByClick({ ts: 8000, endTs: 11700, text: "redwood silver --" }, null, marker), false);
});

test("first caller sound requires the 1300 Hz carrier narrowband energy share, not speech-like noise", () => {
  const rate = 48000;
  const durS = 0.12;
  const n = Math.round(rate * durS);
  const carrier = new Float32Array(n);
  for (let i = 0; i < n; i++) carrier[i] = 0.55 * Math.sin((2 * Math.PI * 1300 * i) / rate);
  const hit = delayLib.firstCarrierInChunks([{ t: 1000, rate, samples: carrier }], 900);
  assert.ok(hit != null && hit >= 1000 && hit <= 1040, `pure carrier should be detected near its start, got ${hit}`);

  // Speech-like signal: gliding low harmonics with syllable-like envelope plus noise.
  let seed = 0x1234567;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff * 2 - 1;
  };
  const speech = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const f0 = 160 + 40 * Math.sin(2 * Math.PI * 3.1 * t);
    phase += (2 * Math.PI * f0) / rate;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 5 * t);
    let v = 0;
    for (let h = 1; h <= 12; h++) v += Math.sin(h * phase) / h;
    speech[i] = 0.35 * env * v + 0.08 * rnd();
  }
  const speechHit = delayLib.firstCarrierInChunks([{ t: 1000, rate, samples: speech }], 900);
  assert.equal(speechHit, null, "speech-like noise must not be mistaken for the caller carrier");

  const white = new Float32Array(n);
  for (let i = 0; i < n; i++) white[i] = 0.3 * rnd();
  assert.equal(delayLib.firstCarrierInChunks([{ t: 1000, rate, samples: white }], 900), null, "white noise must not match");
});

test("delay recording selection picks our StartCallRecordingAPI wav and falls back to wav when initiated_by is missing", () => {
  const rows = [
    { id: "auto", call_control_id: "cc1", initiated_by: "OutboundAPI", recording_started_at: "2026-12-24T18:00:01.000Z", download_urls: { mp3: "https://x/auto.mp3" } },
    { id: "ours", call_control_id: "cc1", initiated_by: "StartCallRecordingAPI", format: "wav", recording_started_at: "2026-12-24T18:00:03.000Z", download_urls: { wav: "https://x/ours.wav" } },
  ];
  assert.equal(delayLib.selectOurRecording(rows, { ccid: "cc1", startedAtMs: Date.parse("2026-12-24T18:00:03.000Z") })?.id, "ours");
  const noInit = rows.map((r) => ({ ...r, initiated_by: undefined }));
  assert.equal(delayLib.selectOurRecording(noInit, { ccid: "cc1" })?.id, "ours");
  const otherCall = rows.map((r) => ({ ...r, call_control_id: "cc2" }));
  assert.equal(delayLib.selectOurRecording(otherCall, { ccid: "cc1" })?.id, "ours", "falls back when no row matches call_control_id");
});

test("delay reply pairing reproduces the three saved live evidence files (~1010, ~1170, ~980 ms)", () => {
  // Chirp wall times (ms relative to the first recorded caller chirp) and the
  // median browser pause copied from the saved evidence files under
  // cc-swarm/evidence/softphone/. The old step DP failed with "no
  // non-negative alignment fits" on 18-43; the order-preserving chain below
  // pairs replies across slow drift and pauses.
  const cases = [
    {
      name: "18-43-24 call 1",
      pauseMs: 258.3,
      expected: 1010,
      tolerance: 30,
      // delay-2026-12-24T18-43-24-516Z.json call 1
      caller: [0, 1000, 2300, 4000, 6100, 7100, 8400, 10100, 12440, 13440, 14740, 16440, 18540, 19540, 20840, 22540],
      staff: [13625, 14625, 15970, 17720, 19810, 20810, 22155],
      exactMedian: 1011.7,
    },
    {
      name: "18-43-24 call 2",
      pauseMs: 252.3,
      expected: 1170,
      tolerance: 30,
      // delay-2026-12-24T18-43-24-516Z.json call 2
      caller: [0, 1000, 2300, 4000, 6100, 7100, 8400, 10100, 12660, 13660, 14960, 16660, 18760, 19760, 21060],
      staff: [11395, 14085, 15090, 16390, 18075, 20165, 21170],
      exactMedian: 1167.7,
    },
    {
      name: "18-44-54 call 1",
      pauseMs: 255.8,
      expected: 980,
      tolerance: 60,
      // delay-2026-12-24T18-44-54-275Z.json call 1 (owner's by-hand ~980 ms;
      // exact pairing median is 934.2 ms, same as the live analysis block)
      caller: [0, 1000, 2300, 4000, 6100, 7100, 8400, 10100, 12860, 13860, 15160, 16860, 18960, 19960],
      staff: [3440, 7210, 11255, 14050, 15120, 16400, 18105],
      exactMedian: 934.2,
    },
  ];
  for (const c of cases) {
    const res = delayLib.pairRepliesByPattern(c.caller, c.staff, { pauseMs: c.pauseMs });
    assert.equal(res.error, null, `${c.name}: should pair, got ${res.error}`);
    assert.ok(res.pairs.length >= 6, `${c.name}: at least 6 pairs, got ${res.pairs.length}`);
    const ds = res.delays.slice().sort((a, b) => a - b);
    const med = ds.length % 2 ? ds[(ds.length - 1) / 2] : (ds[ds.length / 2 - 1] + ds[ds.length / 2]) / 2;
    assert.ok(Math.abs(med - c.exactMedian) <= 0.1, `${c.name}: median ${med} vs ${c.exactMedian}`);
    assert.ok(Math.abs(med - c.expected) <= c.tolerance, `${c.name}: median ${med} not about ${c.expected} (±${c.tolerance})`);
    assert.ok(res.delays.every((d) => d >= 0), `${c.name}: never report negative delays`);
    // Pairs keep caller-chirp and staff-reply order.
    for (let i = 1; i < res.pairs.length; i += 1) {
      assert.ok(res.pairs[i].caller > res.pairs[i - 1].caller, `${c.name}: caller order`);
      assert.ok(res.pairs[i].staff > res.pairs[i - 1].staff, `${c.name}: staff order`);
    }
  }
});

test("delay reply pairing skips dropped chirps/replies, allows 120 ms neighbour drift, refuses impossible pairs", () => {
  // Same caller chirps as 18-43 call 1; the browser missed the first 8
  // chirps and the recording has only the first 4 staff replies.
  const caller = [0, 1000, 2300, 4000, 6100, 7100, 8400, 10100, 12440, 13440, 14740, 16440, 18540];
  const staff = [13625, 14625, 15970, 17720];
  const dropped = delayLib.pairRepliesByPattern(caller, staff, { pauseMs: 258.3 });
  assert.equal(dropped.error, null);
  assert.equal(dropped.delays.length, 4);
  assert.ok(dropped.delays.every((d) => d >= 0));
  // Neighbour drift above the 120 ms tolerance is rejected.
  const drifted = delayLib.pairRepliesByPattern([0, 1000], [1300, 2800], { pauseMs: 250 });
  assert.equal(drifted.delays.length, 1, "replies whose delays jump by 500 ms cannot both join one chain");
  const negative = delayLib.pairRepliesByPattern([1000, 2000], [500], { pauseMs: 250 });
  assert.equal(negative.delays.length, 0);
  assert.ok(negative.error);
  const ok = delayLib.pairRepliesByPattern([0, 1000], [500, 1620], { pauseMs: 250 });
  assert.equal(ok.delays.length, 2);
  assert.ok(Math.abs(ok.delays[1] - ok.delays[0]) <= 120);
});
