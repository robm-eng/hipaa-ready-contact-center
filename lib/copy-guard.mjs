// Guard rails for a test copy of the live program (COPY_OF_LIVE=1).
// Copy manifests never name live identifiers; every check lives here instead.
import { defaultEnv } from "./env-default.mjs";
import {
  COPY_ACCOUNT_ACTION_MESSAGE,
  COPY_CALL_LIMIT_MESSAGE,
  COPY_CONCURRENT_LIMIT_MESSAGE,
  COPY_DOLLAR_LIMIT_MESSAGE,
  COPY_LIVE_DB_MESSAGE,
  COPY_LIVE_LINE_MESSAGE,
  COPY_LIVE_TARGET_MESSAGE,
  COPY_NUMBER_NOT_ALLOWED_MESSAGE,
  COPY_RECORDING_MESSAGE,
} from "./refusal-messages.mjs";

export const COPY_OF_LIVE_ENV = "COPY_OF_LIVE";
export const CENTER_RELAY_URL_ENV = "CENTER_RELAY_URL";
export const COPY_ALLOWED_NUMBERS_ENV = "COPY_ALLOWED_NUMBERS";
export const COPY_VERSION_ENV = "COPY_VERSION";
export const COPY_MAX_CALLS_ENV = "COPY_MAX_CALLS";
export const COPY_MAX_DOLLARS_ENV = "COPY_MAX_DOLLARS";
export const COPY_MAX_CONCURRENT_ENV = "COPY_MAX_CONCURRENT";
export const COPY_MAX_CALL_MINUTES_ENV = "COPY_MAX_CALL_MINUTES";
export const COPY_RECORDING_BUCKET_ENV = "COPY_RECORDING_BUCKET";

export const COPY_LIMIT_DEFAULTS = Object.freeze({
  maxCalls: 30,
  maxDollars: 12,
  maxConcurrent: 4,
  maxCallMinutes: 5,
});
export const COPY_HARD_MAX = COPY_LIMIT_DEFAULTS;
export const COPY_MINUTE_COST_USD = 0.17;

export const LIVE_LINE = "+12028675300";
export const LIVE_SITE_URL =
  "https://contact-center.example.com";
export const LIVE_RELAY_URL =
  "https://audio-relay.example.com";
export const LIVE_FUNC_IDS = Object.freeze([
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
]);
export const LIVE_SQLDB_ID = "00000000-0000-4000-8000-000000000003";
export const LIVE_RECORDING_BUCKET = "cc-recordings-example";

function text(value) {
  return String(value ?? "").trim();
}

export function copyOfLive(env = defaultEnv()) {
  return text(env?.[COPY_OF_LIVE_ENV]) === "1";
}

export function relayUrlFromEnv(env = defaultEnv()) {
  const preferred = text(env?.[CENTER_RELAY_URL_ENV]).replace(/\/+$/, "");
  if (preferred) return preferred;
  return text(env?.SOFTPHONE_RELAY_URL).replace(/\/+$/, "");
}

export function relayUrlSource(env = defaultEnv()) {
  if (text(env?.[CENTER_RELAY_URL_ENV])) return CENTER_RELAY_URL_ENV;
  if (text(env?.SOFTPHONE_RELAY_URL)) return "SOFTPHONE_RELAY_URL";
  return null;
}

export function canonicalUrl(raw) {
  const value = text(raw);
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return value.toLowerCase().replace(/\/+$/, "");
  }
}

export function isLiveAddress(raw) {
  const value = text(raw);
  if (!value) return false;
  const lower = value.toLowerCase();
  if (LIVE_FUNC_IDS.some((id) => lower.includes(id))) return true;
  if (lower.includes(LIVE_SQLDB_ID)) return true;
  if (lower.includes(LIVE_RECORDING_BUCKET)) return true;
  try {
    const host = new URL(value).host.toLowerCase();
    for (const live of [LIVE_SITE_URL, LIVE_RELAY_URL]) {
      if (host === new URL(live).host.toLowerCase()) return true;
    }
  } catch {
    /* not a URL; fall through to string compare */
  }
  const canonical = canonicalUrl(value);
  return (
    canonical === canonicalUrl(LIVE_SITE_URL) ||
    canonical === canonicalUrl(LIVE_RELAY_URL)
  );
}

export function normalizeCopyNumber(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value || /^sip:/i.test(value)) return null;
  value = value.replace(/[\s().-]/g, "");
  if (/^00\d+$/.test(value)) value = `+${value.slice(2)}`;
  if (/^\d{11}$/.test(value) && value.startsWith("1")) value = `+${value}`;
  if (/^\d{10}$/.test(value)) value = `+1${value}`;
  if (!/^\+[1-9]\d{7,14}$/.test(value)) return null;
  return value;
}

