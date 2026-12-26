import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PATHS, REPO_ROOT } from "./config.mjs";
import { nowIso } from "./store.mjs";

export const PROTECTED_NUMBERS = new Set(["+12028675304"]);

function isE164(value) {
  return typeof value === "string" && /^\+1\d{10}$/.test(value.trim());
}

export function readLiveGate(gatePath = PATHS.liveGate, now = Date.now()) {
  if (!existsSync(gatePath)) {
    return { open: false, reason: "live-test gate closed: cc-swarm/live-test.json not present", gate: null };
  }
  let gate;
  try {
    gate = JSON.parse(readFileSync(gatePath, "utf8"));
  } catch {
    return { open: false, reason: "live-test gate closed: invalid JSON", gate: null };
  }
  const required = [
    "approvedNumbers",
    "approvedDestinations",
    "maxCalls",
    "maxMinutes",
    "maxConcurrentCalls",
    "spendingCap",
    "expiry",
  ];
  for (const key of required) {
    if (gate[key] === undefined || gate[key] === null) {
      return { open: false, reason: `live-test gate closed: missing ${key}`, gate };
    }
  }
  if (!Array.isArray(gate.approvedNumbers) || !gate.approvedNumbers.every(isE164)) {
    return { open: false, reason: "live-test gate closed: approvedNumbers must be E.164 strings", gate };
  }
  if (!Array.isArray(gate.approvedDestinations) || !gate.approvedDestinations.every(isE164)) {
    return { open: false, reason: "live-test gate closed: approvedDestinations must be E.164 strings", gate };
  }
  if (gate.approvedNumbers.some((n) => PROTECTED_NUMBERS.has(n)) || gate.approvedDestinations.some((n) => PROTECTED_NUMBERS.has(n))) {
    return { open: false, reason: "live-test gate closed: protected number may never be touched", gate };
  }
  for (const key of ["maxCalls", "maxMinutes", "maxConcurrentCalls"]) {
    if (!Number.isFinite(gate[key]) || gate[key] <= 0) {
      return { open: false, reason: `live-test gate closed: ${key} must be positive`, gate };
    }
  }
  if (!Number.isFinite(gate.spendingCap) || gate.spendingCap < 0) {
    return { open: false, reason: "live-test gate closed: spendingCap must be a non-negative number", gate };
  }
  const expiry = Date.parse(gate.expiry);
  if (!Number.isFinite(expiry) || expiry <= now) {
    return { open: false, reason: "live-test gate closed: expired or invalid expiry", gate };
  }
  return { open: true, reason: "open", gate };
}

export class LiveTestGate {
  constructor(gatePath = PATHS.liveGate, now = () => Date.now()) {
    this.gatePath = gatePath;
    this.now = now;
    this.usedCalls = 0;
    this.usedMinutes = 0;
    this.activeCalls = 0;
    this.spend = 0;
  }

  status() {
    return readLiveGate(this.gatePath, this.now());
  }

  authorizeCall({ fromNumber, toNumber, expectedMinutes = 1 }) {
    const status = this.status();
    if (!status.open) return { allowed: false, reason: status.reason };
    const gate = status.gate;
    if (PROTECTED_NUMBERS.has(fromNumber) || PROTECTED_NUMBERS.has(toNumber)) {
      return { allowed: false, reason: "protected number may never be touched" };
    }
    if (!gate.approvedNumbers.includes(fromNumber)) {
      return { allowed: false, reason: "from number is not in approvedNumbers" };
    }
    if (!gate.approvedDestinations.includes(toNumber)) {
      return { allowed: false, reason: "destination is not in approvedDestinations" };
    }
    if (this.usedCalls + 1 > gate.maxCalls) {
      return { allowed: false, reason: "maxCalls cap reached" };
    }
    if (this.activeCalls + 1 > gate.maxConcurrentCalls) {
      return { allowed: false, reason: "maxConcurrentCalls cap reached" };
    }
    if (this.usedMinutes + expectedMinutes > gate.maxMinutes) {
      return { allowed: false, reason: "maxMinutes cap reached" };
    }
    if (this.spend > gate.spendingCap) {
      return { allowed: false, reason: "spendingCap reached" };
    }
    return { allowed: true, gate };
  }

