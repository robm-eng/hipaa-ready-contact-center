#!/usr/bin/env node
// Rehearsal of the changeover in small steps. Each exported step drives the
// real programs (the old commit and this worktree) through their HTTP APIs with
// a fake Telnyx on 3142 and a throwaway SQLite database. Pass the old commit
// with --old-commit <git-ref>; its tree is exported under work-dir with
// node_modules linked beside it. When that commit has recording tables
// (call_recordings, recording_settings), a fictional recording row is seeded
// and both forward and way back must leave those tables exactly as they were.
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, copyFileSync, mkdirSync, openSync, closeSync, readFileSync, existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createFakeTelnyxServer } from "../../tools/fake-telnyx/server.mjs";
import { withinBusinessHours } from "../../lib/routing.mjs";
import { CHANGEOVER_IMPORT_PART_SIZE } from "../../lib/center/changeover-requests.mjs";
import { summarizeRecordSet } from "../../lib/center/edge/transfer-records.mjs";
import { createOldDatabase } from "../../tests/changeover-fixture.mjs";

// The fake Telnyx listens on a free port by default so parallel worktrees do
// not collide; REHEARSAL_FAKE_PORT fixes it when something needs a known port.
export const FAKE_PORT = 3142;
function fakeListenPort() {
  const raw = process.env.REHEARSAL_FAKE_PORT;
  if (raw === undefined || raw === "") return 0;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 ? port : 0;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let sharedFake = null;
let sharedKeys = null;
let sharedRefs = 0;
let activeSite = null;

function makeKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const publicKeyBase64 = der.subarray(der.length - 32).toString("base64");
  const signer = ({ timestamp, rawBody }) =>
    sign(null, Buffer.from(`${timestamp}|${rawBody}`), privateKey).toString("base64");
  return { publicKeyBase64, signer };
}

function tail(file, lines = 25) {
  try {
    const text = readFileSync(file, "utf8");
    return text.split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

async function acquireFake() {
  if (!sharedFake) {
    sharedKeys = makeKeys();
    sharedFake = await createFakeTelnyxServer({ port: fakeListenPort() });
  }
  sharedRefs += 1;
  return { fake: sharedFake, keys: sharedKeys };
}

async function releaseFake() {
  sharedRefs -= 1;
  if (sharedRefs <= 0 && sharedFake) {
    const fake = sharedFake;
    sharedFake = null;
    sharedKeys = null;
    sharedRefs = 0;
    try { await fake.close(); } catch {}
  }
}

// The rehearsal takes the old commit itself (--old-commit <git-ref>): its
// tree is exported under workDir and this repo's node_modules is linked beside
// it so the old program can start. The final live commit has recording tables;
// we seed a fictional recording row and prove forward and way back keep
// call_recordings and recording_settings exactly as they were.
export function resolveOldCommit(ref, { repoRoot = process.cwd() } = {}) {
  if (!ref) throw new Error("old commit is required");
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`old commit not found: ${ref}`);
  return result.stdout.trim();
}

export function materializeOldCommit(
  ref,
  { workDir = ".build/rehearsal", repoRoot = process.cwd(), log = () => {} } = {},
) {
  const sha = resolveOldCommit(ref, { repoRoot });
  const root = path.resolve(repoRoot, workDir);
  mkdirSync(root, { recursive: true });
  const short = sha.slice(0, 12);
  const dir = path.join(root, `old-${short}`);
  const marker = path.join(dir, ".rehearsal-old-commit");
  const modules = path.join(repoRoot, "node_modules");
  if (!existsSync(modules)) throw new Error(`node_modules not found in ${repoRoot}`);
  if (existsSync(marker) && readFileSync(marker, "utf8").trim() === sha) {
    rmSync(path.join(dir, "node_modules"), { force: true });
    symlinkSync(modules, path.join(dir, "node_modules"), "dir");
    log(`old commit ${short} reused from ${path.relative(process.cwd(), dir) || dir}`);
    return dir;
  }
  const archive = path.join(root, `old-${short}.tar`);
  rmSync(dir, { recursive: true, force: true });
  rmSync(archive, { force: true });
  const archived = spawnSync("git", ["archive", "--format=tar", "--output", archive, sha], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (archived.status !== 0) {
    throw new Error(`git archive ${short} failed: ${String(archived.stderr || "").trim()}`);
  }
  mkdirSync(dir, { recursive: true });
  const extracted = spawnSync("tar", ["-xf", archive, "-C", dir], { encoding: "utf8" });
  rmSync(archive, { force: true });
  if (extracted.status !== 0) {
    throw new Error(`tar extract ${short} failed: ${String(extracted.stderr || "").trim()}`);
  }
  symlinkSync(modules, path.join(dir, "node_modules"), "dir");
  writeFileSync(marker, `${sha}\n`);
  log(`old commit ${short} exported to ${path.relative(process.cwd(), dir) || dir}`);
  return dir;
}

export function oldDirFor({
  oldCommit = null,
  oldDir = ".build/live-copy",
  workDir = ".build/rehearsal",
  repoRoot = process.cwd(),
  log = () => {},
} = {}) {
  return oldCommit ? materializeOldCommit(oldCommit, { workDir, repoRoot, log }) : oldDir;
}

export const RECORDING_TABLES = ["call_recordings", "recording_settings"];

function existingRecordingTables(db) {
  return new Set(
    db
      .prepare(
        "select name from sqlite_master where type = 'table' and name in ('call_recordings', 'recording_settings') order by name",
      )
      .all()
      .map((row) => row.name),
  );
}

export function recordingTablesPresent(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return [...existingRecordingTables(db)];
  } finally {
    db.close();
  }
}

export function readRecordingTables(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const existing = existingRecordingTables(db);
    const tables = {};
    for (const table of RECORDING_TABLES) {
      tables[table] = existing.has(table)
        ? db.prepare(`select * from ${table} order by rowid`).all()
        : null;
    }
    return tables;
  } finally {
    db.close();
  }
}

export function recordingTablesUnchanged(before, after) {
  for (const table of RECORDING_TABLES) {
    const oldRows = before?.[table] ?? null;
    const newRows = after?.[table] ?? null;
    if (oldRows === null) {
      if (newRows !== null && newRows.length > 0) return false;
    } else if (newRows === null || JSON.stringify(newRows) !== JSON.stringify(oldRows)) {
      return false;
    }
  }
  return true;
}

function recordingRowCounts(tables) {
  const counts = {};
  for (const table of RECORDING_TABLES) counts[table] = tables?.[table]?.length ?? null;
  return counts;
}

export function seedRecordingFixture(dbPath, { callId = "call_finished_1" } = {}) {
  const present = recordingTablesPresent(dbPath);
  if (!RECORDING_TABLES.every((table) => present.includes(table))) {
    return { seeded: false, present };
  }
  const db = new DatabaseSync(dbPath);
  try {
    const existing = db.prepare("select count(*) as count from call_recordings").get().count ?? 0;
    if (existing > 0) return { seeded: false, present };
    db.prepare(
      "insert or ignore into call_recordings (id, call_id, status, command_id, client_state, bucket_path, duration_seconds, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "rec_rehearsal_1",
      callId,
      "completed",
      "cmd_rehearsal_1",
      "{}",
      `recordings/${callId}.wav`,
      42,
      "2026-12-24T11:59:00.000Z",
      "2026-12-24T11:59:42.000Z",
    );
    db.prepare(
      "insert or ignore into recording_settings (id, record_calls, notice_enabled, notice_text, retention_days, updated_at, updated_by) values ('main', 1, 1, 'Made-up notice.', 30, ?, 'agt_maya')",
    ).run("2026-12-24T11:00:00.000Z");
    return { seeded: true, present };
  } finally {
    db.close();
  }
}