function digitsOf(raw) {
  return text(raw).replace(/\D/g, "");
}

export function isLiveLine(raw) {
  return digitsOf(raw) === digitsOf(LIVE_LINE);
}

export function copyAllowedNumbers(env = defaultEnv()) {
  const raw = text(env?.[COPY_ALLOWED_NUMBERS_ENV]);
  if (!raw) return [];
  const numbers = [];
  for (const part of raw.split(/[,\s;]+/)) {
    const normalized = normalizeCopyNumber(part);
    if (!normalized) continue;
    if (normalized === LIVE_LINE) continue;
    if (!numbers.includes(normalized)) numbers.push(normalized);
  }
  return numbers;
}

function boundedNumber(raw, fallback, hardMax, { integer = true } = {}) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  const clamped = Math.min(hardMax, value);
  return integer ? Math.floor(clamped) : clamped;
}

export function copyLimits(env = defaultEnv()) {
  return {
    maxCalls: boundedNumber(env?.[COPY_MAX_CALLS_ENV], COPY_LIMIT_DEFAULTS.maxCalls, COPY_HARD_MAX.maxCalls),
    maxDollars: boundedNumber(
      env?.[COPY_MAX_DOLLARS_ENV],
      COPY_LIMIT_DEFAULTS.maxDollars,
      COPY_HARD_MAX.maxDollars,
      { integer: false },
    ),
    maxConcurrent: boundedNumber(
      env?.[COPY_MAX_CONCURRENT_ENV],
      COPY_LIMIT_DEFAULTS.maxConcurrent,
      COPY_HARD_MAX.maxConcurrent,
    ),
    maxCallMinutes: boundedNumber(
      env?.[COPY_MAX_CALL_MINUTES_ENV],
      COPY_LIMIT_DEFAULTS.maxCallMinutes,
      COPY_HARD_MAX.maxCallMinutes,
      { integer: false },
    ),
    version: text(env?.[COPY_VERSION_ENV]) || "1",
  };
}

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!value) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function callRecordFrom(key, value) {
  if (!key.startsWith("call:") && !key.startsWith("history:")) return null;
  if (key.startsWith("call:") && value && typeof value === "object" && value.id) return value;
  const nested = value?.call;
  if (key.startsWith("history:") && nested && typeof nested === "object" && nested.id) return nested;
  return null;
}

// Calls and spend for the current copy version, read from Center records.
export function copyUsageFromRecords(records, options = {}) {
  const env = options.env ?? defaultEnv();
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const limits = copyLimits(env);
  const calls = new Map();
  for (const [key, value] of Object.entries(records ?? {})) {
    const call = callRecordFrom(key, value);
    if (!call || calls.has(call.id)) continue;
    if (call.copy_version && String(call.copy_version) !== limits.version) continue;
    calls.set(call.id, call);
  }
  let active = 0;
  let seconds = 0;
  for (const call of calls.values()) {
    const ended = Boolean(call.ended_at) || ["ended", "transferred"].includes(call.state);
    if (!ended) active += 1;
    const start =
      parseTime(call.started_at) ??
      parseTime(call.connected_at) ??
      parseTime(call.created_at) ??
      parseTime(call.updated_at);
    const end = parseTime(call.ended_at) ?? now;
    if (start !== null && end !== null && end > start) {
      const maxSeconds = Math.max(0, limits.maxCallMinutes * 60);
      seconds += Math.min(maxSeconds, (end - start) / 1000);
    }
  }
  const dollars = (seconds / 60) * COPY_MINUTE_COST_USD;
  return {
    version: limits.version,
    calls: calls.size,
    active,
    seconds: Math.round(seconds * 1000) / 1000,
    dollars: Math.round(dollars * 1e6) / 1e6,
    includesCurrentCall: false,
  };
}

function refusal(code, message, status = 403) {
  return { ok: false, code, message, status };
}

function callDestinationList(to) {
  if (Array.isArray(to)) return to;
  return [to];
}

const CALL_KINDS = new Set(["dial", "callback", "transfer"]);

