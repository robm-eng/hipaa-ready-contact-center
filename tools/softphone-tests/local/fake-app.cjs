// Local fixture app for softphone tests (version 1 only: incoming ring,
// answer, decline, talk both ways, hang up from either side, wrap-up, outgoing
// calls, presence/mic readiness, browser audio over the contract WebSocket).
// It stands in for the real app until C/B wire softphone mode; local/run-all
// can also boot the real app with --app-dir and --app-port.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  STAFF,
  SERVICE_TO,
  CALLER_FROM,
} = require("../config.cjs");

const OUTCOMES = ["Resolved", "Follow-up needed", "Callback scheduled", "Transferred", "Unwanted call", "No answer"];
const LOCAL_PASSWORD = process.env.SOFTPHONE_LOCAL_PASSWORD || "local-test-password";
const FILES = {
  "/fixture-client.cjs": path.join(__dirname, "fixture-client.cjs"),
  "/mic-worklet.cjs": path.join(__dirname, "mic-worklet.cjs"),
  "/player-worklet.cjs": path.join(__dirname, "player-worklet.cjs"),
};

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function formatPhone(v) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(v || ""));
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : String(v || "");
}

function createFixtureApp({
  relayUrl,
  relaySecret,
  fakeTelnyxUrl,
  host = "127.0.0.1",
  port = 0,
  quiet = true,
} = {}) {
  if (!relayUrl || !relaySecret || !fakeTelnyxUrl) {
    throw new Error("fixture app needs relayUrl, relaySecret and fakeTelnyxUrl");
  }
  const noAnswerMs = Number(process.env.SOFTPHONE_NO_ANSWER_MS || 25000);
  const agents = [
    { id: "agt_maya", display_name: "Maya Chen", role_label: "Care coordinator", status: "Available", skills: [{ skill: "queue_intake", level: 3 }], kind: "staff" },
    { id: "agt_luis", display_name: "Luis Ortega", role_label: "Care coordinator", status: "Available", skills: [{ skill: "queue_intake", level: 2 }], kind: "staff" },
    { id: "agt_priya", display_name: "Priya Shah", role_label: "Care coordinator", status: "Available", skills: [{ skill: "queue_intake", level: 2 }], kind: "staff" },
    { id: "agt_owen", display_name: "Owen Brooks", role_label: "Care coordinator", status: "Away", skills: [{ skill: "queue_intake", level: 1 }], kind: "staff" },
  ];
  const queues = [{ id: "queue_intake", name: "General Support", skill: "queue_intake" }];
  const contacts = [
    { id: "contact_jordan", label: "Jordan Alvarez", number: CALLER_FROM, queue_id: "queue_intake" },
    { id: "contact_sam", label: "Sam Rivera", number: "+12105550142", queue_id: "queue_intake" },
  ];
  const sessions = new Map();
  // Person-login state for the copy-people rehearsal (survives /local/reset).
  const people = new Map(); // username -> {id, username, display_name, role, agentId, password, mustChangePassword, active}
  const linkedProfiles = new Map(); // agentId -> person id
  const presence = new Map(); // agentId -> {activeTab, tab, ready, mic, seenAt}
  const calls = [];
  const offerTimers = new Map();
  const controlChains = new Map();
  const testRun = { active: false, id: null, startedAt: null, maxCalls: 30, minutes: 0, callsUsed: 0 };
  const settings = { autoRing: true };
  let appUrl = "";

  function log(...args) {
    if (!quiet) console.log("[fixture-app]", ...args);
  }

  function agentById(id) {
    return agents.find((a) => a.id === id) || null;
  }

  function agentForUsername(username) {
    const u = String(username || "").trim().toLowerCase();
    if (!u) return null;
    for (const staff of Object.values(STAFF)) {
      if (!staff.agentId) continue;
      if (u === staff.username || u === staff.agentId || u === staff.firstName.toLowerCase()) return agentById(staff.agentId);
    }
    return null;
  }

  function labelFor(number) {
    const found = contacts.find((c) => c.number === number);
    return found ? found.label : "Caller " + String(number || "").slice(-4);
  }

  function cleanCall(c) {
    return {
      id: c.id,
      direction: c.direction,
      state: c.state,
      queue_id: c.queue_id || null,
      queue_name: c.queue_name || (c.queue_id ? queues.find((q) => q.id === c.queue_id)?.name : null) || null,
      skill: c.skill || null,
      agent_id: c.agent_id || null,
      offered_agent_id: c.offered_agent_id || null,
      declined_agent_ids: (c.declined_agent_ids || []).slice(),
      caller_number: c.caller_number,
      caller_label: c.caller_label,
      created_at: c.created_at,
      updated_at: c.updated_at,
      offered_at: c.offered_at || null,
      connected_at: c.connected_at || null,
      ended_at: c.ended_at || null,
      ended_by: c.ended_by || null,
      disposition: c.disposition || null,
      wrap_notes: c.wrap_notes || null,
      error: c.error || null,
      held: false,
      muted: false,
      staff_audio: "browser",
      room_id: c.id,
    };
  }

  function publicState() {
    return {
      mode: "demo",
      liveReady: true,
      signatureEnforced: false,
      apiKeyConfigured: false,
      testRun: { ...testRun },
      snapshot: {
        calls: calls.map(cleanCall),
        legs: calls.map((c) => ({
          id: `leg_${c.id}_customer`,
          work_item_id: c.id,
          leg_role: "customer",
          endpoint_type: "pstn",
          endpoint_value: c.caller_number || null,
          call_control_id: c.telnyx_ccid || null,
          state: c.ended_at ? "ended" : c.connected_at ? "bridged" : "answered",
          created_at: c.created_at,
          updated_at: c.updated_at,
        })),
        agents: clone(agents),
        queues: clone(queues),
        contacts: clone(contacts),
        callbacks: [],
        settings: clone(settings),
        dispositions: OUTCOMES.slice(),
      },
    };
  }

  function viewerFor(agentId) {
    const agent = agentById(agentId);
    if (!agent) return null;
    return { id: "usr_" + agent.id, name: agent.display_name, username: agent.id.replace("agt_", "sp_"), kind: "user", role: "agent", agentId: agent.id };
  }

  function sessionFor(req) {
    const cookies = parseCookies(req);
    for (const name of ["cc_access_session", "sp_session"]) {
      const token = cookies[name];
      if (!token) continue;
      const session = sessions.get(token);
      if (session) return session;
    }
    return null;
  }

  function sessionAgent(req) {
    const session = sessionFor(req);
    return session?.agentId ? agentById(session.agentId) : null;
  }

  function publicPerson(p) {
    return {
      id: p.id,
      username: p.username,
      display_name: p.display_name,
      role: p.role,
      takes_calls: Boolean(p.agentId),
      agentId: p.agentId || null,
      active: p.active !== false,
      must_change_password: Boolean(p.mustChangePassword),
    };
  }

  function newPersonCookie({ agentId = null, personId = null, role = "agent" } = {}) {
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(token, { agentId, personId, role, createdAt: Date.now() });
    return `cc_access_session=${token}; Path=/; HttpOnly; SameSite=Lax`;
  }

  function barePerson(row) {
    return {
      id: row.id,
      username: row.username,
      display_name: row.display_name,
      role: row.role,
      takes_calls: Boolean(row.agentId),
      agentId: row.agentId || null,
    };
  }

  function setupPassword() {
    return process.env.COPY_SETUP_PASSWORD || process.env.SOFTPHONE_LOCAL_SETUP_PASSWORD || LOCAL_PASSWORD;
  }

  function validUsername(value) {
    return /^[a-z0-9._-]{2,40}$/.test(String(value || ""));
  }

  function isOfferable(agent) {
    if (!agent) return false;
    if (agent.status !== "Available") return false;
    const p = presence.get(agent.id);
    if (!p) return false;
    if (!p.ready || p.mic !== "granted") return false;
    if (p.tab !== p.activeTab) return false;
    return Date.now() - p.seenAt < 60000;
  }

  function clearOfferTimer(callId) {
    const t = offerTimers.get(callId);
    if (t) {
      clearTimeout(t);
      offerTimers.delete(callId);
    }
  }

  function tryOffer(call) {
    if (!call || call.state !== "queued" || call.offered_agent_id || call.ended_at) return null;
    const declined = call.declined_agent_ids || [];
    const next = agents.find((a) => !declined.includes(a.id) && isOfferable(a));
    if (!next) return null;
    call.offered_agent_id = next.id;
    call.offered_at = new Date().toISOString();
    call.updated_at = call.offered_at;
    const offerAgent = next.id;
    const timer = setTimeout(() => {
      offerTimers.delete(call.id);
      if (call.state === "queued" && call.offered_agent_id === offerAgent) {
        log("offer timed out", call.id, offerAgent);
        call.declined_agent_ids = [...(call.declined_agent_ids || []), offerAgent];
        call.offered_agent_id = null;
        call.offered_at = null;
        call.updated_at = new Date().toISOString();
        tryOffer(call);
      }
    }, noAnswerMs);
    timer.unref?.();
    offerTimers.set(call.id, timer);
    log("offered", call.id, offerAgent);
    return next;
  }

  function afterPresence(agentId) {
    for (const call of calls) {
      if (call.state === "queued" && !call.offered_agent_id) tryOffer(call);
    }
  }

  function wantedControl(call) {
    if (call.state === "ended" || call.state === "transferred") {
      return { talk: [], consult: [], listen: [], hold: false, end: true };
    }
    if (call.agent_id) return { talk: [call.agent_id], consult: [], listen: [], hold: false, end: false };
    return { talk: [], consult: [], listen: [], hold: false, end: false };
  }

  function pushControl(call, { force = false } = {}) {
    const want = wantedControl(call);
    if (!force && call.controlSent && JSON.stringify(call.controlSent) === JSON.stringify(want)) {
      return controlChains.get(call.id) || Promise.resolve();
    }
    call.control_v = (call.control_v || 0) + 1;
    const body = { v: call.control_v, ...want };
    call.controlSent = want;
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac("sha256", relaySecret).update(`${ts}.${raw}`).digest("hex");
    const prev = controlChains.get(call.id) || Promise.resolve();
    const next = prev.then(async () => {
      try {
        const res = await fetch(`${relayUrl}/v1/rooms/${encodeURIComponent(call.id)}/control`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-cc-ts": String(ts), "x-cc-sig": sig },
          body: raw,
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) call.error = "relay_control_" + res.status;
      } catch (error) {
        call.error = "relay_control_failed";
        log("control failed", call.id, String(error.message || error).slice(0, 80));
      }
    });
    controlChains.set(call.id, next);
    return next;
  }

  function telnyxWyBase() {
    return relayUrl.replace(/^http/, "ws").replace(/\/$/, "");
  }

  function telnyxStreamUrl(room) {
    const exp = Math.floor(Date.now() / 1000) + 5 * 3600;
    const k = crypto.createHmac("sha256", relaySecret).update(`telnyx|${room}|${exp}`).digest("hex");
    return `${telnyxWyBase()}/v1/telnyx/${encodeURIComponent(room)}?exp=${exp}&k=${k}`;
  }

  async function telnyxPost(apiPath, body) {
    const res = await fetch(String(fakeTelnyxUrl).replace(/\/$/, "") + "/v2" + apiPath, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer local-fake-key" },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(10000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, ok: res.ok, json: json || {} };
  }

  function findCallByCcid(ccid) {
    return calls.find((c) => c.telnyx_ccid === ccid) || null;
  }

  async function startStreaming(call) {
    if (call.stream_started || call.ended_at) return;
    call.stream_started = true;
    if (!call.telnyx_ccid) {
      call.error = "no_call_control_id";
      return;
    }
    const out = await telnyxPost(`/calls/${encodeURIComponent(call.telnyx_ccid)}/actions/streaming_start`, {
      stream_url: telnyxStreamUrl(call.id),
      stream_track: "inbound_track",
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "PCMU",
      stream_bidirectional_target_legs: "self",
      command_id: "cmd_" + crypto.randomUUID(),
    });
    if (!out.ok) {
      call.error = "streaming_start_" + out.status;
      log("streaming_start failed", call.id, out.status);
    }
  }

  async function answerInbound(call, agentId) {
    call.agent_id = agentId;
    call.offered_agent_id = null;
    call.offered_at = null;
    call.state = "agent_answered";
    call.answered_at = new Date().toISOString();
    call.updated_at = call.answered_at;
    await pushControl(call);
    // Telnyx answer + start streaming on the customer leg.
    void (async () => {
      try {
        if (call.telnyx_ccid) {
          const ans = await telnyxPost(`/calls/${encodeURIComponent(call.telnyx_ccid)}/actions/answer`, {});
          if (!ans.ok) call.error = "answer_" + ans.status;
        }
        await startStreaming(call);
      } catch (error) {
        call.error = "answer_failed";
        log("answer flow failed", call.id, String(error.message || error).slice(0, 80));
      }
    })();
  }

  async function endCall(call, { by }) {
    if (call.ended_at) return;
    clearOfferTimer(call.id);
    call.state = "ended";
    call.ended_at = new Date().toISOString();
    call.ended_by = by;
    call.updated_at = call.ended_at;
    call.held = false;
    await pushControl(call);
  }

  async function staffHangup(call) {
    if (call.ended_at) return;
    const ccid = call.telnyx_ccid;
    await pushControl({ ...call, state: "ended", ended_at: new Date().toISOString() }).catch(() => {});
    // The call record still has to hold the ended state before control goes out.
    call.state = "ended";
    call.ended_at = new Date().toISOString();
    call.ended_by = "staff";
    call.updated_at = call.ended_at;
    clearOfferTimer(call.id);
    call.controlSent = null;
    await pushControl(call);
    if (ccid) {
      try {
        const out = await telnyxPost(`/calls/${encodeURIComponent(ccid)}/actions/hangup`, {});
        if (!out.ok) call.error = "hangup_" + out.status;
      } catch {
        call.error = "hangup_failed";
      }
    }
  }

  async function relayEventsHandler(req, raw, res) {
    const ts = String(req.headers["x-cc-ts"] || "");
    const sig = String(req.headers["x-cc-sig"] || "");
    if (!/^\d+$/.test(ts) || Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 60) {
      return sendJson(res, 401, { error: "stale_or_missing_ts" });
    }
    const expected = crypto.createHmac("sha256", relaySecret).update(`${ts}.${raw}`).digest();
    let given;
    try {
      given = Buffer.from(sig, "hex");
    } catch {
      given = Buffer.alloc(0);
    }
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return sendJson(res, 401, { error: "bad_signature" });
    }
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {}
    log("relay event", body.event, body.room, body.user);
    // Version 1 only needs relay-events to be accepted and signed.
    return sendJson(res, 200, { ok: true });
  }

  async function voiceWebhook(req, raw, res) {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { error: "bad_json" });
    }
    const eventType = body?.data?.event_type || body?.event_type || "";
    const payload = body?.data?.payload || body?.payload || {};
    const ccid = payload.call_control_id || payload.id || null;

    if (eventType === "call.initiated") {
      const direction = payload.direction || "";
      if (direction === "incoming" || direction === "inbound") {
        if (!calls.some((c) => c.telnyx_ccid === ccid)) {
          const now = new Date().toISOString();
          const call = {
            id: "call_" + crypto.randomUUID(),
            direction: "inbound",
            state: "queued",
            queue_id: "queue_intake",
            queue_name: "General Support",
            skill: "queue_intake",
            agent_id: null,
            offered_agent_id: null,
            offered_at: null,
            declined_agent_ids: [],
            caller_number: payload.from,
            caller_label: labelFor(payload.from),
            created_at: now,
            updated_at: now,
            connected_at: null,
            ended_at: null,
            disposition: null,
            wrap_notes: null,
            staff_audio: "browser",
            telnyx_ccid: ccid,
            control_v: 0,
          };
          calls.push(call);
          tryOffer(call);
        }
      }
      return sendJson(res, 200, { ok: true });
    }

    const call = ccid ? findCallByCcid(ccid) : null;
    if (eventType === "call.answered") {
      if (call && !call.ended_at) {
        if (call.connected_at == null && call.answered_at == null) call.answered_at = new Date().toISOString();
        void startStreaming(call);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (eventType === "streaming.started") {
      if (call && !call.ended_at && !call.connected_at) {
        call.connected_at = new Date().toISOString();
        call.state = "bridged";
        call.updated_at = call.connected_at;
        void pushControl(call);
        log("bridged", call.id, call.direction);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (eventType === "streaming.failed") {
      if (call && !call.ended_at) {
        call.error = "streaming_failed";
        call.declined_agent_ids = [...(call.declined_agent_ids || []), call.agent_id].filter(Boolean);
        call.agent_id = null;
        call.offered_agent_id = null;
        call.state = "queued";
        call.updated_at = new Date().toISOString();
        tryOffer(call);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (eventType === "call.hangup") {
      if (call && !call.ended_at) {
        call.state = "ended";
        call.ended_at = new Date().toISOString();
        call.ended_by = "caller";
        call.updated_at = call.ended_at;
        clearOfferTimer(call.id);
        void pushControl(call);
        log("caller hangup", call.id);
      }
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 200, { ok: true });
  }

  function resetLocal() {
    for (const t of offerTimers.values()) clearTimeout(t);
    offerTimers.clear();
    calls.length = 0;
    controlChains.clear();
    presence.clear();
    sessions.clear();
    for (const a of agents) a.status = a.id === "agt_owen" ? "Away" : "Available";
    testRun.active = false;
    testRun.id = null;
    testRun.startedAt = null;
    testRun.callsUsed = 0;
    settings.autoRing = true;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const pathname = url.pathname;
      const method = req.method;
      const raw = method === "GET" || method === "HEAD" ? "" : (await readRaw(req)).toString("utf8");
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = {};
        }
      }

      if (pathname === "/health" || pathname === "/local/health") {
        return sendJson(res, 200, { ok: true, service: "fixture-app" });
      }
      if (pathname === "/local/reset" && method === "POST") {
        resetLocal();
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === "/api/telnyx/voice/webhook" || pathname === "/api/telnyx/webhook") {
        return voiceWebhook(req, raw, res);
      }
      if (pathname === "/api/softphone/relay-events" && method === "POST") {
        return relayEventsHandler(req, raw, res);
      }
      if (pathname === "/api/auth/first-admin" && method === "POST") {
        if ([...people.values()].some((p) => p.role === "admin")) {
          return sendJson(res, 409, { ok: false, code: "ADMIN_EXISTS", error: "An admin already exists. Sign in instead." });
        }
        const username = String(body.username || "").trim().toLowerCase();
        if (!validUsername(username)) {
          return sendJson(res, 400, { ok: false, code: "INVALID_USERNAME", error: "Username must be 2 to 40 characters." });
        }
        if (String(body.setup_password ?? "") !== setupPassword()) {
          return sendJson(res, 401, { ok: false, code: "INVALID_SETUP_PASSWORD", error: "Wrong shared password." });
        }
        if (String(body.password ?? "").length < 8) {
          return sendJson(res, 400, { ok: false, code: "INVALID_PASSWORD", error: "Password must be at least 8 characters." });
        }
        const row = {
          id: "prs_" + crypto.randomBytes(6).toString("hex"),
          username,
          display_name: String(body.display_name || "Admin").trim() || "Admin",
          role: "admin",
          agentId: null,
          password: String(body.password),
          mustChangePassword: false,
          active: true,
        };
        people.set(username, row);
        return sendJson(res, 200, { ok: true, person: publicPerson(row), viewer: { role: "admin" } }, {
          "set-cookie": newPersonCookie({ personId: row.id, role: "admin" }),
        });
      }
      if (pathname === "/api/auth/sign-in" && method === "POST") {
        const username = String(body.username || "").trim().toLowerCase();
        const row = people.get(username);
        if (!row || row.active === false || row.password !== String(body.password || "")) {
          return sendJson(res, 401, { ok: false, code: "INVALID_CREDENTIALS", error: "Wrong username or password." });
        }
        const next = row.mustChangePassword ? "change_password" : "home";
        return sendJson(res, 200, { ok: true, next, person: publicPerson(row) }, {
          "set-cookie": newPersonCookie({ agentId: row.agentId, personId: row.id, role: row.role }),
        });
      }
      if (pathname === "/api/auth/change-password" && method === "POST") {
        const session = sessionFor(req);
        const row = session?.personId ? [...people.values()].find((p) => p.id === session.personId) : null;
        if (!row) return sendJson(res, 401, { ok: false, code: "SIGNED_OUT", error: "Sign in again." });
        if (String(body.new_password ?? "").length < 8) {
          return sendJson(res, 400, { ok: false, code: "INVALID_PASSWORD", error: "Password must be at least 8 characters." });
        }
        row.password = String(body.new_password);
        row.mustChangePassword = false;
        return sendJson(res, 200, { ok: true, next: "home" });
      }
      if (pathname === "/api/people" && method === "GET") {
        const session = sessionFor(req);
        if (!session || session.role !== "admin") return sendJson(res, 401, { ok: false, code: "SIGNED_OUT", error: "Sign in to continue." });
        return sendJson(res, 200, {
          ok: true,
          people: [...people.values()].map(publicPerson),
          lines: [{ id: "line_copy", label: "Copy line", number: SERVICE_TO }],
          profiles: agents.map((a) => ({ id: a.id, display_name: a.display_name, linked_person: linkedProfiles.get(a.id) || null })),
        });
      }
      if (pathname === "/api/people" && method === "POST") {
        const session = sessionFor(req);
        if (!session || session.role !== "admin") return sendJson(res, 401, { ok: false, code: "SIGNED_OUT", error: "Sign in to continue." });
        const username = String(body.username || "").trim().toLowerCase();
        if (!validUsername(username)) {
          return sendJson(res, 400, { ok: false, code: "INVALID_USERNAME", error: "Username must be 2 to 40 characters." });
        }
        if (people.has(username)) return sendJson(res, 409, { ok: false, code: "USERNAME_TAKEN", error: "Username already in use." });
        const role = String(body.role || "agent");
        if (!["agent", "supervisor", "admin"].includes(role)) {
          return sendJson(res, 400, { ok: false, code: "INVALID_ROLE", error: "Choose Agent, Supervisor, or Admin." });
        }
        let agentId = null;
        if (role === "agent") {
          const staffId = String(body.staff_id || "");
          if (!staffId) return sendJson(res, 400, { ok: false, code: "STAFF_LINK_REQUIRED", error: "Agents need a staff profile." });
          if (!agentById(staffId)) return sendJson(res, 400, { ok: false, code: "PROFILE_NOT_FOUND", error: "Staff profile not found." });
          if (linkedProfiles.has(staffId)) return sendJson(res, 409, { ok: false, code: "PROFILE_TAKEN", error: "Profile already has a login." });
          agentId = staffId;
        }
        const tempPassword = "Tmp-" + crypto.randomBytes(9).toString("base64url");
        const row = {
          id: "prs_" + crypto.randomBytes(6).toString("hex"),
          username,
          display_name: String(body.display_name || username).trim() || username,
          role,
          agentId,
          password: tempPassword,
          mustChangePassword: true,
          active: true,
        };
        people.set(username, row);
        if (agentId) linkedProfiles.set(agentId, row.id);
        return sendJson(res, 200, { ok: true, temp_password: tempPassword, people: [barePerson(row)] });
      }
      if (pathname === "/api/auth/login" && method === "POST") {
        const username = String(body.username || "").trim();
        const password = String(body.password || "");
        const person = people.get(username.toLowerCase());
        const agent = agentForUsername(username) || (person?.agentId ? agentById(person.agentId) : null);
        const personPassword =
          person && person.active !== false && person.agentId && !person.mustChangePassword && person.password === password;
        const legacyPassword = agent && password === LOCAL_PASSWORD;
        if (!agent || (!legacyPassword && !personPassword)) {
          return sendJson(res, 401, { error: "Wrong username or password.", code: "INVALID_CREDENTIALS" });
        }
        const token = crypto.randomBytes(24).toString("hex");
        sessions.set(token, { agentId: agent.id, createdAt: Date.now() });
        return sendJson(res, 200, { ok: true, viewer: viewerFor(agent.id) }, {
          "set-cookie": `sp_session=${token}; Path=/; HttpOnly; SameSite=Lax`,
        });
      }
      if (pathname === "/api/auth/session" && method === "GET") {
        const agent = sessionAgent(req);
        if (!agent) return sendJson(res, 401, { error: "not signed in" });
        return sendJson(res, 200, { ok: true, viewer: viewerFor(agent.id) });
      }
      if (pathname === "/api/auth/logout" && method === "POST") {
        const token = parseCookies(req).sp_session;
        if (token) sessions.delete(token);
        return sendJson(res, 200, { ok: true }, { "set-cookie": "sp_session=; Path=/; HttpOnly; Max-Age=0" });
      }

      if (pathname === "/" || pathname === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(HTML);
        return;
      }
      if (FILES[pathname]) {
        try {
          const text = fs.readFileSync(FILES[pathname], "utf8");
          res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
          res.end(text);
        } catch {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
        }
        return;
      }

      // ---- Session-gated API ----
      const needsAuth = pathname.startsWith("/api/") && !pathname.startsWith("/api/telnyx/");
      const agent = sessionAgent(req);
      if (needsAuth && !agent) {
        return sendJson(res, 401, { error: "Sign in first.", code: "NOT_SIGNED_IN" });
      }

      if (pathname === "/api/state" && method === "GET") {
        const out = publicState();
        out.viewer = viewerFor(agent.id);
        return sendJson(res, 200, out);
      }

      if (pathname === "/api/agent" && method === "POST") {
        const target = agentById(body.agentId || agent.id);
        if (!target) return sendJson(res, 404, { error: "Unknown agent" });
        if (target.id !== agent.id && agent.id !== "agt_maya") {
          // Fixture only lets a person change their own status from their page.
          if (!body.agentId) return sendJson(res, 400, { error: "agentId is required" });
        }
        const status = String(body.status || "");
        if (!["Available", "Busy", "Away"].includes(status)) return sendJson(res, 400, { error: "Unknown status" });
        target.status = status;
        if (status === "Available") afterPresence(target.id);
        const out = publicState();
        out.viewer = viewerFor(agent.id);
        return sendJson(res, 200, out);
      }

      if (pathname === "/api/test-run" && method === "POST") {
        if (body.action === "start") {
          testRun.active = true;
          testRun.id = "test_" + crypto.randomUUID();
          testRun.startedAt = new Date().toISOString();
          testRun.callsUsed = 0;
        } else if (body.action === "stop") {
          testRun.active = false;
        } else {
          return sendJson(res, 400, { error: "Choose start or stop." });
        }
        return sendJson(res, 200, publicState());
      }

      if (pathname === "/api/softphone/presence" && method === "POST") {
        const tab = String(body.tab || "");
        if (!tab) return sendJson(res, 400, { error: "tab is required" });
        let entry = presence.get(agent.id);
        if (!entry) entry = { activeTab: null, tab: null, ready: false, mic: "prompt", seenAt: 0 };
        const takeover = Boolean(body.takeover);
        if (entry.activeTab && entry.activeTab !== tab && !takeover) {
          return sendJson(res, 200, { active: false, reason: "other_tab" });
        }
        entry.activeTab = tab;
        entry.tab = tab;
        entry.ready = Boolean(body.ready);
        entry.mic = String(body.mic || (body.ready ? "granted" : "prompt"));
        entry.seenAt = Date.now();
        presence.set(agent.id, entry);
        if (entry.ready && entry.mic === "granted") afterPresence(agent.id);
        return sendJson(res, 200, { active: true });
      }

      if (pathname === "/api/softphone/token" && method === "POST") {
        const callId = String(body.callId || "");
        const call = calls.find((c) => c.id === callId);
        if (!call) return sendJson(res, 404, { error: "Unknown call" });
        const isOffered = call.state === "queued" && call.offered_agent_id === agent.id;
        const isMine = call.agent_id === agent.id && !call.ended_at;
        if (!isOffered && !isMine) return sendJson(res, 403, { error: "Not allowed for this call" });
        const exp = Math.floor(Date.now() / 1000) + 60;
        const payload = {
          room: call.id,
          user: agent.id,
          name: agent.display_name,
          tab: String(body.tab || "tab"),
          exp,
          jti: crypto.randomUUID(),
        };
        const first = Buffer.from(JSON.stringify(payload)).toString("base64url");
        const sig = crypto.createHmac("sha256", relaySecret).update("browser|" + first).digest("base64url");
        const token = first + "." + sig;
        const wsBase = relayUrl.replace(/^http/, "ws").replace(/\/$/, "");
        return sendJson(res, 200, {
          url: wsBase + "/v1/browser/" + encodeURIComponent(call.id),
          token,
          room: call.id,
        });
      }

      if (pathname === "/api/calls" && method === "POST") {
        const action = String(body.action || "");
        if (action === "answer" || action === "decline") {
          const call = calls.find((c) => c.id === body.callId);
          if (!call) return sendJson(res, 404, { error: "Unknown call" });
          if (call.offered_agent_id !== agent.id) return sendJson(res, 403, { error: "This call is offered to another person." });
          if (call.state !== "queued") return sendJson(res, 409, { error: "This call is no longer ringing." });
          clearOfferTimer(call.id);
          if (action === "decline") {
            call.declined_agent_ids = [...(call.declined_agent_ids || []), agent.id];
            call.offered_agent_id = null;
            call.offered_at = null;
            call.updated_at = new Date().toISOString();
            tryOffer(call);
          } else {
            await answerInbound(call, agent.id);
          }
          const out = publicState();
          out.viewer = viewerFor(agent.id);
          return sendJson(res, 200, out);
        }
        if (action === "outbound") {
          const destination = String(body.destination || "").trim();
          if (!/^\+1\d{10}$/.test(destination)) return sendJson(res, 400, { error: "Enter a phone number with country code." });
          if (!isOfferable(agent)) {
            return sendJson(res, 409, { error: "Turn on your microphone before calling.", code: "NOT_READY" });
          }
          if (calls.some((c) => !c.ended_at && c.agent_id === agent.id)) {
            return sendJson(res, 409, { error: "Finish your current call first." });
          }
          const now = new Date().toISOString();
          const call = {
            id: "call_" + crypto.randomUUID(),
            direction: "outbound",
            state: "dialing",
            queue_id: null,
            queue_name: null,
            skill: null,
            agent_id: agent.id,
            offered_agent_id: null,
            offered_at: null,
            declined_agent_ids: [],
            caller_number: destination,
            caller_label: labelFor(destination),
            created_at: now,
            updated_at: now,
            connected_at: null,
            ended_at: null,
            disposition: null,
            wrap_notes: null,
            staff_audio: "browser",
            telnyx_ccid: null,
            control_v: 0,
          };
          calls.push(call);
          testRun.callsUsed += 1;
          await pushControl(call);
          const dial = await telnyxPost("/calls", {
            connection_id: "conn_cc",
            from: SERVICE_TO,
            to: destination,
            webhook_url: String(appUrl).replace(/\/$/, "") + "/api/telnyx/voice/webhook",
            webhook_url_method: "POST",
          });
          if (!dial.ok) {
            call.state = "ended";
            call.ended_at = new Date().toISOString();
            call.ended_by = "system";
            call.error = "dial_failed_" + dial.status;
            return sendJson(res, 502, { error: "Could not start the call. Try again." });
          }
          call.telnyx_ccid = dial.json?.data?.call_control_id || null;
          call.state = "initiating";
          call.updated_at = new Date().toISOString();
          const out = publicState();
          out.viewer = viewerFor(agent.id);
          return sendJson(res, 200, out);
        }
        return sendJson(res, 400, { error: "Unknown call action" });
      }

      let m = pathname.match(/^\/api\/calls\/([^/]+)$/);
      if (m && method === "POST") {
        const call = calls.find((c) => c.id === decodeURIComponent(m[1]));
        if (!call) return sendJson(res, 404, { error: "Unknown call" });
        const action = String(body.action || "");
        if (call.agent_id !== agent.id && call.offered_agent_id !== agent.id) {
          return sendJson(res, 403, { error: "This call belongs to someone else." });
        }
        if (action === "hangup") {
          if (call.ended_at) return sendJson(res, 409, { error: "This call already ended." });
          if (call.agent_id !== agent.id) return sendJson(res, 403, { error: "Only the person on the call can hang up." });
          await staffHangup(call);
          const out = publicState();
          out.viewer = viewerFor(agent.id);
          return sendJson(res, 200, out);
        }
        if (action === "dispose") {
          if (call.state !== "ended") return sendJson(res, 409, { error: "Finish the call before wrap-up." });
          if (!call.connected_at) return sendJson(res, 409, { error: "This call was never connected." });
          const disposition = String(body.disposition || "");
          if (!OUTCOMES.includes(disposition)) return sendJson(res, 400, { error: "Choose an outcome." });
          call.disposition = disposition;
          call.wrap_notes = typeof body.notes === "string" ? body.notes : "";
          call.updated_at = new Date().toISOString();
          const out = publicState();
          out.viewer = viewerFor(agent.id);
          return sendJson(res, 200, out);
        }
        if (action === "decline") {
          if (call.offered_agent_id !== agent.id || call.state !== "queued") return sendJson(res, 409, { error: "This call is no longer ringing." });
          clearOfferTimer(call.id);
          call.declined_agent_ids = [...(call.declined_agent_ids || []), agent.id];
          call.offered_agent_id = null;
          call.offered_at = null;
          call.updated_at = new Date().toISOString();
          tryOffer(call);
          const out = publicState();
          out.viewer = viewerFor(agent.id);
          return sendJson(res, 200, out);
        }
        if (action === "answer") {
          if (call.offered_agent_id !== agent.id || call.state !== "queued") return sendJson(res, 409, { error: "This call is no longer ringing." });
          clearOfferTimer(call.id);
          await answerInbound(call, agent.id);
          const out = publicState();
          out.viewer = viewerFor(agent.id);
          return sendJson(res, 200, out);
        }
        return sendJson(res, 400, { error: "Unknown call control" });
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      log("error", String(error.stack || error).slice(0, 300));
      try {
        sendJson(res, 500, { error: "Server error. Try again." });
      } catch {}
    }
  });

  return {
    server,
    agents,
    calls,
    presence,
    testRun,
    resetLocal,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      appUrl = `http://${host}:${addr.port}`;
      return { port: addr.port, url: appUrl };
    },
    async close() {
      resetLocal();
      await new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
    },
  };
}

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Contact Center (local softphone fixture)</title>
<style>
  :root { color-scheme: light; font-family: -apple-system, "Segoe UI", Arial, sans-serif; }
  body { margin: 0; background: #f4f6f8; color: #17212b; }
  main { max-width: 920px; margin: 0 auto; padding: 24px; }
  .card { background: #fff; border: 1px solid #d5dde5; border-radius: 12px; padding: 18px 20px; margin-bottom: 16px; }
  .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  .grow { flex: 1; }
  .muted { color: #5b6b7b; font-size: 14px; }
  .error { color: #a11212; font-weight: 600; }
  button { font: inherit; padding: 10px 16px; border-radius: 8px; border: 1px solid #b9c5d1; background: #fff; cursor: pointer; }
  button.primary { background: #0b5fff; border-color: #0b5fff; color: #fff; font-weight: 600; }
  button.answer { background: #137333; border-color: #137333; color: #fff; font-weight: 600; }
  button.hangup { background: #b3261e; border-color: #b3261e; color: #fff; font-weight: 600; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  input, select, textarea { font: inherit; padding: 9px 11px; border-radius: 8px; border: 1px solid #b9c5d1; }
  [hidden] { display: none !important; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 18px; margin: 0 0 10px; }
  fieldset { border: 0; padding: 0; margin: 12px 0; }
  .keys { display: grid; grid-template-columns: repeat(3, 64px); gap: 8px; margin: 8px 0; }
  .big { font-size: 20px; font-weight: 700; }
  #offer-box { border: 2px solid #0b5fff; background: #eef4ff; }
  #wrap-box { border: 1px solid #c58a00; background: #fffaf0; }
</style>
</head>
<body>
<main>
  <div id="login-view" hidden>
    <div class="card" style="max-width: 420px; margin: 60px auto;">
      <h1>Contact Center</h1>
      <p class="muted">Sign in to take calls.</p>
      <form id="login-form" class="row" style="flex-direction: column; align-items: stretch;">
        <label>Username <input id="login-username" aria-label="Username" autocomplete="username" /></label>
        <label>Password <input id="login-password" aria-label="Password" type="password" autocomplete="current-password" /></label>
        <p id="login-error" class="error" role="alert"></p>
        <button class="primary" type="submit">Sign in</button>
      </form>
    </div>
  </div>

  <div id="app-view" hidden>
    <div class="card">
      <h1>Contact Center <span class="muted" style="font-weight:400;">local fixture (version 1)</span></h1>
      <div class="row">
        <span>Signed in: <strong id="who-name">-</strong></span>
        <label>Availability
          <select id="availability" aria-label="Availability">
            <option>Available</option>
            <option>Busy</option>
            <option>Away</option>
          </select>
        </label>
        <span id="mic-status" role="status">Turn on your microphone to take calls.</span>
        <button id="mic-btn" type="button">Turn on microphone</button>
      </div>
    </div>

    <div id="other-tab" class="card" hidden>
      <p>This call is open in another tab.</p>
      <button id="takeover-btn" type="button">Use it here</button>
    </div>

    <p id="notice" class="error" role="alert"></p>

    <div id="offer-box" class="card" role="region" aria-label="Incoming call" hidden>
      <h2>Incoming call</h2>
      <p class="big" id="offer-caller">-</p>
      <p class="muted" id="offer-queue">Incoming call</p>
      <div class="row">
        <button id="answer-btn" class="answer" type="button">Answer</button>
        <button id="decline-btn" type="button">Decline</button>
      </div>
    </div>

    <div id="call-box" class="card" hidden>
      <h2>Call</h2>
      <p class="big" id="call-caller">-</p>
      <p id="call-state-text" role="status">Connecting…</p>
      <div class="row">
        <button id="hangup-btn" class="hangup" type="button">Hang up</button>
      </div>
    </div>

    <div id="wrap-box" class="card" hidden>
      <h2>Wrap-up</h2>
      <p class="big" id="wrap-caller">-</p>
      <form id="wrap-form">
        <label>Notes
          <textarea id="wrap-notes" rows="4" placeholder="Write what you discussed"></textarea>
        </label>
        <fieldset>
          <legend>Outcome (required)</legend>
          <div class="row">
            <label><input type="radio" name="outcome" value="Resolved" /> Resolved</label>
            <label><input type="radio" name="outcome" value="Follow-up needed" /> Follow-up needed</label>
            <label><input type="radio" name="outcome" value="Callback scheduled" /> Callback scheduled</label>
            <label><input type="radio" name="outcome" value="Transferred" /> Transferred</label>
            <label><input type="radio" name="outcome" value="Unwanted call" /> Unwanted call</label>
            <label><input type="radio" name="outcome" value="No answer" /> No answer</label>
          </div>
        </fieldset>
        <button id="finish-wrap-btn" class="primary" type="button" disabled>Finish wrap-up</button>
      </form>
    </div>

    <div id="dialer-box" class="card">
      <h2>New call</h2>
      <form id="dial-form" class="row">
        <input id="dial-input" type="tel" aria-label="Contact or phone number" placeholder="Search contacts or enter a number" autocomplete="off" />
        <button id="dialpad-btn" type="button" aria-label="Dial pad" aria-expanded="false">Dial pad</button>
        <button id="call-btn" class="primary" type="submit">Call</button>
      </form>
      <div id="dialpad" class="keys" hidden>
        ${Array.from("123456789*0#").map((k) => `<button type="button" data-key="${k}">${k}</button>`).join("")}
      </div>
      <p id="dialer-error" class="error" role="alert"></p>
    </div>
  </div>
</main>
<script src="/fixture-client.cjs"></script>
</body>
</html>`;

module.exports = { createFixtureApp };

if (require.main === module) {
  const relayUrl = process.env.SOFTPHONE_RELAY_URL;
  const relaySecret = process.env.SOFTPHONE_RELAY_SECRET;
  const fakeTelnyxUrl = process.env.SOFTPHONE_FAKE_TELNYX_URL;
  if (!relayUrl || !relaySecret || !fakeTelnyxUrl) {
    console.error("SOFTPHONE_RELAY_URL, SOFTPHONE_RELAY_SECRET and SOFTPHONE_FAKE_TELNYX_URL are required");
    process.exit(1);
  }
  const app = createFixtureApp({
    relayUrl,
    relaySecret,
    fakeTelnyxUrl,
    port: Number(process.env.SOFTPHONE_APP_PORT || 0),
    host: process.env.SOFTPHONE_APP_HOST || "127.0.0.1",
  });
  app.listen().then(({ url }) => console.log("fixture app listening at " + url));
}
