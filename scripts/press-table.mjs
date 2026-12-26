// Count table for every person press: one loop over the press list, through
// the in-process door and the signed remote door, with person sign-in on.
// For each press it records trips to Center, Center saves before the reply,
// the press's own milliseconds (middle and slowest) and reply bytes.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "1";
process.env.CC_SESSION_SECRET = process.env.CC_SESSION_SECRET || "press-table-secret";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.CENTER_URL;
delete process.env.CENTER_SECRET;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const { POST: callsPOST } = await import("../app/api/calls/route.js");
const { POST: callPOST } = await import("../app/api/calls/[id]/route.js");
const { POST: callbacksPOST } = await import("../app/api/callbacks/route.js");
const { POST: agentPOST } = await import("../app/api/agent/route.js");
const { openApp, closeApp, ensureApp } = await import("../lib/center/app.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { createUserSessionToken } = await import("../lib/operator-gate.mjs");
const { PERMISSION_CHOICES } = await import("../lib/roles.mjs");

const NOW = Date.now();
const ISO = (ms) => new Date(ms).toISOString();
const BASE = "http://127.0.0.1:3100";

// A made-up role with every choice permission, so the press table also proves
// the one trip and one save rule does not rely on a starting role name.
export const MADE_UP_ROLE = {
  id: "role_table_lead",
  name: "Table Lead",
  built_in: false,
  version: 1,
  permissions: [...new Set(PERMISSION_CHOICES.flatMap((choice) => choice.grants))],
};

export const PRESS_ACTIONS = [
  "Answer",
  "Decline",
  "Hold",
  "Resume",
  "Mute",
  "keypad",
  "Hang up",
  "transfer start",
  "confirm",
  "cancel",
  "bring in",
  "outcome",
  "callback claim",
  "callback result",
  "status",
];

function baseRecords() {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  records["person:person_table"] = {
    id: "person_table",
    username: "table.admin",
    display_name: "Table Admin",
    role: "admin",
    staff_id: "agt_maya",
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: ISO(NOW - 1000),
    updated_at: ISO(NOW - 1000),
  };
  records["session:sess_table"] = {
    id: "sess_table",
    user_id: "person_table",
    created_at: ISO(NOW - 1000),
    expires_at: ISO(NOW + 12 * 60 * 60 * 1000),
    idle_at: ISO(NOW - 1000),
    revoked_at: null,
  };
  for (const id of ["agt_maya", "agt_luis", "agt_priya"]) {
    records[`agent:${id}`] = {
      ...(records[`agent:${id}`] ?? { id }),
      status: "Available",
      endpoint_type: "pstn",
      endpoint_value: "+14155550199",
    };
    records[`presence:${id}`] = {
      tab: `t-${id}`,
      ready: true,
      mic: "granted",
      last_seen_ms: NOW,
      updated_at: ISO(NOW),
    };
  }
  return records;
}

function queuedCall() {
  return {
    id: "call_queued",
    state: "queued",
    direction: "inbound",
    queue_id: "q_intake",
    caller_label: "Table Caller",
    caller_number: "+14155550181",
    created_at: ISO(NOW - 1000),
    queue_entered_at: ISO(NOW - 1000),
    offered_agent_id: "agt_maya",
    skill: "intake",
    disposition: null,
  };
}

function liveCall(id = "call_live", agentId = "agt_maya") {
  return {
    id,
    state: "bridged",
    direction: "inbound",
    agent_id: agentId,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: ISO(NOW - 5000),
    created_at: ISO(NOW - 5000),
    queue_entered_at: ISO(NOW - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [
      {
        id: `part_${agentId}`,
        agent_id: agentId,
        role: "owner",
        started_at: ISO(NOW - 5000),
        ended_at: null,
      },
    ],
  };
}

function addCallerLeg(records, callId, legId, controlId) {
  records[`leg:${legId}`] = {
    id: legId,
    work_item_id: callId,
    leg_role: "customer",
    endpoint_type: "pstn",
    endpoint_value: "+14155550181",
    call_control_id: controlId,
    state: "bridged",
    created_at: ISO(NOW - 5000),
    updated_at: ISO(NOW - 5000),
  };
}

function addRecording(records, call) {
  addCallerLeg(records, call.id, `leg_${call.id}_caller`, `cc_${call.id}_caller`);
  call.recording = {
    status: "on",
    staff_paused: false,
    hold_paused: call.state === "held",
    wanted: call.state === "held",
    attempts: 0,
    started_at: ISO(NOW - 4000),
    leg: `cc_${call.id}_caller`,
  };
}

function pendingCallback(id = "cb_table") {
  return {
    id,
    phone: "+14155550181",
    name: "Fictional Caller",
    reason: "Callback requested",
    queue_id: "q_intake",
    skill: "intake",
    source: "staff",
    source_call_id: null,
    status: "pending",
    call_id: null,
    agent_id: null,
    offered_agent_id: "agt_maya",
    attempts: 0,
    asked_count: 0,
    order_since: ISO(NOW - 1000),
    created_at: ISO(NOW - 1000),
  };
}

export function fixtureFor(action, options = {}) {
  const { recordingOn = false, role = null } =
    options && typeof options === "object" && !Array.isArray(options) &&
    ("recordingOn" in options || "role" in options || Object.keys(options).length === 0)
      ? options
      : { role: options };
  const records = baseRecords();
  let pathname = "/api/calls";
  let body = {};

  switch (action) {
    case "Answer": {
      const call = queuedCall();
      if (recordingOn) {
        call.staff_audio = "browser";
        call.stream_state = "started";
        call.stream_ring = true;
        addCallerLeg(records, call.id, "leg_call_queued_caller", "cc-table-caller");
      }
      records["call:call_queued"] = call;
      body = { action: "answer", callId: "call_queued", agentId: "agt_maya" };
      break;
    }
    case "Decline":
      records["call:call_queued"] = queuedCall();
      body = { action: "decline", callId: "call_queued", agentId: "agt_maya" };
      break;
    case "Hold":
      records["call:call_live"] = liveCall();
      pathname = "/api/calls/call_live";
      body = { action: "hold" };
      break;
    case "Resume": {
      const call = liveCall();
      call.state = "held";
      records["call:call_live"] = call;
      pathname = "/api/calls/call_live";
      body = { action: "unhold" };
      break;
    }
    case "Mute":
      records["call:call_live"] = liveCall();
      pathname = "/api/calls/call_live";
      body = { action: "mute" };
      break;
    case "keypad":
      records["call:call_live"] = liveCall();
      pathname = "/api/calls/call_live";
      body = { action: "dtmf", digits: "5" };
      break;
    case "Hang up":
      records["call:call_live"] = liveCall();
      pathname = "/api/calls/call_live";
      body = { action: "hangup" };
      break;
    case "transfer start":
      records["call:call_live"] = liveCall();
      pathname = "/api/calls/call_live";
      body = {
        action: "start",
        kind: "talk_first",
        target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
      };
      break;
    case "confirm": {
      const call = liveCall("call_offered", "agt_luis");
      call.state = "transferring";
      call.transfer = {
        id: "tr_table",
        kind: "talk_first",
        from: "agt_luis",
        to: "agt_maya",
        target: { kind: "agent", id: "agt_maya", label: "Maya Chen" },
        state: "offering",
        offered_at: ISO(NOW - 1000),
      };
      call.parts = [
        {
          id: "part_luis",
          agent_id: "agt_luis",
          role: "owner",
          started_at: ISO(NOW - 5000),
          ended_at: null,
        },
      ];
      records["call:call_offered"] = call;
      pathname = "/api/calls/call_offered";
      body = { action: "answer", transferId: "tr_table" };
      break;
    }
    case "cancel": {
      const call = liveCall();
      call.state = "transferring";
      call.transfer = {
        id: "tr_cancel",
        kind: "talk_first",
        from: "agt_maya",
        to: "agt_luis",
        target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
        state: "offering",
        offered_at: ISO(NOW - 1000),
      };
      records["call:call_live"] = call;
      pathname = "/api/calls/call_live";
      body = { action: "cancel", transferId: "tr_cancel" };
      break;
    }
    case "bring in":
      records["call:call_live"] = liveCall();
      pathname = "/api/calls/call_live";
      body = { action: "bringIn", targetId: "agt_luis" };
      break;
    case "outcome": {
      const call = liveCall();
      call.state = "ended";
      call.ended_at = ISO(NOW - 1000);
      records["call:call_live"] = call;
      pathname = "/api/calls/call_live";
      body = { action: "dispose", disposition: "Resolved", notes: "" };
      break;
    }
    case "callback claim":
      records["callback:cb_table"] = pendingCallback();
      pathname = "/api/callbacks";
      body = { action: "claim", callbackId: "cb_table", agentId: "agt_maya" };
      break;
    case "callback result":
      records["callback:cb_table"] = pendingCallback();
      pathname = "/api/callbacks";
      body = { action: "close", callbackId: "cb_table", reason: "cancelled" };
      break;
    case "status":
      pathname = "/api/agent";
      body = { status: "Busy", agentId: "agt_maya" };
      break;
    default:
      throw new Error(`Unknown press action ${action}`);
  }
  if (recordingOn) {
    records["recording:settings"] = { recordCalls: true, noticeText: "", version: 1 };
    for (const [key, call] of Object.entries(records)) {
      if (!key.startsWith("call:") || key === "call:call_queued" || !call) continue;
      if (!call.recording) addRecording(records, call);
    }
  }
  if (role) {
    records[`role:${role.id}`] = {
      id: role.id,
      name: role.name,
      permissions: [...role.permissions],
      built_in: Boolean(role.built_in),
      version: Number(role.version) || 0,
      created_at: ISO(NOW),
      updated_at: ISO(NOW),
    };
    records["person:person_table"].role = role.id;
  }
  return { records, pathname, body };
}

function cookie() {
  const token = createUserSessionToken(
    { sessionId: "sess_table", expiresAtMs: NOW + 12 * 60 * 60 * 1000 },
    process.env,
  );
  return `cc_access_session=${encodeURIComponent(token)}`;
}

function makeRequest(pathname, body) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    cookie: cookie(),
  };
  if (pathname === "/api/calls") {
    return callsPOST(
      new Request(`${BASE}/api/calls`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
  }
  if (pathname === "/api/callbacks") {
    return callbacksPOST(
      new Request(`${BASE}/api/callbacks`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
  }
  if (pathname === "/api/agent") {
    return agentPOST(
      new Request(`${BASE}/api/agent`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
  }
  const id = pathname.slice("/api/calls/".length);
  return callPOST(
    new Request(`${BASE}${pathname}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

class CountingStore extends MemoryStore {
  constructor(options) {
    super(options);
    this.commits = 0;
  }
  async commit(changed, options) {
    this.commits += 1;
    return super.commit(changed, options);
  }
}

async function sampleProcess(fixture) {
  const store = new CountingStore({ records: fixture.records, version: 1 });
  await closeApp();
  const app = await openApp({ store, clock: () => NOW, start: false });
  const counts = { press: 0, ask: 0, submit: 0 };
  const realPress = app.press.bind(app);
  const realAsk = app.ask.bind(app);
  const realSubmit = app.submit.bind(app);
  app.press = (args) => {
    counts.press += 1;
    return realPress(args);
  };
  app.ask = (name, args) => {
    counts.ask += 1;
    return realAsk(name, args);
  };
  app.submit = (event) => {
    counts.submit += 1;
    return realSubmit(event);
  };
  store.commits = 0;
  const startedAt = performance.now();
  const response = await makeRequest(fixture.pathname, fixture.body);
  const text = await response.text();
  const ms = performance.now() - startedAt;
  const trips = counts.press + counts.ask + counts.submit;
  const stored = await store.load();
  return {
    status: response.status,
    trips,
    saves: store.commits,
    ms,
    bytes: Buffer.byteLength(text),
    recordingStarted: recordingStartedIn(stored.records),
    body: response.status === 200 ? null : text.slice(0, 300),
  };
}

function recordingStartedIn(records) {
  return Object.values(records ?? {}).some((row) => {
    if (!row || typeof row !== "object") return false;
    if (row.kind === "command" && row.command === "record_start") return true;
    return Boolean(row.recording && typeof row.recording === "object");
  });
}

async function sampleRemote(fixture, dir, index) {
  delete process.env.CENTER_URL;
  delete process.env.CENTER_SECRET;
  const secret = "press-table-center-secret";
  const local = await listenLocalCenter({
    file: path.join(dir, `center-${index}.json`),
    secret,
    clock: () => NOW,
  });
  try {
    await local.core.submit({
      type: "app.bootstrap",
      internal: true,
      records: fixture.records,
    });
    let saves = 0;
    const realTransaction = local.centerStorage.transaction.bind(local.centerStorage);
    local.centerStorage.transaction = (fn) => {
      const keys = [];
      return realTransaction(async (txn) => {
        const put = txn.put.bind(txn);
        const del = txn.delete.bind(txn);
        txn.put = async (key, value) => {
          keys.push(String(key));
          return put(key, value);
        };
        txn.delete = async (key) => {
          keys.push(String(key));
          return del(key);
        };
        return fn(txn);
      }).then((result) => {
        const stateSave = keys.some(
          (key) =>
            !key.startsWith("r:cmd:") &&
            key !== "r:meta" &&
            key !== "__center_version",
        );
        if (stateSave) saves += 1;
        return result;
      });
    };
    process.env.CENTER_URL = local.url;
    process.env.CENTER_SECRET = secret;
    await closeApp();
    const app = await ensureApp();
    const counts = { press: 0, ask: 0, submit: 0 };
    const realPress = app.press.bind(app);
    const realAsk = app.ask.bind(app);
    const realSubmit = app.submit.bind(app);
    app.press = (args) => {
      counts.press += 1;
      return realPress(args);
    };
    app.ask = (name, args) => {
      counts.ask += 1;
      return realAsk(name, args);
    };
    app.submit = (event) => {
      counts.submit += 1;
      return realSubmit(event);
    };
    saves = 0;
    const startedAt = performance.now();
    const response = await makeRequest(fixture.pathname, fixture.body);
    const text = await response.text();
    const ms = performance.now() - startedAt;
    const trips = counts.press + counts.ask + counts.submit;
    return {
      status: response.status,
      trips,
      saves,
      ms,
      bytes: Buffer.byteLength(text),
      recordingStarted: recordingStartedIn(local.core.read()),
      body: response.status === 200 ? null : text.slice(0, 300),
    };
  } finally {
    await closeApp();
    delete process.env.CENTER_URL;
    delete process.env.CENTER_SECRET;
    await local.stop().catch(() => {});
  }
}

function middleAndSlowest(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const middle =
    sorted.length % 2 === 0
      ? (sorted[mid - 1] + sorted[mid]) / 2
      : sorted[mid];
  return { middle, slowest: sorted.at(-1) };
}

export async function runPressTable({
  samples = 50,
  doors = ["process", "remote"],
  actions = PRESS_ACTIONS,
  recordingOn = false,
  role = null,
} = {}) {
  const rows = [];
  const savedEnv = {};
  const envKeys = ["CENTER_URL", "CENTER_SECRET", "CENTER_RELAY_URL", "SOFTPHONE"];
  for (const key of envKeys) savedEnv[key] = process.env[key];
  if (recordingOn) {
    process.env.CENTER_RELAY_URL = "https://relay.example.test";
    delete process.env.SOFTPHONE;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-press-table-"));
  try {
    for (const action of actions) {
      for (const door of doors) {
        const runSample = async (index) => {
          const fixture = fixtureFor(action, { recordingOn, role });
          return door === "process"
            ? sampleProcess(fixture)
            : sampleRemote(fixture, dir, `${action.replace(/\W+/g, "_")}-${index}`);
        };
        // One untimed press per action and door so cold module work is not
        // mistaken for the press's own time.
        const warmup = await runSample("warmup");
        if (warmup.status !== 200) {
          throw new Error(
            `${action} through ${door} answered ${warmup.status}: ${warmup.body}`,
          );
        }
        const results = [];
        for (let i = 0; i < samples; i += 1) {
          results.push(await runSample(i));
        }
        const failed = results.find((row) => row.status !== 200);
        if (failed) {
          throw new Error(
            `${action} through ${door} answered ${failed.status}: ${failed.body}`,
          );
        }
        const { middle, slowest } = middleAndSlowest(results.map((row) => row.ms));
        rows.push({
          action,
          door,
          trips: results[0].trips,
          savesBeforeAnswer: results[0].saves,
          middleMs: middle,
          slowestMs: slowest,
          bytes: Math.max(...results.map((row) => row.bytes)),
          recording: recordingOn ? "on" : "off",
          recordingStarted: results[0].recordingStarted,
        });
      }
    }
  } finally {
    await closeApp().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }
  return rows;
}

export function formatTable(rows) {
  const lines = [
    "| Press | Door | Trips | Saves before answer | Middle ms | Slowest ms | Bytes | Recording |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${row.action} | ${row.door} | ${row.trips} | ${row.savesBeforeAnswer} | ${row.middleMs.toFixed(1)} | ${row.slowestMs.toFixed(1)} | ${row.bytes} | ${row.recording ?? "off"} |`,
    );
  }
  return lines.join("\n");
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const arg = process.argv.find((value) => value.startsWith("--samples="));
  const samples = arg ? Number(arg.slice("--samples=".length)) : 50;
  const recordingOn = process.argv.includes("--recording=on");
  const rows = await runPressTable({ samples, recordingOn });
  console.log(formatTable(rows));
}