// One pure check used for every outbound dial, transfer, callback, message and
// fax in a copy. Returns null when allowed, a refusal object otherwise.
export function copyDestinationRefusal(destination, options = {}) {
  const env = options.env ?? defaultEnv();
  if (!copyOfLive(env)) return null;
  const kind = String(options.kind ?? "dial");
  const destinations = callDestinationList(destination);
  if (destinations.length === 0) {
    return refusal("COPY_NUMBER_NOT_ALLOWED", COPY_NUMBER_NOT_ALLOWED_MESSAGE);
  }
  for (const raw of destinations) {
    if (isLiveLine(raw)) {
      return refusal("COPY_LIVE_LINE", COPY_LIVE_LINE_MESSAGE);
    }
    if (!normalizeCopyNumber(String(raw ?? ""))) {
      return refusal("COPY_NUMBER_NOT_ALLOWED", COPY_NUMBER_NOT_ALLOWED_MESSAGE);
    }
  }
  const allowed = copyAllowedNumbers(env);
  for (const raw of destinations) {
    const normalized = normalizeCopyNumber(String(raw ?? ""));
    if (!allowed.includes(normalized)) {
      return refusal("COPY_NUMBER_NOT_ALLOWED", COPY_NUMBER_NOT_ALLOWED_MESSAGE);
    }
  }
  if (!CALL_KINDS.has(kind)) return null;
  const limits = copyLimits(env);
  const usage = options.usage ?? {
    version: limits.version,
    calls: 0,
    active: 0,
    seconds: 0,
    dollars: 0,
  };
  const fresh =
    usage.version && String(usage.version) === limits.version
      ? usage
      : { calls: 0, active: 0, seconds: 0, dollars: 0 };
  const spent =
    Number.isFinite(Number(fresh.dollars))
      ? Number(fresh.dollars)
      : ((Number(fresh.seconds) || 0) / 60) * COPY_MINUTE_COST_USD;
  const callCount = Number(fresh.calls) || 0;
  const activeCount = Number(fresh.active) || 0;
  // When the Center dial runs, the new call record already exists in the
  // snapshot; that call is allowed up to the limit and only the next is refused.
  const current = options.includesCurrentCall === true || usage?.includesCurrentCall === true;
  if (current ? callCount > limits.maxCalls : callCount >= limits.maxCalls) {
    return refusal("COPY_CALL_LIMIT", COPY_CALL_LIMIT_MESSAGE, 429);
  }
  if (current ? activeCount > limits.maxConcurrent : activeCount >= limits.maxConcurrent) {
    return refusal("COPY_CONCURRENT_LIMIT", COPY_CONCURRENT_LIMIT_MESSAGE, 429);
  }
  if (spent >= limits.maxDollars) {
    return refusal("COPY_DOLLAR_LIMIT", COPY_DOLLAR_LIMIT_MESSAGE, 429);
  }
  return null;
}

export function copyInboundRefusal(options = {}) {
  const env = options.env ?? defaultEnv();
  if (!copyOfLive(env)) return null;
  const from = options.from;
  const to = options.to;
  if (isLiveLine(from) || isLiveLine(to)) {
    return refusal("COPY_LIVE_LINE", COPY_LIVE_LINE_MESSAGE);
  }
  const allowed = copyAllowedNumbers(env);
  const normalizedFrom = normalizeCopyNumber(String(from ?? ""));
  const normalizedTo = normalizeCopyNumber(String(to ?? ""));
  if (
    !normalizedFrom ||
    !normalizedTo ||
    !allowed.includes(normalizedFrom) ||
    !allowed.includes(normalizedTo)
  ) {
    return refusal("COPY_NUMBER_NOT_ALLOWED", COPY_NUMBER_NOT_ALLOWED_MESSAGE);
  }
  // An inbound call also counts against the copy's per-version limits.
  return copyDestinationRefusal(normalizedTo, {
    env,
    usage: options.usage,
    kind: "dial",
    includesCurrentCall: false,
  });
}

export function throwCopyRefusal(decision) {
  const error = new Error(decision?.message || COPY_NUMBER_NOT_ALLOWED_MESSAGE);
  error.status = decision?.status ?? 403;
  error.code = decision?.code ?? "COPY_REFUSED";
  throw error;
}

function empty(value) {
  return value === undefined || value === null || value === "";
}

export function copyRecordingAllowed(env = defaultEnv()) {
  if (!copyOfLive(env)) return true;
  const own = text(env?.[COPY_RECORDING_BUCKET_ENV]);
  return Boolean(own) && !isLiveAddress(own) && own !== LIVE_RECORDING_BUCKET;
}

