// Live-mode helpers: Telnyx GET checks, operator login, caller placement via
// the Telnyx AI test caller, transcripts and cleanup. Never prints secrets or
// full phone numbers. Nothing here is called unless the live-test gate is open.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const copyRules = require("../copy.cjs");

const TELNYX_BASE = process.env.SOFTPHONE_TELNYX_API_BASE || "https://api.telnyx.com/v2";
const JOURNAL_PATH =
  process.env.SOFTPHONE_JOURNAL ||
  path.join(config.CC_SWARM, "evidence", "telnyx-restore-journal-20261222.json");

function telnyxKey() {
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new Error("TELNYX_API_KEY is not set in this process (never read .env into the test tools)");
  return key;
}

// Caller legs placed by this test process. Copy mode may only start the
// caller assistant again on one of these legs, and only with the caller
// assistant id already in use; the assistant itself is never changed.
const placedCallerLegs = new Set();

function assertCopyAssistantStart(ccid, body) {
  if (!placedCallerLegs.has(ccid)) {
    throw copyRules.refuse("copy refused ai_assistant_start on a call leg this test process did not place");
  }
  const id = callerAssistantId();
  if (!id) throw copyRules.refuse("copy caller assistant id missing; set SOFTPHONE_COPY_CALLER_ASSISTANT_ID");
  const topKeys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  const assistantKeys =
    body?.assistant && typeof body.assistant === "object" && !Array.isArray(body.assistant)
      ? Object.keys(body.assistant)
      : [];
  if (topKeys.length !== 1 || topKeys[0] !== "assistant" || assistantKeys.length !== 1 || assistantKeys[0] !== "id") {
    throw copyRules.refuse("copy refused ai_assistant_start: body must contain only assistant.id");
  }
  if (String(body.assistant.id) !== id) {
    throw copyRules.refuse("copy refused ai_assistant_start: assistant id must be the copy caller assistant");
  }
}

