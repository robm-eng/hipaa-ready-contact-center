import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "CC_SUPERVISION",
  "CC_PERSON_LOGIN",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
]) {
  delete process.env[key];
}
process.env.SOFTPHONE_RELAY_URL = "ws://127.0.0.1:3999";
process.env.SOFTPHONE_RELAY_SECRET = "test-token-secret";

const { supervisionWanted } = await import("../lib/supervision.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { callPlans, seedCallRecords } = await import("../lib/center/calls.mjs");
const { supervisionPlans, createSupervisionSweeper } = await import(
  "../lib/center/supervision.mjs"
);
const { peoplePlans } = await import("../lib/center/people.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { stateForViewer } = await import("../lib/center/reads.mjs");
const { wrapUpFor } = await import("../lib/transfers.mjs");
const { sql } = await import("../lib/db.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { POST } = await import("../app/api/softphone/token/route.js");

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_review";
const TOKEN_CALL_ID = "call_review_token";
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";

test("review skeleton: no supervision entries means nobody is wanted", () => {
  const call = { id: "call_review", supervision: [], parts: [] };
  assert.deepEqual(supervisionWanted(call), { listen: [], coach: [], talk: [] });
});

function baseRecords(now = T0) {
  const records = seedCallRecords({
    settings: { softphone: true, autoRing: false, mode: "demo" },
  });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: iso(now - 5000),
    created_at: iso(now - 5000),
    queue_entered_at: iso(now - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [
      {
        id: `part_${CALL_ID}_1`,
        seq: 1,
        agent_id: MAYA,
        name: "Maya Chen",
        role: "owner",
        started_at: iso(now - 5000),
        ended_at: null,
        end_reason: null,
        preset: null,
        outcome: null,
        recorded_at: null,
        became_owner_at: iso(now - 5000),
      },
    ],
    staff_audio: "browser",
  };
  for (const id of [MAYA, LUIS]) {
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: now,
      updated_at: iso(now),
    };
  }
  return records;
}

async function openSupervisionCenter({ now = T0, records = null } = {}) {
  const store = new MemoryStore({ records: records ?? baseRecords(now) });
  let clock = now;
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...supervisionPlans(), ...peoplePlans() },
    clock: () => clock,
  });
  return {
    center,
    store,
    get now() {
      return clock;
    },
    setNow(value) {
      clock = value;
      return clock;
    },
  };
}

function auditRows(records) {
  return Object.values(records)
    .filter(
      (row) =>
        row?.kind === "audit" && String(row.audit?.action ?? "").startsWith("supervision."),
    )
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function relayBodies(records, callId = CALL_ID) {
  return Object.values(records)
    .filter((row) => row?.kind === "relay_control" && row.callId === callId)
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
}

function activeEntry(overrides = {}) {
  return {
    id: "sv_review_priya",
    supervisor_id: PRIYA,
    name: "Priya Shah",
    mode: "listen",
    target_id: null,
    state: "active",
    started_at: iso(T0),
    socket: 11,
    joined_at: null,
    connected_at: iso(T0),
    ...overrides,
  };
}

async function startAndConnect(ctx, supervisorId = PRIYA, socket = 11) {
  const started = await ctx.center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId,
  });
  assert.equal(started.result.ok, true);
  const sessionId = started.result.session.id;
  ctx.setNow(ctx.now + 500);
  const connected = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_connected",
    user: supervisorId,
    userId: supervisorId,
    socket,
    at: ctx.now,
  });
  assert.equal(connected.result.ok, true);
  return { sessionId, started, connected };
}

