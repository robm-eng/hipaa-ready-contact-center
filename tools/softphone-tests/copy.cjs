// Copy-mode rules for the softphone tests (COPY_TEST=1).
// Target addresses, numbers, gate, ledger, quiet flag and evidence all point
// at the contact-center-test copy, never the live program. Kept free of
// secrets; no secret values are ever printed by these helpers.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CC_BUILD = path.resolve(REPO_ROOT, "..");
// Local rehearsals must never touch the real copy's ledger, gate or evidence.
const LOCAL_DEFAULT_ROOT = path.join(os.tmpdir(), "softphone-copy-rehearsal");
const LOCAL_DEFAULT = process.env.SOFTPHONE_LOCAL === "1" || Boolean(process.env.SOFTPHONE_FAKE_TELNYX_URL);
const COPY_ROOT = process.env.SOFTPHONE_COPY_ROOT || (LOCAL_DEFAULT ? LOCAL_DEFAULT_ROOT : path.join(CC_BUILD, "copy-setup"));
const COPY_CALLS_DIR = path.join(COPY_ROOT, "calls");

const COPY_SITE_URL = "https://contact-center-staging.example.com";
const COPY_RELAY_URL = "https://audio-relay-staging.example.com";
const COPY_CALLER_FROM = "+12028675302";
const COPY_SERVICE_TO = "+12028675303";
const COPY_ALLOWED_NUMBERS = Object.freeze([COPY_SERVICE_TO, COPY_CALLER_FROM]);
const COPY_ALLOWED_SET = new Set(COPY_ALLOWED_NUMBERS);

const LIVE_SITE_URL = "https://contact-center.example.com";
const LIVE_RELAY_URL = "https://audio-relay.example.com";
const LIVE_LINE = "+12028675300";
const PROTECTED_NUMBER = "+12028675304";
const LIVE_FUNC_IDS = Object.freeze([
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
]);

const COPY_LIMITS = Object.freeze({
  maxCalls: 30,
  maxDollars: 12,
  maxConcurrent: 4,
  maxCallMinutes: 5,
  minuteCostUsd: 0.17,
});

const DEFAULT_GATE_PATH = process.env.SOFTPHONE_GATE || path.join(COPY_CALLS_DIR, "gate.json");
const DEFAULT_LEDGER_PATH = process.env.SOFTPHONE_COPY_LEDGER || path.join(COPY_CALLS_DIR, "ledger.json");
const DEFAULT_EVIDENCE_DIR = process.env.SOFTPHONE_COPY_EVIDENCE || path.join(COPY_CALLS_DIR, "evidence");
const DEFAULT_PEOPLE_PATH = process.env.SOFTPHONE_COPY_PEOPLE || path.join(COPY_CALLS_DIR, "people.json");
const DEFAULT_TEST_LOGIN_PATH = process.env.SOFTPHONE_COPY_TEST_LOGIN || path.join(COPY_ROOT, "test-login.json");
const DEFAULT_QUIET_PATH = process.env.SOFTPHONE_COPY_QUIET || path.join(CC_BUILD, "QUIET");
const DEFAULT_QUIET_OVER_PATH = process.env.SOFTPHONE_COPY_QUIET_OVER || path.join(CC_BUILD, ".quiet-over");

function copyMode(env = process.env) {
  return env.COPY_TEST === "1" || env.SOFTPHONE_COPY === "1";
}

function isLocalRehearsal(env = process.env) {
  return env.SOFTPHONE_LOCAL === "1" || Boolean(env.SOFTPHONE_FAKE_TELNYX_URL);
}

function refuse(message) {
  const error = new Error("REFUSED: " + message);
  error.refused = true;
  return error;
}

function text(value) {
  return String(value ?? "").trim();
}

function canonicalUrl(raw) {
  const value = text(raw).replace(/\/+$/, "");
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return value.toLowerCase().replace(/\/+$/, "");
  }
}

function isLoopback(url) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function isLiveAddress(raw) {
  const value = text(raw);
  if (!value) return false;
  const lower = value.toLowerCase();
  if (LIVE_FUNC_IDS.some((id) => lower.includes(id))) return true;
  try {
    const host = new URL(value).host.toLowerCase();
    for (const live of [LIVE_SITE_URL, LIVE_RELAY_URL]) {
      if (host === new URL(live).host.toLowerCase()) return true;
    }
  } catch {}
  const canonical = canonicalUrl(value);
  return canonical === canonicalUrl(LIVE_SITE_URL) || canonical === canonicalUrl(LIVE_RELAY_URL);
}