export async function startSite({ dir, port, db, env = {}, log } = {}) {
  if (!dir || !port || !db) throw new Error("startSite needs dir, port and db");
  if (activeSite) throw new Error(`site already running on ${activeSite.origin}; stop it first`);
  const root = path.resolve(dir);
  const dbPath = path.resolve(db);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const logPath = log ? path.resolve(log) : `${dbPath}.next.log`;
  const origin = `http://127.0.0.1:${port}`;
  const { fake, keys } = await acquireFake();

  // Inherited TELNYX_ and CC_ names are always dropped; only the defaults
  // below and the caller's env survive into the child.
  const base = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(TELNYX_|CC_)/.test(key)) continue;
    if (value !== undefined) base[key] = value;
  }
  const childEnv = {
    ...base,
    NEXT_TELEMETRY_DISABLED: "1",
    CC_LOCAL_DB_PATH: dbPath,
    TELNYX_API_KEY: "test-key",
    TELNYX_API_BASE_URL: fake.url,
    TELNYX_PUBLIC_KEY: keys.publicKeyBase64,
    TELNYX_CONNECTION_ID: "conn_fake_qa_0001",
    TELNYX_FROM_NUMBER: "+12028675300",
    APP_PUBLIC_URL: origin,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null) {
      delete childEnv[key];
    } else {
      childEnv[key] = String(value);
    }
  }
  delete childEnv.CC_LOCAL_DB_PATH;
  childEnv.CC_LOCAL_DB_PATH = dbPath;

  const out = openSync(logPath, "w");
  const child = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(port)],
    { cwd: root, env: childEnv, stdio: ["ignore", out, out], detached: true },
  );
  closeSync(out);

  const webhookUrl = `${origin}/api/telnyx/voice/webhook`;
  let running = true;
  let pumping = false;
  let pumpError = null;
  const pump = async () => {
    if (!running || pumping || activeSite !== site) return;
    pumping = true;
    try {
      let guard = 0;
      while (running && activeSite === site && fake.webhooks.length && guard < 100) {
        guard += 1;
        const results = await fake.deliverPending({ target: webhookUrl, signer: keys.signer });
        for (const result of results ?? []) {
          if (!result.ok) {
            appendFileSync(
              logPath,
              `\n[rehearsal] webhook failed ${result.eventType} ${result.eventId}: ${result.status} ${result.error ?? ""}\n`,
            );
          }
        }
        await sleep(10);
      }
    } catch (error) {
      pumpError = String(error?.message || error);
    } finally {
      pumping = false;
    }
  };
  const timer = setInterval(() => { void pump(); }, 30);

  const site = {
    dir: root,
    port,
    db: dbPath,
    origin,
    logPath,
    fake,
    keys,
    signer: keys.signer,
    env: childEnv,
    pageVersion: "",
    get pumpError() { return pumpError; },
    async stop() {
      running = false;
      clearInterval(timer);
      if (activeSite === site) activeSite = null;
      let exited = child.exitCode !== null;
      if (!exited) {
        try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
        exited = await Promise.race([once(child, "exit").then(() => true), sleep(3000).then(() => false)]);
        if (!exited) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
          await Promise.race([once(child, "exit"), sleep(1500)]);
        }
      }
      for (let i = 0; i < 40; i += 1) {
        try {
          await fetch(`${origin}/health`, { signal: AbortSignal.timeout(700) });
          await sleep(100);
        } catch { break; }
      }
      await releaseFake();
      return { ok: true, exited, pid: child.pid };
    },
  };
  activeSite = site;

  const deadline = Date.now() + 120000;
  let lastError = "starting";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      clearInterval(timer);
      running = false;
      if (activeSite === site) activeSite = null;
      await releaseFake();
      throw new Error(`site exited early (code ${child.exitCode}):\n${tail(logPath)}`);
    }
    // Never adopt another server that already holds this port: if Next could
    // not listen, its log says so even while the child is still shutting down.
    let started;
    try {
      started = readFileSync(logPath, "utf8");
    } catch {
      started = "";
    }
    if (/EADDRINUSE|Failed to start server/.test(started)) {
      clearInterval(timer);
      running = false;
      if (activeSite === site) activeSite = null;
      try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
      await releaseFake();
      throw new Error(`site port ${port} is already in use:\n${tail(logPath)}`);
    }
    try {
      const headers = site.pageVersion ? { "x-cc-page-version": site.pageVersion } : undefined;
      const response = await fetch(`${origin}/api/state`, { headers, signal: AbortSignal.timeout(5000) });
      const data = await response.json().catch(() => null);
      if (response.status === 200) {
        if (data?.pageVersion && !site.pageVersion) {
          site.pageVersion = data.pageVersion;
          lastError = "learning page version";
        } else if (!data || data.reload || data.pageVersion) {
          lastError = `reload response ${JSON.stringify(data).slice(0, 80)}`;
        } else {
          void pump();
          return site;
        }
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = String(error?.message || error);
    }
    await sleep(300);
  }
  await site.stop();
  throw new Error(`site not ready after 120s (${lastError}):\n${tail(logPath)}`);
}

async function callApi(site, method, route, body, { allow = [] } = {}) {
  const response = await fetch(`${site.origin}${route}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (response.status >= 400 && !allow.includes(response.status)) {
    throw new Error(`${method} ${route} -> ${response.status} ${String(typeof data === "string" ? data : JSON.stringify(data)).slice(0, 240)}`);
  }
  return { status: response.status, data };
}

async function waitUntil(fn, label, timeoutMs = 15000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}${last ? ` (${last.message})` : ""}`);
}