test("signing out a listening supervisor drops the session, body, and logs left", async () => {
  const records = baseRecords();
  records[`call:${CALL_ID}`].supervision = [activeEntry()];
  records["person:person_review_priya"] = {
    id: "person_review_priya",
    username: "review.priya",
    display_name: "Priya Shah",
    role: "supervisor",
    staff_id: PRIYA,
    active: true,
  };
  records["session:sess_review_priya"] = {
    id: "sess_review_priya",
    user_id: "person_review_priya",
    created_at: iso(T0 - 1000),
    expires_at: iso(T0 + 100000),
    idle_at: iso(T0 + 100000),
    revoked_at: null,
  };
  const ctx = await openSupervisionCenter({ records });
  const out = await ctx.center.submit({
    type: "access.signOut",
    session_id: "sess_review_priya",
  });
  assert.equal(out.result.ok, true);
  const after = ctx.center.read();
  const call = after[`call:${CALL_ID}`];
  assert.deepEqual(call.supervision, []);
  const ended = auditRows(after).filter((row) => row.audit.action === "supervision.ended");
  assert.equal(ended.length, 1);
  assert.match(ended[0].audit.detail, /reason=left;/);
  const body = relayBodies(after).at(-1);
  assert.deepEqual(body?.body?.listen ?? [], []);
});

test("resetting a listening supervisor's password drops the session and logs access_removed", async () => {
  const records = baseRecords();
  records[`call:${CALL_ID}`].supervision = [activeEntry()];
  records["person:person_review_admin"] = {
    id: "person_review_admin",
    username: "review.admin",
    display_name: "Review Admin",
    role: "admin",
    staff_id: "agt_review_admin",
    active: true,
  };
  records["session:sess_review_admin"] = {
    id: "sess_review_admin",
    user_id: "person_review_admin",
    created_at: iso(T0 - 1000),
    expires_at: iso(T0 + 100000),
    idle_at: iso(T0 + 100000),
    revoked_at: null,
  };
  records["person:person_review_priya"] = {
    id: "person_review_priya",
    username: "review.priya",
    display_name: "Priya Shah",
    role: "supervisor",
    staff_id: PRIYA,
    active: true,
  };
  records["session:sess_review_priya"] = {
    id: "sess_review_priya",
    user_id: "person_review_priya",
    created_at: iso(T0 - 1000),
    expires_at: iso(T0 + 100000),
    idle_at: iso(T0 + 100000),
    revoked_at: null,
  };
  const ctx = await openSupervisionCenter({ records });
  const out = await ctx.center.submit({
    type: "access.resetPerson",
    session_id: "sess_review_admin",
    person_id: "person_review_priya",
    password_hash: "new-hash",
    password_salt: "new-salt",
  });
  assert.equal(out.result.ok, true);
  const after = ctx.center.read();
  const call = after[`call:${CALL_ID}`];
  assert.deepEqual(call.supervision, []);
  const ended = auditRows(after).filter((row) => row.audit.action === "supervision.ended");
  assert.equal(ended.length, 1);
  assert.match(ended[0].audit.detail, /reason=access_removed;/);
  const body = relayBodies(after).at(-1);
  assert.deepEqual(body?.body?.listen ?? [], []);
});

test("sweeper full sweep does no audit database read when nobody is listening", async () => {
  const ctx = await openSupervisionCenter();
  let reads = 0;
  const sweeper = createSupervisionSweeper({
    center: ctx.center,
    readRecords: () => ctx.center.read(),
    historyStore: {
      async readAudits() {
        reads += 1;
        return [];
      },
    },
    probeSockets: async () => {
      throw new Error("probe should not run with no listeners");
    },
    logger: { warn() {} },
  });
  await sweeper.due(T0);
  assert.equal(reads, 0);
});

