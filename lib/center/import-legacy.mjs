import { batchSql } from "../db.mjs";
import { defaultEnv } from "../env-default.mjs";
import { createCallEngine } from "../call-engine.mjs";
import { telnyxConfig } from "../mode.mjs";
import { liveCall } from "../ui-state.mjs";
import { captureEngineRecords } from "./calls.mjs";
import { callingCallbackIsLive, markDetachedCallingCallback } from "./release-calls.mjs";

const RECENT_MS = 30 * 60 * 1000;
const PRESENCE_GRACE_MS = 60000;

function parse(text) {
  if (typeof text !== "string") return text ?? null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function timeOf(value, fallback) {
  const ms = Date.parse(String(value ?? ""));
  return Number.isFinite(ms) ? ms : fallback;
}

// Reads today's saved tables once and turns them into Center records. Old
// tables are only read, never changed, so the old version can still start.
// Callers may pass an injected batch function and env (changeover script).
export async function importLegacy(now, { batch = batchSql, env = defaultEnv() } = {}) {
  const entries = await batch([
    { sql: "select data from runtime_config where id = 'main'", params: [] },
    { sql: "select payload from app_snapshot where id = 'main'", params: [] },
    { sql: "select data from runtime_calls order by rowid", params: [] },
    { sql: "select data from runtime_legs order by rowid", params: [] },
    { sql: "select data from runtime_callbacks order by rowid", params: [] },
    { sql: "select * from telnyx_settings where id = 'main'", params: [] },
    { sql: "select agent_id, endpoint_type, endpoint_value from agent_endpoints", params: [] },
    { sql: "select * from number_routes", params: [] },
    { sql: "select agent_id, active_tab, ready, mic, last_seen_at from softphone_presence", params: [] },
    { sql: "select call_id, agent_id, notes, outcome, updated_at from call_drafts", params: [] },
    { sql: "select event_id, status, processed_at, received_at from webhook_events order by received_at desc limit 2000", params: [] },
    { sql: "select event_id, received_at from softphone_relay_events order by received_at desc limit 2000", params: [] },
    { sql: "select organization_name, greeting from branding_settings where id = 'default'", params: [] },
  ]);
  const rowsAt = (index) => (Array.isArray(entries?.[index]?.results) ? entries[index].results : []);
  const config = parse(rowsAt(0)[0]?.data) ?? parse(rowsAt(1)[0]?.payload);
  const calls = rowsAt(2).map((row) => parse(row.data)).filter(Boolean);
  const legs = rowsAt(3).map((row) => parse(row.data)).filter(Boolean);
  const callbacks = rowsAt(4).map((row) => parse(row.data)).filter(Boolean);
  const settingsRow = rowsAt(5)[0] ?? null;
  const endpoints = rowsAt(6);
  const routes = rowsAt(7);
  const presence = rowsAt(8);
  const drafts = rowsAt(9);
  const voiceEvents = rowsAt(10);
  const relayEvents = rowsAt(11);
  const branding = rowsAt(12)[0] ?? null;

  if (config?.settings && typeof config.settings === "object" && !Array.isArray(config.settings)) {
    const { softphone: _softphone, ...settings } = config.settings;
    config.settings = settings;
  }
  const engine = createCallEngine();
  if (config) engine.hydrate(config);
  if (calls.length || legs.length || callbacks.length) engine.hydrate({ calls, legs, callbacks });
  const oldSettings = config?.settings ?? {};
  const envConfig = telnyxConfig(env);
  engine.updateSettings({
    connectionId: settingsRow?.connection_id || envConfig.connectionId || oldSettings.connectionId || "",
    fromNumber: settingsRow?.from_number || envConfig.fromNumber || oldSettings.fromNumber || "",
    autoRing: settingsRow ? Boolean(Number(settingsRow.auto_ring)) : Boolean(oldSettings.autoRing),
    agentEndpoint: settingsRow?.agent_endpoint || oldSettings.agentEndpoint || "",
    mode: envConfig.mode,
    requireAcceptance: settingsRow?.require_acceptance ?? oldSettings.requireAcceptance ?? true,
  });
  if (branding) {
    engine.updateSettings({
      organizationName: branding.organization_name || "Contact Center",
      brandGreeting: branding.greeting || null,
    });
  }
  for (const row of endpoints) {
    try {
      engine.setAgentEndpoint(row.agent_id, row.endpoint_type, row.endpoint_value);
    } catch {}
  }
  const storedEndpoint = settingsRow?.agent_endpoint || oldSettings.agentEndpoint;
  if (endpoints.length === 0 && storedEndpoint) {
    try {
      engine.setAgentEndpoint(
        "agt_maya",
        String(storedEndpoint).toLowerCase().startsWith("sip:") ? "sip" : "pstn",
        storedEndpoint,
      );
    } catch {}
  }
  for (const row of routes) {
    let queueMap = parse(row.queue_map);
    if (!queueMap || typeof queueMap !== "object") {
      queueMap = { "1": "q_intake", "2": "q_referral", "3": "q_triage" };
    }
    engine.upsertRoute({
      phone_number: row.phone_number,
      label: row.label ?? "",
      greeting: row.greeting ?? null,
      menu_prompt: row.menu_prompt ?? null,
      queue_map: queueMap,
      default_queue: row.default_queue ?? "q_intake",
      priority: Number(row.priority ?? 0),
      enabled: row.enabled !== false && row.enabled !== 0 && Number(row.enabled) !== 0,
    });
  }
  for (const row of presence) {
    const lastSeen = timeOf(row.last_seen_at, 0);
    try {
      engine.setBrowserPresence(
        row.agent_id,
        {
          tab: row.active_tab,
          ready: Boolean(Number(row.ready)),
          mic: row.mic,
          lastSeenMs: lastSeen,
        },
        now,
      );
    } catch {}
  }
  const records = captureEngineRecords(engine);
  if (records.settings && typeof records.settings === "object") {
    delete records.settings.softphone;
  }
  // setAgentEndpoint stamps updated_at with wall time. Keep the saved agent
  // timestamp (or the passed now) so importing the same old rows twice builds
  // identical records and the changeover no-op check works.
  const savedAgentTimes = new Map(
    (Array.isArray(config?.agents) ? config.agents : [])
      .filter((agent) => agent?.id && agent.updated_at)
      .map((agent) => [agent.id, agent.updated_at]),
  );
  for (const [key, agent] of Object.entries(records)) {
    if (!key.startsWith("agent:")) continue;
    records[key] = {
      ...agent,
      updated_at: savedAgentTimes.get(agent.id) ?? new Date(now).toISOString(),
    };
  }
  for (const [key, call] of Object.entries(records)) {
    if (!key.startsWith("call:")) continue;
    const ownLegs = Object.entries(records)
      .filter(([legKey, leg]) => legKey.startsWith("leg:") && leg?.work_item_id === call.id)
      .map(([, leg]) => leg);
    if (liveCall(call) || ownLegs.some((leg) => leg.state !== "ended")) continue;
    const finishedAt = timeOf(call.ended_at ?? call.updated_at ?? call.created_at, now);
    records[`history:${call.id}`] = { id: call.id, call, legs: ownLegs, finishedAt };
    delete records[key];
    for (const leg of ownLegs) delete records[`leg:${leg.id}`];
  }
  // A callback the old system was still calling when its call is gone cannot
  // finish on its own. Mark it failed with a plain reason so staff decide; it
  // no longer blocks a fresh callback for the same number, and nothing dials.
  const importedAt = new Date(now).toISOString();
  for (const [key, callback] of Object.entries(records)) {
    if (!key.startsWith("callback:") || callback?.status !== "calling") continue;
    if (callingCallbackIsLive(records, callback)) continue;
    records[key] = markDetachedCallingCallback(callback, importedAt);
  }
  // Restart grace only protects a call that is already ringing or live; an
  // empty desk (or one with only closed lines and signed-out staff) has no
  // deadline and sleeps.
  if (Object.keys(records).some((key) => key.startsWith("call:") && records[key])) {
    records["presence:grace"] = { until: now + PRESENCE_GRACE_MS };
  }
  for (const row of drafts) {
    records[`draft:${row.call_id}:${row.agent_id}`] = {
      call_id: row.call_id,
      agent_id: row.agent_id,
      notes: row.notes ?? "",
      outcome: row.outcome ?? null,
      updated_at: row.updated_at,
    };
  }
  const cutoff = now - RECENT_MS;
  for (const row of voiceEvents) {
    const at = timeOf(row.processed_at ?? row.received_at, 0);
    if (!row.event_id || !["done", "processed"].includes(row.status) || at < cutoff) continue;
    records[`dedupe:voice:${row.event_id}`] = {
      at,
      expiresAt: at + RECENT_MS,
      result: null,
      commandIds: [],
    };
  }
  for (const row of relayEvents) {
    const at = timeOf(row.received_at, 0);
    if (!row.event_id || at < cutoff) continue;
    records[`dedupe:relay:${row.event_id}`] = {
      at,
      expiresAt: at + RECENT_MS,
      result: null,
      commandIds: [],
    };
  }
  return records;
}