async function getState(site) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${site.origin}/api/state`, {
      headers: site.pageVersion ? { "x-cc-page-version": site.pageVersion } : undefined,
    });
    const data = await response.json();
    if (data?.pageVersion && (data.reload || !site.pageVersion)) {
      site.pageVersion = data.pageVersion;
      continue;
    }
    if (response.status >= 400) throw new Error(`GET /api/state -> ${response.status}`);
    return data;
  }
  throw new Error("GET /api/state kept asking for reload");
}

async function liveCalls(site) {
  const state = await getState(site);
  return (state.snapshot?.calls ?? []).filter((call) => !["ended", "transferred"].includes(call.state));
}

async function waitIdle(site) {
  await waitUntil(async () => {
    if (site.fake.webhooks.length > 0) return false;
    const calls = await liveCalls(site);
    if (calls.length > 0) return false;
    const state = await getState(site);
    const maya = (state.snapshot?.agents ?? []).find((agent) => agent.id === "agt_maya");
    return !maya || maya.status === "Available";
  }, "site idle", 15000);
}

async function setupDesk(site) {
  for (const [agentId, status] of [
    ["agt_luis", "Away"],
    ["agt_priya", "Away"],
    ["agt_owen", "Away"],
    ["agt_maya", "Available"],
  ]) {
    await callApi(site, "POST", "/api/agent", { agentId, status });
  }
  await callApi(site, "POST", "/api/agent", {
    agentId: "agt_maya",
    endpointType: "pstn",
    endpointValue: "+12127654321",
  });
  await callApi(site, "POST", "/api/routing", { settings: { autoRing: true } });
}

function findNewDial(site, fromIndex, to) {
  return site.fake.commands
    .slice(fromIndex)
    .find((command) => command.type === "dial" && command.body?.to === to);
}

// One complete inbound journey: fake caller -> IVR menu -> digit 1 -> staff
// phone rings -> staff answers -> call ends -> outcome and note.
async function inboundCall(site, { from, digit = "1", machine = null, disposition, notes, draft = null }) {
  const inbound = site.fake.simulateInboundCall({
    from,
    to: "+12028675300",
    connection_id: "conn_fake_qa_0001",
  });
  const controlId = inbound.call_control_id;
  await waitUntil(
    () => site.fake.commands.some((command) => command.type === "gather_using_speak" && command.call_control_id === controlId),
    `gather for ${from}`,
  );
  const call = await waitUntil(async () => {
    const state = await getState(site);
    return (state.snapshot?.calls ?? []).find((item) => item.caller_number === from && !["ended", "transferred"].includes(item.state));
  }, `ivr call ${from}`);
  if (digit) {
    const before = site.fake.commands.length;
    await sleep(80);
    site.fake.pressDigits(controlId, digit);
    if (draft) {
      site.fake.simulateHangup(controlId);
      await waitUntil(async () => {
        const state = await getState(site);
        return !(state.snapshot?.calls ?? []).some((item) => item.id === call.id && !["ended", "transferred"].includes(item.state));
      }, `caller hangup ${from}`);
      await waitUntil(async () => {
        if (site.fake.webhooks.length > 0) return false;
        const finished = await callApi(site, "GET", "/api/calls/finished");
        return (finished.data?.calls ?? []).some((item) => item.id === call.id);
      }, `finished draft call ${from}`);
      const saved = await callApi(site, "POST", `/api/calls/${call.id}/draft`, {
        agentId: "agt_maya",
        notes: draft.notes,
        outcome: draft.outcome,
      });
      await waitIdle(site);
      return { callId: call.id, draft: saved.data?.draft ?? null, bridged: false };
    }
    const dial = await waitUntil(() => findNewDial(site, before, "+12127654321"), `dial for ${from}`);
    await waitUntil(() => site.fake.calls.has(dial.call_control_id), `agent leg ${from}`);
    site.fake.simulateAnswer(dial.call_control_id, {
      machineDetectionResult: machine ?? "human",
    });
    if (machine) {
      await waitUntil(async () => {
        const state = await getState(site);
        const current = (state.snapshot?.calls ?? []).find((item) => item.id === call.id);
        return current?.state === "agent_answered" || current?.state === "agent_ringing";
      }, `voicemail hold ${from}`);
    } else {
      await waitUntil(async () => {
        const state = await getState(site);
        const current = (state.snapshot?.calls ?? []).find((item) => item.id === call.id);
        return current?.state === "bridged" || current?.state === "agent_answered";
      }, `bridge ${from}`);
      const state = await getState(site);
      const current = (state.snapshot?.calls ?? []).find((item) => item.id === call.id);
      if (current?.state === "agent_answered") {
        try {
          await callApi(site, "POST", `/api/calls/${call.id}`, { action: "accept" });
        } catch (error) {
          // Machine detection can auto-accept between the state read and the
          // press; a 409 means it already bridged, so re-check the state.
          if (!String(error?.message ?? "").includes("-> 409")) throw error;
          const latest = await getState(site);
          const now = (latest.snapshot?.calls ?? []).find((item) => item.id === call.id);
          if (!now || !["bridged", "held"].includes(now.state)) throw error;
        }
      }
      await waitUntil(async () => {
        const stateNow = await getState(site);
        const latest = (stateNow.snapshot?.calls ?? []).find((item) => item.id === call.id);
        return latest?.state === "bridged" || latest?.state === "held";
      }, `bridged ${from}`);
    }
  }
  const ended = await callApi(site, "POST", `/api/calls/${call.id}`, { action: "hangup" });
  if (ended.status >= 400) throw new Error(`hangup ${from} -> ${ended.status}`);
  await waitUntil(async () => {
    const state = await getState(site);
    const current = (state.snapshot?.calls ?? []).find((item) => item.id === call.id);
    return !current || ["ended", "transferred"].includes(current.state);
  }, `ended ${from}`);
  if (disposition) {
    await callApi(site, "POST", `/api/calls/${call.id}`, {
      action: "dispose",
      disposition,
      notes,
    });
  }
  await waitIdle(site);
  return { callId: call.id, bridged: !machine };
}

export async function day(site, { label = "day", log = () => {} } = {}) {
  const counts = {
    inbound: 0,
    answered: 0,
    ended: 0,
    disposed: 0,
    voicemail: 0,
    callbacks: 0,
    drafts: 0,
    users: 0,
    linesChanged: 0,
    hoursChanged: 0,
    menuChanged: 0,
    skipped: [],
  };
  await setupDesk(site);
  const dispositions = ["Resolved", "Follow-up needed", "Callback scheduled", "Transferred", "No answer"];
  for (let index = 0; index < 40; index += 1) {
    const from = `+1415555${String(2000 + index)}`;
    const result = await inboundCall(site, {
      from,
      disposition: dispositions[index % dispositions.length],
      notes: `Rehearsal call ${index + 1} note for ${label}.`,
    });
    counts.inbound += 1;
    counts.answered += 1;
    counts.ended += 1;
    counts.disposed += 1;
    if (index === 0) log(`first call ${result.callId}`);
  }

  await inboundCall(site, {
    from: "+14155552999",
    machine: "machine",
    disposition: "No answer",
    notes: "Voicemail answered the staff line; caller released.",
  });
  counts.inbound += 1;
  counts.voicemail += 1;
  counts.ended += 1;
  counts.disposed += 1;

  for (let index = 0; index < 6; index += 1) {
    await callApi(site, "POST", "/api/callbacks", {
      action: "create",
      phone: `+1415555${String(3000 + index)}`,
      name: `Rehearsal Callback ${index + 1}`,
      reason: `Rehearsal callback reason ${index + 1}`,
      queueId: index % 2 === 0 ? "q_intake" : "q_referral",
      source: "manual",
    });
    counts.callbacks += 1;
  }

  for (let index = 0; index < 2; index += 1) {
    await inboundCall(site, {
      from: `+1415555${String(4000 + index)}`,
      draft: {
        notes: `Saved draft note ${index + 1} before ending ${label}.`,
        outcome: index === 0 ? "Follow-up needed" : "Callback scheduled",
      },
    });
    counts.drafts += 1;
  }

  for (const [index, spec] of [
    { username: "rehearsal.admin", role: "admin" },
    { username: "rehearsal.supervisor", role: "supervisor" },
    { username: "rehearsal.agent", role: "agent", agentId: "agt_maya" },
  ].entries()) {
    try {
      await callApi(site, "POST", "/api/users", {
        ...spec,
        password: `Rehearsal-pass-${index + 1}!`,
      });
      counts.users += 1;
    } catch (error) {
      counts.skipped.push(`user ${spec.username}: ${error.message}`);
    }
  }

  // One changed service line, changed business hours, and changed menu words.
  const { data: routing } = await callApi(site, "GET", "/api/routing");
  const route = routing.routes?.find((item) => item.phone_number === "+12028675300") ?? routing.routes?.[0];
  try {
    await callApi(site, "POST", "/api/routing", {
      queue: {
        id: "q_referral",
        name: "Billing",
        max_wait_seconds: 240,
        max_waiting: 12,
        hold_message: "Please hold while we connect you with referral coordination.",
      },
    });
    counts.linesChanged += 1;
  } catch (error) {
    counts.skipped.push(`line change: ${error.message}`);
  }
  try {
    await callApi(site, "POST", "/api/routing", {
      queue: {
        id: "q_intake",
        business_hours: {
          days: [0, 1, 2, 3, 4, 5, 6],
          open: "00:00",
          close: "23:59",
          timezone: "America/New_York",
        },
        after_hours_message: "Our office is closed. Please call back during business hours.",
      },
    });
    counts.hoursChanged += 1;
  } catch (error) {
    counts.skipped.push(`hours change: ${error.message}`);
  }
  try {
    await callApi(site, "POST", "/api/routing", {
      route: {
        ...route,
        label: "Rehearsal main line",
        greeting: "Rehearsal greeting for callers.",
        menu_prompt: "Press 1 for intake, 2 for referrals, or 3 for nurse triage.",
      },
    });
    counts.menuChanged += 1;
  } catch (error) {
    counts.skipped.push(`menu change: ${error.message}`);
  }
  return counts;
}

// One completed callback: create, claim for Maya, answer both legs, hang up
// and dispose with an outcome so the callback settles as completed.
async function completeCallback(site, { phone, name, reason, queueId = "q_intake", disposition = "Resolved", notes }) {
  await callApi(site, "POST", "/api/callbacks", {
    action: "create",
    phone,
    name,
    reason,
    queueId,
    source: "manual",
  });
  const list = (await callApi(site, "GET", "/api/callbacks")).data?.callbacks ?? [];
  const matches = list
    .filter((item) => item.phone === phone && item.name === name && item.status === "pending")
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  const callback = matches[0];
  if (!callback) throw new Error(`callback ${name} was not created`);
  const before = site.fake.commands.length;
  await callApi(site, "POST", "/api/callbacks", {
    action: "start",
    callbackId: callback.id,
    agentId: "agt_maya",
  });
  const call = await waitUntil(async () => {
    const state = await getState(site);
    return (state.snapshot?.calls ?? []).find((item) => item.callback_id === callback.id);
  }, `callback call ${name}`);
  const staffDial = await waitUntil(
    () => findNewDial(site, before, "+12127654321"),
    `callback staff dial ${name}`,
  );
  await waitUntil(() => site.fake.calls.has(staffDial.call_control_id), `callback staff leg ${name}`);
  site.fake.simulateAnswer(staffDial.call_control_id, { machineDetectionResult: "human" });
  const customerCall = await waitUntil(
    () =>
      [...site.fake.calls.values()].find(
        (item) => item.to === phone && item.direction === "outgoing",
      ),
    `callback customer leg ${name}`,
  );
  site.fake.simulateAnswer(customerCall.call_control_id, { machineDetectionResult: "human" });
  await waitUntil(async () => {
    const state = await getState(site);
    const current = (state.snapshot?.calls ?? []).find((item) => item.id === call.id);
    return current?.state === "bridged" || current?.state === "held";
  }, `callback bridged ${name}`);
  await callApi(site, "POST", `/api/calls/${call.id}`, { action: "hangup" });
  await waitUntil(async () => {
    const state = await getState(site);
    const current = (state.snapshot?.calls ?? []).find((item) => item.id === call.id);
    return !current || ["ended", "transferred"].includes(current.state);
  }, `callback ended ${name}`);
  await callApi(site, "POST", `/api/calls/${call.id}`, {
    action: "dispose",
    disposition,
    notes: notes ?? `Completed callback ${name}.`,
  });
  await waitUntil(async () => {
    const callbacks = (await callApi(site, "GET", "/api/callbacks")).data?.callbacks ?? [];
    const current = callbacks.find((item) => item.id === callback.id);
    return current?.status === "completed";
  }, `callback completed ${name}`);
  await waitIdle(site);
  return { callbackId: callback.id, callId: call.id };
}

// The new program's ticker offers pending callbacks as soon as Maya is
// Available. A new day taking inbound calls first declines those offers so the
// line call can ring; the callbacks stay pending and the skip expires later.
async function declinePendingOffers(site, agentId = "agt_maya") {
  const declined = [];
  for (let guard = 0; guard < 20; guard += 1) {
    const callbacks = (await callApi(site, "GET", "/api/callbacks")).data?.callbacks ?? [];
    const live = callbacks.find(
      (item) => item.status === "pending" && item.offered_agent_id === agentId,
    );
    if (!live) {
      if (guard === 0) await sleep(150);
      const retry = (await callApi(site, "GET", "/api/callbacks")).data?.callbacks ?? [];
      if (!retry.some((item) => item.status === "pending" && item.offered_agent_id === agentId)) break;
      continue;
    }
    await callApi(site, "POST", "/api/callbacks", {
      action: "decline",
      callbackId: live.id,
      agentId,
    });
    declined.push(live.id);
  }
  return declined;
}

// Step 5: business added after the changeover on the new program.
export async function newDay(site, { label = "new-day", log = () => {} } = {}) {
  const counts = {
    inbound: 0,
    answered: 0,
    ended: 0,
    disposed: 0,
    callbacksCompleted: 0,
    people: 0,
    linesChanged: 0,
    skipped: [],
  };
  await setupDesk(site);
  const declined = await declinePendingOffers(site);
  if (declined.length) log(`declined ${declined.length} pending callback offers`);
  const dispositions = ["Resolved", "Follow-up needed", "Callback scheduled", "Transferred", "No answer"];
  for (let index = 0; index < 10; index += 1) {
    const from = `+1415555${String(6000 + index)}`;
    const result = await inboundCall(site, {
      from,
      disposition: dispositions[index % dispositions.length],
      notes: `New-version call ${index + 1} note for ${label}.`,
    });
    counts.inbound += 1;
    counts.answered += 1;
    counts.ended += 1;
    counts.disposed += 1;
    if (index === 0) log(`first new-day call ${result.callId}`);
  }
  for (let index = 0; index < 2; index += 1) {
    await completeCallback(site, {
      phone: `+1202867010${index}`,
      name: `New Day Callback ${index + 1}`,
      reason: `New-day callback reason ${index + 1}`,
      queueId: index % 2 === 0 ? "q_intake" : "q_referral",
      disposition: "Resolved",
    });
    counts.callbacksCompleted += 1;
  }
  try {
    await callApi(site, "POST", "/api/users", {
      username: "rehearsal.newperson",
      displayName: "Rehearsal New Person",
      role: "supervisor",
      password: "Rehearsal-pass-new!",
    });
    counts.people += 1;
  } catch (error) {
    counts.skipped.push(`new person: ${error.message}`);
  }
  try {
    await callApi(site, "POST", "/api/routing", {
      queue: {
        id: "q_referral",
        name: "Billing Updated",
        max_wait_seconds: 300,
        max_waiting: 14,
        hold_message: "Updated hold message after the changeover.",
      },
    });
    counts.linesChanged += 1;
  } catch (error) {
    counts.skipped.push(`changed line: ${error.message}`);
  }
  return counts;
}

// --- Step 3: one normalized business snapshot for both programs --------------
// Old and new expose different envelopes and extra internal fields. Keep only
// the business fields shared by both, sort every list, and compare plain
// objects. Small renames line up old camelCase users with new people rows.
const RENAME = {
  display_name: "displayName",
  staff_id: "agentId",
  created_at: "createdAt",
  updated_at: "updatedAt",
};

const CALL_FIELDS = [
  "id", "direction", "state", "queue_id", "agent_id", "skill", "contact_id",
  "caller_label", "caller_number", "destination_number", "reason", "muted",
  "held", "disposition", "wrap_notes", "transfer_mode", "transfer_target",
  "consult_state", "conference_id", "conference_participants", "callback_id",
  "offered_agent_id", "declined_agent_ids", "ivr_stage", "ivr_choice",
  "ivr_attempt", "ivr_attempts", "last_dtmf", "pending_hangup_call_control_id",
  "hangup_watches", "failure_reason", "connected_at", "priority",
  "queue_position", "queue_entered_at", "first_offered_at", "last_offered_at",
  "acceptance_required", "acceptance_started_at", "control_state", "muted_pending",
  "hold_pending", "transfer_agent_id", "transfer_to", "dial_seq", "after_hours",
  "routing_number", "ivr_prompt", "ivr_valid_digits", "ivr_stuck_at",
  "staff_audio", "relay_version", "relay_end_sent", "offer_expires_at",
  "stream_state", "stream_started_at", "stream_expires_at", "stream_seq",
  "stream_command_id", "stream_id", "stream_attempt_started_at", "staff_lost_at",
  "staff_connected_at", "staff_reconnect_expires_at",
  "staff_reconnect_retry_until", "stream_via_dial", "stream_answer_sent",
  "stream_stop_skipped", "ring_stream_attempted", "ring_stream_attempts",
  "ring_stream_retry_pending", "stream_ring", "avoid_agent_ids",
  "cleanup", "created_at", "updated_at", "ended_at", "after_hours_message",
  "ivr_answered", "ivr_prompted",
];

const LEG_FIELDS = [
  "id", "work_item_id", "leg_role", "endpoint_type", "endpoint_value",
  "call_control_id", "machine_detected", "state", "created_at", "updated_at",
];

const CALLBACK_FIELDS = [
  "id", "phone", "name", "reason", "queue_id", "skill", "source",
  "source_call_id", "scheduled_at", "status", "call_id", "agent_id",
  "offered_agent_id", "disposition", "last_error", "created_at",
  "started_at", "ended_at",
];

const AGENT_FIELDS = [
  "id", "display_name", "role_label", "skills", "status", "endpoint_type",
  "pstn_endpoint", "sip_endpoint", "endpoint_value", "softphone_notice",
  "pending_status", "last_assigned_at", "status_notice", "kind",
];

const QUEUE_FIELDS = [
  "id", "name", "skill", "description", "priority", "max_wait_seconds",
  "max_waiting", "overflow_queue_id", "hold_message", "after_hours_message",
  "business_hours",
];

const CONTACT_FIELDS = ["id", "label", "number", "queue_id", "reason"];
const ROUTE_FIELDS = [
  "phone_number", "label", "greeting", "menu_prompt", "queue_map",
  "default_queue", "priority", "enabled",
];
const SETTINGS_FIELDS = [
  "autoRing", "connectionId", "fromNumber", "retentionDays", "redactAfterDays",
  "mode", "agentEndpoint", "requireAcceptance", "softphone", "organizationName",
  "brandGreeting",
];
const DRAFT_FIELDS = ["call_id", "agent_id", "notes", "outcome", "updated_at"];
const USER_FIELDS = ["id", "username", "displayName", "role", "agentId", "active", "createdAt"];
const PERSON_FIELDS = [
  "id", "username", "displayName", "role", "agentId", "active", "must_change_password",
  "createdAt", "updatedAt",
];

function cloneJson(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function project(value, fields) {
  const out = {};
  for (const field of fields) {
    if (value?.[field] !== undefined) out[field] = cloneJson(value[field]);
  }
  return out;
}

// Recursive key sort makes objects plain and stable; arrays are sorted by the
// callers below using a business key.
function sortedValue(value) {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = sortedValue(value[key]);
  return out;
}

function sortRows(rows, key) {
  return rows
    .map((row) => sortedValue(row))
    .sort((a, b) => String(key(a)).localeCompare(String(key(b))));
}

function normalizePeople(rows) {
  return sortRows(
    (rows ?? []).map((row) => {
      const out = {};
      for (const [from, to] of Object.entries(RENAME)) {
        if (row?.[from] !== undefined && row[to] === undefined) out[to] = row[from];
      }
      for (const field of PERSON_FIELDS) {
        if (row?.[field] !== undefined) out[field] = cloneJson(row[field]);
      }
      return out;
    }),
    (row) => row.username ?? row.id ?? "",
  );
}

function normalizeUsers(rows) {
  return sortRows(
    (rows ?? []).map((row) => {
      const out = {};
      for (const [from, to] of Object.entries(RENAME)) {
        if (row?.[from] !== undefined && row[to] === undefined) out[to] = row[from];
      }
      for (const field of USER_FIELDS) {
        if (row?.[field] !== undefined) out[field] = cloneJson(row[field]);
      }
      return out;
    }),
    (row) => row.username ?? row.id ?? "",
  );
}

function normalizeCall(call) {
  const out = project(call, CALL_FIELDS);
  if (Array.isArray(out.skills)) out.skills = sortRows(out.skills, (s) => s.skill ?? "");
  return sortedValue(out);
}

function normalizeCallback(callback) {
  return sortedValue({
    ...project(callback, CALLBACK_FIELDS),
    offered_agent_id: callback?.offered_agent_id ?? null,
  });
}

async function rawApi(site, route) {
  const response = await fetch(`${site.origin}${route}`, {
    headers: site.pageVersion ? { "x-cc-page-version": site.pageVersion } : undefined,
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, data, text };
}

export async function snapshot(site) {
  const state = await getState(site);
  const snap = state.snapshot ?? {};
  const finished = (await callApi(site, "GET", "/api/calls/finished")).data ?? {};
  const callbacks = (await callApi(site, "GET", "/api/callbacks")).data?.callbacks ?? [];
  const usersRes = await rawApi(site, "/api/users");
  const peopleRes = await rawApi(site, "/api/people");
  const setupRes = await rawApi(site, "/api/telnyx/setup");
  const reportRes = await rawApi(site, "/api/reports?period=30d");
  const now = Date.now();
  const queues = sortRows(snap.queues ?? [], (row) => row.id ?? "");
  const lines = sortRows(
    (snap.lines ?? queues.map((queue) => ({
      id: queue.id,
      name: queue.name ?? queue.id,
      open: withinBusinessHours(queue.business_hours ?? null, now),
    }))),
    (row) => row.id ?? "",
  );

  const setup = setupRes.status === 200 ? setupRes.data ?? {} : {};
  const report = reportRes.status === 200
    ? {
        enabled: true,
        period: reportRes.data?.period ?? null,
        from: reportRes.data?.from ?? null,
        to: reportRes.data?.to ?? null,
        calls: reportRes.data?.calls ?? null,
        lines: sortedValue(reportRes.data?.lines ?? []),
        lineTotal: sortedValue(reportRes.data?.lineTotal ?? {}),
        people: sortedValue(reportRes.data?.people ?? []),
        outcomes: sortedValue(reportRes.data?.outcomes ?? []),
      }
    : {
        enabled: false,
        status: reportRes.status,
        code: reportRes.data?.code ?? null,
      };

  return sortedValue({
    state: {
      mode: state.mode ?? null,
      liveReady: Boolean(state.liveReady),
      signatureEnforced: Boolean(state.signatureEnforced),
      apiKeyConfigured: Boolean(state.apiKeyConfigured),
      agents: sortRows((snap.agents ?? []).map((row) => {
        const out = project(row, AGENT_FIELDS);
        if (Array.isArray(row.skills)) out.skills = sortRows(row.skills, (s) => s.skill ?? "");
        return out;
      }), (row) => row.id ?? ""),
      queues,
      contacts: sortRows((snap.contacts ?? []).map((row) => project(row, CONTACT_FIELDS)), (row) => row.id ?? ""),
      routes: sortRows((snap.routes ?? []).map((row) => project(row, ROUTE_FIELDS)), (row) => row.phone_number ?? ""),
      dispositions: [...(snap.dispositions ?? [])].sort(),
      callbacks: sortRows((snap.callbacks ?? []).map(normalizeCallback), (row) => row.id ?? ""),
      calls: sortRows((snap.calls ?? []).map(normalizeCall), (row) => row.id ?? ""),
      legs: sortRows((snap.legs ?? []).map((row) => project(row, LEG_FIELDS)), (row) => row.id ?? ""),
      settings: project(snap.settings ?? {}, SETTINGS_FIELDS),
      queuesView: sortRows((snap.queuesView ?? []).map((row) => {
        const out = project(row, ["id", "name", "skill", "waiting", "active", "longest_wait_seconds", "available_agents", "busy_agents"]);
        for (const field of ["max_wait_seconds", "max_waiting", "overflow_queue_id", "hold_message", "after_hours_message"]) {
          if (row?.[field] !== undefined) out[field] = cloneJson(row[field]);
        }
        return out;
      }), (row) => row.id ?? ""),
      lines,
    },
    drafts: sortRows((state.drafts ?? []).map((row) => project(row, DRAFT_FIELDS)), (row) => `${row.call_id}:${row.agent_id}`),
    finished: {
      calls: sortRows((finished.calls ?? []).map(normalizeCall), (row) => row.id ?? ""),
      legs: sortRows((finished.legs ?? []).map((row) => project(row, LEG_FIELDS)), (row) => row.id ?? ""),
      callbacks: sortRows((finished.callbacks ?? []).map(normalizeCallback), (row) => row.id ?? ""),
      closedCallbacksCount: Number(finished.closedCallbacksCount ?? 0),
    },
    callbacks: sortRows((callbacks ?? []).map(normalizeCallback), (row) => row.id ?? ""),
    reports: report,
    users: usersRes.status === 200 ? normalizeUsers(usersRes.data?.users ?? []) : [],
    people: peopleRes.status === 200 ? normalizePeople(peopleRes.data?.people ?? []) : [],
    setup: {
      mode: setup.mode ?? null,
      apiKeyConfigured: Boolean(setup.apiKeyConfigured),
      signatureEnforced: Boolean(setup.signatureEnforced),
      connectionId: setup.connectionId ?? "",
      fromNumber: setup.fromNumber ?? "",
      autoRing: Boolean(setup.autoRing),
      agentEndpoint: setup.agentEndpoint ?? "",
      keyTest: setup.keyTest ? sortedValue(setup.keyTest) : null,
      phoneNumbers: sortRows((setup.phoneNumbers ?? []).map((row) => project(row, ["id", "phone_number", "status", "connection_id", "connection_name"])), (row) => row.id ?? ""),
      callControlApplications: sortRows((setup.callControlApplications ?? []).map((row) => project(row, ["id", "application_name", "webhook_event_url"])), (row) => row.id ?? ""),
      agentEndpointCheck: setup.agentEndpointCheck ? sortedValue(project(setup.agentEndpointCheck, ["endpoint", "ok", "code", "message"])) : null,
      warning: setup.warning ?? null,
    },
  });
}

export function sameSnapshot(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function snapshotDifferences(a, b, limit = 40) {
  const out = [];
  const walk = (x, y, p) => {
    if (out.length >= limit) return;
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (
      x && y && typeof x === "object" && typeof y === "object" &&
      Array.isArray(x) === Array.isArray(y)
    ) {
      if (Array.isArray(x)) {
        if (x.length !== y.length) {
          out.push({ path: `${p}.length`, old: x.length, new: y.length });
          return;
        }
        for (let i = 0; i < x.length; i += 1) walk(x[i], y[i], `${p}[${i}]`);
        return;
      }
      const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
      for (const key of keys) {
        if (!(key in x)) out.push({ path: `${p}.${key}`, old: "<missing>", new: y[key] });
        else if (!(key in y)) out.push({ path: `${p}.${key}`, old: x[key], new: "<missing>" });
        else walk(x[key], y[key], `${p}.${key}`);
        if (out.length >= limit) return;
      }
      return;
    }
    out.push({ path: p, old: x, new: y });
  };
  walk(a, b, "$");
  return out;
}

export function applyChangeover(db, { from = null, env = {} } = {}) {
  const args = ["scripts/changeover.mjs", "--db", db, "--apply", "--json"];
  if (from) args.push("--from", from);
  // Run the changeover with the same fake live settings the rehearsal site
  // uses, never an inherited Telnyx key, so the imported mode matches the
  // old site's live snapshot.
  const childEnv = cleanProcessEnv({
    TELNYX_API_KEY: "test-key",
    TELNYX_CONNECTION_ID: "conn_fake_qa_0001",
    TELNYX_FROM_NUMBER: "+12028675300",
    ...env,
  });
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv,
  });
  if (result.status !== 0) {
    const tailText = String(result.stderr || result.stdout || "").trim().split("\n").slice(-6).join(" | ");
    throw new Error(`changeover failed (${result.status}): ${tailText}`);
  }
  return JSON.parse(result.stdout);
}

function summarizeSnapshot(snap) {
  return {
    state: {
      agents: snap.state.agents.length,
      queues: snap.state.queues.length,
      routes: snap.state.routes.length,
      callbacks: snap.state.callbacks.length,
      calls: snap.state.calls.length,
      drafts: snap.drafts.length,
      settingsAutoRing: snap.state.settings.autoRing,
    },
    finished: {
      calls: snap.finished.calls.length,
      legs: snap.finished.legs.length,
      callbacks: snap.finished.callbacks.length,
    },
    callbacks: snap.callbacks.length,
    reports: snap.reports.enabled,
    users: snap.users.length,
    people: snap.people.length,
    setup: { autoRing: snap.setup.autoRing, keyTest: snap.setup.keyTest },
  };
}

// Step 4: run one old day, snapshot before stopping the old program, apply
// the changeover, start this worktree with transfer and busy-line switches
// off, and compare the normalized business snapshots.
export async function forwardChangeover({
  oldCommit = null,
  oldDir = ".build/live-copy",
  workDir = ".build/rehearsal",
  repoRoot = process.cwd(),
  newDir = ".",
  db,
  oldPort = 3140,
  newPort = 3141,
  label = "forward",
  env = {},
  log = () => {},
} = {}) {
  if (!db) throw new Error("forwardChangeover needs a db path");
  const resolvedOldDir = oldDirFor({ oldCommit, oldDir, workDir, repoRoot, log });
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${db}${suffix}`, { force: true });
  const oldSite = await startSite({ dir: resolvedOldDir, port: oldPort, db });
  let counts;
  let oldSnap;
  try {
    counts = await day(oldSite, { label, log });
    oldSnap = await snapshot(oldSite);
  } finally {
    await oldSite.stop();
  }
  const recordingSeed = seedRecordingFixture(db);
  const recordingPresent = recordingTablesPresent(db);
  const recordingBefore = readRecordingTables(db);
  const report = applyChangeover(db);
  const recordingAfter = readRecordingTables(db);
  const recordingKept = recordingTablesUnchanged(recordingBefore, recordingAfter);
  const newSite = await startSite({
    dir: newDir,
    port: newPort,
    db,
    env: { CC_TRANSFERS: "0", CC_BUSY_LINES: "0", CC_CALLBACKS: "0", ...env },
  });
  let newSnap;
  try {
    newSnap = await snapshot(newSite);
  } finally {
    await newSite.stop();
  }
  const recordingAfterNewDay = readRecordingTables(db);
  const recordingKeptAfterNewDay = recordingTablesUnchanged(recordingBefore, recordingAfterNewDay);
  const equal = sameSnapshot(oldSnap, newSnap) && recordingKept && recordingKeptAfterNewDay;
  const differences = equal ? [] : snapshotDifferences(oldSnap, newSnap);
  if (!recordingKept || !recordingKeptAfterNewDay) {
    differences.push({ path: "$.recordingTables", old: "kept", new: "changed" });
  }
  return {
    equal,
    counts,
    oldSnap,
    newSnap,
    differences,
    report,
    recording: {
      present: recordingPresent,
      seeded: recordingSeed.seeded,
      before: recordingRowCounts(recordingBefore),
      afterForward: recordingRowCounts(recordingAfter),
      afterNewDay: recordingRowCounts(recordingAfterNewDay),
      keptThroughForward: recordingKept,
      kept: recordingKept && recordingKeptAfterNewDay,
    },
  };
}

function cleanProcessEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(TELNYX_|CC_)/.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function runNodeJson(args, { env = {} } = {}) {
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: cleanProcessEnv(env),
  });
  if (result.status !== 0) {
    const text = String(result.stderr || result.stdout || "").trim().split("\n").slice(-6).join(" | ");
    throw new Error(`${args[0]} ${args[1] ?? ""} failed (${result.status}): ${text}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${args[0]} ${args[1] ?? ""} did not print JSON`);
  }
}

function readSqlRecords(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db.prepare("select key, value from center_records order by key").all();
    const records = {};
    for (const row of rows) records[row.key] = JSON.parse(row.value);
    return records;
  } finally {
    db.close();
  }
}

function canonicalRehearsalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalRehearsalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalRehearsalJson(value[key])}`)
    .join(",")}}`;
}

// Step 6a: run way back on a database copy and compare the old program's
// snapshot to the new version's snapshot taken before either side stopped.
export async function backToOld({
  db,
  before,
  oldCommit = null,
  oldDir = ".build/live-copy",
  workDir = ".build/rehearsal",
  repoRoot = process.cwd(),
  oldPort = 3140,
  log = () => {},
} = {}) {
  if (!db || !before) throw new Error("backToOld needs db and before snapshot");
  const resolvedOldDir = oldDirFor({ oldCommit, oldDir, workDir, repoRoot, log });
  const recordingBefore = readRecordingTables(db);
  const report = runNodeJson([
    "scripts/changeover-back.mjs",
    "--db",
    path.resolve(db),
    "--apply",
    "--json",
  ]);
  if (!report.ok) throw new Error("way back report is not ok");
  const recordingAfterBack = readRecordingTables(db);
  const oldSite = await startSite({ dir: resolvedOldDir, port: oldPort, db });
  let oldSnap;
  try {
    oldSnap = await snapshot(oldSite);
  } finally {
    await oldSite.stop();
  }
  const recordingAfter = readRecordingTables(db);
  const recordingKept =
    recordingTablesUnchanged(recordingBefore, recordingAfterBack) &&
    recordingTablesUnchanged(recordingBefore, recordingAfter);
  const equal = sameSnapshot(before, oldSnap) && recordingKept;
  const differences = equal ? [] : snapshotDifferences(before, oldSnap);
  if (!recordingKept) differences.push({ path: "$.recordingTables", old: "kept", new: "changed" });
  log(
    `way back ${equal ? "matches" : "differs"} (${report.changed ? "changed" : "no-op"}), recording tables ${recordingKept ? "kept" : "changed"}`,
  );
  return {
    equal,
    oldSnap,
    report,
    differences,
    recording: {
      before: recordingRowCounts(recordingBefore),
      afterBack: recordingRowCounts(recordingAfterBack),
      afterOldDay: recordingRowCounts(recordingAfter),
      kept: recordingKept,
    },
  };
}

