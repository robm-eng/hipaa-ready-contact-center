// Shared test context for local mode (fake Telnyx + stand-in relay + fixture
// or real app) and live mode. Keeps test scripts short and identical in both
// modes; all printing avoids secrets and full phone numbers.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const config = require("./config.cjs");
const checks = require("./checks.cjs");
const copyRules = require("./copy.cjs");
const { launchStaff } = require("./staff-browser.cjs");

const LOCAL_PASSWORD = process.env.SOFTPHONE_LOCAL_PASSWORD || "local-test-password";
const RELAY_SECRET_FILE = process.env.SOFTPHONE_RELAY_SECRET_FILE || "~/.config/contact-center/softphone-relay-secret";
function relaySecretFile() {
  if (config.COPY) {
    return process.env.SOFTPHONE_COPY_RELAY_SECRET_FILE || process.env.SOFTPHONE_RELAY_SECRET_FILE || RELAY_SECRET_FILE;
  }
  return RELAY_SECRET_FILE;
}
const DEFAULT_RELAY_URL = config.COPY ? copyRules.COPY_RELAY_URL : "https://audio-relay.example.com";

// Detailed live relay room read: keeps the failure reason for diagnostics
// (route, auth, timeout, fetch error) without ever printing the secret.
async function fetchLiveRelayRoomDetailed(roomId, baseOverride = null) {
  const started = Date.now();
  const base = String(baseOverride || process.env.SOFTPHONE_RELAY_URL || DEFAULT_RELAY_URL).trim().replace(/\/+$/, "");
  try {
    let secret = "";
    try {
      secret = fs.readFileSync(relaySecretFile(), "utf8").trim();
    } catch (error) {
      return { ok: false, room: null, status: 0, ms: Date.now() - started, base, error: `secret read failed: ${String(error?.message || error).slice(0, 100)}` };
    }
    if (!secret) return { ok: false, room: null, status: 0, ms: Date.now() - started, base, error: "secret file empty" };
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac("sha256", secret).update(`${ts}.`).digest("hex");
    const res = await fetch(`${base}/v1/rooms/${encodeURIComponent(roomId)}/stats`, {
      headers: { "x-cc-ts": String(ts), "x-cc-sig": sig },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      let body = "";
      try { body = (await res.text()).slice(0, 100); } catch {}
      return { ok: false, room: null, status: res.status, ms: Date.now() - started, base, error: `HTTP ${res.status}${body ? " " + body.replace(/\s+/g, " ") : ""}` };
    }
    const room = await res.json();
    return { ok: true, room, status: res.status, ms: Date.now() - started, base, error: null };
  } catch (error) {
    return {
      ok: false,
      room: null,
      status: 0,
      ms: Date.now() - started,
      base,
      error: `${error?.name || "Error"}: ${String(error?.message || error).slice(0, 120)}`,
    };
  }
}

async function fetchLiveRelayRoom(roomId) {
  const out = await fetchLiveRelayRoomDetailed(roomId);
  return out.ok ? out.room : null;
}

function envMode() {
  if (process.env.SOFTPHONE_LOCAL === "1") return "local";
  if (process.env.SOFTPHONE_FAKE_TELNYX_URL) return "local";
  return config.COPY ? "copy" : "live";
}

async function postJson(url, body, { timeoutMs = 15000, retries = 1 } = {}) {
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      let json = null;
      try {
        json = await res.json();
      } catch {}
      return { status: res.status, ok: res.ok, json: json || {} };
    } catch (error) {
      last = error;
      if (attempt < retries) await config.sleep(150);
    }
  }
  return { status: 0, ok: false, json: { error: String(last?.message || last).slice(0, 160) } };
}

async function getJson(url, { timeoutMs = 15000, retries = 1 } = {}) {
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
      let json = null;
      try {
        json = await res.json();
      } catch {}
      return { status: res.status, ok: res.ok, json: json || {} };
    } catch (error) {
      last = error;
      if (attempt < retries) await config.sleep(150);
    }
  }
  return { status: 0, ok: false, json: { error: String(last?.message || last).slice(0, 160) } };
}