  reserveCall(input, expectedMinutes = 1) {
    const result = this.authorizeCall({ ...input, expectedMinutes });
    if (!result.allowed) return result;
    this.usedCalls += 1;
    this.activeCalls += 1;
    this.usedMinutes += expectedMinutes;
    return { ...result, reservation: { fromNumber: input.fromNumber, toNumber: input.toNumber } };
  }

  releaseCall(minutes = 0, spend = 0) {
    this.activeCalls = Math.max(0, this.activeCalls - 1);
    this.usedMinutes += Math.max(0, minutes);
    this.spend += Math.max(0, spend);
  }
}

export function assertGetOnly(method) {
  const normalized = String(method || "").toUpperCase();
  if (normalized !== "GET") {
    const error = new Error("Pre-gate Telnyx runner is GET-only");
    error.code = "LIVE_GATE_GET_ONLY";
    throw error;
  }
  return normalized;
}

export function redactRunnerOutput(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value);
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  text = text.replace(/KEY[A-Za-z0-9_-]{12,}/g, "[REDACTED_KEY]");
  text = text.replace(/\+1\d{10}/g, (match) => `+1******${match.slice(-4)}`);
  text = text.replace(/(api[_-]?key|token|secret|authorization)"\s*:\s*"[^"]+"/gi, '$1":"[REDACTED]"');
  return text;
}

export class TelnyxGetOnlyClient {
  constructor({ apiKey, fetchImpl = fetch, baseUrl = "https://api.telnyx.com/v2" }) {
    if (!apiKey) throw new Error("Telnyx API key is required for live-test runner");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async get(pathname) {
    assertGetOnly("GET");
    const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" },
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: response.status, ok: response.ok, data, redacted: redactRunnerOutput(text) };
  }

  async listNumbers({ pageSize = 250, maxPages = 20 } = {}) {
    const rows = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.get(`/phone_numbers?page[size]=${pageSize}&page[number]=${page}`);
      if (!res.ok) return { ok: false, status: res.status, error: res.redacted, numbers: rows };
      const pageRows = res.data?.data ?? [];
      rows.push(...pageRows);
      const totalPages = res.data?.meta?.total_pages;
      if (pageRows.length < pageSize || (typeof totalPages === "number" && page >= totalPages)) break;
    }
    return { ok: true, numbers: rows };
  }

  async listApplications() {
    const res = await this.get("/connections?page[size]=250");
    return { ok: res.ok, status: res.status, data: res.ok ? res.data?.data ?? [] : res.redacted };
  }

  async listAssistants() {
    const res = await this.get("/ai/assistants?page[size]=250");
    return { ok: res.ok, status: res.status, data: res.ok ? res.data?.data ?? [] : res.redacted };
  }

  async listCallControlApplications() {
    const res = await this.get("/call_control_applications?page[size]=250");
    return { ok: res.ok, status: res.status, data: res.ok ? res.data?.data ?? [] : res.redacted };
  }

  async listActiveCalls(callControlApps = null) {
    // Telnyx lists active calls per call control connection, not account-wide:
    // GET /v2/connections/{connection_id}/active_calls. Only Call Control Apps
    // with a valid webhook URL are accepted, so query those.
    const appList = callControlApps
      ? { ok: true, status: 200, data: callControlApps }
      : await this.listCallControlApplications();
    if (!appList.ok) {
      return { ok: false, status: appList.status, data: [], error: "call_control_applications" };
    }
    const rows = [];
    let anyOk = false;
    let lastStatus = 0;
    for (const app of appList.data ?? []) {
      if (!app?.id) continue;
      const res = await this.get(
        `/connections/${encodeURIComponent(app.id)}/active_calls?page[size]=250`,
      );
      if (res.ok) {
        anyOk = true;
        rows.push(...(res.data?.data ?? []));
      } else {
        lastStatus = res.status;
      }
    }
    const checked = (appList.data ?? []).filter((item) => item?.id).length;
    if (checked > 0 && !anyOk) {
      return { ok: false, status: lastStatus || 500, data: [] };
    }
    return { ok: true, status: 200, data: rows, applications_checked: checked };
  }

  async inventory() {
    const [numbers, applications, assistants, callControlApps] = await Promise.all([
      this.listNumbers(),
      this.listApplications(),
      this.listAssistants(),
      this.listCallControlApplications(),
    ]);
    const calls = await this.listActiveCalls(callControlApps.ok ? callControlApps.data : null);
    return {
      numbers: numbers.ok ? numbers.numbers.length : null,
      applications: applications.ok ? applications.data.length : null,
      callControlApplications: callControlApps.ok ? callControlApps.data.length : null,
      assistants: assistants.ok ? assistants.data.length : null,
      activeCalls: calls.ok ? calls.data.length : null,
      ok: numbers.ok && applications.ok && assistants.ok && callControlApps.ok && calls.ok,
      errors: [
        !numbers.ok && `numbers:${numbers.status}`,
        !applications.ok && `applications:${applications.status}`,
        !assistants.ok && `assistants:${assistants.status}`,
        !callControlApps.ok && `callControlApplications:${callControlApps.status}`,
        !calls.ok && `activeCalls:${calls.status}`,
      ].filter(Boolean),
    };
  }
}