function digitsOf(raw) {
  return text(raw).replace(/\D/g, "");
}

function isLiveNumber(raw) {
  return digitsOf(raw) === digitsOf(LIVE_LINE);
}

function isProtectedNumber(raw) {
  return digitsOf(raw) === digitsOf(PROTECTED_NUMBER);
}

function assertCopyNumber(number, role = "number") {
  const value = text(number);
  if (isLiveNumber(value)) throw refuse(`copy refused live number for ${role}`);
  if (isProtectedNumber(value)) throw refuse(`copy refused protected number for ${role}`);
  if (!COPY_ALLOWED_SET.has(value)) throw refuse(`copy refused number for ${role} (not a copy number)`);
  return value;
}

// Copy mode never talks to the live site or relay. Local rehearsal may use
// loopback addresses only when SOFTPHONE_LOCAL=1 with a fake Telnyx URL.
// Refuses any environment value that names the live site, live relay, live
// line, Rob's protected number, or any number/URL other than the copy's own.
function assertCopyEnv(env = process.env, { allowLoopback = isLocalRehearsal(env) } = {}) {
  const checks = [
    ["SOFTPHONE_APP_URL", COPY_SITE_URL],
    ["SOFTPHONE_RELAY_URL", COPY_RELAY_URL],
    ["SOFTPHONE_RELAY_PROBE_URL", COPY_RELAY_URL],
  ];
  for (const [key, expected] of checks) {
    const value = text(env[key]);
    if (!value) continue;
    if (isLiveAddress(value)) throw refuse(`copy refused live address in ${key}`);
    if (allowLoopback) {
      if (!isLoopback(value)) throw refuse(`local copy rehearsal ${key} must be loopback`);
    } else if (canonicalUrl(value) !== canonicalUrl(expected)) {
      throw refuse(`copy refused ${key}: only ${expected} is allowed`);
    }
  }
  for (const [key, value] of Object.entries(env)) {
    const raw = text(value);
    if (!raw) continue;
    if (key.startsWith("SOFTPHONE_") && (isLiveAddress(raw) || LIVE_FUNC_IDS.some((id) => raw.toLowerCase().includes(id)))) {
      throw refuse(`copy refused live address in ${key}`);
    }
    if (/URL|SITE|RELAY|ENDPOINT/i.test(key) && /https?:\/\//i.test(raw)) {
      if (isLiveAddress(raw) || LIVE_FUNC_IDS.some((id) => raw.toLowerCase().includes(id))) {
        throw refuse(`copy refused live address in ${key}`);
      }
    }
  }
  const allowedRaw = text(env.COPY_ALLOWED_NUMBERS);
  if (allowedRaw) {
    const listed = allowedRaw.split(",").map((s) => text(s)).filter(Boolean);
    for (const value of listed) {
      if (isLiveNumber(value)) throw refuse("copy refused live number in COPY_ALLOWED_NUMBERS");
      if (isProtectedNumber(value)) throw refuse("copy refused protected number in COPY_ALLOWED_NUMBERS");
      if (!COPY_ALLOWED_SET.has(value)) throw refuse("copy refused another number in COPY_ALLOWED_NUMBERS");
    }
    const sorted = [...new Set(listed)].sort();
    if (sorted.length !== COPY_ALLOWED_NUMBERS.length || sorted.some((v, i) => v !== [...COPY_ALLOWED_NUMBERS].sort()[i])) {
      throw refuse("COPY_ALLOWED_NUMBERS must be exactly the two copy numbers");
    }
  }
  return true;
}