// Step 6: move the new version's records into the hosted Center without a
// secret using one changeover_requests row and the same SQL database the
// Center uses (env.DB), then export them back and verify way back from that
// exported database copy. The remote copy starts in the old live shape (no
// Center tables or new migration rows) so the import patch creates them.
export async function hostedChangeover({
  db,
  before,
  centerPort = 3143,
  secret = "rehearsal-center-secret",
  workDir = ".build/rehearsal",
  bundlePath = null,
  exportDb = null,
  oldCommit = null,
  oldDir = ".build/live-copy",
  repoRoot = process.cwd(),
  oldPort = 3140,
  label = "hosted",
  log = () => {},
} = {}) {
  if (!db || !before) throw new Error("hostedChangeover needs db and before snapshot");
  const resolvedOldDir = oldDirFor({ oldCommit, oldDir, workDir, repoRoot, log });
  const root = path.resolve(workDir);
  mkdirSync(root, { recursive: true });
  const centerFile = path.join(root, `${label}-center.json`);
  const centerLog = path.join(root, `${label}-center.log`);
  const remoteDb = path.join(root, `${label}-remote.sqlite`);
  const bundle = path.resolve(bundlePath ?? path.join(root, `${label}-bundle.json`));
  const sqlCopy = path.resolve(exportDb ?? path.join(root, `${label}-export.sqlite`));
  for (const file of [
    centerFile,
    centerLog,
    bundle,
    remoteDb,
    `${remoteDb}-wal`,
    `${remoteDb}-shm`,
    sqlCopy,
    `${sqlCopy}-wal`,
    `${sqlCopy}-shm`,
  ]) {
    rmSync(file, { force: true });
  }

  function copySqlite(from, to) {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(`${from}${suffix}`)) copyFileSync(`${from}${suffix}`, `${to}${suffix}`);
    }
  }

  function applySqlFile(file, ...sqlFiles) {
    const raw = new DatabaseSync(file);
    try {
      raw.exec("pragma busy_timeout = 5000");
      for (const sqlFile of sqlFiles.flat()) raw.exec(readFileSync(sqlFile, "utf8"));
    } finally {
      raw.close();
    }
  }

  function readRequestRow(file, id) {
    const raw = new DatabaseSync(file);
    try {
      return (
        raw
          .prepare("select id, kind, state, count, hash, error, finished_at from changeover_requests where id = ?")
          .get(id) ?? null
      );
    } finally {
      raw.close();
    }
  }

  async function waitRequest(id, timeoutMs = 30000) {
    const row = await waitUntil(
      () => {
        const found = readRequestRow(remoteDb, id);
        return found && found.state !== "open" ? found : null;
      },
      `changeover request ${id}`,
      timeoutMs,
      80,
    );
    if (row.state !== "done") {
      throw new Error(`changeover request ${id} failed: ${row.error ?? "unknown error"}`);
    }
    return row;
  }

  const sourceRecords = readSqlRecords(db);
  const sourceSummary = summarizeRecordSet(sourceRecords);
  const sourceRecording = readRecordingTables(db);

  // Copy the new database into the old live shape for the remote SQLDB.
  copySqlite(db, remoteDb);
  {
    const raw = new DatabaseSync(remoteDb);
    try {
      raw.exec("pragma busy_timeout = 5000");
      raw.exec(
        "drop table if exists center_records; drop table if exists center_version; drop table if exists changeover_requests;",
      );
      raw
        .prepare(
          "delete from schema_migrations where name in ('013_center_store.sql', '014_call_history.sql', '015_audit_history.sql', '031_changeover_requests.sql', '032_changeover_clear.sql')",
        )
        .run();
    } finally {
      raw.close();
    }
  }

  const databaseId = "rehearsal-db";
  const at = new Date().toISOString();
  const importId = `${label}-import-1`;
  const importPlan = runNodeJson([
    "scripts/changeover-request.mjs",
    "import",
    "--db",
    path.resolve(db),
    "--id",
    importId,
    "--at",
    at,
    "--database-id",
    databaseId,
    "--patch",
    path.join(root, `${label}-import-patch.sql`),
    "--request",
    path.join(root, `${label}-import-request.sql`),
    "--status",
    path.join(root, `${label}-import-status.sql`),
    "--cleanup",
    path.join(root, `${label}-cleanup.sql`),
    "--json",
  ]);
  if (importPlan.count !== sourceSummary.count || importPlan.hash !== sourceSummary.hash) {
    throw new Error("local import plan count or hash differs from the SQL records");
  }
  applySqlFile(remoteDb, importPlan.files.patch, importPlan.files.request);

  const centerUrl = `http://127.0.0.1:${centerPort}`;
  const logFd = openSync(centerLog, "a");
  const child = spawn(
    process.execPath,
    ["scripts/center-local.mjs", "--file", centerFile, "--port", String(centerPort), "--db", remoteDb],
    {
      cwd: path.resolve(repoRoot),
      env: cleanProcessEnv({ CENTER_SECRET: secret }),
      stdio: ["ignore", logFd, logFd],
    },
  );
  closeSync(logFd);
  let imported;
  let reimported;
  let exported;
  let cleanup;
  let bundleMatches = false;
  let sqlMatches = false;
  try {
    await waitUntil(async () => {
      const response = await fetch(`${centerUrl}/health`);
      if (!response.ok) return false;
      const body = await response.json();
      return body?.ok ? body : false;
    }, "center-local health", 15000);

    const importRow = await waitRequest(importId);
    if (importRow.count !== sourceSummary.count || importRow.hash !== sourceSummary.hash) {
      throw new Error("hosted import request result count or hash differs from the source");
    }
    imported = {
      ok: true,
      changed: true,
      parts: Math.max(1, Math.ceil(sourceSummary.count / CHANGEOVER_IMPORT_PART_SIZE)),
      count: importRow.count,
      hash: importRow.hash,
    };
    log(`hosted import ${imported.count} records in ${imported.parts} part(s)`);

    // Explicit runbook step: remove the staged customer rows after verification.
    const beforeCleanup = readSqlRecords(remoteDb);
    applySqlFile(remoteDb, importPlan.files.cleanup);
    const afterCleanup = readSqlRecords(remoteDb);
    cleanup = { before: Object.keys(beforeCleanup).length, after: Object.keys(afterCleanup).length };
    if (cleanup.before !== sourceSummary.count || cleanup.after !== 0) {
      throw new Error(`cleanup left staged rows (${JSON.stringify(cleanup)})`);
    }

    // A second import of the same records into the already-imported Center
    // finishes without staging or doubling any record.
    const reimportId = `${label}-import-2`;
    const reimportPlan = runNodeJson([
      "scripts/changeover-request.mjs",
      "import",
      "--db",
      path.resolve(db),
      "--id",
      reimportId,
      "--at",
      new Date().toISOString(),
      "--database-id",
      databaseId,
      "--patch",
      path.join(root, `${label}-reimport-patch.sql`),
      "--request",
      path.join(root, `${label}-reimport-request.sql`),
      "--status",
      path.join(root, `${label}-reimport-status.sql`),
      "--cleanup",
      path.join(root, `${label}-reimport-cleanup.sql`),
      "--json",
    ]);
    applySqlFile(remoteDb, reimportPlan.files.patch, reimportPlan.files.request);
    const reimportRow = await waitRequest(reimportId);
    if (reimportRow.count !== sourceSummary.count || reimportRow.hash !== sourceSummary.hash) {
      throw new Error("second import request result differs");
    }
    applySqlFile(remoteDb, reimportPlan.files.cleanup);
    reimported = {
      ok: true,
      changed: false,
      alreadyImported: true,
      count: reimportRow.count,
      hash: reimportRow.hash,
    };

    const exportId = `${label}-export-1`;
    const exportPlan = runNodeJson([
      "scripts/changeover-request.mjs",
      "export",
      "--id",
      exportId,
      "--at",
      new Date().toISOString(),
      "--database-id",
      databaseId,
      "--request",
      path.join(root, `${label}-export-request.sql`),
      "--status",
      path.join(root, `${label}-export-status.sql`),
      "--json",
    ]);
    applySqlFile(remoteDb, exportPlan.files.request);
    const exportRow = await waitRequest(exportId);
    if (exportRow.count !== sourceSummary.count || exportRow.hash !== sourceSummary.hash) {
      throw new Error("hosted export request result count or hash differs from the source");
    }
    exported = {
      count: exportRow.count,
      hash: exportRow.hash,
      sql: { changed: true, noOp: false, version: null },
    };
    const rawVersion = new DatabaseSync(remoteDb);
    try {
      exported.sql.version = rawVersion
        .prepare("select version from center_version where id = 'main'")
        .get()?.version ?? null;
    } finally {
      rawVersion.close();
    }
    log(`hosted export request verified ${exported.count} records`);
  } finally {
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  copySqlite(remoteDb, sqlCopy);
  const sqlRecords = readSqlRecords(sqlCopy);
  const bundleRecords = {
    count: exported.count,
    hash: exported.hash,
    records: sqlRecords,
  };
  writeFileSync(bundle, `${JSON.stringify(bundleRecords, null, 1)}\n`);
  const expectedJson = canonicalRehearsalJson(sourceRecords);
  bundleMatches = canonicalRehearsalJson(bundleRecords.records) === expectedJson;
  sqlMatches = canonicalRehearsalJson(sqlRecords) === expectedJson;
  if (!bundleMatches || !sqlMatches) {
    throw new Error(`hosted export records differ (bundle=${bundleMatches}, sql=${sqlMatches})`);
  }
  if (!cleanup || cleanup.after !== 0) {
    throw new Error("hosted import did not clean staged center_records rows");
  }

  const copyRecording = readRecordingTables(sqlCopy);
  const copyKept = recordingTablesUnchanged(sourceRecording, copyRecording);
  const back = await backToOld({ db: sqlCopy, before, oldDir: resolvedOldDir, oldPort, log });
  const recording = {
    kept: copyKept && Boolean(back.recording?.kept),
    copyKept,
    before: recordingRowCounts(sourceRecording),
    afterExport: recordingRowCounts(copyRecording),
    afterBack: back.recording?.afterBack ?? null,
    afterOldDay: back.recording?.afterOldDay ?? null,
  };
  const differences = [...back.differences];
  if (!recording.kept) differences.push({ path: "$.recordingTables", old: "kept", new: "changed" });
  return {
    equal: back.equal && recording.kept,
    differences,
    recording,
    back: {
      changed: back.report.changed,
      counts: back.report.counts,
      changes: back.report.changes,
    },
    hosted: {
      records: Object.keys(sourceRecords).length,
      import: imported,
      reimport: reimported,
      export: exported,
      cleanup,
      bundleMatches,
      sqlMatches,
    },
    oldSnap: back.oldSnap,
  };
}