async function telnyx(method, pathName, body = null, { timeoutMs = 20000 } = {}) {
  if (config.COPY && method !== "GET") {
    if (pathName === "/calls") {
      copyRules.assertCopyNumber(body?.to, "call to");
      copyRules.assertCopyNumber(body?.from, "call from");
    } else if (/^\/calls\/([^/]+)\/actions\/ai_assistant_start$/.test(pathName)) {
      const ccid = decodeURIComponent(pathName.match(/^\/calls\/([^/]+)\/actions\/ai_assistant_start$/)[1]);
      assertCopyAssistantStart(ccid, body);
    } else if (/^\/ai\/assistants(\/|$)/.test(pathName)) {
      throw copyRules.refuse("copy refused: changing AI assistants is not allowed in copy mode");
    }
  }
  const key = telnyxKey();
  const res = await fetch(TELNYX_BASE + pathName, {
    method,
    headers: {
      Authorization: "Bearer " + key,
      Accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const error = new Error(`Telnyx ${method} ${pathName.split("?")[0]} failed status ${res.status}`);
    error.status = res.status;
    error.detail = Array.isArray(json?.errors) ? json.errors.map((e) => e.title || e.code || "error").slice(0, 3).join(",") : "";
    error.code = Array.isArray(json?.errors) && json.errors[0] ? String(json.errors[0].code || json.errors[0].title || "").slice(0, 80) : "";
    throw error;
  }
  return json || {};
}

function copyVoiceAppFile() {
  return process.env.SOFTPHONE_COPY_VOICE_APP_FILE || path.join(copyRules.REPO_ROOT, "golive", "copy", "voice-app.json");
}

function copyVoiceAppIdFromFile() {
  const file = copyVoiceAppFile();
  if (!fs.existsSync(file)) return null;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw copyRules.refuse("copy voice application file is not valid JSON: " + file);
  }
  const value = typeof doc === "string" ? doc : doc?.id ?? doc?.application_id ?? doc?.voice_app_id;
  const id = String(value ?? "").trim();
  if (!id) throw copyRules.refuse("copy voice application file has no application id: " + file);
  if (!/^[A-Za-z0-9_-]{8,}$/.test(id)) throw copyRules.refuse("copy voice application id looks invalid");
  return id;
}

async function findCopyVoiceApp() {
  const local = copyRules.isLocalRehearsal(process.env);
  const wanted = String(process.env.SOFTPHONE_COPY_APP_ID || "").trim() || (local ? "" : copyVoiceAppIdFromFile());
  const apps = await telnyx("GET", "/call_control_applications?page[size]=50");
  const rows = Array.isArray(apps?.data) ? apps.data : [];
  let app = null;
  if (wanted) {
    app = rows.find((a) => String(a?.id || "") === wanted) || null;
    if (!app) throw copyRules.refuse("copy voice application id was not found in the account");
  } else {
    const named = rows.filter((a) => /contact-center-test/i.test(String(a.application_name || "")));
    if (named.length > 1) throw copyRules.refuse("more than one contact-center-test voice application found; set SOFTPHONE_COPY_APP_ID");
    app = named[0] || null;
    if (!app) {
      throw copyRules.refuse("copy voice application contact-center-test not found; set SOFTPHONE_COPY_APP_ID or golive/copy/voice-app.json");
    }
  }
  if (!app?.id) throw copyRules.refuse("copy voice application has no id");
  const name = String(app.application_name || "");
  if (/Contact Center/i.test(name)) {
    throw copyRules.refuse("copy voice application names the live application");
  }
  if (!local && !/contact-center-test/i.test(name)) {
    throw copyRules.refuse("copy voice application name is not contact-center-test");
  }
  const hook = String(app.webhook_event_url || app.webhookUrl || app.webhook_url || "").trim();
  if (hook) {
    if (copyRules.isLiveAddress(hook)) throw copyRules.refuse("copy voice application webhook names the live site");
    const site = copyRules.copySiteUrl(process.env);
    if (local) {
      if (!copyRules.isLoopback(hook)) throw copyRules.refuse("local copy voice application webhook must be loopback");
    } else {
      try {
        if (new URL(hook).host.toLowerCase() !== new URL(site).host.toLowerCase()) {
          throw copyRules.refuse("copy voice application webhook names another site");
        }
      } catch (error) {
        if (error?.refused) throw error;
        throw copyRules.refuse("copy voice application webhook is not a valid address");
      }
    }
  }
  return app;
}

async function inspectCopyActiveCalls() {
  const checked = [];
  try {
    const app = await findCopyVoiceApp();
    const targets = new Map([[app.id, `copy_voice_app:${app.application_name || app.id}`]]);
    for (const number of [config.CALLER_FROM, config.SERVICE_TO]) {
      try {
        const num = await telnyx("GET", `/phone_numbers?page[size]=10&filter[phone_number]=${encodeURIComponent(number)}`);
        const rows = Array.isArray(num?.data) ? num.data : [];
        const rec = rows.find((x) => x.phone_number === number) || rows[0];
        if (rec?.connection_id) targets.set(rec.connection_id, `copy_line:${config.maskNumber(number)}`);
        else checked.push({ connectionId: null, label: `copy_line:${config.maskNumber(number)}`, error: "no connection_id" });
      } catch (e) {
        checked.push({ connectionId: null, label: `copy_line:${config.maskNumber(number)}`, error: e.status ? `status_${e.status}` : "lookup_failed" });
      }
    }
    for (const [connectionId, label] of targets) {
      try {
        const out = await telnyx("GET", `/connections/${encodeURIComponent(connectionId)}/active_calls`);
        const rows = Array.isArray(out?.data) ? out.data : [];
        checked.push({
          connectionId,
          label,
          count: rows.length,
          callControlIds: rows.map((x) => x.call_control_id || x.id).filter(Boolean).slice(0, 10),
        });
      } catch (e) {
        checked.push({ connectionId, label, error: e.status ? `status_${e.status}` : "active_calls_failed" });
      }
    }
  } catch (e) {
    checked.push({ connectionId: null, label: "copy_voice_app", error: e.status ? `status_${e.status}` : "copy_app_lookup_failed" });
  }
  const ok = checked.length > 0 && checked.every((c) => !c.error && typeof c.count === "number" && c.count === 0);
  return {
    ok,
    checked: checked.map((c) => ({ ...c, callControlIds: undefined })),
    activeCallControlIds: checked.flatMap((c) => c.callControlIds || []),
    totalActive: checked.reduce((n, c) => n + (c.count || 0), 0),
  };
}

// GET-only check for other active calls on the test numbers' connections and
// Call Control applications. Fail closed (ok only when every target reports 0).
async function inspectAccountActiveCalls() {
  if (config.COPY) return inspectCopyActiveCalls();
  const checked = [];
  try {
    const targets = new Map();
    const apps = await telnyx("GET", "/call_control_applications?page[size]=50");
    for (const a of apps?.data || []) {
      if (a?.id) targets.set(a.id, `call_control_app:${a.application_name || a.id}`);
    }
    for (const number of [config.CALLER_FROM, config.SERVICE_TO]) {
      try {
        const num = await telnyx("GET", `/phone_numbers?page[size]=10&filter[phone_number]=${encodeURIComponent(number)}`);
        const rows = Array.isArray(num?.data) ? num.data : [];
        const rec = rows.find((x) => x.phone_number === number) || rows[0];
        if (rec?.connection_id) targets.set(rec.connection_id, `line:${config.maskNumber(number)}`);
        else checked.push({ connectionId: null, label: `line:${config.maskNumber(number)}`, error: "no connection_id" });
      } catch (e) {
        checked.push({ connectionId: null, label: `line:${config.maskNumber(number)}`, error: e.status ? `status_${e.status}` : "lookup_failed" });
      }
    }
    for (const [connectionId, label] of targets) {
      try {
        const out = await telnyx("GET", `/connections/${encodeURIComponent(connectionId)}/active_calls`);
        const rows = Array.isArray(out?.data) ? out.data : [];
        checked.push({
          connectionId,
          label,
          count: rows.length,
          callControlIds: rows.map((x) => x.call_control_id || x.id).filter(Boolean).slice(0, 10),
        });
      } catch (e) {
        checked.push({ connectionId, label, error: e.status ? `status_${e.status}` : "active_calls_failed" });
      }
    }
  } catch (e) {
    checked.push({ connectionId: null, label: "call_control_app_list", error: e.status ? `status_${e.status}` : "list_failed" });
  }
  const ok = checked.length > 0 && checked.every((c) => !c.error && typeof c.count === "number" && c.count === 0);
  return {
    ok,
    checked: checked.map((c) => ({ ...c, callControlIds: undefined })),
    activeCallControlIds: checked.flatMap((c) => c.callControlIds || []),
    totalActive: checked.reduce((n, c) => n + (c.count || 0), 0),
  };
}

async function hangupTelnyxLeftovers(ccids) {
  const out = [];
  for (const ccid of [...new Set(ccids || [])]) {
    try {
      await telnyx("POST", `/calls/${encodeURIComponent(ccid)}/actions/hangup`, {});
      out.push({ callControlId: ccid.slice(0, 12) + "...", ok: true });
    } catch (e) {
      out.push({ callControlId: ccid.slice(0, 12) + "...", ok: false, status: e.status || 0 });
    }
  }
  return out;
}

async function copyAdminLogin(appUrl) {
  const doc = require("./copy-people.cjs").loadPeople();
  if (!doc) throw new Error("copy people file missing; run node tools/softphone-tests/live/copy-people.cjs first");
  const admin = doc.admin || {};
  if (!admin.username || !admin.password) throw new Error("copy people file has no admin login");
  const res = await fetch(String(appUrl).replace(/\/$/, "") + "/api/auth/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ username: admin.username, password: admin.password }),
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
    cache: "no-store",
  });
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  const cookie = setCookies.map((c) => String(c || "").split(";")[0].trim()).filter(Boolean).join("; ");
  if (!res.ok || !cookie) throw new Error("copy admin sign-in failed status " + res.status);
  return cookie;
}