function assertCopyTargets({ siteUrl, relayUrl, env = process.env, allowLoopback = isLocalRehearsal(env) } = {}) {
  assertCopyEnv(env, { allowLoopback });
  const siteRaw = text(siteUrl);
  const relayRaw = text(relayUrl);
  if (!siteRaw || !relayRaw) throw refuse("copy needs both site and relay addresses");
  if (isLiveAddress(siteRaw) || isLiveAddress(relayRaw)) {
    throw refuse("copy refused live site or live relay address");
  }
  if (allowLoopback) {
    if (!isLoopback(siteRaw) || !isLoopback(relayRaw)) {
      throw refuse("local copy rehearsal may only use loopback site and relay addresses");
    }
    return { siteUrl: canonicalUrl(siteRaw), relayUrl: canonicalUrl(relayRaw), local: true };
  }
  const site = canonicalUrl(siteRaw);
  const relay = canonicalUrl(relayRaw);
  if (site !== canonicalUrl(COPY_SITE_URL)) throw refuse("copy site must be " + COPY_SITE_URL);
  if (relay !== canonicalUrl(COPY_RELAY_URL)) throw refuse("copy relay must be " + COPY_RELAY_URL);
  return { siteUrl: copySiteUrl(), relayUrl: copyRelayUrl(), local: false };
}

function copySiteUrl(env = process.env) {
  // Local rehearsal supplies its own loopback URL in SOFTPHONE_APP_URL.
  if (isLocalRehearsal(env) && isLoopback(env.SOFTPHONE_APP_URL)) {
    return canonicalUrl(env.SOFTPHONE_APP_URL);
  }
  return COPY_SITE_URL;
}

function copyRelayUrl(env = process.env) {
  if (isLocalRehearsal(env) && isLoopback(env.SOFTPHONE_RELAY_URL)) {
    return canonicalUrl(env.SOFTPHONE_RELAY_URL);
  }
  return COPY_RELAY_URL;
}

function copyGatePath(env = process.env) {
  return env.SOFTPHONE_GATE || DEFAULT_GATE_PATH;
}

function copyLedgerPath(env = process.env) {
  return env.SOFTPHONE_COPY_LEDGER || DEFAULT_LEDGER_PATH;
}

function copyEvidenceDir(env = process.env) {
  return env.SOFTPHONE_COPY_EVIDENCE || DEFAULT_EVIDENCE_DIR;
}

function copyPeoplePath(env = process.env) {
  return env.SOFTPHONE_COPY_PEOPLE || DEFAULT_PEOPLE_PATH;
}

function copyTestLoginPath(env = process.env) {
  return env.SOFTPHONE_COPY_TEST_LOGIN || DEFAULT_TEST_LOGIN_PATH;
}

function copyQuietPath(env = process.env) {
  return env.SOFTPHONE_COPY_QUIET || DEFAULT_QUIET_PATH;
}

function copyQuietOverPath(env = process.env) {
  return env.SOFTPHONE_COPY_QUIET_OVER || DEFAULT_QUIET_OVER_PATH;
}

function envCopyLimits(env = process.env) {
  const num = (raw, fallback, hard, int = true) => {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return fallback;
    const clamped = Math.min(hard, value);
    return int ? Math.floor(clamped) : clamped;
  };
  return {
    maxCalls: num(env.COPY_MAX_CALLS, COPY_LIMITS.maxCalls, COPY_LIMITS.maxCalls),
    maxDollars: num(env.COPY_MAX_DOLLARS, COPY_LIMITS.maxDollars, COPY_LIMITS.maxDollars, false),
    maxConcurrent: num(env.COPY_MAX_CONCURRENT, COPY_LIMITS.maxConcurrent, COPY_LIMITS.maxConcurrent),
    maxCallMinutes: num(env.COPY_MAX_CALL_MINUTES, COPY_LIMITS.maxCallMinutes, COPY_LIMITS.maxCallMinutes, false),
    minuteCostUsd: COPY_LIMITS.minuteCostUsd,
  };
}

