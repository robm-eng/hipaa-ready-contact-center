import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const OLD_ISO = new Date(NOW - 3600_000).toISOString();

test("app seam imports today's saved state once, keeps a live call, and opens one Center per process", async () => {
  process.env.CC_LOCAL_DB_PATH = ":memory:";
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  const { sql } = await import("../lib/db.mjs");
  const { openApp, closeApp } = await import("../lib/center/app.mjs");
  const { SqliteStore } = await import("../lib/center/store.mjs");

  const engine = createCallEngine();
  engine.updateSettings({ autoRing: false });
  const defaults = engine.snapshot();
  const live = engine.enqueueInbound({
    caller_number: "+12025550111",
    destination_number: "+12028675300",
    queue_id: "q_intake",
  }).call;
  const finished = engine.enqueueInbound({
    caller_number: "+12025550112",
    destination_number: "+12028675300",
    queue_id: "q_intake",
  }).call;
  const snap = engine.snapshot();
  const liveLegs = snap.legs.filter((leg) => leg.work_item_id === live.id);
  const finishedLegs = snap.legs.filter((leg) => leg.work_item_id === finished.id);
  const liveCallRow = {
    ...snap.calls.find((call) => call.id === live.id),
    state: "bridged",
    agent_id: "agt_maya",
    offered_agent_id: null,
    connected_at: ISO,
    updated_at: ISO,
  };
  const finishedCallRow = {
    ...snap.calls.find((call) => call.id === finished.id),
    state: "ended",
    agent_id: "agt_luis",
    offered_agent_id: null,
    connected_at: ISO,
    ended_at: ISO,
    disposition: "Resolved",
    updated_at: ISO,
  };
  for (const leg of liveLegs) leg.state = "answered";
  for (const leg of finishedLegs) leg.state = "ended";
  const callback = {
    id: "cb_old_1",
    phone: "+12025550113",
    name: "Old Callback",
    queue_id: "q_intake",
    status: "pending",
    created_at: ISO,
    updated_at: ISO,
  };
  const config = {
    agents: defaults.agents,
    queues: defaults.queues,
    contacts: defaults.contacts,
    routes: defaults.routes,
    dispositions: ["Resolved", "Callback scheduled"],
    settings: { ...defaults.settings, autoRing: true, retentionDays: 14 },
  };

  await sql("insert into runtime_config (id, data, updated_at) values ('main', ?, ?)", [
    JSON.stringify(config),
    ISO,
  ]);
  for (const call of [liveCallRow, finishedCallRow]) {
    await sql(
      "insert into runtime_calls (id, state, agent_id, queue_id, data, updated_at) values (?, ?, ?, ?, ?, ?)",
      [call.id, call.state, call.agent_id ?? null, call.queue_id ?? null, JSON.stringify(call), ISO],
    );
  }
  for (const leg of [...liveLegs, ...finishedLegs]) {
    await sql("insert into runtime_legs (id, work_item_id, data, updated_at) values (?, ?, ?, ?)", [
      leg.id,
      leg.work_item_id,
      JSON.stringify(leg),
      ISO,
    ]);
  }
  await sql("insert into runtime_callbacks (id, data, updated_at) values (?, ?, ?)", [
    callback.id,
    JSON.stringify(callback),
    ISO,
  ]);
  await sql(
    "insert into agent_endpoints (agent_id, endpoint_type, endpoint_value, updated_at) values (?, ?, ?, ?)",
    ["agt_luis", "pstn", "+12025550199", ISO],
  );
  await sql(
    `insert into number_routes
     (phone_number, label, greeting, menu_prompt, queue_map, default_queue, priority, enabled, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "+12028675300",
      "Main intake line",
      null,
      null,
      JSON.stringify({ "1": "q_intake", "2": "q_referral", "3": "q_triage" }),
      "q_intake",
      0,
      1,
      ISO,
    ],
  );
  await sql(
    `insert into telnyx_settings
     (id, connection_id, from_number, agent_endpoint, auto_ring, updated_at)
     values ('main', ?, ?, ?, ?, ?)`,
    ["conn_old", "+12028675300", "+12025550198", 0, ISO],
  );
  await sql(
    `insert into softphone_presence
     (agent_id, active_tab, ready, mic, last_seen_at, updated_at)
     values ('agt_maya', 'tab-old', 1, 'granted', ?, ?)`,
    [ISO, ISO],
  );
  await sql(
    `insert into call_drafts (call_id, agent_id, notes, outcome, updated_at)
     values (?, 'agt_maya', ?, ?, ?)`,
    [live.id, "Caller needs a refill", "Callback scheduled", ISO],
  );
  await sql(
    `insert into webhook_events
     (event_id, source, event_type, received_at, status, attempts, processed_at)
     values ('evt-voice-1', 'voice', 'call.initiated', ?, 'done', 1, ?)`,
    [ISO, ISO],
  );
  await sql(
    `insert into webhook_events
     (event_id, source, event_type, received_at, status, attempts, processed_at)
     values ('evt-voice-old', 'voice', 'call.initiated', ?, 'done', 1, ?)`,
    [OLD_ISO, OLD_ISO],
  );
  await sql(
    `insert into softphone_relay_events (event_id, event, received_at)
     values ('relay-evt-1', 'participant_joined', ?)`,
    [ISO],
  );

  try {
    const app = await openApp({ store: new SqliteStore(), clock: () => NOW });
    assert.equal(await openApp(), app);
    assert.equal(app.sender.running, true);
    assert.equal(app.ticker.running, true);
    const records = app.center.read();
    assert.equal(records[`call:${live.id}`].state, "bridged");
    assert.equal(records[`call:${finished.id}`], undefined);
    assert.equal(records[`leg:${finishedLegs[0].id}`], undefined);
    const history = records[`history:${finished.id}`];
    assert.equal(history.call.disposition, "Resolved");
    assert.equal(history.finishedAt, NOW);
    assert.equal(history.legs.length, finishedLegs.length);
    assert.equal(records[`callback:${callback.id}`].status, "pending");
    assert.equal(records.settings.connectionId, "conn_old");
    assert.equal(records.settings.fromNumber, "+12028675300");
    assert.equal(records.settings.autoRing, false);
    assert.equal(records.settings.retentionDays, 14);
    assert.equal(records["agent:agt_luis"].endpoint_value, "+12025550199");
    assert.equal(records["route:+12028675300"].label, "Main intake line");
    assert.equal(records["presence:agt_maya"].tab, "tab-old");
    assert.equal(records["presence:grace"].until, NOW + 60000);
    assert.deepEqual(records[`draft:${live.id}:agt_maya`], {
      call_id: live.id,
      agent_id: "agt_maya",
      notes: "Caller needs a refill",
      outcome: "Callback scheduled",
      updated_at: ISO,
    });
    assert.equal(records["dedupe:voice:evt-voice-1"].expiresAt, NOW + 30 * 60 * 1000);
    assert.equal(records["dedupe:voice:evt-voice-old"], undefined);
    assert.equal(records["dedupe:relay:relay-evt-1"].expiresAt, NOW + 30 * 60 * 1000);

    assert.equal((await sql("select count(*) as n from runtime_calls"))[0].n, 2);
    assert.equal((await sql("select count(*) as n from runtime_legs"))[0].n, liveLegs.length + finishedLegs.length);
    assert.equal((await sql("select count(*) as n from runtime_config"))[0].n, 1);
    assert.equal((await sql("select count(*) as n from call_drafts"))[0].n, 1);

    const full = app.read({ role: "admin" });
    assert.equal(full.snapshot.calls.some((call) => call.id === live.id), true);
    assert.equal(full.snapshot.calls.some((call) => call.id === finished.id), false);
    const denied = app.read({ role: "nobody" });
    assert.equal(denied.viewer.denied, true);
    assert.deepEqual(denied.snapshot.calls, []);

    const version = app.version;
    await app.submit({ type: "call.tick", now: NOW });
    assert.equal(app.version >= version, true);
    assert.equal(records["presence:agt_maya"].tab, "tab-old");
    await closeApp();

    await sql("update runtime_config set data = ? where id = 'main'", [
      JSON.stringify({ ...config, settings: { ...config.settings, autoRing: true } }),
    ]);
    const again = await openApp({ store: new SqliteStore(), clock: () => NOW });
    const reopened = again.center.read();
    assert.equal(again.version, app.version);
    assert.equal(reopened.settings.autoRing, false);
    assert.equal(reopened["agent:agt_luis"].endpoint_value, "+12025550199");
    await closeApp();
  } finally {
    await closeApp();
  }
});
