// Shared constants, gate reading, budget math and argument parsing for the
// softphone test tools. No secrets are ever printed from here.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const copyRules = require("./copy.cjs");

const COPY = copyRules.copyMode();
const ROOT = __dirname;
const CC_SWARM = process.env.SOFTPHONE_CC_SWARM || "/path/to/cc-swarm";
// The loop writes the live-test gate at cc-swarm/live-test.json (NOT under loop/).
// Copy mode uses its own gate under ../copy-setup/calls/gate.json.
const GATE_PATH = COPY ? copyRules.copyGatePath() : process.env.SOFTPHONE_GATE || path.join(CC_SWARM, "live-test.json");
const LIVE_EVIDENCE_DIR = COPY ? copyRules.copyEvidenceDir() : path.join(CC_SWARM, "evidence", "softphone");
const TMP = "/private/var/folders/j9/xfb8qs090v9fpry7hygf3ccr0000gn/T/opencode";
const OPERATOR_PASSWORD_FILE = process.env.SOFTPHONE_PASSWORD_FILE || path.join(TMP, "aie-operator-password.txt");

// Copy mode only ever knows the copy's own line and the fictional test caller.
const CALLER_FROM = COPY ? copyRules.COPY_CALLER_FROM : "+12028675302";
const SERVICE_TO = COPY ? copyRules.COPY_SERVICE_TO : "+12028675300";
const STAFF_TEST_TO = COPY ? copyRules.COPY_SERVICE_TO : "+12028675303";
const ALLOWED_NUMBERS = COPY
  ? Object.freeze(copyRules.COPY_ALLOWED_NUMBERS.slice())
  : Object.freeze([CALLER_FROM, SERVICE_TO, STAFF_TEST_TO]);
const ALLOWED_SET = new Set(ALLOWED_NUMBERS);
const PROTECTED_NUMBER = "+12028675304";

// Hard approval caps (Rob / Claude, Dec 23): $12, 30 calls, 4 at once,
// 5 minutes a call, own test numbers only.
const HARD_CAPS = Object.freeze({
  spendingCap: 12,
  maxCalls: 30,
  maxConcurrentCalls: 4,
  maxMinutes: 240,
  maxMinutesPerCall: 5,
  minuteCostUsd: 0.17,
});

const STAFF = Object.freeze({
  maya: { agentId: "agt_maya", name: "Maya Chen", firstName: "Maya", voice: "staff_maya", marker: "redwood silver kettle", username: "sp_maya" },
  luis: { agentId: "agt_luis", name: "Luis Ortega", firstName: "Luis", voice: "staff_luis", marker: "canyon maple rocket", username: "sp_luis" },
  priya: { agentId: "agt_priya", name: "Priya Shah", firstName: "Priya", voice: "staff_priya", marker: "jungle amber pencil", username: "sp_priya" },
  owen: { agentId: "agt_owen", name: "Owen Brooks", firstName: "Owen", voice: "staff_owen", marker: "walnut orange ladder", username: "sp_owen" },
});
const STAFF_BY_AGENT = Object.fromEntries(Object.values(STAFF).map((s) => [s.agentId, s]));

const CALLERS = Object.freeze({
  caller_a: { voice: "caller_a", phrase: "pelican copper marigold", phraseWords: ["pelican", "copper", "marigold"] },
  caller_b: { voice: "caller_b", phrase: "lantern violet compass", phraseWords: ["lantern", "violet", "compass"] },
});

function busyLanes() {
  const n = Number(process.env.BUSY_LANES);
  return [2, 3, 4].includes(n) ? n : 2;
}
function busyWaves() {
  const n = Number(process.env.BUSY_WAVES);
  return [1, 2, 3].includes(n) ? n : 1;
}
// Times options: wait after the ringing offer before pressing Answer (default
// 0 = press as soon as the page is ready), and extra short incoming+outgoing
// call pairs for more Answer/Call samples (capped by the 30-call hard cap).
function timesAnswerAfterMs() {
  const n = Number(process.env.TIMES_ANSWER_AFTER_MS);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.round(n), 60000);
}
function timesExtraCalls() {
  const n = Number(process.env.TIMES_CALLS);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), 14);
}
function timesPlannedCalls() {
  return 2 + 2 * timesExtraCalls();
}
// Delay calls: 1 or 2 (default 2). DELAY_CALLS=1 runs only the immediate-answer call.
function delayCalls() {
  const n = Number(process.env.DELAY_CALLS);
  return n === 1 ? 1 : 2;
}