export function loadTelnyxKeyFromEnvFile(envPath = path.join(REPO_ROOT, ".env")) {
  if (!existsSync(envPath)) return "";
  const text = readFileSync(envPath, "utf8");
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("TELNYX_API_KEY="));
  if (!line) return "";
  let value = line.slice("TELNYX_API_KEY=".length).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  return value;
}

export function recordRestoreJournal(controller, entry) {
  const now = nowIso(controller.now());
  const result = controller.store.db
    .prepare(
      `insert into restore_journal (run_id, resource_type, resource_id, original_config, intended_config,
         changed_resources, status, created_at)
       values (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      entry.runId,
      entry.resourceType,
      entry.resourceId,
      JSON.stringify(entry.originalConfig ?? null),
      JSON.stringify(entry.intendedConfig ?? null),
      JSON.stringify(entry.changedResources ?? []),
      now,
    );
  return Number(result.lastInsertRowid);
}

export async function finishInterruptedCleanup(controller, { reRead, restore } = {}) {
  const pending = controller.store
    .db.prepare("select * from restore_journal where status = 'pending' order by id asc")
    .all();
  const results = [];
  for (const entry of pending) {
    const intended = safeParse(entry.intended_config);
    let conflict = false;
    let note = "";
    if (reRead) {
      const current = await reRead(entry.resource_id);
      const changed = safeParse(entry.changed_resources) || [];
      const original = safeParse(entry.original_config);
      const known = [original, intended, ...(Array.isArray(changed) ? changed : [])].map((value) =>
        JSON.stringify(value),
      );
      if (current !== undefined && !known.includes(JSON.stringify(current))) {
        conflict = true;
        note = "resource changed externally during run; not overwriting";
      }
    }
    if (!conflict && restore) {
      await restore(entry.resource_id, intended);
    } else if (!conflict) {
      results.push({
        id: entry.id,
        runId: entry.run_id,
        resourceId: entry.resource_id,
        status: "pending_no_handler",
        note: "cleanup handler unavailable; left pending",
      });
      continue;
    }
    const status = conflict ? "conflict" : "cleaned";
    controller.store.db
      .prepare(
        "update restore_journal set status = ?, conflict = ?, conflict_note = ?, completed_at = ? where id = ?",
      )
      .run(status, conflict ? 1 : 0, note || null, nowIso(controller.now()), entry.id);
    controller.store.audit("cleanup", `restore_${status}`, entry.task_id || null, `${entry.run_id} ${entry.resource_id} ${note}`.trim());
    results.push({ id: entry.id, runId: entry.run_id, resourceId: entry.resource_id, status, note });
  }
  return results;
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