// Copy gate file: its own gate under copy-setup/calls/gate.json. Must be
// explicitly open, unexpired within 48 h, and inside the copy limits.
function readCopyGate(file = copyGatePath(), now = Date.now(), limits = envCopyLimits()) {
  if (!file || !fs.existsSync(file)) {
    return { open: false, reason: "copy gate closed: " + file + " not present" };
  }
  let gate;
  try {
    gate = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { open: false, reason: "copy gate closed: invalid JSON" };
  }
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
    return { open: false, reason: "copy gate closed: not an object" };
  }
  if (gate.open === false || gate.allowed === false || gate.enabled === false) {
    return { open: false, reason: "copy gate is set closed" };
  }
  const explicitOpen = gate.open === true || gate.allowed === true || gate.enabled === true;
  if (!explicitOpen) return { open: false, reason: "copy gate closed: no open:true" };
  if (gate.live === true || gate.target === "live" || isLiveAddress(gate.siteUrl) || isLiveAddress(gate.relayUrl)) {
    return { open: false, reason: "copy gate refused: names live target" };
  }
  const numbers = Array.isArray(gate.approvedNumbers) ? gate.approvedNumbers : COPY_ALLOWED_NUMBERS.slice();
  if (numbers.length !== COPY_ALLOWED_NUMBERS.length) {
    return { open: false, reason: "copy gate refused: approvedNumbers must be exactly the two copy numbers" };
  }
  for (const value of numbers) {
    if (value === PROTECTED_NUMBER || isLiveNumber(value)) {
      return { open: false, reason: "copy gate refused: live or protected number listed" };
    }
    if (!COPY_ALLOWED_SET.has(value)) return { open: false, reason: "copy gate refused: unapproved number listed" };
  }
  if (!numbers.includes(COPY_CALLER_FROM) || !numbers.includes(COPY_SERVICE_TO)) {
    return { open: false, reason: "copy gate closed: copy test numbers not approved" };
  }
  const caps = {
    maxCalls: gate.maxCalls ?? limits.maxCalls,
    maxDollars: gate.maxDollars ?? gate.spendingCap ?? gate.spendingCapUsd ?? limits.maxDollars,
    maxConcurrent: gate.maxConcurrent ?? gate.maxConcurrentCalls ?? limits.maxConcurrent,
    maxCallMinutes: gate.maxCallMinutes ?? gate.maxMinutesPerCall ?? limits.maxCallMinutes,
    maxMinutes: gate.maxMinutes ?? limits.maxCallMinutes * limits.maxCalls,
    minuteCostUsd: limits.minuteCostUsd,
  };
  for (const key of ["maxCalls", "maxDollars", "maxConcurrent", "maxCallMinutes", "maxMinutes"]) {
    const value = Number(caps[key]);
    if (!Number.isFinite(value) || value <= 0) {
      return { open: false, reason: `copy gate closed: invalid ${key}` };
    }
  }
  if (caps.maxCalls > limits.maxCalls) return { open: false, reason: `copy gate refused: maxCalls exceeds ${limits.maxCalls}` };
  if (caps.maxDollars > limits.maxDollars) return { open: false, reason: `copy gate refused: maxDollars exceeds ${limits.maxDollars}` };
  if (caps.maxConcurrent > limits.maxConcurrent) return { open: false, reason: `copy gate refused: maxConcurrent exceeds ${limits.maxConcurrent}` };
  if (caps.maxCallMinutes > limits.maxCallMinutes) return { open: false, reason: `copy gate refused: maxCallMinutes exceeds ${limits.maxCallMinutes}` };
  const expiryRaw = gate.expiry ?? gate.expiresAt ?? gate.expires;
  const expiryMs = typeof expiryRaw === "number" ? expiryRaw : Date.parse(expiryRaw);
  if (!Number.isFinite(expiryMs) || expiryMs <= now) {
    return { open: false, reason: "copy gate closed: expired or invalid expiry" };
  }
  if (expiryMs > now + 48 * 60 * 60 * 1000) {
    return { open: false, reason: "copy gate refused: expiry more than 48 hours away" };
  }
  return {
    open: true,
    reason: "open",
    gate: {
      ...gate,
      approvedNumbers: numbers,
      maxCalls: Number(caps.maxCalls),
      maxDollars: Number(caps.maxDollars),
      maxConcurrent: Number(caps.maxConcurrent),
      maxCallMinutes: Number(caps.maxCallMinutes),
      maxMinutes: Number(caps.maxMinutes),
      // Aliases so the shared runner can read the same cap names as live.
      spendingCap: Number(caps.maxDollars),
      maxConcurrentCalls: Number(caps.maxConcurrent),
      maxMinutesPerCall: Number(caps.maxCallMinutes),
      minuteCostUsd: limits.minuteCostUsd,
      expiry: new Date(expiryMs).toISOString(),
      expiryMs,
    },
  };
}

