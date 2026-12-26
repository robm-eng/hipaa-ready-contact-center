// Storm test world: real Center app on the SQLite harness, a fake Telnyx API
// that answers commands and queues webhooks, a relay control server that
// records bodies, and a clock the test moves by hand.
import { createServer } from "node:http";
import { createFakeTelnyxServer } from "../../tools/fake-telnyx/server.mjs";
import {
  resetRuntimeForTests,
  ensureRuntime,
  handleVoiceWebhook,
  handleSoftphoneRelayEvent,
  submitEvent,
  saveTelnyxSettings,
  processQueueTick,
  drainSenderAt,
  readCenterRecords,
  restartRuntimeForTests,
  getPublicState,
} from "../helpers/center-harness.mjs";
import { signRelayRequest, verifyRelayRequestSignature } from "../../lib/softphone.mjs";
import { unsentCommands } from "../../lib/center/outbox.mjs";
import { callDeadlines } from "../../lib/center/tick.mjs";
import { resetLegAskCache } from "../../lib/center/watch.mjs";
import {
  featureSwitches,
  switchDifferences,
  switchesPresent,
} from "../../lib/access.mjs";
import { siteConfigHealth } from "../../app/health/route.js";
import { check } from "./rules.mjs";
import { checkRecordingRules } from "../storm-recording.mjs";

// Storm work budget per fake UTC day. A runaway alarm or Sender loop does
// thousands of turns a day (the release loop did about 20 alarms a second),
// while a busy storm seed does tens to hundreds. These limits are far above
// normal seeded journeys and far below any runaway loop.
export const STORM_LIMITS = Object.freeze({
  alarmsPerDay: 2000,
  senderRunsPerDay: 4000,
});

export const SERVICE = "+12028675300";
export const CALLERS = ["+12028675309", "+12028675310", "+12028675311", "+12028675312"];

const ENV_KEYS = [
  "CC_LOCAL_DB_PATH",
  "CC_PERSON_LOGIN",
  "CC_SESSION_SECRET",
  "CC_TRANSFERS",
  "CC_BUSY_LINES",
  "CC_CALLBACKS",
  "CC_OPERATOR_PASSWORD",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_API_BASE_URL",
  "APP_PUBLIC_URL",
  "SOFTPHONE_RELAY_URL",
  "SOFTPHONE_RELAY_SECRET",
  "SOFTPHONE",
  "TELNYX_ALLOWED_DESTINATIONS",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "TELNYX_LITELLM_API_KEY",
];