// Staff trial parts: TRIAL_PARTS=a,c,o (default ac). a=1, c=2, o=1 call.
// ac=3 calls, o alone=1 call, co=3 calls.
function trialParts() {
  const raw = String(process.env.TRIAL_PARTS || "ac").trim().toLowerCase();
  const letters = ["a", "c", "o"].filter((x) => raw.includes(x));
  return letters.length ? letters : ["a", "c"];
}
function trialCalls() {
  const parts = trialParts();
  return parts.reduce((n, p) => n + (p === "c" ? 2 : 1), 0);
}
// softphone/SPEC.md: the live test for version 1 is only 4 calls.
//   1. Incoming, answered in the browser, both heard, staff hang up.
//   2. Incoming, caller hangs up first.
//   3. Incoming, declined, the caller is not dropped (offered to next ready person).
//   4. Outgoing, answered, both heard, hang up.
// On each: sound both ways, delay reported, no open lines.
const TESTS = [
  { id: "incoming-answer", file: "t-incoming-answer.cjs", version: 1, enabled: true, calls: 1, title: "Incoming: ring, Answer, both heard, staff hang up, wrap-up", maxSeconds: 110 },
  { id: "incoming-caller-hangup", file: "t-incoming-caller-hangup.cjs", version: 1, enabled: true, calls: 1, title: "Incoming: caller hangs up first, wrap-up", maxSeconds: 100 },
  { id: "incoming-decline", file: "t-incoming-decline.cjs", version: 1, enabled: true, calls: 1, title: "Incoming: declined, caller not dropped, next ready person answers", maxSeconds: 120 },
  { id: "outgoing", file: "t-outgoing.cjs", version: 1, enabled: true, calls: 1, title: "Outgoing: dial only the customer, both heard, hang up, wrap-up", maxSeconds: 110 },
  // Version 2A live test (also rehearsed locally against the real app): one
  // incoming call through Mute/Unmute, Hold/Resume, Keypad 4 8 2, staff hang up.
  { id: "controls", file: "t-v2-controls.cjs", version: 1, enabled: true, requiresRealApp: true, calls: 1, title: "Controls: incoming, mute/unmute, hold 6 s/resume, keypad 4 8 2, staff hang up", maxSeconds: 190 },
  // Version 2 reload live test (also rehearsed locally against the real app):
  // one incoming call, sound both ways, reload returns to the same call and
  // measures time to sound both ways again, mute + reload stays silent to the
  // caller, unmute restores sound, staff hang up and wrap-up.
  { id: "reload", file: "t-v2-reload-live.cjs", version: 1, enabled: true, requiresRealApp: true, calls: 1, title: "Reload: incoming, sound, reload back in call, mute + reload silent, unmute, staff hang up", maxSeconds: 240 },
  // Times: one live timing run (2 calls: incoming + outgoing, plus
  // TIMES_CALLS extra short incoming+outgoing pairs) printing a
  // median/slowest/count table and saving JSON for --compare/--summary.
  {
    id: "times",
    file: "t-times.cjs",
    version: 1,
    enabled: true,
    requiresRealApp: true,
    calls: timesPlannedCalls(),
    waves: timesPlannedCalls(),
    title: "Times: press to screen/sound timings, saved JSON, --compare/--summary",
    maxSeconds: 240 + 70 * timesExtraCalls(),
  },
  // Delay (PART B): 2 incoming calls (one answered after 3 s ringing, one
  // answered at once). Caller chirps play continuously from the caller's own
  // leg from before Answer; browser fake microphone answers each caller chirp
  // after a known pause with a different staff chirp. Measures one-way talk
  // delay both ways from a dual-channel recording, a clock-free ping-pong
  // round-trip check, and Answer/Resume/Return-to-call -> first caller sound.
  {
    id: "delay",
    file: "t-delay.cjs",
    version: 1,
    enabled: true,
    requiresRealApp: true,
    calls: delayCalls(),
    title:
      delayCalls() === 1
        ? "Delay: 1 call (immediate), one-way talk delay both ways, ping-pong, Answer/Resume/Return timings"
        : "Delay: 2 calls (3 s ringing + immediate), one-way talk delay both ways, ping-pong, Answer/Resume/Return timings",
    maxSeconds: 300,
  },
  // Busy: up to 4 lanes at once (BUSY_LANES=2|3|4, BUSY_WAVES=1..3).
  { id: "press", file: "t-press.cjs", version: 1, enabled: process.env.PRESS_ROUNDS ? true : false, requiresRealApp: true, localOnly: true, calls: 0, title: "Two staff press Call together just after sign-in", maxSeconds: 1800 },
  { id: "staff-trial", file: "t-staff-trial.cjs", version: 1, enabled: true, requiresRealApp: true, calls: trialCalls(), waves: 3, title: "Staff trial: sign-in, 65 s chat (min 5 lines), mute/hold/reload/note, two callers, outgoing call, sound both sides, screens", maxSeconds: 900 },
  { id: "busy", file: "t-busy.cjs", version: 1, enabled: true, requiresRealApp: true, waves: busyWaves(), calls: busyLanes() * busyWaves(), title: "Busy: lanes at once, sound both ways, no cross-talk, mute/hold, wrap-up, 0 open lines", maxSeconds: 90 + 170 * busyWaves() },
  // Version 2 local rehearsals: never part of the live runner.
  { id: "v2-mute", file: "t-v2-mute.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "V2 local: browser Mute stops caller audio, Unmute restores; staff still hears caller", maxSeconds: 130 },
  { id: "v2-reload", file: "t-v2-reload.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "V2 local: reload returns to the same call within 5 s, mute survives, gap hang-up clears, second tab waits for Use it here", maxSeconds: 240 },
  { id: "v2-reload-autoplay", file: "t-v2-reload-autoplay.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "V2 local: strict autoplay reload shows Return to call until click, click restores sound in 1.5 s, autoplay-allowed reload goes straight to sound", maxSeconds: 260 },
  { id: "reload2-timing", file: "t-reload2-timing.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "Reload2 local: strict autoplay reload prewarms before the click; click to first sound under 400 ms with 50 ms added per request", maxSeconds: 180 },
  { id: "v2-reload-timeout", file: "t-v2-reload-timeout.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "V2 local: no return within 45 s sends the caller to the front of the line, not back to Maya", maxSeconds: 130 },
  { id: "v2-hold", file: "t-v2-hold.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "V2 local: browser Hold plays hold audio and silences both ways, Resume restores, caller hangup while held", maxSeconds: 140 },
  { id: "v2-reload-hold", file: "t-v2-reload-hold.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "V2 local: reload while on hold keeps hold audio and Resume works; lost staff_connected is caught by relay stats past 45 s", maxSeconds: 240 },
  { id: "v2-keypad", file: "t-v2-keypad.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 0, title: "V2 local: Keypad sends send_dtmf to the customer leg in typed order and shows typed digits", maxSeconds: 130 },
  // Between-ships local test: the old site (aa60d6d) against the new relay
  // (--relay=real). Old-way shared-password sign-in, incoming Answer/sound/
  // mute/hold/resume/reload/hangup/wrap-up, outgoing with keypad.
  { id: "old-site-between", file: "../local/t-old-site-between.cjs", version: 2, enabled: true, localOnly: true, requiresRealApp: true, calls: 2, title: "Between: old site with new relay, old-way sign-in, incoming controls + reload, outgoing keypad", maxSeconds: 300 },
];

// Copy tests: one command per area, as few calls as possible, tracked in the
// copy ledger. Numbers and targets come from copy.cjs in copy mode.
const COPY_TESTS = [
  { id: "incoming-answer", file: "t-incoming-answer.cjs", version: 1, enabled: true, copy: true, calls: 1, title: "Copy incoming: ring, Answer, sound both ways, staff hang up, wrap-up", maxSeconds: 110 },
  { id: "times", file: "t-times.cjs", version: 1, enabled: true, copy: true, requiresRealApp: true, calls: timesPlannedCalls(), waves: timesPlannedCalls(), title: "Copy times: Answer→Connected, first caller sound, first staff sound timings, saved JSON", maxSeconds: 240 + 70 * timesExtraCalls() },
  { id: "incoming-caller-hangup", file: "t-incoming-caller-hangup.cjs", version: 1, enabled: true, copy: true, calls: 1, title: "Copy incoming: caller hangs up first, wrap-up", maxSeconds: 100 },
  { id: "incoming-decline", file: "t-incoming-decline.cjs", version: 1, enabled: true, copy: true, calls: 1, title: "Copy incoming: declined, caller not dropped, next ready person answers", maxSeconds: 120 },
  { id: "outgoing-keypad", file: "t-copy-outgoing-keypad.cjs", version: 1, enabled: true, copy: true, requiresRealApp: true, calls: 1, title: "Copy outgoing: dial customer, Keypad tones, hang up, wrap-up", maxSeconds: 120 },
  { id: "hold-mute-reload", file: "t-copy-hold-mute-reload.cjs", version: 1, enabled: true, copy: true, requiresRealApp: true, calls: 1, title: "Copy call: Hold with music, Mute, page reload during the call", maxSeconds: 260 },
  { id: "five-minute", file: "t-copy-five-minute.cjs", version: 1, enabled: true, copy: true, calls: 1, title: "Copy 5-minute call: stays connected near 5 min, hangs up, wrap-up", maxSeconds: 340 },
  { id: "two-at-once", file: "t-copy-two-calls.cjs", version: 1, enabled: true, copy: true, requiresRealApp: true, calls: 2, waves: 2, title: "Copy two calls at once: both answered, sound both ways, wrap-up", maxSeconds: 170 },
  { id: "talk-then-all", file: "t-copy-talk-then-all.cjs", version: 1, enabled: true, copy: true, requiresRealApp: true, calls: 1, waves: 1, title: "Copy transfer: Talk first, bring everyone in, Maya leaves, Luis hangs up, wrap-up", maxSeconds: 300 },
  { id: "transfer-edges", file: "t-copy-transfer-edges.cjs", version: 1, enabled: true, copy: true, requiresRealApp: true, calls: 2, waves: 2, title: "Copy transfer edges: Go back, declined Talk first, Send from private talk then caller hangs up", maxSeconds: 320 },
  { id: "busy-lines", file: "t-copy-busy-lines.cjs", version: 1, enabled: true, copy: true, requiresRealApp: true, calls: 3, waves: 2, title: "Copy busy lines: waiting hold music without callback offer, line full, Maya gets waiting caller, waiting hangup", maxSeconds: 260 },
];

// Live runner calls enabledTests() with no options: only version 1 tests.
// Local rehearsals pass { local: true, realApp: true } to include v2 tests.
function enabledTests(version = 1, { local = false, realApp = false } = {}) {
  if (COPY) {
    return COPY_TESTS.filter((t) => {
      if (!t.enabled) return false;
      if (local && t.requiresRealApp && !realApp) return false;
      return true;
    });
  }
  return TESTS.filter((t) => {
    if (!t.enabled) return false;
    if (t.localOnly && !local) return false;
    if (t.version > version) return false;
    // Tests needing the real app (the softphone screens) are excluded only
    // from local fixture runs; live runs and local real-app runs include them.
    if (local && t.requiresRealApp && !realApp) return false;
    return true;
  });
}

function testById(id) {
  if (COPY) return COPY_TESTS.find((t) => t.id === id) || null;
  return TESTS.find((t) => t.id === id) || null;
}

function isE164(value) {
  return typeof value === "string" && /^\+1\d{10}$/.test(value.trim());
}

function maskNumber(value) {
  const s = String(value ?? "");
  if (s.length < 6) return "***";
  return "***" + s.slice(-4);
}

function refuse(message) {
  const error = new Error("REFUSED: " + message);
  error.refused = true;
  return error;
}

// Reads the live-test gate. Refuses anything not clearly open and inside caps.
// Copy mode reads the copy's own gate instead (never the live gate).
function readGate(file = GATE_PATH, now = Date.now()) {
  if (COPY) return copyRules.readCopyGate(file, now, copyRules.envCopyLimits());
  if (!fs.existsSync(file)) {
    return { open: false, reason: "live-test gate closed: " + file + " not present" };
  }
  let gate;
  try {
    gate = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { open: false, reason: "live-test gate closed: invalid JSON" };
  }
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
    return { open: false, reason: "live-test gate closed: not an object" };
  }
  if (gate.open === false || gate.allowed === false || gate.enabled === false) {
    return { open: false, reason: "live-test gate is set closed" };
  }
  const explicitOpen = gate.open === true || gate.allowed === true || gate.enabled === true;
  const hasOldFields = ["approvedNumbers", "approvedDestinations", "maxCalls", "maxMinutes", "maxConcurrentCalls", "expiry"].every(
    (k) => gate[k] !== undefined && gate[k] !== null,
  );
  if (!explicitOpen && !hasOldFields) {
    return { open: false, reason: "live-test gate closed: no open:true and incomplete details" };
  }
  const approvedNumbers = Array.isArray(gate.approvedNumbers) ? gate.approvedNumbers : ALLOWED_NUMBERS.slice();
  const approvedDestinations = Array.isArray(gate.approvedDestinations) ? gate.approvedDestinations : ALLOWED_NUMBERS.slice();
  for (const key of ["approvedNumbers", "approvedDestinations"]) {
    const list = key === "approvedNumbers" ? approvedNumbers : approvedDestinations;
    if (!Array.isArray(list) || list.length === 0 || !list.every(isE164)) {
      return { open: false, reason: `live-test gate closed: ${key} must be E.164 strings` };
    }
    if (list.includes(PROTECTED_NUMBER)) {
      return { open: false, reason: `live-test gate refused: protected number listed` };
    }
    for (const value of list) {
      if (!ALLOWED_SET.has(value)) {
        return { open: false, reason: `live-test gate refused: unapproved number ${maskNumber(value)}` };
      }
    }
  }
  if (!approvedNumbers.includes(CALLER_FROM) || !approvedNumbers.includes(SERVICE_TO)) {
    return { open: false, reason: "live-test gate closed: required test numbers not approved" };
  }
  const caps = {
    maxCalls: gate.maxCalls ?? HARD_CAPS.maxCalls,
    maxMinutes: gate.maxMinutes ?? HARD_CAPS.maxMinutes,
    maxConcurrentCalls: gate.maxConcurrentCalls ?? HARD_CAPS.maxConcurrentCalls,
    spendingCap: gate.spendingCap ?? gate.spendingCapUsd ?? HARD_CAPS.spendingCap,
    maxMinutesPerCall: gate.maxMinutesPerCall ?? HARD_CAPS.maxMinutesPerCall,
  };
  for (const key of ["maxCalls", "maxMinutes", "maxConcurrentCalls", "spendingCap"]) {
    const value = Number(caps[key]);
    if (!Number.isFinite(value) || value <= 0) {
      return { open: false, reason: `live-test gate closed: invalid ${key}` };
    }
    if (value > HARD_CAPS[key]) {
      return { open: false, reason: `live-test gate refused: ${key} ${value} exceeds approval cap ${HARD_CAPS[key]}` };
    }
  }
  if (!Number.isFinite(Number(caps.maxMinutesPerCall)) || Number(caps.maxMinutesPerCall) <= 0 || Number(caps.maxMinutesPerCall) > HARD_CAPS.maxMinutesPerCall) {
    return { open: false, reason: "live-test gate refused: maxMinutesPerCall exceeds 5" };
  }
  const expiryRaw = gate.expiry ?? gate.expiresAt ?? gate.expires;
  const expiryMs = typeof expiryRaw === "number" ? expiryRaw : Date.parse(expiryRaw);
  if (!Number.isFinite(expiryMs) || expiryMs <= now) {
    return { open: false, reason: "live-test gate closed: expired or invalid expiry" };
  }
  if (expiryMs > now + 48 * 60 * 60 * 1000) {
    return { open: false, reason: "live-test gate refused: expiry more than 48 hours away" };
  }
  return {
    open: true,
    reason: "open",
    gate: {
      ...gate,
      approvedNumbers,
      approvedDestinations,
      maxCalls: Number(caps.maxCalls),
      maxMinutes: Number(caps.maxMinutes),
      maxConcurrentCalls: Number(caps.maxConcurrentCalls),
      spendingCap: Number(caps.spendingCap),
      maxMinutesPerCall: Number(caps.maxMinutesPerCall),
      expiry: new Date(expiryMs).toISOString(),
      expiryMs,
    },
  };
}

function estimateUsage(state, now = Date.now()) {
  const run = state?.testRun || {};
  const runStart = run.startedAt ? Date.parse(run.startedAt) : 0;
  const calls = (state?.snapshot?.calls || []).filter((c) => !runStart || Date.parse(c.created_at || 0) >= runStart - 1000);
  let minutes = 0;
  for (const c of calls) {
    const start = Date.parse(c.created_at || c.connected_at || 0);
    const finished = ["ended", "transferred"].includes(c.state);
    const end = c.ended_at ? Date.parse(c.ended_at) : finished ? Date.parse(c.updated_at || now) : now;
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) minutes += (end - start) / 60000;
  }
  const callsUsed = Math.max(Number(run.callsUsed) || 0, calls.length);
  const rounded = Number(minutes.toFixed(2));
  return {
    callsUsed,
    minutes: rounded,
    estCostUsd: Number((rounded * HARD_CAPS.minuteCostUsd).toFixed(2)),
  };
}

function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (const arg of argv) {
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const clean = arg.slice(2);
    const i = clean.indexOf("=");
    if (i === -1) out[clean] = true;
    else out[clean.slice(0, i)] = clean.slice(i + 1);
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, { timeoutMs = 20000, ...options } = {}) {
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs), ...options });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, ok: res.ok, json, text };
}

function findPlaywright() {
  const candidates = [
    process.env.SOFTPHONE_PLAYWRIGHT,
    "playwright-core",
    "playwright",
    "playwright",
    "/path/to/contact-center/node_modules/playwright-core",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {}
  }
  throw new Error("Playwright not found. Set SOFTPHONE_PLAYWRIGHT to a playwright or playwright-core folder.");
}

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const p of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return undefined; // let Playwright pick its bundled browser
}

module.exports = {
  ROOT,
  CC_SWARM,
  GATE_PATH,
  LIVE_EVIDENCE_DIR,
  TMP,
  OPERATOR_PASSWORD_FILE,
  CALLER_FROM,
  SERVICE_TO,
  STAFF_TEST_TO,
  ALLOWED_NUMBERS,
  ALLOWED_SET,
  PROTECTED_NUMBER,
  HARD_CAPS,
  STAFF,
  STAFF_BY_AGENT,
  CALLERS,
  COPY,
  COPY_TESTS,
  busyLanes,
  busyWaves,
  timesAnswerAfterMs,
  timesExtraCalls,
  timesPlannedCalls,
  delayCalls,
  trialParts,
  trialCalls,
  TESTS,
  enabledTests,
  testById,
  isE164,
  maskNumber,
  refuse,
  readGate,
  estimateUsage,
  parseArgs,
  sleep,
  fetchJson,
  findPlaywright,
  findChrome,
};