// ../QUIET blocks while it exists and is newer than ../.quiet-over.
function quietIsActive(quietPath = copyQuietPath(), quietOverPath = copyQuietOverPath(), stat = fs.statSync) {
  let quietAt = null;
  try {
    quietAt = stat(quietPath).mtimeMs;
  } catch {
    return false;
  }
  let overAt = null;
  if (quietOverPath) {
    try {
      overAt = stat(quietOverPath).mtimeMs;
    } catch {
      overAt = null;
    }
  }
  return !(Number.isFinite(overAt) && overAt >= quietAt);
}

// ---------------------------------------------------------------- ledger --
function emptyLedger() {
  return { version: 1, runs: [], calls: [] };
}

function loadLedger(file = copyLedgerPath()) {
  if (!file || !fs.existsSync(file)) return emptyLedger();
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw refuse("copy ledger is not valid JSON: " + file);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw refuse("copy ledger is not an object");
  return {
    version: 1,
    runs: Array.isArray(doc.runs) ? doc.runs : [],
    calls: Array.isArray(doc.calls) ? doc.calls : [],
  };
}

function saveLedger(ledger, file = copyLedgerPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, file);
  return file;
}

function ledgerUsage(ledger, { now = Date.now(), limits = envCopyLimits() } = {}) {
  const calls = Array.isArray(ledger?.calls) ? ledger.calls : [];
  let active = 0;
  let seconds = 0;
  for (const entry of calls) {
    const state = String(entry.state || "done");
    if (state === "reserved" || state === "active") {
      active += 1;
      // Reservations hold the worst-case minutes until settled so a later
      // run cannot spend the same dollars twice.
      const planned = Number(entry.plannedSeconds);
      seconds += Number.isFinite(planned) && planned > 0 ? planned : limits.maxCallMinutes * 60;
      continue;
    }
    const actual = Number(entry.seconds);
    if (Number.isFinite(actual) && actual > 0) {
      seconds += Math.min(actual, limits.maxCallMinutes * 60);
    } else {
      const start = Date.parse(entry.startedAt || 0);
      const end = entry.endedAt ? Date.parse(entry.endedAt) : now;
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        seconds += Math.min(limits.maxCallMinutes * 60, (end - start) / 1000);
      }
    }
  }
  const dollars = (seconds / 60) * limits.minuteCostUsd;
  return {
    calls: calls.length,
    active,
    seconds: Math.round(seconds * 1000) / 1000,
    dollars: Math.round(dollars * 1e6) / 1e6,
  };
}

function checkLedgerBudget(ledger, { callsNeeded = 1, concurrentNeeded = callsNeeded, limits = envCopyLimits(), now = Date.now() } = {}) {
  const usage = ledgerUsage(ledger, { now, limits });
  if (usage.calls + callsNeeded > limits.maxCalls) {
    return { ok: false, reason: `copy call limit would be exceeded (${usage.calls} used + ${callsNeeded} planned > ${limits.maxCalls})`, usage };
  }
  if (usage.active + concurrentNeeded > limits.maxConcurrent) {
    return { ok: false, reason: `copy concurrent limit would be exceeded (${usage.active} active + ${concurrentNeeded} > ${limits.maxConcurrent})`, usage };
  }
  const worstAdditional = (callsNeeded * limits.maxCallMinutes * limits.minuteCostUsd);
  if (usage.dollars + worstAdditional > limits.maxDollars + 1e-9) {
    return { ok: false, reason: `copy dollar limit would be exceeded ($${usage.dollars.toFixed(2)} used + $${worstAdditional.toFixed(2)} worst case > $${limits.maxDollars})`, usage };
  }
  return { ok: true, reason: "ok", usage };
}

function reserveLedger(ledger, { runId, testId, count = 1, limits = envCopyLimits(), now = Date.now() } = {}) {
  const check = checkLedgerBudget(ledger, { callsNeeded: count, concurrentNeeded: count, limits, now });
  if (!check.ok) throw refuse(check.reason);
  const startedAt = new Date(now).toISOString();
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const id = `call_${now.toString(36)}_${ledger.calls.length + 1}_${Math.random().toString(36).slice(2, 7)}`;
    ledger.calls.push({
      id,
      runId: String(runId || ""),
      testId: String(testId || ""),
      startedAt,
      endedAt: null,
      state: "reserved",
      plannedSeconds: limits.maxCallMinutes * 60,
      seconds: 0,
    });
    ids.push(id);
  }
  if (runId && !ledger.runs.some((r) => r.id === runId)) {
    ledger.runs.push({ id: runId, startedAt, finishedAt: null });
  }
  return ids;
}