function liveMarkerIn(value, seen = new Set()) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    if (isLiveAddress(value) || isLiveLine(value)) return value.slice(0, 80);
    const lower = value.toLowerCase();
    if (lower.includes(LIVE_RECORDING_BUCKET)) return LIVE_RECORDING_BUCKET;
    if (LIVE_FUNC_IDS.some((id) => lower.includes(id))) return "live-func-id";
    if (lower.includes(LIVE_SQLDB_ID)) return "live-sqldb-id";
    return null;
  }
  if (typeof value !== "object") return null;
  if (seen.has(value)) return null;
  seen.add(value);
  for (const [key, item] of Object.entries(value)) {
    const hit = liveMarkerIn(key, seen) ?? liveMarkerIn(item, seen);
    if (hit) return hit;
  }
  return null;
}

export function recordsHoldLiveRows(records, extraRows = []) {
  for (const [key, value] of Object.entries(records ?? {})) {
    const hit = liveMarkerIn(key) ?? liveMarkerIn(value);
    if (hit) return { key, hit };
  }
  for (const row of extraRows ?? []) {
    const hit = liveMarkerIn(row);
    if (hit) return { key: "row", hit };
  }
  return null;
}

// Everything that must hold before a site or relay copy starts serving.
// Returns a list of plain problem objects; empty means allowed.
export function copyStartProblems(options = {}) {
  const env = options.env ?? defaultEnv();
  if (!copyOfLive(env)) return [];
  const problems = [];
  // Only the addresses the copy will actually use are checked. An
  // organization-injected SOFTPHONE_RELAY_URL may hold the live relay; the
  // program prefers CENTER_RELAY_URL and never refuses because of an ignored
  // fallback value. When CENTER_RELAY_URL is absent, the fallback is checked.
  const relay = relayUrlFromEnv(env);
  const addressChecks = [
    ["APP_PUBLIC_URL", env?.APP_PUBLIC_URL],
    ["CENTER_URL", env?.CENTER_URL],
    [relayUrlSource(env) ?? CENTER_RELAY_URL_ENV, relay],
    ["siteUrl", options.siteUrl],
    ["relayUrl", options.relayUrl],
  ];
  for (const [name, value] of addressChecks) {
    if (!empty(value) && isLiveAddress(value)) {
      problems.push({
        code: "COPY_LIVE_ADDRESS",
        name,
        message: `${COPY_LIVE_TARGET_MESSAGE} (${name})`,
      });
    }
  }
  if (!relay) {
    problems.push({
      code: "COPY_RELAY_MISSING",
      name: CENTER_RELAY_URL_ENV,
      message: "A test copy needs CENTER_RELAY_URL pointing at its own relay.",
    });
  }
  const allowed = copyAllowedNumbers(env);
  if (allowed.length === 0) {
    problems.push({
      code: "COPY_ALLOWED_NUMBERS_MISSING",
      name: COPY_ALLOWED_NUMBERS_ENV,
      message: "A test copy needs COPY_ALLOWED_NUMBERS with its own test numbers.",
    });
  }
  const rawAllowed = text(env?.[COPY_ALLOWED_NUMBERS_ENV]);
  if (rawAllowed && rawAllowed.split(/[,\s;]+/).some((part) => isLiveLine(part))) {
    problems.push({
      code: "COPY_LIVE_LINE",
      name: COPY_ALLOWED_NUMBERS_ENV,
      message: `${COPY_LIVE_LINE_MESSAGE} Remove it from COPY_ALLOWED_NUMBERS.`,
    });
  }
  if (copyOfLive(env) && text(env?.CC_FEATURE_RECORDING) === "1" && !copyRecordingAllowed(env)) {
    problems.push({
      code: "COPY_RECORDING",
      name: "CC_FEATURE_RECORDING",
      message: COPY_RECORDING_MESSAGE,
    });
  }
  if (
    text(env?.CC_RECORDING_BUCKET) === LIVE_RECORDING_BUCKET ||
    text(env?.CC_RECORDING_BUCKET).toLowerCase().includes(LIVE_RECORDING_BUCKET)
  ) {
    problems.push({
      code: "COPY_RECORDING",
      name: "CC_RECORDING_BUCKET",
      message: COPY_RECORDING_MESSAGE,
    });
  }
  const liveRow = options.records
    ? recordsHoldLiveRows(options.records, options.rows)
    : options.rows
      ? recordsHoldLiveRows(null, options.rows)
      : null;
  if (liveRow) {
    problems.push({
      code: "COPY_LIVE_DB_ROWS",
      name: "database",
      message: COPY_LIVE_DB_MESSAGE,
    });
  }
  if (typeof options.databaseCheck === "function") {
    const extra = options.databaseCheck();
    if (extra) {
      const entries = Array.isArray(extra) ? extra : [extra];
      for (const entry of entries) {
        if (!entry) continue;
        problems.push(
          typeof entry === "string"
            ? { code: "COPY_LIVE_DB_ROWS", name: "database", message: entry }
            : entry,
        );
      }
    }
  }
  return problems;
}