async function operatorLogin(appUrl) {
  if (config.COPY) return copyAdminLogin(appUrl);
  const password = fs.readFileSync(config.OPERATOR_PASSWORD_FILE, "utf8").trim();
  if (!password) throw new Error("operator password file is empty");
  const res = await fetch(String(appUrl).replace(/\/$/, "") + "/__login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=" + encodeURIComponent(password),
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  const cookie = setCookies.map((c) => String(c || "").split(";")[0]).filter(Boolean).join("; ");
  if (res.status >= 400 || !cookie) throw new Error("operator login failed status " + res.status);
  return cookie;
}

async function appRequest(appUrl, cookie, method, apiPath, body = null, { timeoutMs = 20000 } = {}) {
  const res = await fetch(String(appUrl).replace(/\/$/, "") + apiPath, {
    method,
    headers: {
      cookie,
      Accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, ok: res.ok, json: json || {} };
}

async function appState(appUrl, cookie) {
  const res = await appRequest(appUrl, cookie, "GET", "/api/state");
  if (!res.ok) throw new Error("app state failed status " + res.status);
  const state = res.json;
  const finishedRes = await appRequest(appUrl, cookie, "GET", "/api/calls/finished").catch(() => null);
  if (!finishedRes?.ok || !state?.snapshot || !finishedRes.json || typeof finishedRes.json !== "object") {
    return state;
  }
  const finished = finishedRes.json;
  const byId = (list) => new Map((list || []).map((item) => [item.id, item]));
  const calls = byId(state.snapshot.calls);
  const legs = byId(state.snapshot.legs);
  const callbacks = byId(state.snapshot.callbacks);
  for (const call of finished.calls || []) if (!calls.has(call.id)) calls.set(call.id, call);
  for (const leg of finished.legs || []) if (!legs.has(leg.id)) legs.set(leg.id, leg);
  for (const callback of finished.callbacks || []) if (!callbacks.has(callback.id)) callbacks.set(callback.id, callback);
  return {
    ...state,
    snapshot: {
      ...state.snapshot,
      calls: [...calls.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
      legs: [...legs.values()],
      callbacks: [...callbacks.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
    },
  };
}

function callerAssistantId() {
  if (config.COPY) {
    return String(process.env.SOFTPHONE_COPY_CALLER_ASSISTANT_ID || process.env.SOFTPHONE_CALLER_ASSISTANT_ID || "").trim() || null;
  }
  if (process.env.SOFTPHONE_CALLER_ASSISTANT_ID) return process.env.SOFTPHONE_CALLER_ASSISTANT_ID;
  try {
    const journal = JSON.parse(fs.readFileSync(JOURNAL_PATH, "utf8"));
    return (
      journal?.restorePlan?.restoreCallerAssistant?.assistantId ??
      journal?.preexisting?.callerAssistant?.id ??
      journal?.created?.callerAssistantId ??
      null
    );
  } catch {
    return null;
  }
}

function callerInstructions(callerKey, { silent = false, noKey = false, chat = false } = {}) {
  const info = config.CALLERS[callerKey] || config.CALLERS.caller_a;
  if (noKey) {
    return [
      "You are a silent fictional test caller. Stay completely silent until a staff person speaks to you.",
      "If you hear a phone menu, do not speak and never press any key or digit. Do not use the send DTMF tool.",
      "Stay on the line without hanging up. Do not end the call and do not use the hangup tool while waiting. If you are placed on hold or the line is silent, wait quietly for up to three minutes; never hang up because of silence.",
      `Once a staff person speaks to you, say your caller word: "My caller word is ${info.phrase}. Can you hear me?" Repeat that line every few seconds while the call is connected.`,
    ].join(" ");
  }
  if (chat) {
    const info2 = config.CALLERS[callerKey] || config.CALLERS.caller_a;
    return [
      "You are Jordan, a friendly fictional AI test caller on a practice phone call with a staff person at a contact center.",
      "You are not a patient. Do not mention any real person, illness, medication, address, date of birth, insurance, or medical information. Make up only ordinary everyday small talk (weather, weekend plans, hobbies, coffee, pets, sports, favorite food).",
      `If you hear a phone menu, wait until the whole menu finishes playing, then press 1 once with the send DTMF tool. After that never press any key or digit again, no matter what you hear.`,
      "After the menu, wait quietly until a staff person greets you. Once they speak, chat naturally with short friendly replies of one sentence or less.",
      "Always wait for the other person to finish speaking before you reply, and do not talk over them. If they pause, it is fine to wait quietly. Do not repeat the same phrase over and over; respond to what they actually said.",
      "If they ask a question, answer briefly and then ask a simple everyday question back.",
      "Stay on the line the whole time. Do not hang up and do not use the hangup tool. Keep the whole call under five minutes.",
      "If you are placed on hold or the line goes quiet, wait quietly on the line for up to three minutes. Hold music and silence are normal. Never hang up because of silence or a long pause.",
      `At the start of your very first reply to the staff person, include your caller test phrase once, clearly: "My caller word is ${info2.phrase}." After that first reply, chat naturally and do not repeat the test phrase every turn.`,
    ].join(" ");
  }
  if (silent) {
    return [
      "You are a silent fictional test caller. Do not speak at all and do not produce any audio.",
      "If you hear a phone menu, wait until the whole menu finishes, then press 1 once with the send DTMF tool.",
      "After that stay completely silent on the line. Do not use any other tool and do not hang up.",
      "The test plays synthetic tones from the caller side; ignore them and stay silent.",
    ].join(" ");
  }
  return [
    "You are Jordan, a fictional AI test caller calling the Contact Center contact-center test line.",
    "You are not a patient. Do not invent or repeat a diagnosis, medication, address, date of birth, or real person's medical information. This is a fictional phone test only.",
    `When the call connects, start by saying clearly: "Hi, this is Jordan testing the phone. My caller word is ${info.phrase}. Can you hear me? ${info.phrase}."`,
    "If you hear a phone menu, wait until the whole menu finishes playing, then press 1 with the send DTMF tool, then wait quietly for a staff person to answer.",
    'After you press 1, the line may be silent for a long time or you may see a "[long silence]" note. That is normal. Stay on the line without speaking. Do not end the call and do not use the hangup tool while waiting; stay connected until a staff person speaks to you.',
    `Once a staff person speaks to you, say your caller word again: "My caller word is ${info.phrase}. Can you hear me?" Repeat that line every few seconds while the call is connected. If you hear the other person, wait for them to finish, then say the line again.`,
    "Answer questions with short test replies.",
    "Stay on the line until the call ends. Do not hang up on your own. Keep the call under two minutes.",
    "If you are placed on hold or the line goes quiet, wait quietly on the line for up to three minutes. Hold music and silence are normal. Never hang up because of silence or a long pause.",
    `Key-press rule: use the send DTMF tool only for the single menu choice described above, at most once per call. Do not press any digit until you have heard the whole phone menu finish. Never press any digit or key after that, even if you hear a tone, a beep, or the digit "1" or "2" from the other side. If you hear a bare tone or someone says a digit, do not press any key; answer with your caller word.`,
  ].join(" ");
}

// Place the test caller to the contact-center service number (inbound).
// plain:true places a plain Call Control call with NO AI assistant, using the
// same Call Control application connection, from number and to number.
async function placeInbound({ caller = "caller_a", silent = false, plain = false, noKey = false, chat = false } = {}) {
  const assistantId = plain ? null : callerAssistantId();
  if (!plain && !assistantId) {
    if (config.COPY) throw copyRules.refuse("copy caller assistant id missing; set SOFTPHONE_CALLER_ASSISTANT_ID");
    throw new Error("caller assistant id not found; set SOFTPHONE_CALLER_ASSISTANT_ID");
  }
  let app = null;
  if (config.COPY) {
    copyRules.assertCopyNumber(config.CALLER_FROM, "caller");
    copyRules.assertCopyNumber(config.SERVICE_TO, "service line");
    app = await findCopyVoiceApp();
  } else {
    const apps = await telnyx("GET", "/call_control_applications?page[size]=50");
    const rows = Array.isArray(apps?.data) ? apps.data : [];
    app = rows.find((a) => /Contact Center/i.test(a.application_name || "")) || rows.find((a) => a.active !== false) || rows[0];
  }
  if (!app?.id) throw new Error("no Call Control application found for the caller");
  const info = config.CALLERS[caller] || config.CALLERS.caller_a;
  const body = {
    to: config.SERVICE_TO,
    from: config.CALLER_FROM,
    connection_id: app.id,
    ...(plain
      ? {}
      : {
          assistant: {
            id: assistantId,
            instructions: callerInstructions(caller, { silent, noKey, chat }),
            ...(silent || noKey || chat
              ? {}
              : { greeting: `Hi, this is Jordan testing the phone. My caller word is ${info.phrase}. Can you hear me? ${info.phrase}.` }),
          },
        }),
  };
  const out = await telnyx("POST", "/calls", body);
  const ccid = out?.data?.call_control_id || null;
  if (!ccid) throw new Error("Telnyx did not return a call_control_id for the caller");
  placedCallerLegs.add(ccid);
  return { callControlId: ccid, from: config.CALLER_FROM, to: config.SERVICE_TO, caller };
}

async function callerHangup(callControlId) {
  await telnyx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {});
  placedCallerLegs.delete(callControlId);
  return { ok: true };
}

// Start the same copy caller assistant again on a caller leg this process
// placed. Body is exactly {"assistant":{"id":"..."}} per the Voice API schema;
// no assistant settings or stored assistant are changed.
async function startCallerAssistant(callControlId) {
  const id = callerAssistantId();
  if (!id) {
    if (config.COPY) throw copyRules.refuse("copy caller assistant id missing; set SOFTPHONE_COPY_CALLER_ASSISTANT_ID");
    throw new Error("caller assistant id not found; set SOFTPHONE_CALLER_ASSISTANT_ID");
  }
  const out = await telnyx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/ai_assistant_start`, {
    assistant: { id },
  });
  return {
    ok: true,
    callControlId,
    assistantId: id,
    conversationId: out?.data?.conversation_id || out?.data?.conversationId || null,
  };
}

// Fallback when the caller AI did not press the menu key: send the digit from
// the script on the caller's own leg through the Voice API.
async function sendCallerDtmf(callControlId, digits = "1") {
  await telnyx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/send_dtmf`, { digits: String(digits) });
  return { ok: true };
}

async function callStatus(callControlId) {
  const out = await telnyx("GET", `/calls/${encodeURIComponent(callControlId)}`);
  const data = out?.data || {};
  const state = data.state ? String(data.state) : null;
  const alive = data.is_alive === true || ["active", "bridged", "answered", "ringing"].includes(state || "");
  return { callControlId, state, isAlive: alive, is_alive: data.is_alive ?? null };
}

async function listConversations(sinceMs) {
  const j = await telnyx("GET", "/ai/conversations?page[size]=100");
  return (j.data || [])
    .filter((c) => Date.parse(c.created_at || 0) >= sinceMs - 5000)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

async function readConversationMessages({ sinceMs }) {
  const rows = await listConversations(sinceMs);
  const inWindow = rows.filter((c) => Date.parse(c.created_at || 0) >= sinceMs - 5000);
  // Inbound: the caller AI dials from CALLER_FROM to SERVICE_TO. Outgoing: the
  // app dials SERVICE_TO -> CALLER_FROM, so the AI conversation metadata has
  // from = SERVICE_TO and to = CALLER_FROM (seen in r3-4 evidence).
  const inbound = inWindow.filter((c) => c.metadata?.from === config.CALLER_FROM && c.metadata?.to === config.SERVICE_TO);
  const outbound = inWindow.filter((c) => c.metadata?.from === config.SERVICE_TO && c.metadata?.to === config.CALLER_FROM);
  const matches = [...inbound, ...outbound].sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0));
  const conv = matches.length ? matches[matches.length - 1] : rows[rows.length - 1] || null;
  if (!conv) return { caller: [], conversationId: null, direction: "none" };
  const direction = inbound.includes(conv) ? "inbound" : outbound.includes(conv) ? "outbound" : "unknown";
  const j = await telnyx("GET", `/ai/conversations/${encodeURIComponent(conv.id)}/messages?page[size]=100`);
  return { caller: checks.normalizeMessages(j.data || []), conversationId: conv.id, direction };
}

// Several calls at once: "latest conversation" is wrong. Match the call
// control id carried in the conversation metadata instead.
function conversationCallControlId(conv) {
  const meta = conv?.metadata || {};
  return (
    meta.call_control_id ||
    meta.callControlId ||
    conv?.call_control_id ||
    meta?.call?.call_control_id ||
    null
  );
}

async function readConversationById(conversationId) {
  const j = await telnyx("GET", `/ai/conversations/${encodeURIComponent(conversationId)}/messages?page[size]=100`);
  return checks.normalizeMessages(j.data || []);
}

async function readConversationMessagesForCall({ callControlId, sinceMs } = {}) {
  const rows = await listConversations(sinceMs || 0);
  const wanted = String(callControlId || "");
  // A restarted caller assistant creates a new conversation on the same leg,
  // so several rows can match; the newest conversation is the live one.
  const matches = wanted ? rows.filter((c) => String(conversationCallControlId(c) || "") === wanted) : [];
  const match = matches.length
    ? matches.reduce((latest, c) =>
        Date.parse(c.created_at || 0) >= Date.parse(latest.created_at || 0) ? c : latest,
      )
    : null;
  if (!match) return { caller: [], conversationId: null, matchedBy: "none", metadata: null };
  return {
    caller: await readConversationById(match.id),
    conversationId: match.id,
    matchedBy: "call_control_id",
    metadata: match.metadata || null,
  };
}

async function listConversationsSince(sinceMs) {
  return (await listConversations(sinceMs))
    .map((c) => ({
      id: c.id,
      created_at: c.created_at,
      metadata: c.metadata || {},
      callControlId: conversationCallControlId(c),
    }));
}

module.exports = {
  telnyx,
  findCopyVoiceApp,
  copyAdminLogin,
  conversationCallControlId,
  readConversationById,
  readConversationMessagesForCall,
  listConversationsSince,
  inspectAccountActiveCalls,
  hangupTelnyxLeftovers,
  operatorLogin,
  appRequest,
  appState,
  placeInbound,
  callerHangup,
  startCallerAssistant,
  sendCallerDtmf,
  callStatus,
  readConversationMessages,
  callerAssistantId,
  callerInstructions,
};