function settleLedgerEntries(ledger, ids, { seconds = null, ok = true, note = "", now = Date.now(), limits = envCopyLimits() } = {}) {
  const endedAt = new Date(now).toISOString();
  const idSet = new Set(ids || []);
  let settled = 0;
  for (const entry of ledger.calls) {
    if (!idSet.has(entry.id)) continue;
    const start = Date.parse(entry.startedAt || 0);
    const elapsed = Number.isFinite(start) && now > start ? (now - start) / 1000 : 0;
    const value = Number.isFinite(Number(seconds)) && Number(seconds) >= 0 ? Number(seconds) : elapsed;
    entry.seconds = Math.round(Math.min(limits.maxCallMinutes * 60, value) * 1000) / 1000;
    entry.endedAt = endedAt;
    entry.state = "done";
    entry.ok = Boolean(ok);
    if (note) entry.note = String(note).slice(0, 200);
    settled += 1;
  }
  return settled;
}

function finishLedgerRun(ledger, runId, { ok = true, now = Date.now() } = {}) {
  const run = ledger.runs.find((r) => r.id === runId);
  if (run) {
    run.finishedAt = new Date(now).toISOString();
    run.ok = Boolean(ok);
  }
}

function writeCopyEvidence(dir, name, doc) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${name}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return file;
}

// Pre-call guard shared by the copy runner and each copy test child.
// Returns refusal text or null.
function preCallRefusal({ gate = null, ledger = null, env = process.env, now = Date.now(), requireGate = !isLocalRehearsal(env) } = {}) {
  if (quietIsActive(copyQuietPath(env), copyQuietOverPath(env))) return "QUIET is active (newer than .quiet-over)";
  if (requireGate) {
    const file = gate || copyGatePath(env);
    const read = readCopyGate(file, now, envCopyLimits(env));
    if (!read.open) return read.reason;
  }
  if (ledger) {
    const usage = ledgerUsage(ledger, { now, limits: envCopyLimits(env) });
    const limits = envCopyLimits(env);
    if (usage.calls >= limits.maxCalls) return `copy call limit reached (${usage.calls}/${limits.maxCalls}) across all runs`;
    if (usage.dollars >= limits.maxDollars) return `copy dollar limit reached ($${usage.dollars.toFixed(2)}/$${limits.maxDollars})`;
  }
  return null;
}

module.exports = {
  REPO_ROOT,
  CC_BUILD,
  COPY_ROOT,
  COPY_CALLS_DIR,
  COPY_SITE_URL,
  COPY_RELAY_URL,
  COPY_CALLER_FROM,
  COPY_SERVICE_TO,
  COPY_ALLOWED_NUMBERS,
  COPY_LIMITS,
  LIVE_SITE_URL,
  LIVE_RELAY_URL,
  LIVE_LINE,
  PROTECTED_NUMBER,
  DEFAULT_GATE_PATH,
  DEFAULT_LEDGER_PATH,
  DEFAULT_EVIDENCE_DIR,
  DEFAULT_PEOPLE_PATH,
  DEFAULT_TEST_LOGIN_PATH,
  DEFAULT_QUIET_PATH,
  DEFAULT_QUIET_OVER_PATH,
  copyMode,
  isLocalRehearsal,
  refuse,
  canonicalUrl,
  isLoopback,
  isLiveAddress,
  isLiveNumber,
  isProtectedNumber,
  assertCopyNumber,
  assertCopyEnv,
  assertCopyTargets,
  copySiteUrl,
  copyRelayUrl,
  copyGatePath,
  copyLedgerPath,
  copyEvidenceDir,
  copyPeoplePath,
  copyTestLoginPath,
  copyQuietPath,
  copyQuietOverPath,
  envCopyLimits,
  readCopyGate,
  quietIsActive,
  emptyLedger,
  loadLedger,
  saveLedger,
  ledgerUsage,
  checkLedgerBudget,
  reserveLedger,
  settleLedgerEntries,
  finishLedgerRun,
  writeCopyEvidence,
  preCallRefusal,
};