test("transfer targets and former staff do not see active supervision names", async () => {
  const records = baseRecords();
  records["call:call_offer_target"] = {
    ...records[`call:${CALL_ID}`],
    id: "call_offer_target",
    supervision: [activeEntry()],
    transfer_seq: 1,
    transfer: {
      id: "tr_review",
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
      state: "offering",
      from: MAYA,
      to: LUIS,
      offered_at: iso(T0),
      expires_at: iso(T0 + 25000),
    },
  };
  records["call:call_former_staff"] = {
    ...records[`call:${CALL_ID}`],
    id: "call_former_staff",
    supervision: [activeEntry()],
    parts: [
      {
        id: "part_former_1",
        seq: 1,
        agent_id: LUIS,
        name: "Luis Ortega",
        role: "owner",
        started_at: iso(T0 - 20000),
        ended_at: iso(T0 - 3000),
        end_reason: "handed_off",
        preset: "Passed to Maya Chen",
        outcome: null,
        recorded_at: null,
        became_owner_at: iso(T0 - 20000),
      },
    ],
  };
  delete records[`call:${CALL_ID}`];
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => T0,
    start: false,
  });
  try {
    const state = await stateForViewer(app, {
      role: "agent",
      id: "person_luis",
      agentId: LUIS,
    });
    const offer = state.snapshot.calls.find((call) => call.id === "call_offer_target");
    assert.ok(offer, "transfer target still sees the offered call");
    assert.equal("supervision" in offer, false);
    const former = state.snapshot.calls.find((call) => call.id === "call_former_staff");
    assert.ok(former, "former staff still sees the call for wrap-up");
    assert.equal("supervision" in former, false);
  } finally {
    await closeApp();
  }
});

test("a joined supervisor part keeps the Joined to help preset when the call ends", async () => {
  process.env.CC_SUPERVISION = "1";
  try {
    const ctx = await openSupervisionCenter();
    const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
    const joined = await ctx.center.submit({
      type: "supervision.mode",
      callId: CALL_ID,
      actorId: PRIYA,
      sessionId,
      mode: "join",
      targetId: MAYA,
    });
    assert.equal(joined.result.ok, true);
    const live = await ctx.center.submit({
      type: "relay.event",
      callId: CALL_ID,
      room: CALL_ID,
      event: "user_live",
      user: PRIYA,
      v: 7,
    });
    assert.equal(live.result.ok, true);
    ctx.setNow(T0 + 2500);
    const ended = await ctx.center.submit({
      type: "call.hangup",
      callId: CALL_ID,
      agentId: MAYA,
    });
    assert.equal(ended.result.ok, true);
    const call = ctx.center.read()[`call:${CALL_ID}`];
    const part = call.parts.find((p) => p.agent_id === PRIYA && p.role === "joined_out_loud");
    assert.ok(part);
    assert.ok(part.ended_at);
    assert.equal(part.preset, "Joined to help");
    assert.equal(wrapUpFor(call, PRIYA)?.preset, "Joined to help");
  } finally {
    delete process.env.CC_SUPERVISION;
  }
});

async function resetTables() {
  for (const table of [
    "call_history_legs",
    "call_history",
    "recordings",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

function tokenRecords() {
  const records = baseRecords();
  records[`call:${TOKEN_CALL_ID}`] = {
    ...records[`call:${CALL_ID}`],
    id: TOKEN_CALL_ID,
    supervision: [activeEntry({ id: "sv_token_priya" })],
  };
  delete records[`call:${CALL_ID}`];
  return records;
}

function tokenReq(body, cookie) {
  return new Request("http://127.0.0.1:3100/api/softphone/token", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      cookie,
    },
    body: JSON.stringify(body),
  });
}

test("softphone token route refuses listenOnly when the supervision switch is off", async () => {
  await resetTables();
  const app = await openApp({
    store: new MemoryStore({ records: tokenRecords(), version: 1 }),
    clock: () => T0,
    start: false,
  });
  try {
    const priya = await signedInUser({
      username: "review.priya.tok",
      displayName: "Priya Shah",
      role: "supervisor",
      staffId: PRIYA,
    });
    const res = await POST(
      tokenReq({ callId: TOKEN_CALL_ID, tab: "t1", listenOnly: true }, priya.cookie),
    );
    assert.equal(res.status, 403);
  } finally {
    await closeApp();
  }
});