function mergeFinishedSnapshot(state, finished) {
  if (!state?.snapshot || !finished || typeof finished !== "object") return state;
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

async function resetLocalServices() {
  const fake = process.env.SOFTPHONE_FAKE_TELNYX_URL;
  const relay = process.env.SOFTPHONE_RELAY_URL;
  const app = process.env.SOFTPHONE_APP_URL;
  for (const base of [fake, relay, app]) {
    if (!base) continue;
    await postJson(String(base).replace(/\/$/, "") + "/local/reset", {});
  }
}

function aggregateMetric(rooms, key) {
  const out = [];
  for (const room of Object.values(rooms || {})) {
    const arr = room?.metrics?.[key];
    if (Array.isArray(arr)) out.push(...arr);
  }
  return out;
}

function formatDelay(delay) {
  if (!delay) return "delay: not measured";
  const parts = [];
  if (delay.relay) {
    const r = delay.relay;
    const f = (s) => (s && s.median != null ? `${s.median}ms (p95 ${s.p95}ms, n=${s.n})` : "n/a");
    parts.push(`staff->relay ${f(r.staffToRelayMs)}`);
    parts.push(`staff->caller ${f(r.staffToCallerMs)}`);
    parts.push(`caller->staff ${f(r.callerToStaffMs)}`);
    parts.push(`relay queue ${f(r.relayQueueMs)}`);
  }
  if (delay.browser && delay.browser.jitter && delay.browser.jitter.n) {
    const j = delay.browser.jitter;
    const g = delay.browser.gaps;
    parts.push(`browser frames ${delay.browser.frames} gap median ${g.median}ms jitter median ${j.median}ms`);
  }
  if (delay.pingRttMs != null) parts.push(`ping rtt ${delay.pingRttMs}ms`);
  if (delay.toneRoundTripMs) parts.push(`click heard in ${delay.toneRoundTripMs.latencyMs}ms`);
  return "delay: " + (parts.join("; ") || "no samples");
}

// Optional running trace, so a test killed by its time limit still shows how
// far it got. Never holds secrets: only check labels and their details.
function trace(kind, label, detail) {
  if (!process.env.SOFTPHONE_TRACE) return;
  const text = detail == null ? "" : typeof detail === "string" ? detail : JSON.stringify(detail);
  try {
    fs.appendFileSync(process.env.SOFTPHONE_TRACE, `${new Date().toISOString()} ${kind} ${label} ${text.slice(0, 200)}\n`);
  } catch {}
}

function createContext(testDef) {
  const mode = envMode();
  const local = mode === "local";
  const isCopy = config.COPY;
  const appUrl = process.env.SOFTPHONE_APP_URL || (!local && isCopy ? copyRules.COPY_SITE_URL : "");
  const relayUrl = process.env.SOFTPHONE_RELAY_URL || (!local && isCopy ? copyRules.COPY_RELAY_URL : "");
  const fakeTelnyxUrl = process.env.SOFTPHONE_FAKE_TELNYX_URL || "";
  if (!appUrl) throw new Error("SOFTPHONE_APP_URL is required");
  if (local && (!relayUrl || !fakeTelnyxUrl)) {
    throw new Error("local mode needs SOFTPHONE_RELAY_URL and SOFTPHONE_FAKE_TELNYX_URL");
  }
  if (isCopy) {
    // Copy mode only ever targets the copy site/relay (loopback in local rehearsal).
    copyRules.assertCopyTargets({ siteUrl: appUrl, relayUrl, env: process.env });
    const quiet = copyRules.preCallRefusal({ env: process.env, requireGate: !local });
    if (quiet) throw config.refuse(quiet);
  }
  if (!local) {
    // Live/copy mode: each test refuses on its own unless its own gate is open.
    const gate = config.readGate();
    if (!gate.open) throw config.refuse(gate.reason);
    if (!process.env.TELNYX_API_KEY) throw new Error("TELNYX_API_KEY is not set in this process");
  }
  let nodeSession = null;
  const placedCallerCalls = new Set();

  const ctx = {
    test: testDef,
    id: testDef.id,
    mode,
    local,
    copy: isCopy,
    appUrl: appUrl.replace(/\/$/, ""),
    relayUrl: relayUrl.replace(/\/$/, ""),
    // Probe base can be pointed at a dead local address in rehearsals to
    // prove that unavailable probes are ignored, not treated as an outage.
    relayProbeBase: String(
      process.env.SOFTPHONE_RELAY_PROBE_URL ||
        (local ? relayUrl : process.env.SOFTPHONE_RELAY_URL || DEFAULT_RELAY_URL) ||
        "",
    ).trim().replace(/\/+$/, ""),
    fakeTelnyxUrl: fakeTelnyxUrl.replace(/\/$/, ""),
    problems: [],
    checks: [],
    details: {},
    staffs: [],
    cleanups: [],
    startedAt: Date.now(),

    check(cond, label, detail = null) {
      const ok = Boolean(cond);
      ctx.checks.push({ ok, label, detail: detail == null ? null : detail });
      trace(ok ? "ok" : "NOT OK", label, detail);
      if (!ok) ctx.problems.push(detail ? `${label} (${detail})` : label);
      return ok;
    },

    note(label, value) {
      ctx.checks.push({ ok: true, label, detail: value == null ? null : value });
      trace("note", label, value);
    },

    // Register a cleanup that runTest always runs in its finally, even when
    // the test timeout fires while run() is still waiting. A cleanup may
    // return { ok: false, error } to record a failed cleanup.
    onCleanup(fn, name = "") {
      if (typeof fn !== "function") return;
      ctx.cleanups.push({ name: String(name || `cleanup-${ctx.cleanups.length + 1}`), fn });
    },

    async runCleanups() {
      const results = [];
      for (const item of ctx.cleanups.splice(0)) {
        try {
          const value = await item.fn();
          const ok = value && typeof value === "object" && "ok" in value ? Boolean(value.ok) : true;
          results.push({ name: item.name, ok, detail: value == null ? null : value });
        } catch (error) {
          results.push({
            name: item.name,
            ok: false,
            error: String(error?.message || error).replace(/\s+/g, " ").slice(0, 200),
          });
        }
      }
      return results;
    },

    async waitFor(fn, { timeoutMs = 15000, intervalMs = 150, label = "condition" } = {}) {
      const started = Date.now();
      let lastError = null;
      let lastValue = null;
      while (Date.now() - started < timeoutMs) {
        try {
          const value = await fn();
          lastValue = value;
          if (value) return value;
        } catch (error) {
          lastError = error;
        }
        await config.sleep(intervalMs);
      }
      const why = lastError ? `: ${String(lastError.message || lastError).slice(0, 160)}` : "";
      throw new Error(`timeout waiting for ${label} after ${timeoutMs}ms${why}`);
    },

    async launchStaff(key, opts = {}) {
      const creds = isCopy ? require("./live/copy-people.cjs").staffCredentials(key) : null;
      if (isCopy && !creds) {
        throw config.refuse("copy staff logins missing; run node tools/softphone-tests/live/copy-people.cjs first");
      }
      const staff = await launchStaff({
        staff: key,
        appUrl: ctx.appUrl,
        live: !local,
        copy: isCopy,
        ...(creds ? { username: creds.username, password: creds.password } : {}),
        ...opts,
      });
      ctx.staffs.push(staff);
      return staff;
    },

    async appState(staff = ctx.staffs[0]) {
      let readProblem = null;
      if (staff && staff.page && !staff.page.isClosed()) {
        try {
          const res = await staff.page.evaluate(async () => {
            const readState = async (version) => {
              const r = await fetch("/api/state", {
                cache: "no-store",
                ...(version ? { headers: { "x-cc-page-version": version } } : {}),
                signal: AbortSignal.timeout(10000),
              });
              if (!r.ok) return { __status: r.status };
              return r.json();
            };
            let state = await readState(null);
            if (state?.reload === true && typeof state.pageVersion === "string" && state.pageVersion) {
              state = await readState(state.pageVersion);
            }
            try {
              const f = await fetch("/api/calls/finished", { cache: "no-store" });
              if (!f.ok) return state;
              const finished = await f.json();
              if (!state?.snapshot || !finished || typeof finished !== "object") return state;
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
            } catch {
              return state;
            }
          });
          if (res && !res.__status) return res;
          if (res && res.__status) readProblem = `/api/state status ${res.__status}`;
        } catch (error) {
          readProblem = `page read failed: ${String(error?.message || error).replace(/\s+/g, " ").trim().slice(0, 160)}`;
        }
      } else {
        readProblem = "no open staff page";
      }
      if (!local) throw new Error("cannot read app state: " + (readProblem || "page read failed"));
      // Local fixture fallback with a node login session.
      let fallbackProblem = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!nodeSession || attempt === 1) {
            nodeSession = await localLogin("sp_maya", { copy: isCopy });
          }
          const readState = async (version) => {
            const res = await fetch(ctx.appUrl + "/api/state", {
              headers: {
                cookie: nodeSession.cookie,
                ...(version ? { "x-cc-page-version": version } : {}),
              },
              cache: "no-store",
              signal: AbortSignal.timeout(10000),
            });
            if (!res.ok) return { status: res.status, json: null };
            return { status: res.status, json: await res.json() };
          };
          let got = await readState(null);
          if (got.status === 401) {
            nodeSession = null;
            fallbackProblem = "/api/state status 401";
            continue;
          }
          if (got.status === 200 && got.json?.reload === true && typeof got.json.pageVersion === "string" && got.json.pageVersion) {
            got = await readState(got.json.pageVersion);
          }
          if (got.status === 200 && got.json) {
            const state = got.json;
            const finishedRes = await fetch(ctx.appUrl + "/api/calls/finished", {
              headers: { cookie: nodeSession.cookie },
              cache: "no-store",
              signal: AbortSignal.timeout(10000),
            }).catch(() => null);
            if (finishedRes?.ok) {
              const finished = await finishedRes.json().catch(() => null);
              return mergeFinishedSnapshot(state, finished);
            }
            return state;
          }
          fallbackProblem = `/api/state status ${got.status}`;
        } catch (error) {
          fallbackProblem = `state fetch failed: ${String(error?.message || error).replace(/\s+/g, " ").trim().slice(0, 160)}`;
        }
      }
      const reasons = [];
      if (readProblem) reasons.push(readProblem);
      if (fallbackProblem && fallbackProblem !== readProblem) reasons.push("fallback: " + fallbackProblem);
      throw new Error("cannot read app state: " + (reasons.join("; ") || "no response"));
    },

    async fakeCalls() {
      if (!local) return null;
      const res = await getJson(ctx.fakeTelnyxUrl + "/local/calls");
      return res.ok ? res.json : null;
    },

    async fakeCallDetails(ccid) {
      if (!local) return null;
      const list = await ctx.fakeCalls();
      const summary = (list?.calls || []).find((c) => c.callControlId === ccid) || null;
      const got = await getJson(ctx.fakeTelnyxUrl + "/local/calls/" + encodeURIComponent(ccid) + "/received");
      const body = got.ok ? got.json : {};
      const frames = (body.frames || []).map((f) => ({ t: f.t, pcmu: Buffer.from(f.b64, "base64") }));
      return { summary, frames, clearEvents: body.clearEvents || [], streamOpenedAt: body.streamOpenedAt, clicks: body.clicks || [] };
    },

    async conversation(ccid) {
      if (!local) return null;
      const res = await getJson(ctx.fakeTelnyxUrl + "/local/calls/" + encodeURIComponent(ccid) + "/conversation", {
        timeoutMs: 190000,
      });
      if (!res.ok) return { data: [], error: "conversation_failed" };
      return { data: checks.normalizeMessages(res.json.data || []), error: res.json.error || null, raw: res.json };
    },

    async relayStats() {
      if (!local) return null;
      const res = await getJson(ctx.relayUrl + "/local/stats");
      return res.ok ? res.json : null;
    },

    async relayRoom(roomId) {
      if (!local) return fetchLiveRelayRoom(roomId);
      const stats = await ctx.relayStats();
      return stats?.rooms?.[roomId] || null;
    },

    async relayRoomProbe(roomId) {
      if (!local) return fetchLiveRelayRoomDetailed(roomId, ctx.relayProbeBase);
      const started = Date.now();
      const base = ctx.relayProbeBase || ctx.relayUrl;
      try {
        const res = await fetch(base + "/local/stats", {
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          return {
            ok: false,
            room: null,
            status: res.status,
            ms: Date.now() - started,
            base,
            error: `HTTP ${res.status}`,
          };
        }
        const stats = await res.json();
        const room = stats?.rooms?.[roomId] || null;
        return {
          ok: Boolean(room),
          room,
          status: res.status,
          ms: Date.now() - started,
          base,
          error: room ? null : "room not found in relay stats",
        };
      } catch (error) {
        return {
          ok: false,
          room: null,
          status: 0,
          ms: Date.now() - started,
          base,
          error: `${error?.name || "Error"}: ${String(error?.message || error).slice(0, 120)}`,
        };
      }
    },

    async sendCallerDtmf(ccid, digits = "1") {
      if (!ccid) throw new Error("sendCallerDtmf needs a call control id");
      if (local) return { ok: false, skipped: true };
      const liveOps = require("./live/live-ops.cjs");
      return liveOps.sendCallerDtmf(ccid, digits);
    },

    // Start the test caller's own assistant again on this test's caller leg.
    // Same Voice API path and body in local (fake Telnyx) and live/copy:
    // POST /v2/calls/{call_control_id}/actions/ai_assistant_start
    // {"assistant":{"id":"..."}}. The stored assistant is never changed.
    async startCallerAssistant(ccid) {
      if (!ccid) throw new Error("startCallerAssistant needs a call control id");
      const liveOps = require("./live/live-ops.cjs");
      const assistantId =
        liveOps.callerAssistantId() ||
        String(
          process.env.SOFTPHONE_COPY_CALLER_ASSISTANT_ID ||
            process.env.SOFTPHONE_CALLER_ASSISTANT_ID ||
            (local ? "assistant_local_copy" : ""),
        ).trim();
      if (!assistantId) throw new Error("caller assistant id missing");
      if (local) {
        const res = await postJson(
          ctx.fakeTelnyxUrl + "/v2/calls/" + encodeURIComponent(ccid) + "/actions/ai_assistant_start",
          { assistant: { id: assistantId } },
        );
        if (!res.ok) {
          const why = res.json?.errors?.[0]?.title || `status=${res.status}`;
          throw new Error(`fake ai_assistant_start failed: ${why}`);
        }
        return {
          ok: true,
          callControlId: ccid,
          assistantId,
          conversationId: res.json?.data?.conversation_id || null,
        };
      }
      return liveOps.startCallerAssistant(ccid);
    },

    preCallCheck() {
      if (!ctx.copy) return;
      const reason = copyRules.preCallRefusal({ env: process.env, requireGate: !local });
      if (reason) throw config.refuse(reason);
    },

    async placeInbound({ caller = "caller_a", from = config.CALLER_FROM, silent = false, plain = false, noKey = false, chat = false } = {}) {
      if (ctx.copy) {
        ctx.preCallCheck();
        copyRules.assertCopyNumber(from, "caller");
        copyRules.assertCopyNumber(config.SERVICE_TO, "service line");
      }
      let placed = null;
      if (local) {
        const res = await postJson(ctx.fakeTelnyxUrl + "/local/inbound", { from, to: config.SERVICE_TO, caller, silent, plain, noKey });
        if (!res.ok) throw new Error("fake inbound failed: " + (res.json.error || res.status));
        placed = res.json;
      } else {
        const liveOps = require("./live/live-ops.cjs");
        placed = await liveOps.placeInbound({ caller, from, appUrl: ctx.appUrl, silent, plain, noKey, chat });
      }
      if (placed?.callControlId) placedCallerCalls.add(placed.callControlId);
      return placed;
    },

    async callerHangup(ccid) {
      let result;
      if (local) {
        const res = await postJson(ctx.fakeTelnyxUrl + "/local/calls/" + encodeURIComponent(ccid) + "/hangup", {});
        if (!res.ok) throw new Error(`fake caller hangup failed: status=${res.status} ${JSON.stringify(res.json).slice(0, 160)}`);
        result = res.json;
      } else {
        const liveOps = require("./live/live-ops.cjs");
        result = await liveOps.callerHangup(ccid);
      }
      placedCallerCalls.delete(ccid);
      return result;
    },

    // Failed tests call this before closing browsers: hang up every caller leg
    // this context placed, whether it is ringing, waiting in a queue or talking.
    async hangupPlacedCallers() {
      const ids = [...placedCallerCalls];
      placedCallerCalls.clear();
      const results = [];
      for (const ccid of ids) {
        try {
          await ctx.callerHangup(ccid);
          results.push({ ccid, ok: true });
        } catch (error) {
          results.push({ ccid, ok: false, error: String(error?.message || error).slice(0, 120) });
        }
      }
      return results;
    },

    async dragCaller(ccid) {
      return ctx.fakeCallDetails(ccid);
    },

    // Loudness + transcript proof for both directions over a wall-clock window.
    async verifySound({ staff, ccid, staffKey, callerKey, fromMs, toMs, timeoutMs = 8000, minWords = 2, acceptAnyCallerSpeech = false }) {
      const staffInfo = config.STAFF[staffKey];
      const callerInfo = config.CALLERS[callerKey] || config.CALLERS.caller_a;
      const callerSpeechHit = (text) =>
        acceptAnyCallerSpeech ? checks.clearSpeech(text, { minWords: 3 }) : checks.markerHits(text, callerInfo.phrase, { minWords });
      if (local) {
        let playback = null;
        let callerReceived = null;
        await ctx.waitFor(
          async () => {
            await staff.drain();
            const details = await ctx.fakeCallDetails(ccid);
            const inWindow = details.frames.filter((f) => f.t >= fromMs && f.t <= toMs);
            const chunks = staff.chunks.filter((c) => c.t + (c.samples.length / c.rate) * 1000 >= fromMs && c.t <= toMs);
            if (inWindow.length < 150 || chunks.length < 20) return false;
            return true;
          },
          { timeoutMs, intervalMs: 250, label: "both audio directions to flow" },
        );
        const details = await ctx.fakeCallDetails(ccid);
        const frameLoud = checks.framesLoudness(details.frames, { fromMs, toMs });
        const frameTx = checks.transcribeFramesWindow(details.frames, fromMs, toMs);
        const frameHits = checks.markerHits(frameTx.text, staffInfo.marker, { minWords });
        const play = checks.analyzePlaybackWindow(staff.chunks, fromMs, toMs);
        const playHits = callerSpeechHit(play.text);
        const callerLabel = acceptAnyCallerSpeech ? "staff heard clear caller speech by transcript" : "staff heard the caller phrase by transcript";
        ctx.note(
          "staff heard caller (transcript)",
          { text: play.text.slice(0, 160), hits: playHits.hits, maxDb: play.loudness.maxDb },
        );
        ctx.note(
          "caller heard staff (transcript)",
          { text: frameTx.text.slice(0, 160), hits: frameHits.hits, maxDb: frameLoud.maxDb },
        );
        ctx.check(checks.isAudible(play.loudness), "staff playback is audible", `maxDb=${play.loudness.maxDb}`);
        ctx.check(checks.isAudible(frameLoud), "caller received audio is audible", `maxDb=${frameLoud.maxDb}`);
        ctx.check(play.transcriptOk, "staff playback transcribed", play.error || "");
        ctx.check(frameTx.ok, "caller received audio transcribed", frameTx.error || "");
        ctx.check(playHits.ok, callerLabel, `heard: ${play.text.slice(0, 120)}`);
        ctx.check(frameHits.ok, "caller heard the staff phrase by transcript", `heard: ${frameTx.text.slice(0, 120)}`);
        return {
          staffHeard: { maxDb: play.loudness.maxDb, text: play.text.slice(0, 200), hits: playHits.hits, segments: play.segments },
          callerHeard: { maxDb: frameLoud.maxDb, text: frameTx.text.slice(0, 200), hits: frameHits.hits, segments: frameTx.segments },
        };
      }
      // Live: staff playback tap for what the staff heard. What the caller
      // heard is checked after the call from the AI transcript.
      await staff.drain();
      const play = checks.analyzePlaybackWindow(staff.chunks, fromMs, toMs);
      const playHits = callerSpeechHit(play.text);
      const callerLabel = acceptAnyCallerSpeech ? "staff heard clear caller speech by transcript" : "staff heard the caller phrase by transcript";
      ctx.note("staff heard caller (transcript)", { text: play.text.slice(0, 160), hits: playHits.hits, maxDb: play.loudness.maxDb });
      ctx.check(checks.isAudible(play.loudness), "staff playback is audible", `maxDb=${play.loudness.maxDb}`);
      ctx.check(play.transcriptOk, "staff playback transcribed", play.error || "");
      ctx.check(playHits.ok, callerLabel, `heard: ${play.text.slice(0, 120)}`);
      return {
        staffHeard: { maxDb: play.loudness.maxDb, text: play.text.slice(0, 200), hits: playHits.hits, segments: play.segments },
        callerHeard: { pending: true },
      };
    },

    // Live only: what the caller AI heard from staff, read from its own
    // conversation transcript. Polls up to timeoutMs after the call because
    // transcript messages can arrive a few seconds late.
    async verifyCallerHeard({ staffKey, fromMs, toMs, timeoutMs = 30000, ccid = null, minWords = 2 }) {
      if (local) return null;
      const staffInfo = config.STAFF[staffKey];
      const liveOps = require("./live/live-ops.cjs");
      const deadline = Date.now() + timeoutMs;
      let msgs = { caller: [], conversationId: null, direction: "unknown" };
      let callerText = "";
      let callerHits = { ok: false, hits: [] };
      do {
        if (ccid) {
          const matched = await liveOps.readConversationMessagesForCall({ callControlId: ccid, sinceMs: ctx.startedAt });
          if (matched.conversationId) {
            msgs = { caller: matched.caller, conversationId: matched.conversationId, direction: "matched_by_call_control_id" };
          } else {
            msgs = await liveOps.readConversationMessages({ appUrl: ctx.appUrl, sinceMs: ctx.startedAt });
          }
        } else {
          msgs = await liveOps.readConversationMessages({ appUrl: ctx.appUrl, sinceMs: ctx.startedAt });
        }
        const callerMsgs = checks.messagesInWindow(msgs.caller, { fromMs, toMs, role: "user" });
        callerText = callerMsgs.map((m) => m.text).join(" ");
        callerHits = checks.markerHits(callerText, staffInfo.marker, { minWords });
        if (callerHits.ok) break;
        await config.sleep(1000);
      } while (Date.now() < deadline);
      ctx.note("caller transcript conversation", { conversationId: msgs.conversationId, direction: msgs.direction });
      ctx.note("caller heard staff (transcript)", { text: callerText.slice(0, 160), hits: callerHits.hits });
      ctx.check(callerHits.ok, "caller heard the staff phrase by transcript", `heard: ${callerText.slice(0, 120)}`);
      return { text: callerText.slice(0, 200), hits: callerHits.hits, conversationDirection: msgs.direction };
    },

    // Live only: prove the caller AI's own transcript has none of the staff
    // marker words in a window when staff audio must not reach the caller
    // (muted or held). Polls up to timeoutMs and fails early if a marker hit
    // appears.
    async verifyCallerQuiet({ staffKey, fromMs, toMs, clickAtMs = null, timeoutMs = 6000 }) {
      if (local) return null;
      const staffInfo = config.STAFF[staffKey];
      const liveOps = require("./live/live-ops.cjs");
      const deadline = Date.now() + timeoutMs;
      let msgs = { caller: [], conversationId: null, direction: "unknown" };
      let text = "";
      let hits = { ok: false, hits: [] };
      do {
        msgs = await liveOps.readConversationMessages({ appUrl: ctx.appUrl, sinceMs: ctx.startedAt });
        const inWindow = checks
          .messagesInWindow(msgs.caller, { fromMs, toMs, role: "user" })
          .filter((m) => !checks.cutOffByClick(m, clickAtMs, staffInfo.marker));
        text = inWindow.map((m) => m.text).join(" ");
        hits = checks.markerHits(text, staffInfo.marker);
        if (hits.ok) break;
        await config.sleep(1000);
      } while (Date.now() < deadline);
      ctx.note("caller transcript in quiet window", { conversationId: msgs.conversationId, text: text.slice(0, 160), hits: hits.hits });
      ctx.check(Boolean(msgs.conversationId), "Caller conversation transcript exists for the quiet window");
      ctx.check(!hits.ok, "Caller did not hear the staff phrase in the quiet window", `heard: ${text.slice(0, 120)}`);
      return { text: text.slice(0, 200), hits: hits.hits, conversationId: msgs.conversationId };
    },

    // Local only: briefly stop caller speech and inject a 100 ms click on the
    // caller leg, then time how long until it is heard in the staff browser's
    // playback. Proves the round trip through relay + browser audio.
    async measureClickDelay({ staff, ccid, settleMs = 500 }) {
      if (!local || !ccid) return null;
      try {
        const base = ctx.fakeTelnyxUrl + "/local/calls/" + encodeURIComponent(ccid);
        await postJson(base + "/pause", {});
        await config.sleep(settleMs);
        await staff.drain();
        const res = await postJson(base + "/click", { ms: 100 });
        const requestedAt = Number(res.json.requestedAt) || Date.now();
        let found = null;
        try {
          await ctx.waitFor(
            async () => {
              await staff.drain();
              const out = checks.findClickOnset(staff.chunks, requestedAt, { searchMs: 2500, thresholdDb: -32 });
              if (out.found && out.latencyMs >= -20) {
                found = out;
                return true;
              }
              return false;
            },
            { timeoutMs: 4500, intervalMs: 150, label: "click heard in staff playback" },
          );
        } catch {}
        await postJson(base + "/resume", {});
        if (!found) return null;
        ctx.details.clickDelay = { latencyMs: found.latencyMs, db: found.db };
        return ctx.details.clickDelay;
      } catch {
        return null;
      }
    },

    async delayReport(staffs = ctx.staffs, { roomIds = [] } = {}) {
      const out = { mode, relay: null, browser: null, pingRttMs: null };
      if (local) {
        const rs = await ctx.relayStats();
        const rooms = rs?.rooms || {};
        const picked = roomIds.length ? Object.fromEntries(roomIds.filter((id) => rooms[id]).map((id) => [id, rooms[id]])) : rooms;
        const staffToRelayMs = checks.stats(aggregateMetric(picked, "browserToRelayMs"));
        const relayQueueMs = checks.stats(aggregateMetric(picked, "relayQueueMs"));
        const staffToCallerMs = checks.stats(aggregateMetric(picked, "toTelnyxTotalMs"));
        const callerToStaffMs = checks.stats(aggregateMetric(picked, "relayToBrowserMs"));
        out.relay = { staffToRelayMs, relayQueueMs, staffToCallerMs, callerToStaffMs };
      }
      const staff = staffs.find(Boolean);
      if (staff) {
        await staff.drain();
        const ws = checks.wsArrivalStats(staff.wsLog);
        out.browser = { frames: ws.n, clockDelta: ws.clockDelta, jitter: ws.jitter, gaps: ws.gaps };
        const rtts = [];
        for (let i = 0; i < 3; i++) {
          const rtt = await staff.ping(2000);
          if (Number.isFinite(rtt)) rtts.push(rtt);
          await config.sleep(60);
        }
        if (rtts.length) out.pingRttMs = checks.stats(rtts).median;
      }
      if (ctx.details.clickDelay) {
        out.toneRoundTripMs = ctx.details.clickDelay;
      }
      ctx.details.delay = out;
      return out;
    },

    async noOpenLines({ staffs = ctx.staffs, accountWaitMs = 30000 } = {}) {
      await Promise.all(staffs.map((s) => s.drain().catch(() => {})));
      let state = null;
      try {
        const states = [];
        for (const staff of staffs.length ? staffs : [undefined]) {
          states.push(await ctx.appState(staff));
        }
        state = states[0] || null;
        if (state && states.length > 1) {
          const merge = (key) => {
            const byId = new Map();
            for (const item of states) {
              for (const row of item?.snapshot?.[key] || []) {
                if (row && row.id != null) byId.set(row.id, row);
              }
            }
            return [...byId.values()];
          };
          state = {
            ...state,
            snapshot: {
              ...state.snapshot,
              calls: merge("calls"),
              legs: merge("legs"),
              callbacks: merge("callbacks"),
              agents: merge("agents"),
            },
          };
        }
      } catch (error) {
        return { ok: false, problems: ["could not read app state: " + String(error.message || error).slice(0, 120)] };
      }
      const fake = local ? await ctx.fakeCalls() : null;
      const rs = local ? await ctx.relayStats() : null;
      const problems = [];
      const base = checks.checkCleanEnd({
        state,
        fake,
        relayRoom: null,
        // Live mode: the runner stops the app test-run after the child exits,
        // so the child cannot check test-mode-off itself.
        ignoreTestMode: !local || process.env.SOFTPHONE_LOCAL_HARNESS_TEST_RUN === "1",
      });
      problems.push(...base.problems);
      if (rs && rs.rooms) {
        for (const [roomId, room] of Object.entries(rs.rooms)) {
          // Staff notice rooms are persistent, notice-only sockets with no audio.
          if (room?.noticeOnly || String(roomId).startsWith("staff.")) continue;
          const res = checks.checkCleanEnd({ state: null, fake: null, relayRoom: room });
          for (const p of res.problems) problems.push(`relay room ${roomId.slice(0, 12)}: ${p}`);
          if (!room.ended) problems.push(`relay room ${roomId.slice(0, 12)} never ended`);
        }
      }
      // Live: never report 0 open lines from app state alone. Wait up to 30 s
      // for the Telnyx account's own active_calls check to report 0.
      let account = null;
      if (!local) {
        const liveOps = require("./live/live-ops.cjs");
        const deadline = Date.now() + accountWaitMs;
        for (;;) {
          try {
            account = await liveOps.inspectAccountActiveCalls();
          } catch (error) {
            account = { ok: false, totalActive: null, checked: [], error: String(error.message || error).slice(0, 160) };
          }
          if (account.ok && account.totalActive === 0) break;
          const left = deadline - Date.now();
          if (left <= 0) break;
          await config.sleep(Math.min(1500, left));
        }
        if (!(account.ok && account.totalActive === 0)) {
          const detail = account.error
            ? account.error
            : `active=${account.totalActive} ${(account.checked || []).map((c) => `${c.label}:${c.error ? c.error : c.count}`).join(",")}`;
          problems.push(`Telnyx account active calls not 0: ${detail}`);
        }
      }
      return {
        ok: problems.length === 0,
        problems,
        account: account ? { ok: account.ok, totalActive: account.totalActive, checked: account.checked, error: account.error || null } : null,
      };
    },

    // Version 1 checks: buttons for later versions (hold/keypad/transfer/
    // callback) must stay hidden in softphone mode. Mute/Unmute passed its
    // version 2 local rehearsal, so it is allowed.
    async checkV1Buttons(staff, where = "") {
      let buttons = [];
      try {
        buttons = await staff.page.getByRole("button").evaluateAll((nodes) =>
          nodes.map((node) => ({
            label: String(node.innerText || "").trim(),
            section: String(node.closest("section")?.querySelector("h2")?.textContent || "").trim(),
          })),
        );
      } catch {}
      const forbidden = buttons
        .filter(({ label, section }) => {
          // "Call back" on a waiting callback row in the Callbacks list is
          // allowed; "Call back" elsewhere would be a later-version control.
          if (/^call back$/i.test(label) && /^callbacks$/i.test(section)) return false;
          return /^(hold|resume|keypad|send tones|transfer|consult|complete transfer|cancel consult|call back|start callback)$/i.test(label);
        })
        .map(({ label }) => String(label || "").trim());
      ctx.check(forbidden.length === 0, `Only version 1 buttons are shown${where ? " " + where : ""}`, forbidden.join(", "));
    },

    // Version 1 check: no Telnyx key or reusable relay token kept in the page.
    async browserSecrets(staff) {
      const problems = [];
      let dump = null;
      try {
        dump = await staff.page.evaluate(() => {
          const store = {};
          for (let i = 0; i < localStorage.length; i += 1) {
            const k = localStorage.key(i);
            store["local:" + k] = String(localStorage.getItem(k) || "");
          }
          for (let i = 0; i < sessionStorage.length; i += 1) {
            const k = sessionStorage.key(i);
            store["session:" + k] = String(sessionStorage.getItem(k) || "");
          }
          return { store, cookie: document.cookie || "", href: location.href };
        });
      } catch (error) {
        return { ok: false, problems: ["could not read browser storage"] };
      }
      const entries = Object.entries(dump.store || {});
      for (const [key, value] of entries) {
        if (/token|jwt|api[_-]?key|telnyx|secret/i.test(key)) problems.push(`storage key looks secret: ${key}`);
        if (/^KEY[0-9A-Fa-f]{20,}/.test(value) || /TELNYX_API_KEY/.test(value)) problems.push(`API key found in storage: ${key}`);
        if (value.length > 90 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) problems.push(`long signed token found in storage: ${key}`);
      }
      if (/token=|key=|jwt=/i.test(dump.href || "")) problems.push("token in page URL");
      const cookieNames = String(dump.cookie || "")
        .split(";")
        .map((p) => p.split("=")[0].trim())
        .filter(Boolean);
      for (const name of cookieNames) {
        if (/token|jwt|telnyx/i.test(name)) problems.push(`suspicious cookie: ${name}`);
      }
      return { ok: problems.length === 0, problems, storageKeys: entries.map(([k]) => k), cookies: cookieNames };
    },

    async close() {
      await Promise.all(ctx.staffs.map((s) => s.close().catch(() => {})));
    },
  };
  return ctx;
}