export function assertCopyStart(options = {}) {
  const problems = copyStartProblems(options);
  if (problems.length === 0) return { ok: true, problems: [] };
  const error = new Error(problems.map((item) => item.message).join(" "));
  error.status = 503;
  error.code = problems[0].code;
  error.problems = problems;
  throw error;
}

const COPY_DB_TABLES = Object.freeze([
  "call_history",
  "call_history_legs",
  "audit_log",
  "runtime_calls",
  "runtime_config",
  "app_snapshot",
  "telnyx_settings",
  "number_inventory",
  "messages",
  "recordings",
]);

// Scans the history/audit tables of a copy's own database for rows copied
// from the live site. Missing tables are skipped (a fresh copy starts empty).
export async function copyDatabaseProblems({ env = defaultEnv(), query } = {}) {
  if (!copyOfLive(env) || typeof query !== "function") return [];
  for (const table of COPY_DB_TABLES) {
    let rows;
    try {
      rows = await query(`select * from ${table} limit 200`, []);
    } catch {
      continue;
    }
    const list = Array.isArray(rows) ? rows : Array.isArray(rows?.results) ? rows.results : [];
    const hit = recordsHoldLiveRows(null, list);
    if (hit) {
      return [
        {
          code: "COPY_LIVE_DB_ROWS",
          name: "database",
          message: COPY_LIVE_DB_MESSAGE,
        },
      ];
    }
  }
  return [];
}

export async function assertCopyDatabase(options = {}) {
  const problems = await copyDatabaseProblems(options);
  if (problems.length === 0) return { ok: true, problems: [] };
  const error = new Error(problems.map((item) => item.message).join(" "));
  error.status = 503;
  error.code = problems[0].code;
  error.problems = problems;
  throw error;
}

// Single outbound-request choke point for lib/telnyx-client.mjs. Copy files
// and callers stay free of live identifiers; this table decides what each
// POST does by path.
export function copyRequestRefusal({ method, path, body, env = defaultEnv(), usage } = {}) {
  if (!copyOfLive(env)) return null;
  const verb = String(method ?? "GET").toUpperCase();
  const pathname = String(path ?? "");
  if (verb === "POST" && /^\/calls\/[^/]+\/actions\/record_start(?:\?|$)/.test(pathname)) {
    if (!copyRecordingAllowed(env)) {
      return refusal("COPY_RECORDING_OFF", COPY_RECORDING_MESSAGE);
    }
    return null;
  }
  if (verb === "POST" && pathname === "/calls") {
    const fromDecision = body?.from
      ? copyDestinationRefusal(body.from, { env, kind: "number" })
      : null;
    if (fromDecision) return fromDecision;
    return copyDestinationRefusal(body?.to, { env, usage, kind: "dial" });
  }
  if (verb === "POST" && /^\/calls\/[^/]+\/actions\/transfer(?:\?|$)/.test(pathname)) {
    const target = body?.to ?? body?.destination ?? body?.to_number;
    const destination =
      typeof target === "object" && target !== null
        ? target.phone_number ?? target.number ?? target.to ?? ""
        : target;
    return copyDestinationRefusal(destination, { env, usage, kind: "transfer" });
  }
  if (verb === "POST" && /^\/messages(?:\?|$)/.test(pathname)) {
    const fromDecision = body?.from
      ? copyDestinationRefusal(body.from, { env, kind: "number" })
      : null;
    if (fromDecision) return fromDecision;
    return copyDestinationRefusal(body?.to, { env, kind: "message" });
  }
  if (verb === "POST" && /^\/faxes(?:\?|$)/.test(pathname)) {
    const fromDecision = body?.from
      ? copyDestinationRefusal(body.from, { env, kind: "number" })
      : null;
    if (fromDecision) return fromDecision;
    return copyDestinationRefusal(body?.to, { env, kind: "fax" });
  }
  // Unconstrained account setup writes are off on a copy.
  if (
    ["POST", "PATCH", "PUT", "DELETE"].includes(verb) &&
    /^\/(?:phone_numbers|credential_connections|outbound_voice_profiles|call_control_applications|messaging_profiles|fax_applications)(?:\/|\?|$)/.test(
      pathname,
    )
  ) {
    return refusal("COPY_ACCOUNT_ACTION_OFF", COPY_ACCOUNT_ACTION_MESSAGE, 403);
  }
  return null;
}