// Full rehearsal: forward from a stopped old day, run a new day, then verify
// both way-back paths (hosted export copy and direct SQL) match new-before-stop.
export async function fullRehearsal({
  oldCommit = null,
  oldDir = ".build/live-copy",
  newDir = ".",
  db,
  oldPort = 3140,
  newPort = 3141,
  centerPort = 3143,
  workDir = ".build/rehearsal",
  repoRoot = process.cwd(),
  label = "rehearsal",
  env = {},
  log = () => {},
} = {}) {
  if (!db) throw new Error("fullRehearsal needs db");
  const resolvedOldDir = oldDirFor({ oldCommit, oldDir, workDir, repoRoot, log });
  const forward = await forwardChangeover({
    oldDir: resolvedOldDir,
    newDir,
    db,
    oldPort,
    newPort,
    label,
    env,
    log,
  });
  if (!forward.equal) {
    return {
      equal: false,
      stage: "forward",
      forward,
      recording: {
        present: forward.recording?.present ?? [],
        seeded: Boolean(forward.recording?.seeded),
        forwardKept: forward.recording?.kept ?? null,
        hostedKept: null,
        backKept: null,
        kept: false,
      },
      differences: forward.differences,
    };
  }
  const newSite = await startSite({
    dir: newDir,
    port: newPort,
    db,
    env: { CC_TRANSFERS: "0", CC_BUSY_LINES: "0", CC_CALLBACKS: "0", ...env },
  });
  let counts;
  let before;
  try {
    counts = await newDay(newSite, { label, log });
    before = await snapshot(newSite);
  } finally {
    await newSite.stop();
  }
  const hosted = await hostedChangeover({
    db,
    before,
    centerPort,
    workDir,
    label: `${label}-hosted`,
    oldDir: resolvedOldDir,
    oldPort,
    log,
  });
  const back = await backToOld({ db, before, oldDir: resolvedOldDir, oldPort, log });
  const recording = {
    present: forward.recording?.present ?? [],
    seeded: Boolean(forward.recording?.seeded),
    forwardKept: Boolean(forward.recording?.kept),
    hostedKept: Boolean(hosted.recording?.kept),
    backKept: Boolean(back.recording?.kept),
    forward: forward.recording,
    hosted: hosted.recording,
    back: back.recording,
    kept: Boolean(forward.recording?.kept && hosted.recording?.kept && back.recording?.kept),
  };
  const equal = Boolean(forward.equal && hosted.equal && back.equal && recording.kept);
  return {
    equal,
    recording,
    forward: { equal: forward.equal, counts: forward.counts, recording: forward.recording },
    newDay: { counts, summary: summarizeSnapshot(before) },
    hosted: {
      equal: hosted.equal,
      hosted: hosted.hosted,
      back: hosted.back,
      recording: hosted.recording,
      differences: hosted.differences,
    },
    back: {
      equal: back.equal,
      changed: back.report.changed,
      counts: back.report.counts,
      changes: back.report.changes,
      recording: back.recording,
      differences: back.differences,
    },
  };
}

