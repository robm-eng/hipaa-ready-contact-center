// Builds a made-up old-schema (ac93156 / f5eb4a0 shape) SQLite database for
// changeover tests. It applies old migrations 001-012 and seeds only fictional
// rows; it does not use the live database, .env, or Telnyx.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCallEngine } from "../lib/call-engine.mjs";

const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
export const FIXTURE_NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

export function tempDir(prefix = "changeover-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

export function createOldDatabase(path, { live = null, extraCallbacks = 0 } = {}) {
  rmSync(path, { force: true });
  rmSync(`${path}-wal`, { force: true });
  rmSync(`${path}-shm`, { force: true });
  const db = new DatabaseSync(path);
  db.exec("create table if not exists schema_migrations (name text primary key)");
  const oldMigrations = readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith(".sql") && file < "013")
    .sort();
  for (const file of oldMigrations) {
    db.exec(readFileSync(resolve(MIGRATIONS, file), "utf8"));
    db.prepare("insert into schema_migrations (name) values (?)").run(file);
  }

  const engine = createCallEngine();
  engine.updateSettings({ autoRing: false });
  const defaults = engine.snapshot();
  const config = {
    agents: defaults.agents,
    queues: defaults.queues,
    contacts: defaults.contacts,
    routes: defaults.routes,
    dispositions: defaults.dispositions,
    settings: { ...defaults.settings, autoRing: false, retentionDays: 14 },
  };

  const calls = [];
  const legs = [];
  const addCall = (rawCall, rawLegs, transform) => {
    const call = transform({ ...rawCall });
    calls.push(call);
    for (const leg of rawLegs) legs.push(transform({ ...leg }));
    return calls[calls.length - 1];
  };

  const finishedId = "call_finished_1";
  const queued = engine.enqueueInbound({
    caller_number: "+12025550102",
    destination_number: "+12028675300",
    queue_id: "q_intake",
    caller_label: "Riley Nguyen",
  }).call;
  let snap = engine.snapshot();
  const finished = addCall(
    snap.calls.find((item) => item.id === queued.id),
    snap.legs.filter((leg) => leg.work_item_id === queued.id),
    (item) => ({
      ...item,
      id: item.id === queued.id ? finishedId : `leg_finished_1_${item.leg_role ?? "x"}`,
      ...(item.work_item_id
        ? { work_item_id: finishedId, state: "ended", updated_at: iso(FIXTURE_NOW - 60_000) }
        : {}),
      ...(item.id === queued.id
        ? {
            state: "ended",
            agent_id: "agt_maya",
            offered_agent_id: null,
            connected_at: iso(FIXTURE_NOW - 180_000),
            ended_at: iso(FIXTURE_NOW - 60_000),
            disposition: "Resolved",
            hangup_watches: [],
            updated_at: iso(FIXTURE_NOW - 60_000),
          }
        : {}),
    }),
  );

  let liveId = null;
  if (live === "queued" || live === "wrapup") {
    const next = engine.enqueueInbound({
      caller_number: "+12025550103",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      caller_label: "Sam Brooks",
    }).call;
    snap = engine.snapshot();
    liveId = live === "queued" ? "call_waiting_1" : "call_wrapup_1";
    addCall(
      snap.calls.find((item) => item.id === next.id),
      snap.legs.filter((leg) => leg.work_item_id === next.id),
      (item) => ({
        ...item,
        id: item.id === next.id ? liveId : `leg_${live}_${item.leg_role ?? "x"}`,
        ...(item.work_item_id
          ? {
              work_item_id: liveId,
              ...(live === "wrapup"
                ? { state: "ended", updated_at: iso(FIXTURE_NOW - 10_000) }
                : { updated_at: iso(FIXTURE_NOW - 10_000) }),
            }
          : {}),
        ...(item.id === next.id
          ? live === "wrapup"
            ? {
                state: "ended",
                agent_id: "agt_luis",
                offered_agent_id: null,
                connected_at: iso(FIXTURE_NOW - 90_000),
                ended_at: iso(FIXTURE_NOW - 10_000),
                disposition: null,
                updated_at: iso(FIXTURE_NOW - 10_000),
              }
            : { updated_at: iso(FIXTURE_NOW - 10_000) }
          : {}),
      }),
    );
  }

  const callbacks = [
    {
      id: "cb_fixture_1",
      phone: "+14155550181",
      name: "Jordan Alvarez",
      reason: "Asked for a callback",
      status: "pending",
      queue_id: "q_intake",
      skill: "intake",
      created_at: iso(FIXTURE_NOW - 300_000),
      updated_at: iso(FIXTURE_NOW - 300_000),
    },
    {
      id: "cb_fixture_2",
      phone: "+14155550182",
      name: "Riley Nguyen",
      reason: "Made-up second callback",
      status: "cancelled",
      queue_id: "q_referral",
      skill: "referral",
      created_at: iso(FIXTURE_NOW - 400_000),
      updated_at: iso(FIXTURE_NOW - 350_000),
    },
  ];
  for (let i = 0; i < extraCallbacks; i += 1) {
    callbacks.push({
      id: `cb_fixture_extra_${i}`,
      phone: `+1415555${String(1000 + i).slice(-4)}`,
      name: `Extra ${i}`,
      reason: "Made-up bulk callback",
      status: "pending",
      queue_id: "q_intake",
      skill: "intake",
      created_at: iso(FIXTURE_NOW - 500_000),
      updated_at: iso(FIXTURE_NOW - 500_000),
    });
  }

  const draft = {
    call_id: finishedId,
    agent_id: "agt_maya",
    notes: "Made-up note: caller needs a refill.",
    outcome: "Callback scheduled",
    updated_at: iso(FIXTURE_NOW - 70_000),
  };

  const insert = (sql, params) => db.prepare(sql).run(...params);
  insert("insert into runtime_state (id, version, updated_at) values ('main', 18, ?)", [iso(FIXTURE_NOW)]);
  insert("insert into runtime_config (id, data, updated_at) values ('main', ?, ?)", [
    JSON.stringify(config),
    iso(FIXTURE_NOW),
  ]);
  insert("insert into app_snapshot (id, payload, updated_at) values ('main', ?, ?)", [
    JSON.stringify(config),
    iso(FIXTURE_NOW),
  ]);
  for (const call of calls) {
    insert(
      "insert into runtime_calls (id, state, agent_id, queue_id, data, updated_at) values (?, ?, ?, ?, ?, ?)",
      [call.id, call.state, call.agent_id ?? null, call.queue_id ?? null, JSON.stringify(call), call.updated_at ?? iso(FIXTURE_NOW)],
    );
  }
  for (const leg of legs) {
    insert("insert into runtime_legs (id, work_item_id, data, updated_at) values (?, ?, ?, ?)", [
      leg.id,
      leg.work_item_id,
      JSON.stringify(leg),
      leg.updated_at ?? iso(FIXTURE_NOW),
    ]);
  }
  for (const callback of callbacks) {
    insert("insert into runtime_callbacks (id, data, updated_at) values (?, ?, ?)", [
      callback.id,
      JSON.stringify(callback),
      callback.updated_at,
    ]);
  }
  insert(
    `insert into telnyx_settings (id, connection_id, from_number, agent_endpoint, auto_ring, updated_at)
     values ('main', ?, ?, ?, ?, ?)`,
    ["conn_fixture", "+12028675300", "", 0, iso(FIXTURE_NOW)],
  );
  insert(
    `insert into agent_endpoints (agent_id, endpoint_type, endpoint_value, updated_at)
     values (?, ?, ?, ?)`,
    ["agt_luis", "pstn", "+12025550199", iso(FIXTURE_NOW)],
  );
  insert(
    `insert into number_routes
     (phone_number, label, greeting, menu_prompt, queue_map, default_queue, priority, enabled, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "+12028675300",
      "Northwind intake line",
      "Thanks for calling Northwind Test Clinic.",
      "Press 1 for intake, 2 for referrals, 3 for triage.",
      JSON.stringify({ 1: "q_intake", 2: "q_referral", 3: "q_triage" }),
      "q_intake",
      1,
      1,
      iso(FIXTURE_NOW),
    ],
  );
  insert(
    `insert into softphone_presence (agent_id, active_tab, ready, mic, last_seen_at, updated_at)
     values ('agt_maya', 'tab-old', 1, 'granted', ?, ?)`,
    [iso(FIXTURE_NOW - 10_000), iso(FIXTURE_NOW - 10_000)],
  );
  insert(
    `insert into call_drafts (call_id, agent_id, notes, outcome, updated_at) values (?, ?, ?, ?, ?)`,
    [draft.call_id, draft.agent_id, draft.notes, draft.outcome, draft.updated_at],
  );
  insert(
    `insert into webhook_events (event_id, source, event_type, received_at, status, attempts, processed_at)
     values ('evt-fixture-recent', 'voice', 'call.initiated', ?, 'done', 1, ?)`,
    [iso(FIXTURE_NOW - 1000), iso(FIXTURE_NOW - 1000)],
  );
  insert(
    `insert into webhook_events (event_id, source, event_type, received_at, status, attempts, processed_at)
     values ('evt-fixture-old', 'voice', 'call.initiated', ?, 'done', 1, ?)`,
    [iso(FIXTURE_NOW - 7_200_000), iso(FIXTURE_NOW - 7_200_000)],
  );
  insert(
    `insert into softphone_relay_events (event_id, event, received_at) values ('relay-fixture-1', 'participant_joined', ?)`,
    [iso(FIXTURE_NOW - 1000)],
  );
  insert(
    `insert into branding_settings (id, organization_name, greeting, updated_at) values ('default', ?, ?, ?)`,
    ["Northwind Test Clinic", "Northwind front desk.", iso(FIXTURE_NOW)],
  );
  insert(
    `insert into users (id, username, display_name, role, agent_id, password_hash, password_salt, active, created_at, updated_at)
     values ('user_fixture_admin', 'owner.fixture', 'Robin Owner', 'admin', null, 'made-up-hash', 'made-up-salt', 1, ?, ?)`,
    [iso(FIXTURE_NOW), iso(FIXTURE_NOW)],
  );
  insert(
    `insert into message_threads (id, kind, title, clinician_id, contact_number, from_number, created_at, updated_at)
     values ('thread_fixture_1', 'clinician', 'Made-up thread', 'clin_dana', '+14155550191', '+12028675300', ?, ?)`,
    [iso(FIXTURE_NOW - 60_000), iso(FIXTURE_NOW - 60_000)],
  );
  insert(
    `insert into messages (id, thread_id, direction, body, status, category, created_at, updated_at)
     values ('msg_fixture_1', 'thread_fixture_1', 'outbound', 'Made-up scheduling text.', 'simulated', 'clinician', ?, ?)`,
    [iso(FIXTURE_NOW - 60_000), iso(FIXTURE_NOW - 60_000)],
  );
  db.close();

  return {
    path,
    now: FIXTURE_NOW,
    config,
    finishedId,
    liveId,
    callbacks,
    draft,
    oldMigrations,
  };
}