export function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startRelay(secret, timeline, relayState) {
  const controls = [];
  const byRoom = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const controlMatch = /^\/v1\/rooms\/([^/]+)\/control$/.exec(url.pathname);
    const statsMatch = /^\/v1\/rooms\/([^/]+)\/stats$/.exec(url.pathname);
    const roomForAway = controlMatch
      ? decodeURIComponent(controlMatch[1])
      : statsMatch
        ? decodeURIComponent(statsMatch[1])
        : null;
    const away = Boolean(relayState?.isAway?.(roomForAway));
    if (req.method === "POST" && controlMatch) {
      const room = decodeURIComponent(controlMatch[1]);
      const rawBody = await readBody(req);
      if (away) {
        relayState?.hit?.(room);
        timeline.push({ kind: "relay_away", room });
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "relay_away" }));
        return;
      }
      const verdict = verifyRelayRequestSignature({
        secret,
        timestamp: req.headers["x-cc-ts"],
        signature: req.headers["x-cc-sig"],
        rawBody,
      });
      if (!verdict.ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: verdict.reason }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(rawBody || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_json" }));
        return;
      }
      const entry = { room, body, rawBody };
      controls.push(entry);
      if (timeline) timeline.push({ kind: "relay", room, body });
      const list = byRoom.get(room) ?? [];
      list.push(entry);
      byRoom.set(room, list);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && /\/stats$/.test(url.pathname)) {
      if (away) {
        if (roomForAway) relayState?.hit?.(roomForAway);
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "relay_away" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, connected: true, telnyxConnected: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(away ? 503 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: !away }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    controls,
    byRoom,
    lastFor(room) {
      const list = byRoom.get(room) ?? [];
      return list.at(-1) ?? null;
    },
    close: () =>
      new Promise((resolve) => {
        // Undici keepalive sockets can be unref'd while the server waits for
        // them to close; drop them so teardown never leaves a pending await.
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

export async function openWorld({ seed = 1, relayAway = false, recording = "off" } = {}) {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  // Keep the switches the storm was started with; an explicit
  // CC_PERSON_LOGIN=1 lets it run with person sign-in on.
  if (saved.CC_PERSON_LOGIN === "1") {
    process.env.CC_PERSON_LOGIN = "1";
    process.env.CC_SESSION_SECRET =
      saved.CC_SESSION_SECRET || "storm-test-session-secret";
  }
  for (const key of ["CC_TRANSFERS", "CC_BUSY_LINES", "CC_CALLBACKS"]) {
    if (saved[key] !== undefined) process.env[key] = saved[key];
  }

  const clock = { now: Date.UTC(2026, 0, 5, 14, 0, 0) };
  const RealDate = globalThis.Date;
  class StormDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(clock.now);
      else super(...args);
    }
    static now() {
      return clock.now;
    }
  }
  globalThis.Date = StormDate;

  const countsByDay = new Map();
  function stormDay(ms = clock.now) {
    return Math.floor(ms / 86_400_000);
  }
  function countStorm(metric) {
    const day = stormDay();
    let bucket = countsByDay.get(day);
    if (!bucket) {
      bucket = { alarms: 0, senderRuns: 0 };
      countsByDay.set(day, bucket);
    }
    bucket[metric] += 1;
  }
  function stormCounts() {
    return [...countsByDay.entries()]
      .sort(([a], [b]) => a - b)
      .map(([day, bucket]) => ({
        day,
        date: new RealDate(day * 86_400_000).toISOString().slice(0, 10),
        alarms: bucket.alarms,
        senderRuns: bucket.senderRuns,
      }));
  }
  function assertStormLimits() {
    for (const day of stormCounts()) {
      if (day.alarms > STORM_LIMITS.alarmsPerDay) {
        throw new Error(
          `storm day ${day.date}: ${day.alarms} Center alarms exceeds ${STORM_LIMITS.alarmsPerDay}`,
        );
      }
      if (day.senderRuns > STORM_LIMITS.senderRunsPerDay) {
        throw new Error(
          `storm day ${day.date}: ${day.senderRuns} Sender runs exceeds ${STORM_LIMITS.senderRunsPerDay}`,
        );
      }
    }
  }

  const secret = "storm-relay-secret";
  const fake = await createFakeTelnyxServer();
  const timeline = [];
  const relayFaultRecords = [];
  const relayState = {
    away: Boolean(relayAway),
    until: 0,
    rooms: new Map(),
    hits: [],
    isAway(room = null) {
      if (room && this.rooms.has(room)) {
        const until = this.rooms.get(room);
        if (until === Infinity || until > clock.now) return true;
        this.rooms.delete(room);
      }
      return this.away || this.until > clock.now;
    },
    hit(room) {
      this.hits.push(room);
      const targeted = relayFaultRecords.find(
        (record) => record.room === room && record.hits === 0,
      );
      const record =
        targeted ?? relayFaultRecords.find((item) => item.room === null);
      if (record) record.hits += 1;
    },
  };
  const relay = await startRelay(secret, timeline, relayState);
  const rand = mulberry32(seed);
  const knownCallIds = new Set();
  const webhookFaults = [];
  const webhookFaultRecords = [];
  const delayedWebhooks = [];
  const telnyxFaultRecords = [];
  const senderStopFaults = [];
  const hookedCenters = new WeakSet();
  const hookedSenders = new WeakSet();
  let senderCrash = null;
  let staffPersonSeq = 0;

  process.env.CC_LOCAL_DB_PATH = ":memory:";
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_API_BASE_URL = fake.url;
  process.env.APP_PUBLIC_URL = "https://app.example.test";
  process.env.SOFTPHONE_RELAY_URL = relay.url;
  process.env.SOFTPHONE_RELAY_SECRET = secret;

  const telnyxLog = [];
  const realFetch = globalThis.fetch;
  function callControlIdsFor(callId) {
    const ids = [];
    if (!callId) return ids;
    const records = app?.center?.read?.() ?? {};
    for (const [key, leg] of Object.entries(records)) {
      if (
        key.startsWith("leg:") &&
        leg?.work_item_id === callId &&
        leg.call_control_id &&
        !ids.includes(leg.call_control_id)
      ) {
        ids.push(leg.call_control_id);
      }
    }
    return ids;
  }
  function bodyTargets(pathname, body) {
    const targets = [];
    const match = /^\/v2\/calls\/([^/]+)/.exec(pathname);
    if (match) targets.push(decodeURIComponent(match[1]));
    if (typeof body?.call_control_id === "string") targets.push(body.call_control_id);
    if (Array.isArray(body?.call_control_ids)) targets.push(...body.call_control_ids);
    return targets;
  }
  function faultMatchesRequest(fault, method, pathname, body) {
    if (fault.method && fault.method.toUpperCase() !== String(method).toUpperCase()) return false;
    if (fault.pathIncludes && !pathname.includes(fault.pathIncludes)) return false;
    if (fault.action) {
      const actionMatch = /\/actions\/([^/]+)$/.exec(pathname);
      if (!actionMatch || decodeURIComponent(actionMatch[1]) !== fault.action) return false;
    }
    const targets = bodyTargets(pathname, body);
    if (fault.callControlId && !targets.includes(fault.callControlId)) return false;
    if (
      Array.isArray(fault.callControlIds) &&
      fault.callControlIds.length > 0 &&
      !fault.callControlIds.some((id) => targets.includes(id))
    ) {
      return false;
    }
    if (fault.to != null && String(body?.to ?? "") !== String(fault.to)) return false;
    return true;
  }
  function noteTelnyxFaultHit(entry, method, pathname, body, failed) {
    if (!failed) return;
    const record = telnyxFaultRecords.find(
      (fault) =>
        fault.remaining > 0 && faultMatchesRequest(fault, method, pathname, body),
    );
    if (!record) return;
    record.remaining -= 1;
    record.hits += 1;
    entry.injectedFault = true;
  }
  function findSenderStopFault(method, pathname, body) {
    if (String(method).toUpperCase() !== "POST") return null;
    if (typeof body?.command_id !== "string" || !body.command_id) return null;
    return (
      senderStopFaults.find(
        (fault) =>
          fault.remaining > 0 && faultMatchesRequest(fault, method, pathname, body),
      ) ?? null
    );
  }
  function crashSenderBeforeMark(body, fault, entry) {
    fault.remaining -= 1;
    fault.hits += 1;
    entry.crashed = true;
    entry.injectedFault = true;
    entry.status = 0;
    entry.timeout = true;
    senderCrash = {
      rowId: body?.command_id ?? null,
      pendingCrash: true,
      markSuppressed: false,
    };
    return Object.assign(new Error("sender stopped between send and mark"), {
      code: "TELNYX_TIMEOUT",
      status: 504,
      timeout: true,
    });
  }
  function installAppHooks(currentApp) {
    const sender = currentApp?.sender;
    if (sender && !hookedSenders.has(sender)) {
      hookedSenders.add(sender);
      const originalRunOnce = sender.runOnce.bind(sender);
      sender.runOnce = async (...args) => {
        countStorm("senderRuns");
        return originalRunOnce(...args);
      };
    }
    const center = currentApp?.center;
    if (!center || hookedCenters.has(center)) return;
    hookedCenters.add(center);
    const originalMarkResult = center.markResult.bind(center);
    const originalDue = center.due.bind(center);
    center.markResult = async (id, outcome, now, followUps) => {
      if (
        senderCrash?.pendingCrash &&
        (senderCrash.rowId === id ||
          (senderCrash.rowId && senderCrash.rowId.startsWith(`${id}:`)))
      ) {
        senderCrash.markSuppressed = true;
        const records = center.read();
        return records[`cmd:${id}`] ?? records[id] ?? null;
      }
      return originalMarkResult(id, outcome, now, followUps);
    };
    center.due = async (now) => {
      if (senderCrash?.pendingCrash) return [];
      return originalDue(now);
    };
  }
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    if (!url.startsWith(fake.url)) return realFetch(input, init);
    let pathname = url;
    try {
      pathname = new URL(url).pathname;
    } catch {}
    let body = null;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = null;
      }
    }
    const method = String(init.method ?? "GET").toUpperCase();
    const actionMatch = /^\/v2\/calls\/([^/]+)\/actions\/([^/]+)$/.exec(pathname);
    const entry = {
      kind: "telnyx",
      at: clock.now,
      method,
      path: pathname,
      body,
      commandId: body?.command_id ?? null,
      callControlId: actionMatch
        ? decodeURIComponent(actionMatch[1])
        : body?.call_control_id ?? null,
      action: actionMatch
        ? decodeURIComponent(actionMatch[2])
        : pathname.includes("/actions/")
          ? pathname.split("/actions/")[1]
          : null,
      status: null,
      timeout: false,
    };
    telnyxLog.push(entry);
    timeline.push(entry);
    const stopFault = findSenderStopFault(method, pathname, body);
    try {
      const response = await realFetch(input, init);
      if (stopFault) {
        await response.text().catch(() => {});
        throw crashSenderBeforeMark(body, stopFault, entry);
      }
      entry.status = response.status;
      noteTelnyxFaultHit(entry, method, pathname, body, response.status >= 400);
      return response;
    } catch (error) {
      if (error?.code === "TELNYX_TIMEOUT" && entry.crashed) throw error;
      entry.status = 0;
      entry.timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
      noteTelnyxFaultHit(entry, method, pathname, body, true);
      throw error;
    }
  };

  resetLegAskCache();
  await resetRuntimeForTests();
  let app = await ensureRuntime({ start: false });
  app.sender.stop();
  app.ticker.stop();
  installAppHooks(app);

  await saveTelnyxSettings({
    connectionId: "conn_fake_qa_0001",
    fromNumber: SERVICE,
    autoRing: true,
    requireAcceptance: false,
  });
  let cachedRecords = null;
  function invalidateRecords() {
    cachedRecords = null;
  }
  async function currentRecords() {
    if (cachedRecords) return cachedRecords;
    cachedRecords = await readCenterRecords();
    return cachedRecords;
  }
  async function freshRecords() {
    cachedRecords = await readCenterRecords();
    return cachedRecords;
  }
  async function actingAgentFor(callId) {
    const records = await freshRecords();
    const call = records[`call:${callId}`] ?? records[`history:${callId}`]?.call ?? null;
    return call?.agent_id ?? call?.offered_agent_id ?? null;
  }
  async function submitRaw(event, options) {
    invalidateRecords();
    try {
      const result = await submitEvent(event, options);
      if (senderCrash?.pendingCrash) await reopenAfterSenderCrash();
      return result;
    } catch (error) {
      if (senderCrash?.pendingCrash) await reopenAfterSenderCrash();
      throw error;
    }
  }
  await submitRaw({
    type: "call.updateSettings",
    patch: { accountId: `storm-seed-${seed}` },
    internal: true,
  });
  for (const agentId of ["agt_luis", "agt_priya", "agt_owen"]) {
    await submitRaw({ type: "call.setAgentStatus", agentId, status: "Away" });
  }
  await submitRaw({ type: "call.setAgentStatus", agentId: "agt_maya", status: "Available" });
  await submitRaw({
    type: "recording.settings",
    internal: true,
    recordCalls: recording === "on",
    noticeText: "",
  });

  let presenceSeq = 0;
  const presenceAt = new Map();
  let relaySeq = 0;

  let adminSession = null;
  function validAdminSession(id, records, excludePersonId = null) {
    if (!id) return false;
    const session = records[`session:${id}`];
    if (!session || session.revoked_at) return false;
    const expires = Date.parse(session.expires_at);
    if (Number.isFinite(expires) && expires <= clock.now) return false;
    const person = records[`person:${session.user_id}`];
    if (!person || person.active === false || person.role !== "admin") return false;
    if (excludePersonId && person.id === excludePersonId) return false;
    return true;
  }
  async function ensureAdmin(excludePersonId = null) {
    const records = await freshRecords();
    if (validAdminSession(adminSession, records, excludePersonId)) return adminSession;
    adminSession = null;
    const people = Object.entries(records)
      .filter(([key]) => key.startsWith("person:"))
      .map(([, value]) => value)
      .filter((person) => person && person.active !== false);
    const admins = people.filter(
      (person) => person.role === "admin" && person.id !== excludePersonId,
    );
    const pick =
      admins.find((person) => person.username === "storm.admin") ?? admins[0] ?? null;
    if (pick) {
      const active = Object.entries(records).find(
        ([key, value]) =>
          key.startsWith("session:") &&
          value &&
          value.user_id === pick.id &&
          validAdminSession(key.slice("session:".length), records, excludePersonId),
      );
      if (active) {
        adminSession = active[0].slice("session:".length);
        return adminSession;
      }
      const signed = await submitRaw({
        type: "access.signIn",
        username: pick.username,
        ip: "198.51.100.250",
        verified: true,
        version: pick.version,
      });
      adminSession = signed.session_id ?? null;
      return adminSession;
    }
    if (people.length > 0) return null;
    const result = await submitRaw({
      type: "access.firstAdmin",
      username: "storm.admin",
      display_name: "Storm Admin",
      password_hash: "hash-storm-admin",
      password_salt: "salt-storm-admin",
    });
    adminSession = result.session_id ?? null;
    return adminSession;
  }

  async function personForStaff(staffId) {
    const records = await currentRecords();
    for (const [key, value] of Object.entries(records ?? {})) {
      if (!key.startsWith("person:") || !value || value.active === false) continue;
      if (value.staff_id === staffId) return value;
    }
    return null;
  }

  function trackKnown(records) {
    for (const [key, value] of Object.entries(records ?? {})) {
      if (key.startsWith("call:") && value?.id) knownCallIds.add(value.id);
      else if (key.startsWith("history:") && value?.call) {
        if (value.audit || value.kind === "audit") continue;
        const id = value.call.id ?? value.id ?? key.slice("history:".length);
        if (id) knownCallIds.add(id);
      } else if (key.startsWith("leg:") && value?.work_item_id) {
        knownCallIds.add(value.work_item_id);
      }
    }
  }

  const markedFinish = new Set();
  async function markFinished(records) {
    trackKnown(records);
    const fresh = new Map();
    const addLeg = (callId, cid) => {
      if (!cid || markedFinish.has(cid)) return;
      const list = fresh.get(callId) ?? [];
      list.push(cid);
      fresh.set(callId, list);
    };
    const collectLegs = (callId, legs) => {
      for (const leg of legs ?? []) {
        if (leg?.call_control_id && (leg.work_item_id == null || leg.work_item_id === callId)) {
          addLeg(callId, leg.call_control_id);
        }
      }
      for (const [key, leg] of Object.entries(records ?? {})) {
        if (key.startsWith("leg:") && leg?.work_item_id === callId && leg.call_control_id) {
          addLeg(callId, leg.call_control_id);
        }
      }
    };
    for (const [key, value] of Object.entries(records ?? {})) {
      if (key.startsWith("history:") && value?.call) {
        const call = value.call;
        const callId = call?.id ?? key.slice("history:".length);
        if (Array.isArray(value.legs)) collectLegs(callId, value.legs);
        else if (!fresh.has(callId)) collectLegs(callId, []);
        for (const leg of value.legs ?? []) {
          if (leg?.call_control_id) markedFinish.add(leg.call_control_id);
        }
      }
      if (
        key.startsWith("call:") &&
        value &&
        (value.state === "ended" || value.state === "transferred")
      ) {
        collectLegs(value.id, []);
      }
    }
    for (const [callId, controlIds] of fresh) {
      for (const cid of controlIds) markedFinish.add(cid);
      timeline.push({ kind: "finish", callId, controlIds });
    }
  }

  let checking = false;
  async function checkRecords(records) {
    if (checking) return;
    checking = true;
    try {
      const sent = world.sentCommands();
      const violations = [...check(records, sent, featureSwitches()), ...checkRecordingRules(records, sent)];
      if (violations.length > 0) {
        throw new Error(`storm seed ${seed} rules failed:\n- ${violations.join("\n- ")}`);
      }
    } finally {
      checking = false;
    }
  }

  async function checkpoint() {
    if (checking) return;
    const records = await currentRecords();
    await markFinished(records);
    await checkRecords(records);
  }

  async function recordPresence(agentId) {
    if (presenceAt.get(agentId) === clock.now) return;
    presenceSeq += 1;
    await submitRaw({
      type: "call.setBrowserPresence",
      agentId,
      patch: {
        tab: `tab-${agentId}`,
        ready: true,
        mic: "granted",
        epoch: "epoch-1",
        seq: presenceSeq,
        lastSeenMs: clock.now,
      },
      now: clock.now,
    });
    presenceAt.set(agentId, clock.now);
  }

  async function refreshPresence(agentId) {
    await recordPresence(agentId);
    await checkpoint();
  }

  async function sendRelayEvent(eventName, room, extra = {}) {
    relaySeq += 1;
    const id = extra.id ?? `storm-relay-${relaySeq}`;
    const payload = { id, room, event: eventName, at: clock.now, ...extra };
    delete payload.id;
    delete payload.room;
    delete payload.event;
    const rawBody = JSON.stringify({ id, room, event: eventName, ...payload });
    const timestamp = String(Math.floor(clock.now / 1000));
    const headers = signRelayRequest({ secret, timestamp, rawBody });
    invalidateRecords();
    return handleSoftphoneRelayEvent({
      rawBody,
      timestamp,
      signature: headers["x-cc-sig"],
    });
  }

  async function relayEvent(eventName, room, extra = {}) {
    const result = await sendRelayEvent(eventName, room, extra);
    await checkpoint();
    return result;
  }

  async function activeCalls() {
    const records = await currentRecords();
    return Object.entries(records)
      .filter(([key]) => key.startsWith("call:"))
      .map(([key, call]) => ({ key, call }));
  }

  function rollChance(chance) {
    const p = Number(chance);
    if (!Number.isFinite(p) || p >= 1) return true;
    if (p <= 0) return false;
    return rand() < p;
  }

  function eventMatches(rule, event) {
    if (rule.eventType && event?.data?.event_type !== rule.eventType) return false;
    if (
      Array.isArray(rule.callControlIds) &&
      rule.callControlIds.length > 0 &&
      !rule.callControlIds.includes(event?.data?.payload?.call_control_id)
    ) {
      return false;
    }
    if (rule.predicate && !rule.predicate(event)) return false;
    return true;
  }

  function applyWebhookFaults(rawEvents) {
    const events = rawEvents.slice();
    for (let index = delayedWebhooks.length - 1; index >= 0; index -= 1) {
      if (delayedWebhooks[index].at <= clock.now) {
        events.push(delayedWebhooks[index].event);
        delayedWebhooks.splice(index, 1);
      }
    }
    for (const rule of [...webhookFaults]) {
      if (rule.remaining <= 0) continue;
      let matchedEvents = [];
      if (rule.kind === "swapped") {
        const indices = events
          .map((event, index) => (eventMatches(rule, event) ? index : -1))
          .filter((index) => index >= 0);
        if (indices.length < 2) continue;
        const first = indices[0];
        const second = indices[1];
        matchedEvents = [events[first], events[second]];
        [events[first], events[second]] = [events[second], events[first]];
      } else {
        const index = events.findIndex((event) => eventMatches(rule, event));
        if (index < 0) continue;
        matchedEvents = [events[index]];
        if (rule.kind === "lost") {
          events.splice(index, 1);
        } else if (rule.kind === "twice") {
          events.splice(index + 1, 0, events[index]);
        } else if (rule.kind === "late") {
          const [event] = events.splice(index, 1);
          delayedWebhooks.push({ at: clock.now + Math.max(1, rule.ms), event });
        }
      }
      rule.hits = Number(rule.hits ?? 0) + 1;
      for (const event of matchedEvents) {
        const cid = event?.data?.payload?.call_control_id;
        if (cid && !rule.hitControls.includes(cid)) rule.hitControls.push(cid);
      }
      rule.remaining -= 1;
      if (rule.remaining <= 0) {
        const at = webhookFaults.indexOf(rule);
        if (at >= 0) webhookFaults.splice(at, 1);
      }
    }
    return events;
  }

  function faultWebhook(
    kind,
    {
      eventType = null,
      predicate = null,
      chance = 1,
      ms = 0,
      times = 1,
      callId = null,
      callControlId = null,
      callControlIds = null,
      to = null,
    } = {},
  ) {
    const names = {
      drop: "lost",
      lost: "lost",
      duplicate: "twice",
      twice: "twice",
      late: "late",
      swap: "swapped",
      swapped: "swapped",
    };
    const normalized = names[kind];
    if (!normalized) throw new Error(`unknown webhook fault ${kind}`);
    if (!rollChance(chance)) return false;
    let targetControls = [
      ...(callControlId ? [callControlId] : []),
      ...(Array.isArray(callControlIds) ? callControlIds : []),
    ];
    if (targetControls.length === 0 && callId) {
      targetControls = callControlIdsFor(callId);
    }
    const rule = {
      kind: normalized,
      eventType,
      predicate,
      ms: Math.max(0, Number(ms) || 0),
      remaining: Math.max(1, Number(times) || 1),
      hits: 0,
      hitControls: [],
      targeted: Boolean(predicate || callId || to != null || targetControls.length > 0),
      callId,
      callControlIds: targetControls.length > 0 ? targetControls : null,
      to,
    };
    webhookFaults.push(rule);
    webhookFaultRecords.push(rule);
    return true;
  }

  function faultTelnyx(
    kind,
    {
      chance = 1,
      method = "POST",
      pathIncludes = "/actions/",
      times = 1,
      retryAfter = "1",
      callControlId = null,
      callControlIds = null,
      to = null,
      callId = null,
    } = {},
  ) {
    if (!rollChance(chance)) return false;
    let effectiveControls = Array.isArray(callControlIds) ? callControlIds.slice() : [];
    if (!callControlId && effectiveControls.length === 0 && callId) {
      effectiveControls = callControlIdsFor(callId);
    }
    const count = Math.max(1, Number(times) || 1);
    const common = {
      method,
      pathIncludes,
      times: count,
      ...(callControlId ? { callControlId } : {}),
      ...(!callControlId && effectiveControls.length > 0
        ? { callControlIds: effectiveControls }
        : {}),
      ...(to != null ? { to } : {}),
      ...(callId ? { callId } : {}),
    };
    if (kind === "500") {
      fake.failNext({ ...common, status: 500 });
    } else if (kind === "429") {
      fake.failNext({ ...common, status: 429, retryAfter });
    } else if (kind === "422-90018" || kind === "90018") {
      fake.failNext({
        ...common,
        status: 422,
        code: "90018",
        title: "Call has already ended",
        detail: "This call is no longer active and can't receive commands.",
      });
    } else if (kind === "noAnswer" || kind === "no-answer" || kind === "no_answer") {
      fake.failNext({ ...common, status: 0 });
    } else {
      throw new Error(`unknown telnyx fault ${kind}`);
    }
    telnyxFaultRecords.push({
      method,
      pathIncludes,
      callControlId: callControlId ?? null,
      callControlIds:
        !callControlId && effectiveControls.length > 0 ? effectiveControls.slice() : null,
      to,
      callId,
      remaining: count,
      hits: 0,
    });
    return true;
  }

  function faultSenderStop({
    chance = 1,
    method = "POST",
    pathIncludes = "/actions/",
    action = null,
    callControlId = null,
    callControlIds = null,
    to = null,
    callId = null,
    times = 1,
  } = {}) {
    if (!rollChance(chance)) return false;
    let effectiveControls = Array.isArray(callControlIds) ? callControlIds.slice() : [];
    if (!callControlId && effectiveControls.length === 0 && callId) {
      effectiveControls = callControlIdsFor(callId);
    }
    senderStopFaults.push({
      method,
      pathIncludes,
      action,
      callControlId: callControlId ?? null,
      callControlIds:
        !callControlId && effectiveControls.length > 0 ? effectiveControls.slice() : null,
      to,
      callId,
      remaining: Math.max(1, Number(times) || 1),
      hits: 0,
    });
    return true;
  }

  function faultExplains(ref = {}) {
    const info = typeof ref === "string" ? { callId: ref } : ref ?? {};
    const callId = info.callId ?? info.room ?? null;
    const controls = new Set();
    if (info.callControlId) controls.add(info.callControlId);
    for (const id of info.callControlIds ?? []) controls.add(id);
    for (const id of callControlIdsFor(callId)) controls.add(id);
    const matchesRecord = (record, { viaHitControls = false } = {}) => {
      if (!(Number(record.hits) > 0)) return false;
      if (record.callId && callId && record.callId === callId) return true;
      if (record.callControlId && controls.has(record.callControlId)) return true;
      if (
        Array.isArray(record.callControlIds) &&
        record.callControlIds.some((id) => controls.has(id))
      ) {
        return true;
      }
      if (
        viaHitControls &&
        Array.isArray(record.hitControls) &&
        record.hitControls.some((id) => controls.has(id))
      ) {
        return true;
      }
      if (record.to != null && info.to != null && String(record.to) === String(info.to)) {
        return true;
      }
      return false;
    };
    if (telnyxFaultRecords.some((record) => matchesRecord(record))) return true;
    if (senderStopFaults.some((record) => matchesRecord(record))) return true;
    if (
      webhookFaultRecords.some(
        (record) => record.targeted && matchesRecord(record, { viaHitControls: true }),
      )
    ) {
      return true;
    }
    if (
      relayFaultRecords.some(
        (record) =>
          record.hits > 0 &&
          record.room &&
          (record.room === callId || (info.room && record.room === info.room)),
      )
    ) {
      return true;
    }
    return false;
  }

  function setRelayAway(on) {
    relayState.away = Boolean(on);
    if (!on) relayState.until = 0;
  }

  function faultRelayAway({ chance = 1, ms = 2000, permanent = false, room = null, callId = null } = {}) {
    if (!rollChance(chance)) return false;
    const targetRoom = room ?? callId ?? null;
    if (targetRoom) {
      if (permanent) {
        relayState.rooms.set(targetRoom, Infinity);
      } else {
        relayState.rooms.set(
          targetRoom,
          Math.max(
            relayState.rooms.get(targetRoom) ?? 0,
            clock.now + Math.max(1, Number(ms) || 2000),
          ),
        );
      }
      relayFaultRecords.push({ room: targetRoom, hits: 0 });
    } else {
      if (permanent) relayState.away = true;
      else relayState.until = Math.max(relayState.until, clock.now + Math.max(1, Number(ms) || 2000));
      relayFaultRecords.push({ room: null, hits: 0 });
    }
    return true;
  }

  function adoptRuntime(next) {
    next.sender.stop?.();
    next.ticker.stop?.();
    app = next;
    world.app = app;
    installAppHooks(next);
  }

  async function reopenAfterSenderCrash() {
    const rowId = senderCrash?.rowId ?? null;
    invalidateRecords();
    senderCrash = null;
    const next = await restartRuntimeForTests({ start: false });
    adoptRuntime(next);
    timeline.push({ kind: "sender_restart", rowId });
    return rowId;
  }

  async function restartApp() {
    invalidateRecords();
    senderCrash = null;
    const next = await restartRuntimeForTests({ start: false });
    adoptRuntime(next);
    await pump();
    await checkpoint();
  }

  // Mid-day switch change per the runbook: set the same values for the site
  // and Center, restart both, and require their switches to agree afterwards.
  async function switchSwitches(next = {}) {
    if (next.transfers !== undefined) {
      process.env.CC_TRANSFERS = next.transfers ? "1" : "0";
    }
    if (next.busyLines !== undefined) {
      process.env.CC_BUSY_LINES = next.busyLines ? "1" : "0";
    }
    if (next.callbacks !== undefined) {
      process.env.CC_CALLBACKS = next.callbacks ? "1" : "0";
    }
    const siteSwitches = siteConfigHealth(process.env).switches;
    await restartApp();
    const state = await getPublicState();
    const centerSwitches = state.switches;
    if (!switchesPresent(centerSwitches)) {
      throw new Error(
        `Center did not report switches after restart: ${JSON.stringify(centerSwitches)}`,
      );
    }
    const diffs = switchDifferences(siteSwitches, centerSwitches);
    if (diffs.length > 0) {
      throw new Error(
        `site and Center switches differ after restart: ${JSON.stringify(diffs)}`,
      );
    }
    if (
      state.transfersEnabled !== siteSwitches.transfers ||
      state.busyLinesEnabled !== siteSwitches.busyLines
    ) {
      throw new Error(
        `Center state did not adopt the new switches: ${JSON.stringify({
          state: { transfersEnabled: state.transfersEnabled, busyLinesEnabled: state.busyLinesEnabled },
          siteSwitches,
        })}`,
      );
    }
    const current = featureSwitches();
    if (switchDifferences(current, centerSwitches).length > 0) {
      throw new Error(
        `fresh process switches differ from Center after restart: ${JSON.stringify({
          current,
          centerSwitches,
        })}`,
      );
    }
    return { site: siteSwitches, center: centerSwitches };
  }

  async function restartRelayRoom(callId) {
    relay.byRoom.delete(callId);
    await sendRelayEvent("telnyx_lost", callId);
    await checkpoint();
    await sendRelayEvent("telnyx_connected", callId);
    await pump();
    await checkpoint();
    return relay.lastFor(callId);
  }

  async function faultRestart({ chance = 1 } = {}) {
    if (!rollChance(chance)) return false;
    await restartApp();
    return true;
  }

  async function doublePress(callControlId, digit, { chance = 1 } = {}) {
    if (!rollChance(chance)) return false;
    fake.pressDigits(callControlId, String(digit));
    fake.pressDigits(callControlId, String(digit));
    await pump();
    await checkpoint();
    return true;
  }

  async function twoAnswer(callId, agents = ["agt_maya", "agt_luis"], { chance = 1 } = {}) {
    if (!rollChance(chance)) return null;
    for (const agentId of agents) await refreshPresence(agentId);
    await relayEvent("telnyx_connected", callId).catch(() => {});
    const settled = await Promise.allSettled(
      agents.map((agentId) =>
        submitRaw({ type: "call.answerQueued", agentId, callId }, { allowFailure: true }),
      ),
    );
    await pump();
    await checkpoint();
    return settled.map((result, index) => {
      const value = result.status === "fulfilled" ? result.value : null;
      const denied = value?.denied === true || value?.ok === false;
      return {
        agentId: agents[index],
        ok: result.status === "fulfilled" && !denied,
        failures: value?.failures ?? [],
        error:
          result.status === "rejected"
            ? result.reason?.message ?? String(result.reason)
            : denied
              ? (value.reason ?? value.error ?? "denied")
              : (value.failures?.[0]?.message ?? null),
      };
    });
  }

  async function queueTick(at) {
    countStorm("alarms");
    return processQueueTick(at);
  }

  async function drain({ minutes = 10, maxSteps = 600, settleMs = 60_000 } = {}) {
    const end = clock.now + minutes * 60_000;
    let steps = 0;
    await pump();
    await checkpoint();
    while (clock.now < end && steps < maxSteps) {
      steps += 1;
      let records = await currentRecords();
      const due = callDeadlines(records, clock.now).filter((item) => item.at <= clock.now);
      if (due.length > 0) {
        invalidateRecords();
        await queueTick(clock.now);
        await pump();
        records = await currentRecords();
        const stillDue = callDeadlines(records, clock.now).filter((item) => item.at <= clock.now);
        if (stillDue.length > 0) {
          clock.now = Math.min(end, clock.now + 5000);
          invalidateRecords();
          await queueTick(clock.now).catch(() => {});
          await pump();
        }
        await checkpoint();
        continue;
      }
      if (delayedWebhooks.some((item) => item.at <= clock.now)) {
        await pump();
        continue;
      }
      let next = end;
      for (const item of callDeadlines(records, clock.now)) {
        if (item.at > clock.now && item.at < next) next = item.at;
      }
      for (const row of unsentCommands(records)) {
        const at = row.nextAttemptAt != null ? Number(row.nextAttemptAt) : null;
        if (at !== null && Number.isFinite(at) && at > clock.now && at < next) next = at;
      }
      for (const item of delayedWebhooks) {
        if (item.at > clock.now && item.at < next) next = item.at;
      }
      clock.now = Math.min(next, end);
      await pump();
    }
    if (clock.now < end) clock.now = end;
    invalidateRecords();
    await queueTick(clock.now).catch(() => {});
    await pump();
    await checkpoint();
    // A late webhook or retry can create a fresh short deadline (for example a
    // 10-minute hangup tombstone) just after the drain window. Clear deadlines
    // that fall within a short settle window so the end state has none left.
    const settleEnd = end + settleMs;
    while (clock.now < settleEnd && steps < maxSteps) {
      const records = await currentRecords();
      const deadlines = callDeadlines(records, clock.now);
      if (deadlines.length === 0) break;
      const nextAt = Number(deadlines[0].at);
      if (!Number.isFinite(nextAt) || nextAt > settleEnd) break;
      steps += 1;
      clock.now = nextAt > clock.now ? nextAt : Math.min(settleEnd, clock.now + 5000);
      invalidateRecords();
      await queueTick(clock.now).catch(() => {});
      await pump();
    }
    assertStormLimits();
    return clock.now;
  }

  async function assertDrained() {
    const records = await freshRecords();
    const problems = [];
    const callEntries = Object.entries(records).filter(([key]) => key.startsWith("call:"));
    const legEntries = Object.entries(records).filter(([key]) => key.startsWith("leg:"));
    const openLegs = legEntries.filter(([, leg]) => leg && leg.state !== "ended");
    if (openLegs.length > 0) {
      problems.push(`open legs: ${openLegs.map(([key]) => key).join(", ")}`);
    }
    const waitingStates = new Set([
      "ivr",
      "queued",
      "agent_ringing",
      "agent_answered",
      "customer_dialing",
      "initiating",
      "transferring",
    ]);
    const waitingCalls = callEntries.filter(([, call]) => waitingStates.has(call?.state));
    if (waitingCalls.length > 0) {
      problems.push(
        `calls still waiting: ${waitingCalls.map(([key, call]) => `${call.id}:${call.state}`).join(", ")}`,
      );
    }
    if (callEntries.length > 0) {
      problems.push(
        `calls still in Center records: ${callEntries
          .map(([key, call]) => {
            const id = key.slice("call:".length);
            const legs = legEntries
              .filter(([, leg]) => leg?.work_item_id === id)
              .map(([, leg]) => `${leg.leg_role}:${leg.state}`);
            return `${key}:${call?.state}:${call?.disposition ?? "none"}:connected=${Boolean(call?.connected_at)}:parts=${JSON.stringify(call?.parts ?? null)}:open=${call?.hangup_possibly_open === true}:legs=${legs.join("+") || "none"}:historyKey=${Boolean(records[`history:${id}`])}:keys=${Object.keys(records).filter((k) => k.includes(id)).join(",")}`;
          })
          .join(" | ")}`,
      );
    }
    const busy = Object.entries(records)
      .filter(([key, agent]) => key.startsWith("agent:") && agent?.status === "Busy")
      .map(([key]) => key.slice("agent:".length));
    if (busy.length > 0) problems.push(`agents still Busy: ${busy.join(", ")}`);
    const pendingCallbacks = Object.entries(records)
      .filter(
        ([key, callback]) =>
          key.startsWith("callback:") &&
          callback &&
          !["completed", "cancelled", "canceled", "done"].includes(callback.status),
      )
      .map(([key]) => key);
    if (pendingCallbacks.length > 0) {
      problems.push(`callbacks still pending: ${pendingCallbacks.join(", ")}`);
    }
    const deadlines = callDeadlines(records, clock.now);
    if (deadlines.length > 0) {
      problems.push(
        `deadlines left: ${deadlines
          .slice(0, 6)
          .map((item) => `${item.kind}@${new Date(item.at).toISOString()}`)
          .join(", ")}`,
      );
    }
    const unsent = unsentCommands(records);
    if (unsent.length > 0) {
      problems.push(`unsent commands: ${unsent.map((row) => row.kind ?? row.type ?? row.id).join(", ")}`);
    }
    if (fake.webhooks.length > 0) {
      problems.push(`${fake.webhooks.length} webhooks still queued`);
    }
    if (delayedWebhooks.length > 0) {
      problems.push(`${delayedWebhooks.length} delayed webhooks still waiting`);
    }
    const history = await app.historyStore.readAll();
    const counts = new Map();
    for (const entry of history) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
    const duplicates = [...counts].filter(([, count]) => count !== 1).map(([id, count]) => `${id}x${count}`);
    if (duplicates.length > 0) {
      problems.push(`history duplicates: ${duplicates.join(", ")}`);
    }
    for (const id of knownCallIds) {
      if (counts.get(id) !== 1) problems.push(`history missing ${id} (count ${counts.get(id) ?? 0})`);
    }
    if (history.length !== knownCallIds.size) {
      problems.push(`history has ${history.length} entries for ${knownCallIds.size} calls`);
    }
    if (problems.length > 0) {
      throw new Error(`storm seed ${seed} drain failed:\n- ${problems.join("\n- ")}`);
    }
    return { records, history };
  }

  async function pump({ max = 200 } = {}) {
    for (let step = 0; step < max; step += 1) {
      if (senderCrash?.pendingCrash) {
        await reopenAfterSenderCrash();
        continue;
      }
      invalidateRecords();
      const events = applyWebhookFaults(fake.drainWebhooks());
      for (const raw of events) {
        await handleVoiceWebhook(raw);
      }
      if (senderCrash?.pendingCrash) {
        await reopenAfterSenderCrash();
        continue;
      }
      invalidateRecords();
      await drainSenderAt(clock.now);
      if (senderCrash?.pendingCrash) {
        await reopenAfterSenderCrash();
        continue;
      }
      const dueUnsent = app.center.unsentCommands().filter((row) => {
        if (row.nextAttemptAt != null && clock.now < row.nextAttemptAt) return false;
        if (row.expiresAt != null && clock.now >= row.expiresAt) return false;
        return row.phase === "due";
      });
      if (
        events.length === 0 &&
        fake.webhooks.length === 0 &&
        dueUnsent.length === 0
      ) {
        const records = await currentRecords();
        await markFinished(records);
        await checkRecords(records);
        assertStormLimits();
        return step;
      }
    }
    throw new Error("storm pump did not settle");
  }

  const world = {
    seed,
    rand,
    clock,
    fake,
    relay,
    app,
    rng() {
      return rand();
    },
    switches() {
      return featureSwitches();
    },
    pick(list) {
      return list[Math.floor(rand() * list.length) % list.length];
    },
    async ready(agentId) {
      await refreshPresence(agentId);
    },
    presence: refreshPresence,
    relayEvent,
    pump,
    sentCommands() {
      return timeline;
    },
    async submit(event) {
      return submitRaw(event);
    },
    async webhook(raw) {
      invalidateRecords();
      const result = await handleVoiceWebhook(raw);
      if (senderCrash?.pendingCrash) await reopenAfterSenderCrash();
      await checkpoint();
      return result;
    },
    tick: async () => {
      invalidateRecords();
      await queueTick(clock.now);
      if (senderCrash?.pendingCrash) await reopenAfterSenderCrash();
      await pump();
      assertStormLimits();
    },
    async advance(ms) {
      clock.now += ms;
      await checkpoint();
      return clock.now;
    },
    async callIdForControl(callControlId) {
      const records = await currentRecords();
      for (const [key, leg] of Object.entries(records)) {
        if (
          key.startsWith("leg:") &&
          leg?.leg_role === "customer" &&
          leg.call_control_id === callControlId
        ) {
          return leg.work_item_id;
        }
      }
      return null;
    },
    read: () => currentRecords(),
    history: () => app.historyStore.readAll(),
    activeCalls,
    async inbound({ from = CALLERS[0], to = SERVICE } = {}) {
      const call = fake.simulateInboundCall({
        from,
        to,
        connection_id: "conn_fake_qa_0001",
      });
      await pump();
      return call;
    },
    async press(callControlId, digit) {
      fake.pressDigits(callControlId, String(digit));
      await pump();
    },
    async answer(agentId, callId) {
      await recordPresence(agentId);
      await sendRelayEvent("telnyx_connected", callId).catch(() => {});
      await submitRaw({ type: "call.answerQueued", agentId, callId });
      await pump();
    },
    async hangup(callId, options = { actor: "staff" }) {
      const agentId = await actingAgentFor(callId);
      await world.submit({ type: "call.hangup", callId, options, ...(agentId ? { agentId } : {}) });
      await pump();
    },
    async callerHangup(callControlId, cause = "normal_clearing") {
      fake.simulateHangup(callControlId, cause);
      await pump();
    },
    async callerWebhookError(callControlId, cause = "normal_clearing") {
      fake.simulateHangup(callControlId, cause);
      await pump();
    },
    async agentOn(agentId) {
      await recordPresence(agentId);
      await submitRaw({ type: "call.setAgentStatus", agentId, status: "Available" });
      await pump();
    },
    async agentOff(agentId) {
      await recordPresence(agentId);
      await submitRaw({ type: "call.setAgentStatus", agentId, status: "Away" });
      await pump();
    },
    async hold(callId) {
      const agentId = await actingAgentFor(callId);
      await world.submit({ type: "call.hold", callId, ...(agentId ? { agentId } : {}) });
      await pump();
    },
    async unhold(callId) {
      const agentId = await actingAgentFor(callId);
      await world.submit({ type: "call.unhold", callId, ...(agentId ? { agentId } : {}) });
      await pump();
    },
    async mute(callId, muted = true) {
      const agentId = await actingAgentFor(callId);
      await world.submit({ type: "call.mute", callId, muted, ...(agentId ? { agentId } : {}) });
      await pump();
    },

    async dispose(callId, { disposition = "Resolved", agentId = null, notes = null } = {}) {
      const actorId = agentId ?? (await actingAgentFor(callId));
      await world.submit({
        type: "call.dispose",
        callId,
        disposition,
        ...(actorId ? { agentId: actorId } : {}),
        ...(notes ? { notes } : {}),
      });
      await pump();
    },
    async transferStart(callId, agentId, target, kind = "send_straight") {
      const result = await world.submit({
        type: "transfer.start",
        callId,
        agentId,
        kind,
        target,
      });
      await pump();
      return result;
    },
    async transferAnswer(callId, agentId, transferId) {
      const result = await world.submit({
        type: "transfer.answer",
        callId,
        agentId,
        transferId,
        socketConnected: true,
      });
      await pump();
      return result;
    },
    async transferUserLive(callId, agentId, transferId) {
      const result = await world.submit({
        type: "transfer.userLive",
        callId,
        agentId,
        transferId,
      });
      await pump();
      return result;
    },
    async transferBringIn(callId, agentId, targetId) {
      const result = await world.submit({
        type: "transfer.bringIn",
        callId,
        agentId,
        targetId,
      });
      await pump();
      return result;
    },
    async transferLeave(callId, agentId) {
      const result = await world.submit({ type: "transfer.leave", callId, agentId });
      await pump();
      return result;
    },
    personForStaff,
    async addPerson({ username, displayName = null, role = "agent", staffId }) {
      const sessionId = await ensureAdmin();
      const result = await world.submit({
        type: "access.addPerson",
        session_id: sessionId,
        username,
        display_name: displayName ?? username,
        role,
        staff_id: staffId,
        password_hash: "hash-person",
        password_salt: "salt-person",
      });
      await pump();
      return result.people?.find((person) => person.username === username)?.id ?? null;
    },
    async removePerson(personId) {
      const sessionId = await ensureAdmin(personId);
      const result = await world.submit({
        type: "access.removePerson",
        session_id: sessionId,
        person_id: personId,
      });
      await pump();
      return result;
    },
    async signInStaff({ staffId, role = "agent", username = null, displayName = null } = {}) {
      if (!staffId) throw new Error("signInStaff needs a staffId");
      const existing = await personForStaff(staffId);
      staffPersonSeq += 1;
      const name =
        username ??
        existing?.username ??
        `storm.${String(staffId).replace(/[^a-z0-9]/gi, "")}.${seed}.${staffPersonSeq}`;
      let personId = existing?.id ?? null;
      if (!personId) {
        personId = await world.addPerson({
          username: name,
          displayName: displayName ?? name,
          role,
          staffId,
        });
        if (!personId) throw new Error("storm staff person was not created");
      }
      const records = await world.read();
      const person = records[`person:${personId}`];
      if (!person) throw new Error("storm staff person record missing");
      const signed = await submitRaw({
        type: "access.signIn",
        username: name,
        ip: `198.51.100.${(staffPersonSeq % 200) + 1}`,
        verified: true,
        version: person.version,
      });
      if (!signed.ok || !signed.session_id) {
        throw new Error(`storm sign-in failed: ${signed.error ?? "unknown"}`);
      }
      await pump();
      const signedPerson = (await freshRecords())[`person:${personId}`];
      if (signedPerson?.must_change_password) {
        const changed = await submitRaw({
          type: "access.changePassword",
          session_id: signed.session_id,
          version: signedPerson.version,
          password_hash: "hash-person",
          password_salt: "salt-person",
        });
        if (!changed.ok) {
          throw new Error(`storm password change failed: ${changed.error ?? "unknown"}`);
        }
        await pump();
      }
      return {
        personId,
        sessionId: signed.session_id,
        username: name,
        staffId,
        role,
      };
    },
    async signOutSession(sessionId) {
      const result = await world.submit({
        type: "access.signOut",
        session_id: sessionId,
      });
      await pump();
      return result;
    },
    async setPersonRole(personId, role) {
      const sessionId = await ensureAdmin(personId);
      const result = await world.submit({
        type: "access.setRole",
        session_id: sessionId,
        person_id: personId,
        role,
      });
      await pump();
      return result;
    },
    async saveLineSettings(lineId, settings) {
      const result = await world.submit({
        type: "lines:save_settings",
        lineId,
        settings,
      });
      await pump();
      return result;
    },
    async closeLine(lineId) {
      return world.saveLineSettings(lineId, {
        business_hours: { days: [], open: "08:00", close: "18:00", timezone: "UTC" },
      });
    },
    async lowerLineLimit(lineId, limit = 0) {
      return world.saveLineSettings(lineId, { max_waiting: limit });
    },
    async callbackCreate({ phone = CALLERS[1], name = "Storm Caller", reason = "storm callback", lineId = "q_intake" } = {}) {
      const result = await world.submit({
        type: "callbacks:create",
        phone,
        name,
        reason,
        lineId,
      });
      await pump();
      return result;
    },
    async callbackClaim(callbackId, agentId) {
      const result = await world.submit({ type: "callbacks:claim", callbackId, agentId });
      await pump();
      return result;
    },
    async supervise(mode, callId, agentId, options = {}) {
      const records = await currentRecords();
      const call = records[`call:${callId}`] ?? null;
      const active = (call?.supervision ?? []).find(
        (entry) => entry?.supervisor_id === agentId && entry.state === "active",
      );
      const signIn = options.sessionId ? { session_id: options.sessionId } : {};
      let result;
      if (mode === "listen") {
        result = await world.submit({
          ...signIn,
          type: "supervision.start",
          callId,
          supervisorId: agentId,
          actorId: agentId,
          userId: agentId,
        });
        const sessionId = result?.session?.id;
        if (sessionId) {
          await world.submit({
            type: "relay.event",
            callId,
            room: callId,
            event: "staff_connected",
            user: agentId,
            userId: agentId,
            socket: 41,
            actorId: agentId,
            supervisorId: agentId,
          });
        }
      } else if (mode === "coach") {
        if (!active) {
          result = await world.submit({
            ...signIn,
            type: "supervision.start",
            callId,
            supervisorId: agentId,
            actorId: agentId,
            userId: agentId,
          });
          const sessionId = result?.session?.id;
          if (sessionId) {
            await world.submit({
              type: "relay.event",
              callId,
              room: callId,
              event: "staff_connected",
              user: agentId,
              userId: agentId,
              socket: 41,
              actorId: agentId,
              supervisorId: agentId,
            });
            result = await world.submit({
              ...signIn,
              type: "supervision.mode",
              callId,
              sessionId,
              mode: "coach",
              targetId: call?.agent_id ?? null,
              actorId: agentId,
              supervisorId: agentId,
            });
          }
        } else {
          result = await world.submit({
            ...signIn,
            type: "supervision.mode",
            callId,
            sessionId: active.id,
            mode: "coach",
            targetId: call?.agent_id ?? null,
            actorId: agentId,
            supervisorId: agentId,
          });
        }
      } else {
        const sessionId = active?.id ?? (call?.supervision ?? []).find(
          (entry) => entry?.supervisor_id === agentId,
        )?.id;
        result = await world.submit({
          ...signIn,
          type: "supervision.stop",
          callId,
          sessionId,
          actorId: agentId,
          supervisorId: agentId,
        });
      }
      await pump();
      return result;
    },
    async answerFake(to, { direction = "outgoing" } = {}) {
      const fakeCall = [...fake.calls.values()].find(
        (item) => item.to === to && item.direction === direction,
      );
      if (!fakeCall) throw new Error(`no fake ${direction} call to ${to}`);
      fake.simulateAnswer(fakeCall.call_control_id, { machineDetectionResult: "human" });
      await pump();
      return fakeCall;
    },
    async transferHangUp(callId, agentId) {
      const result = await world.submit({ type: "transfer.hangUp", callId, agentId });
      await pump();
      return result;
    },
    async transferSaveOutcome(callId, agentId, partId, outcome = "Resolved") {
      const result = await world.submit({
        type: "transfer.saveOutcome",
        callId,
        agentId,
        partId,
        outcome,
      });
      await pump();
      return result;
    },
    async relayEventPumped(eventName, room, extra = {}) {
      const result = await sendRelayEvent(eventName, room, extra);
      await pump();
      return result;
    },
    faultWebhook,
    faultTelnyx,
    faultSenderStop,
    faultExplains,
    setRelayAway,
    faultRelayAway,
    restartApp,
    switchSwitches,
    faultRestart,
    restartRelayRoom,
    doublePress,
    twoAnswer,
    drain,
    stormCounts,
    assertStormLimits,
    assertDrained,
    async drainAndCheck(options = {}) {
      await drain(options);
      return assertDrained();
    },
    knownCallIds,
    checkpoint,
    async close() {
      globalThis.fetch = realFetch;
      await app.sender.stop?.();
      app.ticker.stop?.();
      await import("../../lib/center/app.mjs").then(({ closeApp }) => closeApp());
      globalThis.Date = RealDate;
      await fake.close();
      await relay.close();
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    },
  };
  return world;
}