// Step 7: seed an old-format database with N finished calls, time the forward
// changeover into Center records, then clear the old history tables so way
// back has to restore all N calls and legs from Center, and time that too.
export function seedOldFinishedCalls(db, count) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${db}${suffix}`, { force: true });
  createOldDatabase(db, {});
  const raw = new DatabaseSync(db);
  try {
    const baseCallRow = raw
      .prepare("select data, updated_at from runtime_calls where id = 'call_finished_1'")
      .get();
    const baseLegRow = raw
      .prepare("select data, updated_at from runtime_legs where work_item_id = 'call_finished_1' limit 1")
      .get();
    const baseCall = JSON.parse(baseCallRow.data);
    const baseLeg = JSON.parse(baseLegRow.data);
    const insertCall = raw.prepare(
      "insert into runtime_calls (id, state, agent_id, queue_id, data, updated_at) values (?, ?, ?, ?, ?, ?)",
    );
    const insertLeg = raw.prepare(
      "insert into runtime_legs (id, work_item_id, data, updated_at) values (?, ?, ?, ?)",
    );
    raw.exec("begin");
    for (let index = 2; index <= count; index += 1) {
      const callId = `call_timing_${index}`;
      const call = { ...baseCall, id: callId };
      insertCall.run(
        callId,
        call.state,
        call.agent_id ?? null,
        call.queue_id ?? null,
        JSON.stringify(call),
        baseCallRow.updated_at,
      );
      const legId = `leg_timing_${index}_customer`;
      const leg = { ...baseLeg, id: legId, work_item_id: callId };
      insertLeg.run(legId, callId, JSON.stringify(leg), baseLegRow.updated_at);
    }
    raw.exec("commit");
  } finally {
    raw.close();
  }
  return count;
}

export async function timeChangeover({
  sizes = [1000, 10000],
  workDir = ".build/rehearsal",
  log = () => {},
} = {}) {
  const root = path.resolve(workDir);
  mkdirSync(root, { recursive: true });
  const rows = [];
  for (const size of sizes) {
    const db = path.join(root, `timing-${size}.sqlite`);
    let started = performance.now();
    seedOldFinishedCalls(db, size);
    const seedMs = Math.round(performance.now() - started);
    started = performance.now();
    const forward = runNodeJson([
      "scripts/changeover.mjs",
      "--db",
      db,
      "--apply",
      "--as-of",
      new Date().toISOString(),
      "--json",
    ]);
    const forwardMs = Math.round(performance.now() - started);
    if (!forward.changed || forward.dryRun) {
      throw new Error(`forward timing run did not apply for ${size} calls`);
    }
    const raw = new DatabaseSync(db);
    try {
      raw.exec(
        "delete from call_drafts; delete from runtime_legs; delete from runtime_calls; delete from runtime_callbacks;",
      );
    } finally {
      raw.close();
    }
    started = performance.now();
    const back = runNodeJson([
      "scripts/changeover-back.mjs",
      "--db",
      db,
      "--apply",
      "--json",
    ]);
    const backMs = Math.round(performance.now() - started);
    if (!back.ok || !back.changed) {
      throw new Error(`way-back timing run did not apply for ${size} calls`);
    }
    const row = {
      calls: size,
      seedMs,
      forwardMs,
      backMs,
      centerRecords: forward.counts?.total ?? null,
      backCounts: {
        calls: back.counts?.calls ?? null,
        legs: back.counts?.legs ?? null,
        callbacks: back.counts?.callbacks ?? null,
      },
    };
    rows.push(row);
    log(`${size} finished calls: forward ${forwardMs} ms, way back ${backMs} ms`);
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const arg = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const env = {};
  for (const item of arg("env", "").split(",").filter(Boolean)) {
    const eq = item.indexOf("=");
    if (eq > 0) env[item.slice(0, eq)] = item.slice(eq + 1);
  }
  if (args.includes("--rehearse")) {
    const label = arg("label", "rehearsal");
    const result = await fullRehearsal({
      oldCommit: arg("old-commit", null),
      oldDir: arg("old-dir", ".build/live-copy"),
      newDir: arg("new-dir", "."),
      db: arg("db", `.build/rehearsal/${label}.sqlite`),
      oldPort: Number(arg("old-port", "3140")),
      newPort: Number(arg("new-port", "3141")),
      centerPort: Number(arg("center-port", "3143")),
      workDir: arg("work-dir", ".build/rehearsal"),
      label,
      env,
      log: (line) => console.error(line),
    });
    const report = arg("report", null);
    if (report) writeFileSync(report, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify({
      equal: result.equal,
      stage: result.stage ?? null,
      recording: result.recording ?? null,
      forward: result.forward ? { equal: result.forward.equal, counts: result.forward.counts?.skipped ? result.forward.counts : undefined } : null,
      newDay: result.newDay ?? null,
      hosted: result.hosted ? {
        equal: result.hosted.equal,
        records: result.hosted.hosted?.records,
        parts: result.hosted.hosted?.import?.parts,
        bundleMatches: result.hosted.hosted?.bundleMatches,
        sqlMatches: result.hosted.hosted?.sqlMatches,
        backChanged: result.hosted.back?.changed,
        differences: result.hosted.differences?.slice(0, 5) ?? [],
      } : null,
      back: result.back ? {
        equal: result.back.equal,
        changed: result.back.changed,
        counts: result.back.counts,
        differences: result.back.differences?.slice(0, 5) ?? [],
      } : null,
      differences: result.differences?.slice(0, 5) ?? [],
    }, null, 2));
    if (!result.equal) process.exitCode = 1;
  } else if (args.includes("--timing")) {
    const sizes = arg("sizes", "1000,10000")
      .split(",")
      .filter(Boolean)
      .map((value) => Number(value));
    const rows = await timeChangeover({
      sizes,
      workDir: arg("work-dir", ".build/rehearsal"),
      log: (line) => console.error(line),
    });
    const report = arg("report", null);
    if (report) writeFileSync(report, `${JSON.stringify(rows, null, 2)}\n`);
    console.log(JSON.stringify(rows, null, 2));
  } else if (args.includes("--forward")) {
    const result = await forwardChangeover({
      oldCommit: arg("old-commit", null),
      oldDir: arg("old-dir", ".build/live-copy"),
      workDir: arg("work-dir", ".build/rehearsal"),
      newDir: arg("new-dir", "."),
      db: arg("db", ".build/rehearsal/forward.sqlite"),
      oldPort: Number(arg("old-port", "3140")),
      newPort: Number(arg("new-port", "3141")),
      label: arg("label", "forward"),
      env,
      log: (line) => console.error(line),
    });
    const outOld = arg("out-old", null);
    const outNew = arg("out-new", null);
    const report = arg("report", null);
    if (outOld) writeFileSync(outOld, `${JSON.stringify(result.oldSnap, null, 1)}\n`);
    if (outNew) writeFileSync(outNew, `${JSON.stringify(result.newSnap, null, 1)}\n`);
    if (report) writeFileSync(report, `${JSON.stringify(result.report, null, 1)}\n`);
    console.log(JSON.stringify({
      equal: result.equal,
      counts: result.counts,
      recording: result.recording ?? null,
      old: summarizeSnapshot(result.oldSnap),
      new: summarizeSnapshot(result.newSnap),
      differences: result.differences.slice(0, 12).map((item) => ({
        path: item.path,
        old: JSON.stringify(item.old)?.slice(0, 160),
        new: JSON.stringify(item.new)?.slice(0, 160),
      })),
    }, null, 2));
    if (!result.equal) process.exitCode = 1;
  } else if (args.includes("--hosted")) {
    const db = arg("db", ".build/rehearsal/step5.sqlite");
    const beforePath = arg("before", ".build/rehearsal/step5-new-before.json");
    const before = JSON.parse(readFileSync(beforePath, "utf8"));
    const result = await hostedChangeover({
      db,
      before,
      centerPort: Number(arg("center-port", "3143")),
      secret: arg("secret", "rehearsal-center-secret"),
      workDir: arg("work-dir", ".build/rehearsal"),
      bundlePath: arg("bundle", null),
      exportDb: arg("export-db", null),
      oldCommit: arg("old-commit", null),
      oldDir: arg("old-dir", ".build/live-copy"),
      oldPort: Number(arg("old-port", "3140")),
      label: arg("label", "hosted"),
      log: (line) => console.error(line),
    });
    const report = arg("report", null);
    if (report) writeFileSync(report, `${JSON.stringify(result, null, 1)}\n`);
    console.log(JSON.stringify({
      equal: result.equal,
      recording: result.recording ?? null,
      hosted: result.hosted,
      back: result.back,
      old: summarizeSnapshot(result.oldSnap),
      differences: result.differences.slice(0, 12).map((item) => ({
        path: item.path,
        old: JSON.stringify(item.old)?.slice(0, 160),
        new: JSON.stringify(item.new)?.slice(0, 160),
      })),
    }, null, 2));
    if (!result.equal) process.exitCode = 1;
  } else {
    const oldCommit = arg("old-commit", null);
    const dir = oldCommit
      ? materializeOldCommit(oldCommit, { workDir: arg("work-dir", ".build/rehearsal") })
      : arg("dir", ".build/live-copy");
    const port = Number(arg("port", "3140"));
    const db = arg("db", ".build/rehearsal/check.sqlite");
    const site = await startSite({ dir, port, db, env });
    try {
      if (args.includes("--day")) {
        const counts = await day(site, { label: arg("label", "day"), log: (line) => console.error(line) });
        console.log(JSON.stringify(counts, null, 2));
      } else if (args.includes("--snapshot")) {
        const snap = await snapshot(site);
        const outFile = arg("out", null);
        if (outFile) writeFileSync(outFile, `${JSON.stringify(snap, null, 1)}\n`);
        console.log(JSON.stringify({ out: outFile, ...summarizeSnapshot(snap) }, null, 2));
      } else {
        const response = await fetch(`${site.origin}/api/state`);
        const body = await response.json();
        console.log(JSON.stringify({ dir: site.dir, port, status: response.status, keys: Object.keys(body).slice(0, 8) }));
      }
    } finally {
      await site.stop();
    }
  }
}