async function localLogin(username, { copy = false } = {}) {
  let loginPath = "/api/auth/login";
  let body = { username, password: LOCAL_PASSWORD };
  if (copy) {
    const key =
      Object.keys(config.STAFF).find(
        (k) => config.STAFF[k].username === username || config.STAFF[k].agentId === username || k === username,
      ) || "maya";
    const creds = require("./live/copy-people.cjs").staffCredentials(key);
    if (!creds) throw new Error("copy people credentials missing");
    loginPath = "/api/auth/sign-in";
    body = { username: creds.username, password: creds.password };
  }
  const res = await fetch((process.env.SOFTPHONE_APP_URL || "").replace(/\/$/, "") + loginPath, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error("local login failed");
  const setCookie = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  const raw = (setCookie[0] || "").split(";")[0];
  return { cookie: raw };
}

async function copyStartSession(ctx, def) {
  const planned = Math.max(1, Number(def.calls || config.testById(def.id)?.calls || 1));
  const blocked = copyRules.preCallRefusal({ env: process.env, requireGate: !ctx.local });
  if (blocked) throw config.refuse(blocked);
  if (!ctx.local || (process.env.SOFTPHONE_TELNYX_API_BASE && process.env.TELNYX_API_KEY)) {
    const liveOps = require("./live/live-ops.cjs");
    const active = await liveOps.inspectAccountActiveCalls();
    if (!active.ok || active.totalActive > 0) {
      const detail = (active.checked || []).map((c) => `${c.label}:${c.error || c.count}`).join(", ").slice(0, 300);
      throw config.refuse(`copy refused: lines are not clear (${active.totalActive} active; ${detail})`);
    }
    ctx.details.activeCallsBefore = { totalActive: 0, checked: (active.checked || []).length };
  }
  const file = copyRules.copyLedgerPath();
  const ledger = copyRules.loadLedger(file);
  const runId = `${def.id}-${Date.now()}-${process.pid}`;
  const ids = copyRules.reserveLedger(ledger, { runId, testId: def.id, count: planned });
  copyRules.saveLedger(ledger, file);
  ctx.copySession = { file, runId, ids, startedAt: Date.now(), planned };
  ctx.note("copy ledger reserved", { calls: ids.length, planned, run: path.basename(file) });
}

function copyFinishSession(ctx, result) {
  if (!ctx?.copySession) return null;
  const session = ctx.copySession;
  try {
    const ledger = copyRules.loadLedger(session.file);
    const elapsedSec = Math.max(0, (Date.now() - session.startedAt) / 1000);
    copyRules.settleLedgerEntries(ledger, session.ids, { seconds: elapsedSec, ok: Boolean(result?.ok), note: result?.ok ? "passed" : "failed" });
    copyRules.finishLedgerRun(ledger, session.runId, { ok: Boolean(result?.ok) });
    copyRules.saveLedger(ledger, session.file);
    const usage = copyRules.ledgerUsage(ledger);
    const summary = { calls: usage.calls, seconds: usage.seconds, dollars: Number(usage.dollars.toFixed(2)) };
    if (result?.details) result.details.ledger = summary;
    return summary;
  } catch (error) {
    if (result?.details) result.details.ledgerSettleError = String(error?.message || error).slice(0, 160);
    return null;
  }
}

async function runTest(def) {
  const started = Date.now();
  let ctx = null;
  let result = null;
  try {
    ctx = createContext(def);
    if (ctx.copy) await copyStartSession(ctx, def);
    const maxMs = (def.maxSeconds || 110) * 1000;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`test timed out after ${def.maxSeconds || 110}s`)), maxMs);
      timer.unref?.();
    });
    try {
      await Promise.race([def.run(ctx), timeout]);
    } finally {
      clearTimeout(timer);
    }
    result = {
      id: def.id,
      mode: ctx.mode,
      ok: !ctx.neutral && ctx.problems.length === 0,
      neutral: ctx.neutral || null,
      problems: ctx.problems,
      checks: ctx.checks,
      details: ctx.details,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const problems = ctx ? [...ctx.problems, String(error.message || error)] : [String(error.message || error)];
    result = {
      id: def.id,
      mode: ctx ? ctx.mode : envMode(),
      ok: false,
      problems,
      checks: ctx ? ctx.checks : [],
      details: ctx ? ctx.details : {},
      durationMs: Date.now() - started,
    };
  } finally {
    if (ctx) {
      try {
        const cleanups = await ctx.runCleanups();
        if (result?.details) result.details.cleanups = cleanups;
        const failed = cleanups.filter((item) => !item.ok);
        if (failed.length && result) {
          const why = failed
            .map((item) => `${item.name}: ${item.error || item.detail?.error || JSON.stringify(item.detail || null)}`)
            .join("; ")
            .slice(0, 300);
          result.ok = false;
          result.problems = [...(result.problems || []), "cleanup failed: " + why];
        }
      } catch (error) {
        if (result) {
          result.ok = false;
          result.problems = [
            ...(result.problems || []),
            "cleanup error: " + String(error?.message || error).slice(0, 200),
          ];
        }
      }
    }
    if (ctx && !result?.ok) {
      try {
        const hungUpCallers = await ctx.hangupPlacedCallers();
        if (result?.details) result.details.hungUpCallers = hungUpCallers;
      } catch {}
    }
    if (ctx) await ctx.close().catch(() => {});
    if (ctx?.copy) {
      const ledger = copyFinishSession(ctx, result);
      if (ledger && result?.details) {
        result.details.copyLedger = ledger;
      }
      if (result && result.details) {
        try {
          result.details.copyEvidenceFile = copyRules.writeCopyEvidence(copyRules.copyEvidenceDir(), def.id, result);
        } catch (error) {
          result.details.copyEvidenceError = String(error?.message || error).slice(0, 160);
        }
      }
    }
  }
  trace("done", "browsers closed", null);
  if (result?.details?.copyEvidenceFile) console.log(`copy evidence: ${result.details.copyEvidenceFile}`);
  printResult(result);
  process.exitCode = result.neutral || result.ok ? 0 : 1;
  // A browser that never closed must not keep this process alive; the empty
  // write returns once the result line above has been flushed.
  process.stdout.write("", () => setTimeout(() => process.exit(process.exitCode), 1500));
  return result;
}

function printResult(result) {
  const label = result.neutral ? result.neutral : result.ok ? "PASS" : "FAIL";
  console.log(`[${result.id}] ${label} in ${(result.durationMs / 1000).toFixed(1)}s (${result.mode})`);
  for (const c of result.checks || []) {
    if (!c.ok || process.env.SOFTPHONE_VERBOSE === "1") {
      console.log(`  ${c.ok ? "ok" : "NOT OK"}: ${c.label}${c.detail ? " — " + (typeof c.detail === "string" ? c.detail : JSON.stringify(c.detail)) : ""}`);
    }
  }
  if (result.details?.delay) console.log("  " + formatDelay(result.details.delay));
  for (const p of result.problems || []) console.log(`  problem: ${p}`);
  console.log("SOFTPHONE_RESULT " + JSON.stringify(result));
}

module.exports = {
  createContext,
  runTest,
  resetLocalServices,
  formatDelay,
  envMode,
  postJson,
  getJson,
};
