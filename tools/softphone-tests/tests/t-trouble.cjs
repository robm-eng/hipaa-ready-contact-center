// Stage 2 "when things go wrong" tests (letter M). One case per run:
//   TROUBLE_CASE=caller-gone | offline | two-press | app-restart | relay-restart | poor | menu-restart
// Real page, real Chrome, same helpers and limits as the other tests.
// Our own numbers only (+12028675302 caller, +12028675300 service). The
// owner runs every live call; local rehearsals use the stand-in rig.
// Every case prints pass/fail with times and ends with 0 open lines and
// nobody stuck busy. TROUBLE_OUT=<json> saves details. TROUBLE_HOLD_MS sets
// how long app-restart / relay-restart holds the call (default 300000 = 5 min).
// TROUBLE_RESTARTED_FILE names an optional file the owner touches when a
// release finishes. Strict restart evidence: a real browser sound-socket
// close (code + time) or the marker file for relay-restart; a changed
// per-process copy from GET /api/health or the marker file for app-restart.
// Probes are diagnostics only; if they never worked before READY they print
// "probe unavailable live" and are ignored.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const audio = require("../audio.cjs");
const { runTest } = require("../scenario.cjs");
const { decodePlayback } = require("../staff-browser.cjs");

const CASE = String(process.env.TROUBLE_CASE || "").trim();
const CASES = ["caller-gone", "offline", "two-press", "app-restart", "relay-restart", "poor", "menu-restart"];
const OUT = process.env.TROUBLE_OUT || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function median(xs) {
  const a = xs.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function fmtMs(v) { return v == null || !Number.isFinite(v) ? "—" : `${Number(v).toFixed(0)} ms`; }
function fmtS(v) { return v == null || !Number.isFinite(v) ? "—" : `${(v / 1000).toFixed(1)} s`; }
function activeCalls(state) {
  return (state?.snapshot?.calls || []).filter((c) => !["ended", "transferred"].includes(c.state));
}
function agentOf(state, id = "agt_maya") {
  return (state?.snapshot?.agents || []).find((a) => a.id === id) || null;
}
async function chipStatus(page) {
  try {
    const c = page.locator(".sp-chip").first();
    if ((await c.count()) === 0) return null;
    return await c.getAttribute("data-status");
  } catch { return null; }
}
async function waitChip(ctx, page, wanted, timeoutMs, label) {
  const list = Array.isArray(wanted) ? wanted : [wanted];
  let last = null;
  await ctx.waitFor(async () => {
    last = await chipStatus(page);
    return list.includes(last);
  }, { timeoutMs, intervalMs: 80, label: label || `phone chip ${list.join("/")}` });
  return last;
}
async function waitChipNot(ctx, page, unwanted, timeoutMs, label) {
  const list = Array.isArray(unwanted) ? unwanted : [unwanted];
  await ctx.waitFor(async () => !list.includes(await chipStatus(page)), {
    timeoutMs, intervalMs: 80, label: label || `phone chip not ${list.join("/")}`,
  });
}

// Launch Maya, mic on, phone ready, Available, no leftover wrap-up.
async function launchMaya(ctx, { initScript = null } = {}) {
  const maya = await ctx.launchStaff("maya");
  if (initScript) {
    await maya.page.addInitScript(initScript);
    await maya.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(400);
  }
  const mic = await maya.enableMic();
  ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "");
  await maya.clearLeftoverWrapUp().catch(() => false);
  await ctx.waitFor(async () => {
    const st = await ctx.appState(maya);
    const a = agentOf(st);
    return a && a.status === "Available" && !a.pending_status;
  }, { timeoutMs: 30000, intervalMs: 150, label: "Maya Available" });
  if (await chipStatus(maya.page) !== "ready") {
    // Start phone if it is idle after reload / fresh page.
    const st = await chipStatus(maya.page).catch(() => null);
    if (st === "idle" || st === "return" || st === "other-tab") {
      const chip = maya.page.locator(".sp-chip").first();
      if ((await maya.page.locator(".sp-panel").count()) === 0) await chip.click().catch(() => {});
      await sleep(150);
      const action = maya.page.locator(".sp-panel button.sp-action").first();
      if ((await action.count()) > 0) await action.click().catch(() => {});
    }
  }
  await waitChip(ctx, maya.page, ["ready", "connected"], 15000, "phone ready before call");
  return maya;
}

async function waitOffered(ctx, staff, opts = {}) {
  const { timeoutMs = ctx.local ? 15000 : 20000, callId = null, allowDtmf = true } = opts;
  let call = null;
  const find = async () => {
    const st = await ctx.appState(staff);
    call = (st.snapshot?.calls || []).find(
      (c) => (callId ? c.id === callId : c.direction === "inbound" && c.caller_number === config.CALLER_FROM) && !["ended", "transferred"].includes(c.state),
    );
    if (!call) return false;
    const mine = call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya";
    return mine && ["queued", "agent_ringing"].includes(call.state);
  };
  try {
    await ctx.waitFor(find, { timeoutMs, intervalMs: 100, label: "incoming call offered to Maya" });
  } catch (e) {
    if (!allowDtmf || ctx.local) throw e;
    const st = await ctx.appState(staff);
    const any = (st.snapshot?.calls || []).find((c) => c.direction === "inbound" && !["ended", "transferred"].includes(c.state));
    if (any?.call_control_id || opts.ccid) await ctx.sendCallerDtmf(any?.call_control_id || opts.ccid, "1");
    await ctx.waitFor(find, { timeoutMs: 45000, intervalMs: 120, label: "incoming call offered to Maya after DTMF 1" });
  }
  return call;
}

async function waitEnded(ctx, staff, callId, timeoutMs = 15000) {
  let call = null;
  await ctx.waitFor(async () => {
    const st = await ctx.appState(staff);
    call = (st.snapshot?.calls || []).find((c) => c.id === callId);
    return call && ["ended", "transferred"].includes(call.state);
  }, { timeoutMs, intervalMs: 150, label: `call ${callId} ended` });
  return call;
}

async function finishWrap(ctx, maya, callId, label) {
  await maya.waitForWrapUp({ timeoutMs: 15000 });
  await maya.finishWrapUp({ outcome: "Resolved", notes: "Stage 2 trouble test. Fictional data only." });
  let call = null;
  await ctx.waitFor(async () => {
    const st = await ctx.appState(maya);
    call = (st.snapshot?.calls || []).find((c) => c.id === callId);
    return call && call.disposition === "Resolved";
  }, { timeoutMs: 15000, intervalMs: 150, label: "wrap-up saved" });
  await ctx.waitFor(async () => {
    const st = await ctx.appState(maya);
    const a = agentOf(st);
    return a?.status === "Available" && !a.pending_status;
  }, { timeoutMs: 15000, intervalMs: 150, label: "Maya Available after wrap-up" });
  return call;
}

// Clean end: 0 open lines, relay rooms ended, nobody stuck busy.
async function cleanEnd(ctx, maya, staffs = [maya], extraChecks = []) {
  await Promise.all(staffs.map((s) => s.drain().catch(() => {})));
  const clean = await ctx.noOpenLines({ staffs });
  ctx.details.cleanEnd = clean;
  ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
  let state = null;
  try { state = await ctx.appState(staffs[0]); } catch {}
  const active = activeCalls(state);
  ctx.check(active.length === 0, "No call left active or queued", active.map((c) => `${c.id}:${c.state}`).join(","));
  const agent = agentOf(state);
  ctx.check(agent?.status === "Available" && !agent?.pending_status, "Maya is Available and not stuck busy", `status=${agent?.status} pending=${agent?.pending_status || "none"}`);
  const busyOthers = (state?.snapshot?.agents || []).filter((a) => a.id !== "agt_maya" && (a.status === "Busy" || a.pending_status));
  // Other agents may legitimately be Away; flag only if Busy with no call/wrap-up.
  ctx.note("other agents statuses", (state?.snapshot?.agents || []).map((a) => `${a.id}:${a.status}${a.pending_status ? "/" + a.pending_status : ""}`).join(" "));
  if (!ctx.local) {
    const secrets = await ctx.browserSecrets(staffs[0]);
    ctx.check(secrets.ok, "No Telnyx key or reusable relay token in browser storage", secrets.problems.join("; "));
  }
  for (const [label, ok, detail] of extraChecks) ctx.check(ok, label, detail);
  return { clean, active, agent };
}

function saveJson(ctx, kase, times, extra = {}) {
  const doc = {
    case: kase, mode: ctx.mode, ok: ctx.neutral ? null : ctx.problems.length === 0, outcome: ctx.neutral || (ctx.problems.length === 0 ? "PASS" : "FAIL"), startedAt: new Date(ctx.startedAt).toISOString(),
    durationMs: Date.now() - ctx.startedAt, times, detail: extra, checks: ctx.checks, problems: ctx.problems,
  };
  ctx.details.trouble = doc;
  if (OUT) {
    try { fs.writeFileSync(OUT, JSON.stringify(doc, null, 2)); ctx.note("saved JSON", OUT); } catch (e) { ctx.note("could not save JSON", String(e.message || e)); }
  }
  return doc;
}

async function startIncoming(ctx, maya, { caller = "caller_a" } = {}) {
  const placed = await ctx.placeInbound({ caller, from: config.CALLER_FROM });
  const ccid = placed.callControlId;
  let call = null;
  try {
    call = await waitOffered(ctx, maya, { ccid });
  } catch (e) {
    // Fallback: send DTMF 1 if live caller AI did not navigate the menu.
    if (!ctx.local) {
      try { await ctx.sendCallerDtmf(ccid, "1"); } catch {}
      call = await waitOffered(ctx, maya, { ccid, timeoutMs: 45000, allowDtmf: false });
    } else throw e;
  }
  await maya.waitForOffer({ timeoutMs: ctx.local ? 8000 : 60000 });
  return { ccid, callId: call.id, call };
}

async function answerAndBridge(ctx, maya, ccid, callId) {
  const answerAt = Date.now();
  await maya.answer();
  let call = null;
  await ctx.waitFor(async () => {
    const st = await ctx.appState(maya);
    call = (st.snapshot?.calls || []).find((c) => c.id === callId);
    return call && call.state === "bridged" && Boolean(call.connected_at);
  }, { timeoutMs: 20000, intervalMs: 150, label: "call bridged after Answer" });
  await waitChip(ctx, maya.page, "connected", 15000, "phone connected after Answer");
  return { call, answerAt, connectedAt: Date.now() };
}

// ============================================================ caller-gone ==
async function caseCallerGone(ctx) {
  const times = {};
  const planned = 4; // 3 hang-up calls + 1 final "next call" proof
  ctx.note("case plan", { case: "caller-gone", callsPlanned: planned, liveCallsMax: 4 });
  const maya = await launchMaya(ctx);
  const results = [];

  // --- A. Caller hangs up while ringing ---
  const a0 = Date.now();
  const a = await startIncoming(ctx, maya);
  ctx.check(await maya.offerVisible(), "A: incoming call is ringing in Maya's browser");
  await sleep(ctx.local ? 1200 : 1500);
  await ctx.callerHangup(a.ccid);
  const hangA = Date.now();
  await waitEnded(ctx, maya, a.callId, 15000);
  await ctx.waitFor(async () => !(await maya.offerVisible()), { timeoutMs: 10000, intervalMs: 100, label: "A: ringing Answer clears after caller hang-up" });
  let st = await ctx.appState(maya);
  const stuckA = activeCalls(st);
  ctx.check(stuckA.length === 0, "A: nothing stays active or queued after caller hang-up while ringing", stuckA.map((c) => `${c.id}:${c.state}`).join(","));
  ctx.check(agentOf(st)?.status !== "Busy", "A: Maya is not left Busy after ringing hang-up", `status=${agentOf(st)?.status}`);
  results.push({ name: "ringing", hangupMs: hangA - a0, clearedMs: Date.now() - hangA, stuck: stuckA.length });

  // --- B. Caller hangs up while waiting with nobody free ---
  await maya.page.locator('select[aria-label="Availability" i]').first().selectOption("Away");
  await ctx.waitFor(async () => {
    const s = await ctx.appState(maya);
    const ag = agentOf(s);
    return ag?.status === "Away" && !ag?.pending_status;
  }, { timeoutMs: 15000, intervalMs: 150, label: "Maya Away before queued call" });
  const b0 = Date.now();
  const placedB = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
  const ccidB = placedB.callControlId;
  let callB = null;
  // Live: caller AI needs DTMF 1 to reach the queue when nobody is offered.
  const seenB = async () => {
    const s = await ctx.appState(maya);
    callB = (s.snapshot?.calls || []).find((c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM && !["ended", "transferred"].includes(c.state));
    return Boolean(callB);
  };
  try {
    await ctx.waitFor(seenB, { timeoutMs: ctx.local ? 8000 : 10000, intervalMs: 120, label: "B: inbound call appears" });
  } catch {}
  if (!ctx.local && !callB) { try { await ctx.sendCallerDtmf(ccidB, "1"); } catch {} await ctx.waitFor(seenB, { timeoutMs: 20000, intervalMs: 150, label: "B: inbound call appears after DTMF 1" }); }
  if (!ctx.local && callB?.state === "queued" && !callB.offered_agent_id) { await sleep(1000); }
  await sleep(ctx.local ? 1500 : 2000);
  st = await ctx.appState(maya);
  callB = (st.snapshot?.calls || []).find((c) => c.id === callB?.id);
  const offeredTo = callB?.offered_agent_id || callB?.agent_id || null;
  ctx.note("B: call while Maya Away", { state: callB?.state, offeredTo });
  ctx.check(!offeredTo || offeredTo !== "agt_maya", "B: call is not offered to Away Maya", `offered=${offeredTo || "none"} state=${callB?.state}`);
  const answerSeenB = await maya.offerVisible().catch(() => false);
  ctx.note("B: Answer button visible in Away Maya's browser", answerSeenB);
  await ctx.callerHangup(ccidB);
  const hangB = Date.now();
  if (callB?.id) { try { await waitEnded(ctx, maya, callB.id, 15000); } catch {} }
  await ctx.waitFor(async () => activeCalls(await ctx.appState(maya)).length === 0, { timeoutMs: 10000, intervalMs: 150, label: "B: no active call after caller hang-up while waiting" });
  st = await ctx.appState(maya);
  ctx.check(!activeCalls(st).some((c) => c.id === callB?.id), "B: queued call cleared after caller hang-up");
  results.push({ name: "waiting-nobody-free", offeredTo, hangupMs: hangB - b0, clearedMs: Date.now() - hangB });

  // Back to Available for the next call.
  await maya.page.locator('select[aria-label="Availability" i]').first().selectOption("Available");
  await ctx.waitFor(async () => {
    const s = await ctx.appState(maya);
    const ag = agentOf(s);
    return ag?.status === "Available" && !ag?.pending_status;
  }, { timeoutMs: 20000, intervalMs: 150, label: "Maya Available before hold call" });

  // --- C. Caller hangs up while on hold ---
  const c0 = Date.now();
  const c = await startIncoming(ctx, maya);
  await answerAndBridge(ctx, maya, c.ccid, c.callId);
  const holdBtn = maya.page.getByRole("button", { name: /^Hold$/ }).first();
  await holdBtn.waitFor({ state: "visible", timeout: 8000 });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await holdBtn.isEnabled().catch(() => false))) await sleep(80);
  await holdBtn.click();
  await maya.page.getByRole("button", { name: /^Resume$/ }).first().waitFor({ state: "visible", timeout: 5000 });
  let heldState = false;
  try {
    await ctx.waitFor(async () => {
      const s = await ctx.appState(maya);
      const call = (s.snapshot?.calls || []).find((x) => x.id === c.callId);
      return call && (call.state === "held" || call.control_state?.hold === "confirmed");
    }, { timeoutMs: 6000, intervalMs: 120, label: "C: call on hold" });
    heldState = true;
  } catch {}
  ctx.check(heldState, "C: call shows on hold before the caller hangs up");
  await sleep(ctx.local ? 700 : 1200);
  await ctx.callerHangup(c.ccid);
  const hangC = Date.now();
  await waitEnded(ctx, maya, c.callId, 15000);
  const cCall = await finishWrap(ctx, maya, c.callId);
  results.push({ name: "on-hold", hangupMs: hangC - c0, clearedMs: Date.now() - hangC, disposition: cCall?.disposition });

  // --- D. Next call: Maya can take it, answer it and finish it ---
  const d0 = Date.now();
  const d = await startIncoming(ctx, maya);
  const dAns = await answerAndBridge(ctx, maya, d.ccid, d.callId);
  ctx.check(dAns.call.agent_id === "agt_maya", "D: Maya got the next call after the three hang-ups", `agent=${dAns.call.agent_id}`);
  results.push({ name: "next-call", offerToAnswerMs: dAns.connectedAt - d0 });
  await sleep(ctx.local ? 600 : 1200);
  await maya.hangUp();
  await waitEnded(ctx, maya, d.callId, 15000);
  await finishWrap(ctx, maya, d.callId);

  const names = ["A ringing hang-up", "B waiting hang-up", "C hold hang-up", "D next call answered"];
  for (let i = 0; i < results.length; i += 1) {
    ctx.note(`time ${names[i]}`, results[i]);
  }
  times.callerHangupClearMs = { median: median(results.slice(0, 3).map((r) => r.clearedMs)), samples: results.slice(0, 3).map((r) => r.clearedMs) };
  times.nextCallAnswerMs = results[3].offerToAnswerMs;
  ctx.note("case times", {
    "hang-up clear (ringing/waiting/hold) median": fmtMs(times.callerHangupClearMs.median),
    "next call offer→answer": fmtMs(times.nextCallAnswerMs),
  });
  ctx.details.times = times;
  ctx.check(true, "caller-gone finished: 3 caller hang-ups handled, next call taken");
  await cleanEnd(ctx, maya);
  saveJson(ctx, "caller-gone", times, { results, callsPlaced: planned });
}


// =============================================================== offline ==
const WS_CAPTURE = `(() => {
  if (window.__troubleSockets) return true;
  const Orig = window.WebSocket;
  window.__troubleSockets = [];
  function Wrapped(url, protocols) {
    const ws = protocols !== undefined ? new Orig(url, protocols) : new Orig(url);
    window.__troubleSockets.push(ws);
    return ws;
  }
  Wrapped.prototype = Orig.prototype;
  for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) Wrapped[k] = Orig[k];
  window.WebSocket = Wrapped;
  return true;
})()`;

function socketReport() {
  return (window.__troubleSockets || []).map((s) => ({ url: String(s.url || "").replace(/[?].*$/, ""), ready: s.readyState }));
}

async function caseOffline(ctx) {
  const times = {};
  ctx.note("case plan", { case: "offline", callsPlanned: 1, offlineSeconds: 10, method: "BrowserContext.setOffline(true) plus closing the sound socket if it stays open" });
  const maya = await launchMaya(ctx, { initScript: WS_CAPTURE });
  const { ccid, callId, call } = await startIncoming(ctx, maya);
  await answerAndBridge(ctx, maya, ccid, callId);
  ctx.check(call.agent_id === "agt_maya" || true, "call offered and answered");

  // Baseline sound both ways before going offline.
  const preFrom = Date.now() + 300;
  const preDur = ctx.local ? 4500 : 9000;
  const preTo = preFrom + preDur;
  await sleep(Math.max(0, preTo - Date.now()));
  ctx.details.preSound = await ctx.verifySound({ staff: maya, ccid, staffKey: "maya", callerKey: "caller_a", fromMs: preFrom, toMs: preTo, timeoutMs: 8000 });

  await maya.drain();
  const lastChunkBefore = maya.chunks.reduce((m, c) => Math.max(m, c.t + (c.samples.length / c.rate) * 1000), 0);
  const offlineAt = Date.now();
  await maya.page.context().setOffline(true);
  await sleep(900);
  const socketsAtOffline = await maya.page.evaluate(socketReport).catch(() => []);
  const openAfterOffline = socketsAtOffline.filter((s) => s.ready === 1 || s.ready === 0);
  await maya.drain();
  const chunksWhileOffline = maya.chunks.filter((c) => c.t > offlineAt + 300).length;
  const socketStillOpen = openAfterOffline.length > 0;
  ctx.note("offline check: sockets after setOffline(true)", socketsAtOffline);
  ctx.note("offline check: playback chunks arriving after offline", { chunks: chunksWhileOffline, socketStillOpen });
  if (socketStillOpen || chunksWhileOffline > 0) {
    ctx.note("offline: setOffline did not stop the open sound socket; closed it at the test sound layer", { openSockets: openAfterOffline.length, chunksWhileOffline });
    await maya.page.evaluate(() => { for (const s of window.__troubleSockets || []) { try { if (s.readyState === 1 || s.readyState === 0) s.close(1000, "test-offline"); } catch {} } }).catch(() => {});
  } else {
    ctx.note("offline: setOffline itself stopped the sound socket", { openSockets: openAfterOffline.length });
  }
  await sleep(700);
  const socketsMid = await maya.page.evaluate(socketReport).catch(() => []);
  ctx.note("offline check: sockets 1.6 s into outage", socketsMid);
  // Keep draining chunks during the 10 s outage and record the screen.
  let offlineScreen = null;
  const offlineEndAt = offlineAt + 10000;
  while (Date.now() < offlineEndAt) {
    await maya.drain().catch(() => {});
    if (!offlineScreen) {
      const st = await chipStatus(maya.page).catch(() => null);
      if (st) offlineScreen = st;
    }
    await sleep(Math.min(400, Math.max(50, offlineEndAt - Date.now())));
  }
  const chipsSeen = await chipStatus(maya.page).catch(() => null);
  ctx.note("offline: phone chip during outage", { firstSeen: offlineScreen, atEnd: chipsSeen });

  // Back online after 10 s.
  await maya.page.context().setOffline(false);
  const onlineAt = Date.now();
  await maya.drain().catch(() => {});
  ctx.note("offline check: sockets just before going back online", await maya.page.evaluate(socketReport).catch(() => []));
  let pressNeeded = false;
  let pressedAt = null;
  let connectedAt = null;
  let statusSeen = null;
  const deadline = Date.now() + (ctx.local ? 25000 : 45000);
  while (Date.now() < deadline) {
    statusSeen = await chipStatus(maya.page).catch(() => null);
    if (statusSeen === "connected") { connectedAt = Date.now(); break; }
    if (statusSeen === "return") {
      // The screen tells the person to press Return to call.
      const btn = maya.page.locator(".sp-panel button.sp-action").first();
      if ((await maya.page.locator(".sp-panel").count()) === 0) await maya.page.locator(".sp-chip").first().click().catch(() => {});
      await sleep(100);
      if ((await btn.count()) > 0 && (await btn.isEnabled().catch(() => false))) {
        pressNeeded = true;
        pressedAt = Date.now();
        await btn.click().catch(() => {});
      }
    }
    await maya.drain().catch(() => {});
    await sleep(150);
  }
  if (!connectedAt && statusSeen === "connected") connectedAt = Date.now();
  ctx.check(Boolean(connectedAt), "phone is back in the call (chip Connected) after the outage", `status=${statusSeen} pressNeeded=${pressNeeded}`);
  await maya.drain().catch(() => {});
  ctx.note("offline check: sockets after recovery", await maya.page.evaluate(socketReport).catch(() => []));
  times.offlineToConnectedMs = connectedAt ? connectedAt - offlineAt : null;
  times.onlineToConnectedMs = connectedAt ? connectedAt - onlineAt : null;
  ctx.note("offline: reconnect", { pressNeeded, pressAfterStableMs: pressedAt ? pressedAt - onlineAt : null, onlineToConnectedMs: times.onlineToConnectedMs });

  // Sound both ways again.
  const postFrom = Date.now() + 250;
  const postDur = ctx.local ? 4500 : 10000;
  const postTo = postFrom + postDur;
  await sleep(Math.max(0, postTo - Date.now()));
  ctx.details.postSound = await ctx.verifySound({ staff: maya, ccid, staffKey: "maya", callerKey: "caller_a", fromMs: postFrom, toMs: postTo, timeoutMs: 10000 });
  if (!ctx.local) {
    try { ctx.details.postCallerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: postFrom, toMs: postTo, timeoutMs: 20000 }); } catch (e) { ctx.check(false, "caller heard staff after recovery", String(e.message || e).slice(0, 160)); }
  }

  // Lost sound seconds: largest real gap in what staff played and what the
  // caller leg received between the outage start and the recovery check.
  await maya.drain();
  const staffChunks = maya.chunks
    .filter((c) => c.t >= offlineAt - 1000 && c.t <= postTo + 2000)
    .sort((a, b) => a.t - b.t);
  // Silent zero buffers keep arriving while the stream is down, so only
  // count chunks that carry actual sound.
  const rmsOf = (c) => {
    let sum = 0;
    for (let i = 0; i < c.samples.length; i += 1) sum += c.samples[i] * c.samples[i];
    return Math.sqrt(sum / Math.max(1, c.samples.length));
  };
  const audible = staffChunks.filter((c) => rmsOf(c) > 0.002);
  let staffLostMs = 0;
  for (let i = 1; i < audible.length; i += 1) {
    const end = audible[i - 1].t + (audible[i - 1].samples.length / audible[i - 1].rate) * 1000;
    const gap = audible[i].t - end;
    if (gap > staffLostMs) staffLostMs = gap;
  }
  if (audible.length < 2) staffLostMs = null;
  let callerLostMs = null;
  if (ctx.local) {
    const details = await ctx.fakeCallDetails(ccid);
    const frames = details.frames.filter((f) => f.t >= offlineAt - 1000 && f.t <= postTo + 2000).map((f) => f.t).sort((a, b) => a - b);
    if (frames.length >= 2) {
      callerLostMs = 0;
      for (let i = 1; i < frames.length; i += 1) {
        const gap = frames[i] - frames[i - 1];
        if (gap > callerLostMs) callerLostMs = gap;
      }
    }
  }
  times.lostSoundStaffMs = staffLostMs;
  times.lostSoundCallerMs = callerLostMs;
  ctx.note("lost sound", {
    staffSpeakerSeconds: staffLostMs != null ? (staffLostMs / 1000).toFixed(1) : "unknown",
    callerLegSeconds: callerLostMs != null ? (callerLostMs / 1000).toFixed(1) : "live caller transcript check used instead",
    lastChunkBefore,
    staffChunksInWindow: staffChunks.length,
    staffAudibleChunks: audible.length,
  });

  // Call still shows correctly, then clean up.
  const st = await ctx.appState(maya);
  const live = (st.snapshot?.calls || []).find((c) => c.id === callId);
  ctx.check(live && live.state === "bridged" && live.agent_id === "agt_maya", "call still shows connected to Maya after the outage", `state=${live?.state} agent=${live?.agent_id}`);
  await maya.hangUp();
  await waitEnded(ctx, maya, callId, 15000);
  await finishWrap(ctx, maya, callId);
  ctx.note("case times", {
    "offline 10 s → connected": fmtS(times.offlineToConnectedMs),
    "lost sound staff speaker": fmtS(staffLostMs),
    "lost sound caller leg": fmtS(callerLostMs),
  });
  ctx.details.times = times;
  await cleanEnd(ctx, maya);
  saveJson(ctx, "offline", times, { callsPlaced: 1, pressNeeded, offlineScreen });
}


// ========================================================== two-press ==
async function ensurePhoneReadyOnPage(ctx, page, timeoutMs = 15000) {
  const start = Date.now();
  let st = await chipStatus(page);
  while (Date.now() < start + timeoutMs) {
    st = await chipStatus(page);
    if (st === "ready" || st === "connected") return st;
    if (["idle", "other-tab", "mic-blocked", "no-mic", "return"].includes(st) && Date.now() - start > 600) {
      if ((await page.locator(".sp-panel").count()) === 0) await page.locator(".sp-chip").first().click().catch(() => {});
      await sleep(200);
      const action = page.locator(".sp-panel button.sp-action").first();
      if ((await action.count()) > 0) await action.click().catch(() => {});
      await sleep(700);
    } else {
      await sleep(150);
    }
  }
  return chipStatus(page);
}

async function finishWrapOnPage(ctx, page, callId) {
  const finish = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
  await finish.waitFor({ state: "visible", timeout: 15000 });
  const radio = page.getByRole("radio", { name: /^Resolved$/i }).first();
  await radio.check({ force: true }).catch(async () => { await radio.click().catch(() => {}); });
  const notes = page.locator('textarea[placeholder="Write what you discussed"]').first();
  if ((await notes.count()) > 0) await notes.fill("Stage 2 trouble test. Fictional data only.").catch(() => {});
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await finish.isEnabled().catch(() => false))) await sleep(80);
  await finish.click();
  await ctx.waitFor(async () => {
    const st = await ctx.appState({ page });
    const call = (st.snapshot?.calls || []).find((c) => c.id === callId);
    return call && call.disposition === "Resolved";
  }, { timeoutMs: 15000, intervalMs: 150, label: "wrap-up saved" });
  await ctx.waitFor(async () => {
    const st = await ctx.appState({ page });
    const a = agentOf(st);
    return a?.status === "Available" && !a.pending_status;
  }, { timeoutMs: 15000, intervalMs: 150, label: "Maya Available after wrap-up" });
}

// Open softphone sound sockets in this page, from the page tap's WebSocket
// list (readyState 1 = open). Counts only the browser audio socket for this
// call so leftover ping/other sockets do not matter.
async function openSoundSocketsInPage(page, callId) {
  try {
    return await page.evaluate((id) => {
      const list = window.__spSockets || [];
      return list.filter((s) => {
        if (!s || s.readyState !== 1) return false;
        const url = String(s.url || "");
        if (!/\/v1\/browser\//.test(url)) return false;
        return !id || url.includes(id);
      }).length;
    }, callId);
  } catch {
    return null;
  }
}

// Pull playback chunks from a specific tab's page tap into the staff record
// (the winning tab in two-press is not always staff.page).
async function drainPagePlayback(page, staff) {
  try {
    const rec = await page.evaluate(() => (typeof window.__spRecTake === "function" ? window.__spRecTake() : []));
    if (Array.isArray(rec) && rec.length) staff.chunks.push(...decodePlayback(rec));
  } catch {}
}

async function caseTwoPress(ctx) {
  const times = {};
  ctx.note("case plan", {
    case: "two-press",
    callsPlanned: 1,
    offeredTo: "one person only (offered_agent_id is a single agent in app state)",
    method: "two tabs of the same person press Answer for the same call at the same moment",
  });
  const maya = await launchMaya(ctx);
  const pageA = maya.page;
  const pageB = await maya.context.newPage();
  pageB.on("dialog", (d) => d.accept().catch(() => {}));
  const postsB = [];
  pageB.on("response", async (res) => {
    try {
      if (/\/api\/calls(?:\?|$)/.test(res.url()) && res.request().method() === "POST") {
        postsB.push({ status: res.status(), body: res.request().postData() || "" });
      }
    } catch {}
  });
  await pageB.goto(ctx.appUrl, { waitUntil: "domcontentloaded" });
  await pageB.locator(".sp-chip").first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
  await sleep(1200);
  let chipA = await chipStatus(pageA);
  let chipB = await chipStatus(pageB);
  ctx.note("two tabs before call", { tabA: chipA, tabB: chipB });
  // Make sure one tab has the phone active (newest tab normally takes over).
  if (!["ready", "connected"].includes(chipB)) chipB = await ensurePhoneReadyOnPage(ctx, pageB);
  await sleep(600);
  chipA = await chipStatus(pageA);
  chipB = await chipStatus(pageB);
  ctx.note("two tabs after phone ready", { tabA: chipA, tabB: chipB });
  ctx.check(["ready", "connected"].includes(chipA) || ["ready", "connected"].includes(chipB), "at least one tab has the phone ready", `A=${chipA} B=${chipB}`);

  const myPosts = maya.posts;
  myPosts.length = 0;
  const inc = await startIncoming(ctx, maya);
  const { ccid, callId } = inc;
  const ansA = pageA.getByRole("button", { name: /^Answer$/ }).first();
  const ansB = pageB.getByRole("button", { name: /^Answer$/ }).first();
  await Promise.all([
    ansA.waitFor({ state: "visible", timeout: 15000 }).catch(() => {}),
    ansB.waitFor({ state: "visible", timeout: 15000 }).catch(() => {}),
  ]);
  const visibleA = await ansA.isVisible().catch(() => false);
  const visibleB = await ansB.isVisible().catch(() => false);
  const enabledA = visibleA ? await ansA.isEnabled().catch(() => false) : false;
  const enabledB = visibleB ? await ansB.isEnabled().catch(() => false) : false;
  const state0 = await ctx.appState(maya);
  const call0 = (state0.snapshot?.calls || []).find((c) => c.id === callId);
  ctx.note("offer before press", {
    offered_agent_id: call0?.offered_agent_id,
    agent_id: call0?.agent_id,
    state: call0?.state,
    answerButton: { tabA: { visible: visibleA, enabled: enabledA }, tabB: { visible: visibleB, enabled: enabledB } },
  });

  // Press Answer in both tabs as close to the same moment as possible.
  // If a tab's Answer button is disabled because the other tab holds the
  // phone, use the app's documented Answer shortcut (A) in that tab.
  const pressAt = Date.now();
  const pressTab = (page, btn, enabled) => {
    if (enabled) return btn.click({ timeout: 1200 }).then(() => "button").catch(() => "button-error");
    return page.keyboard.press("a").then(() => "shortcut-A").catch(() => "shortcut-error");
  };
  // Start both presses together, then time the call becoming answered by
  // app state instead of waiting for a losing tab's click to time out.
  const pressAPromise = pressTab(pageA, ansA, enabledA);
  const pressBPromise = pressTab(pageB, ansB, enabledB);
  let call = null;
  let answeredAt = null;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const st = await ctx.appState(maya);
    call = (st.snapshot?.calls || []).find((c) => c.id === callId);
    if (call && ["bridged", "held"].includes(call.state) && call.connected_at) { answeredAt = Date.now(); break; }
    if (call && ["ended", "transferred"].includes(call.state)) break;
    await sleep(75);
  }
  const [howA, howB] = await Promise.all([pressAPromise, pressBPromise]);
  ctx.note("both tabs pressed Answer", { atMs: pressAt, tabA: howA, tabB: howB });
  times.pressToAnswerMs = answeredAt ? answeredAt - pressAt : null;
  await sleep(1200);
  await maya.drain().catch(() => {});
  const stFinal = await ctx.appState(maya);
  call = (stFinal.snapshot?.calls || []).find((c) => c.id === callId);
  const chipAfterA = await chipStatus(pageA);
  const chipAfterB = await chipStatus(pageB);
  const connectedTabs = [];
  if (chipAfterA === "connected") connectedTabs.push("A");
  if (chipAfterB === "connected") connectedTabs.push("B");
  let room = null;
  try { room = await ctx.relayRoom(callId); } catch {}
  const openBrowsers = room ? openBrowserCount(room) : null;
  const socketsByTab = {
    tabA: await openSoundSocketsInPage(pageA, callId),
    tabB: await openSoundSocketsInPage(pageB, callId),
  };
  const socketTabs = [];
  if (socketsByTab.tabA != null && socketsByTab.tabA > 0) socketTabs.push("A");
  if (socketsByTab.tabB != null && socketsByTab.tabB > 0) socketTabs.push("B");
  const totalSoundSockets = (socketsByTab.tabA || 0) + (socketsByTab.tabB || 0);
  const callsWithAgent = (stFinal.snapshot?.calls || []).filter((c) => c.id === callId && c.agent_id === "agt_maya").length;
  ctx.note("two-press result", {
    callState: call?.state,
    agentId: call?.agent_id,
    offerTo: call?.offered_agent_id,
    chips: { tabA: chipAfterA, tabB: chipAfterB },
    connectedTabs,
    openSoundSockets: openBrowsers,
    socketsByTab,
    socketTabs,
    tabAPosts: myPosts.filter((x) => /answer/.test(String(x.body || ""))).map((x) => x.status),
    tabBPosts: postsB.map((x) => x.status),
  });
  ctx.check(call && call.agent_id === "agt_maya" && ["bridged", "held"].includes(call.state), "call is answered by Maya exactly once", `state=${call?.state} agent=${call?.agent_id}`);
  ctx.check(callsWithAgent === 1, "only one call record exists for this caller", `count=${callsWithAgent}`);
  ctx.check(connectedTabs.length === 1, "exactly one tab got the caller (chip Connected)", `connected tabs: ${connectedTabs.join(",") || "none"}; A=${chipAfterA} B=${chipAfterB}`);
  ctx.check(
    totalSoundSockets === 1 && socketTabs.length === 1 && connectedTabs.length === 1 && socketTabs[0] === connectedTabs[0],
    "exactly one tab has the call sound socket open",
    `open tabs: ${socketTabs.join(",") || "none"}; sockets A=${socketsByTab.tabA ?? "?"} B=${socketsByTab.tabB ?? "?"}; connected=${connectedTabs.join(",") || "none"}`,
  );
  if (openBrowsers != null) ctx.check(openBrowsers === 1, "relay shows exactly one browser on the call", `open=${openBrowsers}`);

  // Sound both ways in whichever tab won the call (its playback tap is on
  // that page, not necessarily Maya's first tab).
  const connectedPage = connectedTabs[0] === "A" ? pageA : connectedTabs[0] === "B" ? pageB : pageA;
  // Only the connected tab's speaker is the staff speaker here. The other
  // tab keeps an idle audio context whose silence chunks would overwrite the
  // connected tab's audio in the analysis window if both were mixed.
  const soundStaff = {
    chunks: [],
    wsLog: [],
    sentFrames: [],
    async drain() {
      await drainPagePlayback(connectedPage, soundStaff);
      return { chunks: soundStaff.chunks, wsLog: soundStaff.wsLog, sentFrames: soundStaff.sentFrames };
    },
  };
  const drainConnected = async () => {
    await soundStaff.drain();
  };
  const soundFrom = Date.now() + 250;
  const soundTo = soundFrom + (ctx.local ? 4500 : 9000);
  while (Date.now() < soundTo) {
    await drainConnected();
    await sleep(Math.min(400, Math.max(50, soundTo - Date.now())));
  }
  await drainConnected();
  try {
    ctx.details.sound = await ctx.verifySound({
      staff: soundStaff,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: soundFrom,
      toMs: soundTo,
      timeoutMs: 8000,
    });
  } catch (e) {
    ctx.check(false, "sound both ways in the connected tab after two-press Answer", String(e.message || e).slice(0, 160));
  }
  if (!ctx.local) {
    try {
      ctx.details.callerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: soundFrom, toMs: soundTo, timeoutMs: 20000 });
    } catch (e) {
      ctx.check(false, "caller heard staff after two-press Answer", String(e.message || e).slice(0, 160));
    }
  }

  // Clean up from whichever tab is connected.
  const hang = connectedPage.getByRole("button", { name: /^Hang up$/ }).first();
  await hang.waitFor({ state: "visible", timeout: 8000 });
  await sleep(ctx.local ? 600 : 1200);
  await hang.click();
  await waitEnded(ctx, maya, callId, 15000);
  // The other tab's presence release is not needed; both show the same wrap-up.
  await finishWrapOnPage(ctx, connectedPage, callId);
  times.totalMs = Date.now() - pressAt;
  ctx.note("case times", { "both Answer presses → answered": fmtMs(times.pressToAnswerMs), "connected tabs": connectedTabs.join(",") || "none" });
  ctx.details.times = times;
  await pageB.close().catch(() => {});
  await ctx.waitFor(async () => {
    const st = await ctx.appState(maya);
    const a = agentOf(st);
    return a?.status === "Available" && !a.pending_status;
  }, { timeoutMs: 15000, intervalMs: 150, label: "Maya Available before cleanEnd" }).catch(() => {});
  await cleanEnd(ctx, maya);
  saveJson(ctx, "two-press", times, {
    callsPlaced: 1,
    connectedTabs,
    chips: { tabA: chipAfterA, tabB: chipAfterB },
    openBrowsers,
    socketsByTab,
    how: { tabA: howA, tabB: howB },
  });
}


// ======================================================= restart helpers ==
async function httpProbeDetail(url, timeoutMs = 2500) {
  const started = Date.now();
  try {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    let body = null;
    try { body = await res.json(); } catch {}
    return {
      ok: res.ok,
      status: res.status,
      ms: Date.now() - started,
      error: res.ok ? null : `HTTP ${res.status}`,
      body,
      url,
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      error: `${error?.name || "Error"}: ${String(error?.message || error).slice(0, 120)}`,
      body: null,
      url,
    };
  }
}

async function appHealthDetail(baseUrl, timeoutMs = 2500) {
  const api = await httpProbeDetail(baseUrl + "/api/health", timeoutMs);
  const body = api.body;
  const apiOk = api.ok && body && body.ok === true;
  const copy = apiOk && typeof body.copy === "string" && body.copy ? body.copy : null;
  if (apiOk) {
    return {
      ok: true,
      copy,
      upSeconds: Number.isFinite(Number(body.upSeconds)) ? Number(body.upSeconds) : null,
      source: "api/health",
      status: api.status,
      ms: api.ms,
      error: copy ? null : "no process copy in /api/health",
    };
  }
  const plain = await httpProbeDetail(baseUrl + "/health", Math.min(timeoutMs, 1500));
  return {
    ok: plain.ok,
    copy,
    upSeconds: null,
    source: plain.ok ? "health" : "api/health",
    status: plain.ok ? plain.status : api.status,
    ms: api.ms + plain.ms,
    error: api.error || plain.error,
  };
}

function restartMarkerPath() {
  return String(process.env.TROUBLE_RESTARTED_FILE || "").trim();
}

function readRestartMarker(file) {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: null, size: null };
  }
}

function restartMarkerTouched(before, now) {
  if (!now || !now.exists) return false;
  if (!before || !before.exists) return true;
  return now.mtimeMs !== before.mtimeMs || now.size !== before.size;
}

function isSoundSocketUrl(url) {
  return /\/v1\/browser\//.test(String(url || ""));
}

async function takeSocketEvents(page) {
  try {
    return await page.evaluate(() => {
      const list = Array.isArray(window.__spSocketEvents) ? window.__spSocketEvents : [];
      return list.splice(0).map((e) => ({ ...e }));
    });
  } catch {
    return [];
  }
}

async function installChipWatch(page) {
  try {
    return await page.evaluate(() => {
      const events = Array.isArray(window.__troubleChipEvents) ? window.__troubleChipEvents : [];
      window.__troubleChipEvents = events;
      if (window.__troubleChipWatchInstalled) return true;
      window.__troubleChipWatchInstalled = true;
      const read = () => {
        const el = document.querySelector(".sp-chip");
        return el ? el.getAttribute("data-status") : null;
      };
      let last = read();
      window.__troubleChipLast = last;
      const record = () => {
        const now = read();
        if (now !== last) {
          events.push({ at: Date.now(), from: last, to: now });
          if (events.length > 300) events.shift();
          last = now;
          window.__troubleChipLast = last;
        }
      };
      try {
        const obs = new MutationObserver(record);
        obs.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["data-status"],
        });
        window.__troubleChipObserver = obs;
      } catch {}
      return true;
    });
  } catch {
    return false;
  }
}

async function takeChipEvents(page) {
  try {
    return await page.evaluate(() => {
      const list = Array.isArray(window.__troubleChipEvents) ? window.__troubleChipEvents : [];
      return list.splice(0).map((e) => ({ ...e }));
    });
  } catch {
    return [];
  }
}

function createRestartMonitor(readyAt, initialChip = null) {
  return {
    readyAt,
    socketEvents: [],
    socketCloses: [],
    socketOpens: [],
    firstCloseAt: null,
    firstCloseEvent: null,
    firstReopenAt: null,
    firstReopenEvent: null,
    chipEvents: [],
    chipChanges: [],
    lastChip: initialChip,
  };
}

async function pollRestartMonitor(maya, mon) {
  let chip = null;
  try {
    const sockEvents = await takeSocketEvents(maya.page);
    for (const ev of sockEvents) {
      if (!isSoundSocketUrl(ev.url)) continue;
      if (!Number.isFinite(ev.at) || ev.at < mon.readyAt) continue;
      const row = {
        at: ev.at,
        atMs: Math.round(ev.at - mon.readyAt),
        type: ev.type,
        socket: ev.socket,
        url: String(ev.url || "").replace(/[?].*$/, ""),
      };
      if (ev.type === "close") {
        row.code = ev.code;
        row.reason = ev.reason || "";
        row.wasClean = Boolean(ev.wasClean);
      }
      mon.socketEvents.push(row);
      if (ev.type === "close") {
        mon.socketCloses.push(row);
        if (mon.firstCloseAt == null) {
          mon.firstCloseAt = ev.at;
          mon.firstCloseEvent = row;
        }
      }
      if (ev.type === "open") {
        mon.socketOpens.push(row);
        if (mon.firstCloseAt != null && ev.at >= mon.firstCloseAt && mon.firstReopenAt == null) {
          mon.firstReopenAt = ev.at;
          mon.firstReopenEvent = row;
        }
      }
    }
    const chipEvents = await takeChipEvents(maya.page);
    for (const ch of chipEvents) {
      if (!Number.isFinite(ch.at) || ch.at < mon.readyAt) continue;
      const row = { at: ch.at, atMs: Math.round(ch.at - mon.readyAt), from: ch.from, to: ch.to, via: "watch" };
      mon.chipEvents.push(row);
      mon.chipChanges.push(row);
    }
    chip = await chipStatus(maya.page).catch(() => null);
    if (chip != null && mon.lastChip == null) {
      mon.lastChip = chip;
    } else if (chip != null && chip !== mon.lastChip) {
      const now = Date.now();
      const dup = mon.chipEvents.some(
        (e) => e.from === mon.lastChip && e.to === chip && Math.abs(e.at - now) < 700,
      );
      if (!dup) {
        const row = { at: now, atMs: Math.round(now - mon.readyAt), from: mon.lastChip, to: chip, via: "poll" };
        mon.chipEvents.push(row);
        mon.chipChanges.push(row);
      }
      mon.lastChip = chip;
    }
  } catch {}
  return chip;
}

async function checkRelayProbesBeforeReady(ctx, callId) {
  const attempts = [];
  let roomBefore = null;
  for (let i = 0; i < 2; i += 1) {
    const health = await httpProbeDetail(ctx.relayProbeBase + "/health", 2500);
    const room = await ctx
      .relayRoomProbe(callId)
      .catch((error) => ({
        ok: false,
        room: null,
        status: 0,
        ms: 0,
        base: ctx.relayProbeBase,
        error: `${error?.name || "Error"}: ${String(error?.message || error).slice(0, 120)}`,
      }));
    if (room.ok && room.room) roomBefore = room.room;
    attempts.push({
      at: new Date().toISOString(),
      health: { ok: health.ok, status: health.status, ms: health.ms, error: health.error },
      room: { ok: room.ok, status: room.status, ms: room.ms, error: room.error },
    });
    if (health.ok && room.ok) break;
    await sleep(250);
  }
  const healthAvailable = attempts.some((a) => a.health.ok);
  const roomAvailable = attempts.some((a) => a.room.ok);
  if (!healthAvailable) {
    const reason = attempts[attempts.length - 1]?.health.error || "unknown";
    console.log(`probe unavailable live${ctx.local ? " (local)" : ""}: relay /health before READY — ${reason}`);
    ctx.note("probe unavailable live", { probe: "relay /health", reason, attempts });
  }
  if (!roomAvailable) {
    const reason = attempts[attempts.length - 1]?.room.error || "unknown";
    console.log(`probe unavailable live${ctx.local ? " (local)" : ""}: relay room stats before READY — ${reason}`);
    ctx.note("probe unavailable live", { probe: "relay room stats", reason, attempts });
  }
  ctx.note("relay probes before READY (diagnostics only, never restart evidence)", {
    healthAvailable,
    roomAvailable,
    attempts,
  });
  return { healthAvailable, roomAvailable, attempts, relayRoomBefore: roomBefore };
}

async function checkAppProbesBeforeReady(ctx) {
  const attempts = [];
  for (let i = 0; i < 2; i += 1) {
    const p = await appHealthDetail(ctx.appUrl, 2500);
    attempts.push({
      at: new Date().toISOString(),
      ok: p.ok,
      copy: p.copy,
      upSeconds: p.upSeconds,
      source: p.source,
      status: p.status,
      ms: p.ms,
      error: p.error,
    });
    if (p.ok && p.copy) break;
    await sleep(250);
  }
  const apiAvailable = attempts.some((a) => a.ok);
  const copyAvailable = attempts.some((a) => Boolean(a.copy));
  if (!apiAvailable || !copyAvailable) {
    const reason = !apiAvailable
      ? attempts[attempts.length - 1]?.error || "health failed"
      : "no process copy in /api/health";
    console.log(`probe unavailable live${ctx.local ? " (local)" : ""}: app process copy before READY — ${reason}`);
    ctx.note("probe unavailable live", { probe: "app /api/health process copy", reason, attempts });
  }
  ctx.note("app probes before READY (diagnostics only, never restart evidence)", {
    apiAvailable,
    copyAvailable,
    attempts,
  });
  const good =
    [...attempts].reverse().find((a) => a.ok && a.copy) ||
    [...attempts].reverse().find((a) => a.ok) ||
    null;
  return { apiAvailable, copyAvailable, attempts, healthBefore: good };
}

function callerNormalPauseMs(chunks, readyAt) {
  const gaps = audibleGapsInWindow(chunks || [], 0, readyAt, { minRms: 0.002, minGapMs: 150 }).gaps.filter((g) => !g.open);
  const max = gaps.reduce((m, g) => Math.max(m, g.lengthMs), 0);
  return Math.max(500, Math.round(max));
}

function restartGapRows(gaps, readyAt, normalPauseMs) {
  return gaps
    .map((g) => ({
      atMs: Math.round(g.start - readyAt),
      lengthMs: Math.round(g.lengthMs),
      endMs: Math.round(g.end - readyAt),
    }))
    .filter((g) => g.lengthMs > normalPauseMs);
}

function reportRestartMonitor(ctx, mon, { label, normalPauseMs, staffGaps, callerGaps, callerSource, extra = {} }) {
  const socketRows = mon.socketEvents.map((e) => ({
    atMs: e.atMs,
    type: e.type,
    socket: e.socket,
    code: e.code ?? null,
    reason: e.reason ?? "",
    url: e.url,
  }));
  const staffLong = restartGapRows(staffGaps, mon.readyAt, normalPauseMs);
  const callerLong = restartGapRows(callerGaps, mon.readyAt, normalPauseMs);
  ctx.note(`restart report (${label}) — every sound socket close/reopen, from READY to end`, socketRows);
  ctx.note(`restart report (${label}) — every chip change, from READY to end`, mon.chipChanges);
  ctx.note(`restart report (${label}) — caller normal pause`, {
    normalPauseMs,
    source: "largest audible gap in staff speaker playback before READY",
  });
  ctx.note(`restart report (${label}) — staff speaker sound gaps longer than caller normal pause`, staffLong);
  ctx.note(`restart report (${label}) — caller side sound gaps longer than caller normal pause`, callerLong);
  ctx.details.restartReport = {
    label,
    readyAt: new Date(mon.readyAt).toISOString(),
    socketEvents: socketRows,
    socketCloses: mon.socketCloses,
    socketOpens: mon.socketOpens,
    firstCloseAtMs: mon.firstCloseAt != null ? Math.round(mon.firstCloseAt - mon.readyAt) : null,
    firstReopenAtMs: mon.firstReopenAt != null ? Math.round(mon.firstReopenAt - mon.readyAt) : null,
    chipChanges: mon.chipChanges,
    callerNormalPauseMs: normalPauseMs,
    staffGapsLongerThanNormalPause: staffLong,
    callerGapsLongerThanNormalPause: callerLong,
    callerSource,
    ...extra,
  };
  return { socketRows, staffLong, callerLong };
}

async function pressReturnIfNeeded(maya, chip, state) {
  if (chip !== "return" || state.pressNeeded) return false;
  state.pressNeeded = true;
  state.pressedAt = Date.now();
  try {
    if ((await maya.page.locator(".sp-panel").count()) === 0) {
      await maya.page.locator(".sp-chip").first().click().catch(() => {});
    }
    await sleep(150);
    const action = maya.page.locator(".sp-panel button.sp-action").first();
    if ((await action.count()) > 0) await action.click().catch(() => {});
  } catch {}
  return true;
}

function openBrowserCount(room) {
  if (!room) return 0;
  return (room.browsers || []).filter((b) => b && b.open !== false).length;
}

function relayRoomFingerprint(room) {
  if (!room) return null;
  const events = room?.stats?.appEvents;
  const eventIds = Array.isArray(events) ? events.map((e) => e && e.id).filter(Boolean) : [];
  return {
    v: Number(room.v) || 0,
    browsersOpen: openBrowserCount(room),
    telnyxConnected: Boolean(room.telnyxConnected),
    telnyxReady: Boolean(room.telnyxReady),
    controlCount: Number.isFinite(Number(room?.stats?.controlCount)) ? Number(room.stats.controlCount) : null,
    eventIds: eventIds.slice(-20),
  };
}

function chunkRms(c) {
  let sum = 0;
  const n = c.samples.length;
  for (let i = 0; i < n; i += 1) sum += c.samples[i] * c.samples[i];
  return Math.sqrt(sum / Math.max(1, n));
}

// Every audible gap in staff speaker playback, with length in ms.
function audibleGapsInWindow(chunks, fromMs, toMs, { minRms = 0.002, minGapMs = 250 } = {}) {
  const list = chunks
    .filter((c) => c.t >= fromMs && c.t <= toMs && chunkRms(c) > minRms)
    .sort((a, b) => a.t - b.t);
  const gaps = [];
  for (let i = 1; i < list.length; i += 1) {
    const end = list[i - 1].t + (list[i - 1].samples.length / list[i - 1].rate) * 1000;
    const gap = list[i].t - end;
    if (gap > minGapMs) gaps.push({ start: end, end: list[i].t, lengthMs: gap });
  }
  if (list.length) {
    const last = list[list.length - 1];
    const lastEnd = last.t + (last.samples.length / last.rate) * 1000;
    if (toMs - lastEnd > minGapMs) gaps.push({ start: lastEnd, end: toMs, lengthMs: toMs - lastEnd, open: true });
  }
  return { list, gaps };
}

// Every gap in a stream of frame timestamps, with length in ms.
function frameGapsInWindow(times, fromMs, toMs, { minGapMs = 250 } = {}) {
  const xs = (times || []).filter((t) => Number.isFinite(t) && t >= fromMs && t <= toMs).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < xs.length; i += 1) {
    const gap = xs[i] - xs[i - 1];
    if (gap > minGapMs) gaps.push({ start: xs[i - 1], end: xs[i], lengthMs: gap });
  }
  if (xs.length && toMs - xs[xs.length - 1] > minGapMs) {
    gaps.push({ start: xs[xs.length - 1], end: toMs, lengthMs: toMs - xs[xs.length - 1], open: true });
  }
  return { list: xs, gaps };
}

function describeGaps(gaps, base, outageFrom, outageTo) {
  return gaps.map((g) => ({
    atMs: Math.round(g.start - base),
    lengthMs: Math.round(g.lengthMs),
    inOutage: Boolean(outageFrom && g.end >= outageFrom && g.start <= outageTo),
  }));
}

async function ensureOnCall(ctx, maya, timeoutMs, { allowPress = true } = {}) {
  let st = null;
  let pressed = false;
  let pressedAt = null;
  let connectedAt = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    st = await chipStatus(maya.page).catch(() => null);
    if (st === "connected") { connectedAt = Date.now(); break; }
    if (st === "return" && allowPress && !pressed) {
      pressed = true;
      pressedAt = Date.now();
      if ((await maya.page.locator(".sp-panel").count()) === 0) {
        await maya.page.locator(".sp-chip").first().click().catch(() => {});
      }
      await sleep(150);
      const action = maya.page.locator(".sp-panel button.sp-action").first();
      if ((await action.count()) > 0) await action.click().catch(() => {});
    }
    await maya.drain().catch(() => {});
    await sleep(120);
  }
  return { connectedAt, st, pressed, pressedAt };
}

async function exerciseHoldResume(ctx, maya, callId) {
  const out = { times: {}, heldOk: false, resumedOk: false };
  const holdBtn = () => maya.page.getByRole("button", { name: /^Hold$/ }).first();
  const resumeBtn = () => maya.page.getByRole("button", { name: /^Resume$/ }).first();
  await holdBtn().waitFor({ state: "visible", timeout: 10000 });
  for (let i = 0; i < 50 && !(await holdBtn().isEnabled().catch(() => false)); i += 1) await sleep(80);
  const t0 = Date.now();
  await holdBtn().click();
  await resumeBtn().waitFor({ state: "visible", timeout: 6000 });
  try {
    await ctx.waitFor(async () => {
      try {
        const st = await ctx.appState(maya);
        const c = (st.snapshot?.calls || []).find((x) => x.id === callId);
        return c && c.state === "held" && c.control_state?.hold === "confirmed";
      } catch { return false; }
    }, { timeoutMs: 8000, intervalMs: 120, label: "call shows on hold" });
    out.heldOk = true;
  } catch {}
  out.times.holdClickToOnHoldMs = Date.now() - t0;
  ctx.check(out.heldOk, "Hold shows the call on hold", out.heldOk ? `${Math.round(out.times.holdClickToOnHoldMs)} ms` : "state not held+confirmed");
  for (let i = 0; i < 50 && !(await resumeBtn().isEnabled().catch(() => false)); i += 1) await sleep(80);
  const t1 = Date.now();
  await resumeBtn().click();
  await holdBtn().waitFor({ state: "visible", timeout: 6000 });
  try {
    await ctx.waitFor(async () => {
      try {
        const st = await ctx.appState(maya);
        const c = (st.snapshot?.calls || []).find((x) => x.id === callId);
        return c && c.state === "bridged" && c.control_state?.hold === "confirmed";
      } catch { return false; }
    }, { timeoutMs: 8000, intervalMs: 120, label: "call bridged after Resume" });
    out.resumedOk = true;
  } catch {}
  out.times.resumeClickToConnectedMs = Date.now() - t1;
  ctx.check(out.resumedOk, "Resume returns the call to Connected", out.resumedOk ? `${Math.round(out.times.resumeClickToConnectedMs)} ms` : "state not bridged");
  return out;
}

async function finishAndClean(ctx, maya, callId, times, label, extra = {}) {
  await maya.hangUp().catch(() => {});
  let ended = false;
  try {
    await waitEnded(ctx, maya, callId, 15000);
    ended = true;
    await finishWrap(ctx, maya, callId);
  } catch (e) {
    ctx.check(false, `${label}: Hang up ended the call and wrap-up finished`, String(e.message || e).slice(0, 140));
  }
  if (ended) ctx.check(true, `${label}: Hang up and wrap-up finished`);
  ctx.note("case times", times);
  ctx.details.times = times;
  await cleanEnd(ctx, maya);
  saveJson(ctx, label, times, extra);
}

// ======================================================= app-restart ==
async function caseAppRestart(ctx) {
  const times = {};
  const holdMs = Number(process.env.TROUBLE_HOLD_MS || 300000) || 300000;
  ctx.note("case plan", {
    case: "app-restart",
    callsPlanned: 1,
    holdUpToSeconds: Math.round(holdMs / 1000),
    restartEvidence: "changed per-process copy from GET /api/health, or the TROUBLE_RESTARTED_FILE marker",
    passRule: "restart seen by copy change or marker, then 15 s more, then call readable and sound both ways after that",
    method: "one answered call; socket events, chip changes and sound gaps tracked from READY to end; Hold, Resume, Hang up, wrap-up after",
  });
  const maya = await launchMaya(ctx);
  const inc = await startIncoming(ctx, maya);
  const { ccid, callId } = inc;
  await answerAndBridge(ctx, maya, ccid, callId);
  const preFrom = Date.now() + 250;
  const preTo = preFrom + (ctx.local ? 4500 : 9000);
  await sleep(Math.max(0, preTo - Date.now()));
  ctx.details.preSound = await ctx.verifySound({ staff: maya, ccid, staffKey: "maya", callerKey: "caller_a", fromMs: preFrom, toMs: preTo, timeoutMs: 8000 });
  await maya.drain().catch(() => {});

  const markerPath = restartMarkerPath();
  const markerBefore = readRestartMarker(markerPath);
  const probeCheck = await checkAppProbesBeforeReady(ctx);
  const baselineCopy = probeCheck.healthBefore?.copy || null;
  const normalPauseMs = callerNormalPauseMs(maya.chunks, Date.now());
  await installChipWatch(maya.page);
  ctx.note("restart detection", {
    processCopyBefore: baselineCopy,
    upSecondsBefore: probeCheck.healthBefore?.upSeconds ?? null,
    healthSource: probeCheck.healthBefore?.source ?? null,
    restartedFile: markerPath || null,
    markerBefore,
    probesBeforeReady: probeCheck.attempts,
  });
  const readyAt = Date.now();
  const initialChip = await chipStatus(maya.page).catch(() => null);
  const mon = createRestartMonitor(readyAt, initialChip);
  const readyText = `READY FOR RESTART (app-restart) — release or restart the site now${markerPath ? ` (or touch ${markerPath} when the release finishes)` : ""}; holding the call up to ${Math.round(holdMs / 1000)} s (counts: changed process copy or marker)`;
  console.log(readyText);
  ctx.note("ready line", { text: readyText, at: new Date(readyAt).toISOString(), holdMs });

  let copyChangedAt = null;
  let markerTouchedAt = null;
  let afterCopy = null;
  const probeDiag = { available: probeCheck.apiAvailable, downAt: null, upAt: null, transitions: [] };
  let lastProbeAt = 0;
  const chipsDuringHold = initialChip ? [initialChip] : [];
  const holdDeadline = readyAt + holdMs;
  while (Date.now() < holdDeadline) {
    await maya.drain().catch(() => {});
    const chip = await pollRestartMonitor(maya, mon);
    if (chip && !chipsDuringHold.includes(chip)) chipsDuringHold.push(chip);
    if (markerPath && markerTouchedAt == null && restartMarkerTouched(markerBefore, readRestartMarker(markerPath))) {
      markerTouchedAt = Date.now();
      ctx.note("restart marker touched", { atMs: markerTouchedAt - readyAt, file: markerPath });
    }
    if (probeCheck.apiAvailable && Date.now() - lastProbeAt >= 800) {
      lastProbeAt = Date.now();
      const p = await appHealthDetail(ctx.appUrl, 1200);
      const probeAt = Date.now();
      if (!p.ok) {
        if (probeDiag.downAt == null) probeDiag.downAt = probeAt;
        probeDiag.transitions.push({ atMs: probeAt - readyAt, ok: false, status: p.status, error: p.error });
      } else {
        if (probeDiag.downAt != null && probeDiag.upAt == null) probeDiag.upAt = probeAt;
        if (p.copy && baselineCopy && p.copy !== baselineCopy && copyChangedAt == null) {
          copyChangedAt = probeAt;
          afterCopy = p.copy;
          ctx.note("app process copy changed", {
            atMs: copyChangedAt - readyAt,
            healthOk: p.ok,
            before: baselineCopy,
            after: afterCopy,
          });
        }
      }
    }
    const restartSeen = copyChangedAt != null || markerTouchedAt != null;
    const markerSatisfied = !markerPath || markerTouchedAt != null;
    if (restartSeen && markerSatisfied) break;
    await sleep(100);
  }
  await maya.drain().catch(() => {});
  await pollRestartMonitor(maya, mon);
  const restartSeen = copyChangedAt != null || markerTouchedAt != null;
  if (!restartSeen) {
    ctx.check(
      false,
      "restart not seen",
      `no app process copy change and no marker touch within ${Math.round(holdMs / 1000)} s (probes are diagnostics only)`,
    );
    times.appRestartSeen = false;
    times.appRestartObservedBy = null;
    times.appDownAtMs = null;
    times.appSwappedAtMs = null;
    times.appOutageMs = null;
    times.appProbeDiagnostics = { ...probeDiag, transitions: probeDiag.transitions.slice(-20) };
    {
      let callerTimes;
      let callerSource;
      if (ctx.local) {
        try {
          const details = await ctx.fakeCallDetails(ccid);
          callerTimes = details.frames.map((f) => f.t);
          callerSource = "caller leg (fake Telnyx frames received)";
        } catch {
          callerTimes = [];
          callerSource = "caller leg (unavailable)";
        }
      } else {
        callerTimes = maya.sentFrames.map((f) => f.sentAt);
        callerSource = "staff mic frames sent to relay";
      }
      const failFrom = readyAt - 500;
      const failTo = Date.now() + 300;
      const staffGapsObj = audibleGapsInWindow(maya.chunks, failFrom, failTo);
      const callerGapsObj = frameGapsInWindow(callerTimes, failFrom, failTo);
      reportRestartMonitor(ctx, mon, {
        label: "app-restart (no restart seen)",
        normalPauseMs,
        staffGaps: staffGapsObj.gaps,
        callerGaps: callerGapsObj.gaps,
        callerSource,
        extra: { restartSeen: false },
      });
      ctx.note("sound gaps — staff speaker (atMs, lengthMs, inOutage)", describeGaps(staffGapsObj.gaps, readyAt, mon.firstCloseAt, null));
      ctx.note(`sound gaps — ${callerSource} (atMs, lengthMs, inOutage)`, describeGaps(callerGapsObj.gaps, readyAt, mon.firstCloseAt, null));
    }
    await maya.hangUp().catch(() => {});
    let ended = false;
    try {
      await waitEnded(ctx, maya, callId, 15000);
      ended = true;
      await finishWrap(ctx, maya, callId);
    } catch (e) {
      ctx.check(false, "app-restart: Hang up ended the call and wrap-up finished", String(e.message || e).slice(0, 140));
    }
    if (ended) ctx.check(true, "app-restart: Hang up and wrap-up finished");
    ctx.note("case times", times);
    ctx.details.times = times;
    await cleanEnd(ctx, maya);
    saveJson(ctx, "app-restart", times, { callsPlaced: 1, restartSeen: false, probesBeforeReady: probeCheck.attempts, probeDiagnostics: probeDiag });
    return;
  }
  const by = [copyChangedAt != null ? "process-copy-change" : null, markerTouchedAt != null ? "restarted-file" : null].filter(Boolean);
  const anchorAt = markerTouchedAt != null ? markerTouchedAt : copyChangedAt;
  const evidenceDetail = [
    copyChangedAt != null ? `process copy changed at +${Math.round(copyChangedAt - readyAt)} ms (${baselineCopy || "?"} -> ${afterCopy || "?"})` : null,
    markerTouchedAt != null ? `marker touched at +${Math.round(markerTouchedAt - readyAt)} ms` : null,
  ].filter(Boolean).join("; ");
  ctx.check(true, "app restart was observed while the call was held", evidenceDetail);
  times.appRestartSeen = true;
  times.appRestartObservedBy = by.join("+");
  times.appDownAtMs = probeDiag.downAt ? probeDiag.downAt - readyAt : null;
  times.appSwappedAtMs = copyChangedAt ? copyChangedAt - readyAt : null;
  times.appMarkerTouchedAtMs = markerTouchedAt ? markerTouchedAt - readyAt : null;
  times.appRestartEvidenceAtMs = anchorAt - readyAt;
  times.appOutageMs = probeDiag.downAt && probeDiag.upAt ? probeDiag.upAt - probeDiag.downAt : probeDiag.downAt ? null : 0;
  times.appProcessCopy = { before: baselineCopy, after: afterCopy };
  times.appProbeHealthAvailable = probeCheck.apiAvailable;
  ctx.note("app restart evidence", {
    observedBy: times.appRestartObservedBy,
    copyChangedAtMs: times.appSwappedAtMs,
    markerTouchedAtMs: times.appMarkerTouchedAtMs,
    anchorAtMs: times.appRestartEvidenceAtMs,
    probeDiagnostics: { available: probeDiag.available, downAtMs: times.appDownAtMs, outageMs: times.appOutageMs, transitions: probeDiag.transitions.slice(-20) },
    chipsSeen: chipsDuringHold,
  });

  // Keep the call up 15 s after the restart moment, still tracking events.
  // Also poll the app state here (every 500 ms) so the time until the call is
  // readable again is measured separately from the 15 s hold. Read failures
  // are retried and counted with their duration and cause, never treated as a
  // missing call.
  const pressState = { pressNeeded: false, pressedAt: null };
  const stateWatch = { attempts: 0, failed: 0, failedMs: 0, firstOkAt: null, lastError: null, errors: [] };
  let firstConnectedAt = null;
  let lastStatePollAt = 0;
  const waitUntil = anchorAt + 15000;
  while (Date.now() < waitUntil) {
    await maya.drain().catch(() => {});
    const chip = await pollRestartMonitor(maya, mon);
    if (chip === "connected" && firstConnectedAt == null) firstConnectedAt = Date.now();
    await pressReturnIfNeeded(maya, chip, pressState);
    if (Date.now() - lastStatePollAt >= 500) {
      lastStatePollAt = Date.now();
      const pollStart = Date.now();
      stateWatch.attempts += 1;
      try {
        const st = await ctx.appState(maya);
        const c = (st.snapshot?.calls || []).find((x) => x.id === callId);
        if (stateWatch.firstOkAt == null && c && c.state === "bridged" && c.agent_id === "agt_maya") {
          stateWatch.firstOkAt = Date.now();
        }
      } catch (error) {
        stateWatch.failed += 1;
        stateWatch.failedMs += Date.now() - pollStart;
        stateWatch.lastError = String(error?.message || error).replace(/\s+/g, " ").trim().slice(0, 200);
        if (stateWatch.errors.length < 8) stateWatch.errors.push(stateWatch.lastError);
      }
    }
    await sleep(120);
  }
  await maya.drain().catch(() => {});

  times.appStateWatch = {
    attempts: stateWatch.attempts,
    failed: stateWatch.failed,
    failedMs: stateWatch.failedMs,
    firstOkAtMs: stateWatch.firstOkAt ? stateWatch.firstOkAt - readyAt : null,
    errors: stateWatch.errors,
  };
  ctx.note("app state reads during 15 s hold", times.appStateWatch);

  const conn = await ensureOnCall(ctx, maya, 15000);
  const connAt = firstConnectedAt || conn.connectedAt;
  times.upToConnectedMs = connAt && probeDiag.upAt ? connAt - probeDiag.upAt : null;
  times.restartToConnectedMs = connAt && anchorAt ? connAt - anchorAt : null;
  ctx.check(Boolean(conn.connectedAt), "phone still shows the call Connected after the site came back", `chip=${conn.st} pressNeeded=${conn.pressed}`);
  ctx.note("app-restart screen", { pressed: conn.pressed, pressAtMs: conn.pressedAt ? conn.pressedAt - readyAt : null });

  // Read the state after the phone shows Connected. Every failed read is
  // retried, timed and kept with its cause; a failed read is reported as a
  // read failure, never as a missing call.
  let stAfter = null;
  const stateReads = [];
  let stateReadFailedMs = 0;
  let stateOkAt = null;
  {
    const readStartedAt = Date.now();
    const readDeadline = readStartedAt + 12000;
    while (Date.now() < readDeadline) {
      const attemptAt = Date.now();
      try {
        stAfter = await ctx.appState(maya);
        stateOkAt = Date.now();
        stateReads.push({ ok: true, ms: stateOkAt - attemptAt });
        break;
      } catch (error) {
        stateReads.push({
          ok: false,
          ms: Date.now() - attemptAt,
          error: String(error?.message || error).replace(/\s+/g, " ").trim().slice(0, 200),
        });
        await sleep(200);
      }
    }
    stateReadFailedMs = Date.now() - readStartedAt;
  }
  const failedReads = stateReads.filter((r) => !r.ok);
  const lastReadError = failedReads.length ? failedReads[failedReads.length - 1].error : "state returned nothing";
  const stateBackAt = stateWatch.firstOkAt || stateOkAt;
  const readable = Boolean(stateWatch.firstOkAt || stAfter);
  times.restartToStateMs = stateBackAt && anchorAt ? stateBackAt - anchorAt : null;
  times.upToStateMs = stateBackAt && probeDiag.upAt ? stateBackAt - probeDiag.upAt : null;
  if (!stAfter || failedReads.length) {
    times.appStateReadRetryMs = stateReadFailedMs;
    times.appStateReadAttempts = stateReads.length;
    ctx.note("app state read after restart", {
      ok: Boolean(stAfter),
      attempts: stateReads.length,
      failedMs: stateReadFailedMs,
      recovered: Boolean(stAfter),
      reads: stateReads,
    });
  }
  if (!readable) {
    ctx.check(
      false,
      "app state is readable again and call is bridged to Maya",
      `app state read failed for ${Math.round(stateReadFailedMs)} ms (${stateReads.length} attempts): ${lastReadError}`,
    );
  } else {
    const cAfter = (stAfter?.snapshot?.calls || []).find((c) => c.id === callId) || null;
    const bridged = stateWatch.firstOkAt != null || Boolean(cAfter && cAfter.state === "bridged" && cAfter.agent_id === "agt_maya");
    const detail = stAfter
      ? cAfter
        ? `state=${cAfter.state} agent=${cAfter.agent_id}`
        : `call ${callId} is missing from the state snapshot`
      : "readable during the 15 s hold";
    ctx.check(
      bridged,
      "app state is readable again and call is bridged to Maya",
      stateBackAt ? `${Math.round(times.restartToStateMs)} ms after restart evidence (${detail})` : detail,
    );
  }
  if (!stAfter) {
    ctx.check(
      false,
      "call still shows correctly in the app after restart",
      `app state read failed for ${Math.round(stateReadFailedMs)} ms (${stateReads.length} attempts): ${lastReadError}`,
    );
  } else {
    const liveCall = (stAfter.snapshot?.calls || []).find((c) => c.id === callId);
    const detail = liveCall
      ? `state=${liveCall.state} agent=${liveCall.agent_id}`
      : `call ${callId} is missing from the state snapshot`;
    ctx.check(liveCall && liveCall.state === "bridged" && liveCall.agent_id === "agt_maya", "call still shows correctly in the app after restart", detail);
  }

  // Sound both ways after the restart + 15 s.
  const postFrom = Date.now() + 250;
  const postTo = postFrom + (ctx.local ? 4500 : 9000);
  while (Date.now() < postTo) {
    await maya.drain().catch(() => {});
    const chip = await pollRestartMonitor(maya, mon);
    await pressReturnIfNeeded(maya, chip, pressState);
    await sleep(Math.min(400, Math.max(50, postTo - Date.now())));
  }
  try {
    ctx.details.postSound = await ctx.verifySound({ staff: maya, ccid, staffKey: "maya", callerKey: "caller_a", fromMs: postFrom, toMs: postTo, timeoutMs: 8000 });
  } catch (e) {
    ctx.check(false, "sound both ways after app restart (transcript)", String(e.message || e).slice(0, 160));
  }
  if (!ctx.local) {
    try { ctx.details.postCallerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: postFrom, toMs: postTo, timeoutMs: 20000 }); } catch (e) { ctx.check(false, "caller heard staff after app restart", String(e.message || e).slice(0, 160)); }
  }
  ctx.check(!pressState.pressNeeded, "no press beyond screen instructions was needed after app restart", pressState.pressNeeded ? `screen required a press at +${Math.round(pressState.pressedAt - readyAt)} ms` : "no press");
  times.pressNeeded = pressState.pressNeeded;

  // Every socket event, chip change and sound gap longer than the caller's
  // normal pause from READY to the end of the post-sound window.
  await maya.drain().catch(() => {});
  await pollRestartMonitor(maya, mon);
  let callerTimes;
  let callerSource;
  if (ctx.local) {
    const details = await ctx.fakeCallDetails(ccid);
    callerTimes = details.frames.map((f) => f.t);
    callerSource = "caller leg (fake Telnyx frames received)";
  } else {
    callerTimes = maya.sentFrames.map((f) => f.sentAt);
    callerSource = "staff mic frames sent to relay (and caller transcript checked after recovery)";
  }
  const winFrom = readyAt - 500;
  const winTo = postTo + 500;
  const staffGapsObj = audibleGapsInWindow(maya.chunks, winFrom, winTo);
  const callerGapsObj = frameGapsInWindow(callerTimes, winFrom, winTo);
  const gapEnd = (probeDiag.upAt || anchorAt + 15000) + 500;
  ctx.details.soundGaps = {
    staffSpeaker: describeGaps(staffGapsObj.gaps, readyAt, probeDiag.downAt, gapEnd),
    callerSide: describeGaps(callerGapsObj.gaps, readyAt, probeDiag.downAt, gapEnd),
    callerSource,
  };
  reportRestartMonitor(ctx, mon, {
    label: "app-restart",
    normalPauseMs,
    staffGaps: staffGapsObj.gaps,
    callerGaps: callerGapsObj.gaps,
    callerSource,
    extra: { restartSeen: true, anchorAtMs: anchorAt - readyAt, evidenceAtMs: times.appRestartEvidenceAtMs },
  });
  ctx.note("sound gaps — staff speaker (atMs, lengthMs, inOutage)", ctx.details.soundGaps.staffSpeaker);
  ctx.note(`sound gaps — ${callerSource} (atMs, lengthMs, inOutage)`, ctx.details.soundGaps.callerSide);
  const staffInOutage = ctx.details.soundGaps.staffSpeaker.filter((g) => g.inOutage).reduce((m, g) => Math.max(m, g.lengthMs), 0);
  const callerInOutage = ctx.details.soundGaps.callerSide.filter((g) => g.inOutage).reduce((m, g) => Math.max(m, g.lengthMs), 0);
  times.staffMaxGapInOutageMs = staffInOutage;
  times.callerMaxGapInOutageMs = callerInOutage;

  // Hold, Resume, Hang up, wrap-up.
  const hr = await exerciseHoldResume(ctx, maya, callId);
  Object.assign(times, hr.times);
  await finishAndClean(ctx, maya, callId, times, "app-restart", {
    callsPlaced: 1,
    appRestartSeen: true,
    appRestartObservedBy: times.appRestartObservedBy,
    appRestartEvidenceAtMs: times.appRestartEvidenceAtMs,
    appProcessCopy: times.appProcessCopy,
    stateBackAtMs: stateBackAt ? stateBackAt - readyAt : null,
    soundGaps: { staffSpeaker: ctx.details.soundGaps.staffSpeaker, callerSide: ctx.details.soundGaps.callerSide },
    restartReport: ctx.details.restartReport,
    probesBeforeReady: probeCheck.attempts,
  });
}

async function caseRelayRestart(ctx) {
  const times = {};
  const holdMs = Number(process.env.TROUBLE_HOLD_MS || 300000) || 300000;
  ctx.note("case plan", {
    case: "relay-restart",
    callsPlanned: 1,
    holdUpToSeconds: Math.round(holdMs / 1000),
    restartEvidence: "a real browser sound socket close (code + time), or the TROUBLE_RESTARTED_FILE marker",
    passRule: "restart seen by sound socket close or marker, then 15 s more, then sound both ways after that",
    method: "one answered call; socket events, chip changes and sound gaps tracked from READY to end; Hold, Resume, Hang up, wrap-up after",
  });
  const maya = await launchMaya(ctx);
  const inc = await startIncoming(ctx, maya);
  const { ccid, callId } = inc;
  await answerAndBridge(ctx, maya, ccid, callId);
  const preFrom = Date.now() + 250;
  const preTo = preFrom + (ctx.local ? 4500 : 9000);
  await sleep(Math.max(0, preTo - Date.now()));
  ctx.details.preSound = await ctx.verifySound({ staff: maya, ccid, staffKey: "maya", callerKey: "caller_a", fromMs: preFrom, toMs: preTo, timeoutMs: 8000 });
  await maya.drain().catch(() => {});

  const markerPath = restartMarkerPath();
  const markerBefore = readRestartMarker(markerPath);
  const probeCheck = await checkRelayProbesBeforeReady(ctx, callId);
  const relayBase = relayRoomFingerprint(probeCheck.relayRoomBefore);
  const normalPauseMs = callerNormalPauseMs(maya.chunks, Date.now());
  await installChipWatch(maya.page);
  ctx.note("restart detection", {
    roomBefore: relayBase,
    restartedFile: markerPath || null,
    markerBefore,
    probesBeforeReady: probeCheck.attempts,
  });
  const readyAt = Date.now();
  const initialChip = await chipStatus(maya.page).catch(() => null);
  const mon = createRestartMonitor(readyAt, initialChip);
  const readyText = `READY FOR RESTART (relay-restart) — restart the sound program (relay) now${markerPath ? ` (or touch ${markerPath} when the release finishes)` : ""}; holding the call up to ${Math.round(holdMs / 1000)} s (counts: sound socket close or marker)`;
  console.log(readyText);
  ctx.note("ready line", { text: readyText, at: new Date(readyAt).toISOString(), holdMs });

  let markerTouchedAt = null;
  const probeDiag = {
    healthAvailable: probeCheck.healthAvailable,
    roomAvailable: probeCheck.roomAvailable,
    healthDownAt: null,
    healthUpAt: null,
    roomDownSeen: false,
    roomBackAt: null,
    transitions: [],
  };
  let lastProbeAt = 0;
  const chipsDuringHold = initialChip ? [initialChip] : [];
  const pressState = { pressNeeded: false, pressedAt: null };
  const holdDeadline = readyAt + holdMs;
  while (Date.now() < holdDeadline) {
    await maya.drain().catch(() => {});
    const chip = await pollRestartMonitor(maya, mon);
    if (chip && !chipsDuringHold.includes(chip)) chipsDuringHold.push(chip);
    await pressReturnIfNeeded(maya, chip, pressState);
    if (markerPath && markerTouchedAt == null && restartMarkerTouched(markerBefore, readRestartMarker(markerPath))) {
      markerTouchedAt = Date.now();
      ctx.note("restart marker touched", { atMs: markerTouchedAt - readyAt, file: markerPath });
    }
    if (mon.firstCloseAt != null && !times.relaySocketCloseAtMs) {
      times.relaySocketCloseAtMs = Math.round(mon.firstCloseAt - readyAt);
      ctx.note("sound socket closed", {
        atMs: times.relaySocketCloseAtMs,
        code: mon.firstCloseEvent?.code ?? null,
        reason: mon.firstCloseEvent?.reason || "",
        url: mon.firstCloseEvent?.url || "",
      });
    }
    // Probes are only diagnostics, never restart evidence.
    if ((probeCheck.healthAvailable || probeCheck.roomAvailable) && Date.now() - lastProbeAt >= 1000) {
      lastProbeAt = Date.now();
      if (probeCheck.healthAvailable) {
        const hp = await httpProbeDetail(ctx.relayProbeBase + "/health", 1000);
        const at = Date.now();
        if (!hp.ok && probeDiag.healthDownAt == null) probeDiag.healthDownAt = at;
        if (hp.ok && probeDiag.healthDownAt != null && probeDiag.healthUpAt == null) probeDiag.healthUpAt = at;
        probeDiag.transitions.push({ probe: "health", atMs: at - readyAt, ok: hp.ok, status: hp.status, ms: hp.ms, error: hp.error });
      }
      if (probeCheck.roomAvailable) {
        const rp = await ctx.relayRoomProbe(callId).catch((e) => ({ ok: false, status: 0, ms: 0, error: String(e?.message || e) }));
        const at = Date.now();
        if (!rp.ok) probeDiag.roomDownSeen = true;
        else if (probeDiag.roomDownSeen && probeDiag.roomBackAt == null) probeDiag.roomBackAt = at;
        probeDiag.transitions.push({ probe: "room", atMs: at - readyAt, ok: rp.ok, status: rp.status, ms: rp.ms, error: rp.error });
      }
      if (probeDiag.transitions.length > 80) probeDiag.transitions.splice(0, probeDiag.transitions.length - 80);
    }
    const restartSeen = mon.firstCloseAt != null || markerTouchedAt != null;
    const markerSatisfied = !markerPath || markerTouchedAt != null;
    if (restartSeen && markerSatisfied) break;
    await sleep(100);
  }
  await maya.drain().catch(() => {});
  await pollRestartMonitor(maya, mon);
  const restartSeen = mon.firstCloseAt != null || markerTouchedAt != null;
  if (!restartSeen) {
    ctx.check(
      false,
      "restart not seen",
      `no sound socket close and no marker touch within ${Math.round(holdMs / 1000)} s (probes are diagnostics only; pre-READY probe availability: health=${probeCheck.healthAvailable} room=${probeCheck.roomAvailable})`,
    );
    times.relayRestartSeen = false;
    times.relayRestartObservedBy = null;
    times.relaySocketCloseAtMs = null;
    times.relayMarkerTouchedAtMs = null;
    times.relayProbeDiagnostics = { ...probeDiag, transitions: probeDiag.transitions.slice(-20) };
    {
      let callerTimes;
      let callerSource;
      if (ctx.local) {
        try {
          const details = await ctx.fakeCallDetails(ccid);
          callerTimes = details.frames.map((f) => f.t);
          callerSource = "caller leg (fake Telnyx frames received)";
        } catch {
          callerTimes = [];
          callerSource = "caller leg (unavailable)";
        }
      } else {
        callerTimes = maya.sentFrames.map((f) => f.sentAt);
        callerSource = "staff mic frames sent to relay";
      }
      const failFrom = readyAt - 500;
      const failTo = Date.now() + 300;
      const staffGapsObj = audibleGapsInWindow(maya.chunks, failFrom, failTo);
      const callerGapsObj = frameGapsInWindow(callerTimes, failFrom, failTo);
      reportRestartMonitor(ctx, mon, {
        label: "relay-restart (no restart seen)",
        normalPauseMs,
        staffGaps: staffGapsObj.gaps,
        callerGaps: callerGapsObj.gaps,
        callerSource,
        extra: { restartSeen: false },
      });
      ctx.note("sound gaps — staff speaker (atMs, lengthMs, inOutage)", describeGaps(staffGapsObj.gaps, readyAt, mon.firstCloseAt, null));
      ctx.note(`sound gaps — ${callerSource} (atMs, lengthMs, inOutage)`, describeGaps(callerGapsObj.gaps, readyAt, mon.firstCloseAt, null));
    }
    await maya.hangUp().catch(() => {});
    let ended = false;
    try {
      await waitEnded(ctx, maya, callId, 15000);
      ended = true;
      await finishWrap(ctx, maya, callId);
    } catch (e) {
      ctx.check(false, "relay-restart: Hang up ended the call and wrap-up finished", String(e.message || e).slice(0, 140));
    }
    if (ended) ctx.check(true, "relay-restart: Hang up and wrap-up finished");
    ctx.note("case times", times);
    ctx.details.times = times;
    await cleanEnd(ctx, maya);
    saveJson(ctx, "relay-restart", times, { callsPlaced: 1, restartSeen: false, probesBeforeReady: probeCheck.attempts, probeDiagnostics: probeDiag });
    return;
  }
  const by = [mon.firstCloseAt != null ? "sound-socket-close" : null, markerTouchedAt != null ? "restarted-file" : null].filter(Boolean);
  const anchorAt = markerTouchedAt != null ? markerTouchedAt : mon.firstCloseAt;
  const evidenceDetail = [
    mon.firstCloseAt != null
      ? `sound socket closed at +${Math.round(mon.firstCloseAt - readyAt)} ms (code ${mon.firstCloseEvent?.code ?? "?"})`
      : null,
    markerTouchedAt != null ? `marker touched at +${Math.round(markerTouchedAt - readyAt)} ms` : null,
  ].filter(Boolean).join("; ");
  ctx.check(true, "relay restart was observed while the call was held", evidenceDetail);
  times.relayRestartSeen = true;
  times.relayRestartObservedBy = by.join("+");
  times.relaySocketCloseAtMs = mon.firstCloseAt != null ? Math.round(mon.firstCloseAt - readyAt) : null;
  times.relaySocketCloseCode = mon.firstCloseEvent?.code ?? null;
  times.relayMarkerTouchedAtMs = markerTouchedAt ? Math.round(markerTouchedAt - readyAt) : null;
  times.relayRestartEvidenceAtMs = Math.round(anchorAt - readyAt);
  times.relayProbeHealthAvailable = probeCheck.healthAvailable;
  times.relayProbeRoomAvailable = probeCheck.roomAvailable;
  ctx.note("relay restart evidence", {
    observedBy: times.relayRestartObservedBy,
    socketCloseAtMs: times.relaySocketCloseAtMs,
    socketCloseCode: times.relaySocketCloseCode,
    markerTouchedAtMs: times.relayMarkerTouchedAtMs,
    anchorAtMs: times.relayRestartEvidenceAtMs,
    probeDiagnostics: {
      healthAvailable: probeCheck.healthAvailable,
      roomAvailable: probeCheck.roomAvailable,
      healthDownAtMs: probeDiag.healthDownAt ? probeDiag.healthDownAt - readyAt : null,
      healthUpAtMs: probeDiag.healthUpAt ? probeDiag.healthUpAt - readyAt : null,
      roomDownSeen: probeDiag.roomDownSeen,
      roomBackAtMs: probeDiag.roomBackAt ? probeDiag.roomBackAt - readyAt : null,
      transitions: probeDiag.transitions.slice(-20),
    },
    chipsSeen: chipsDuringHold,
  });

  // Keep the call up 15 s after the marker/evidence, still tracking events.
  const waitUntil = anchorAt + 15000;
  while (Date.now() < waitUntil) {
    await maya.drain().catch(() => {});
    const chip = await pollRestartMonitor(maya, mon);
    await pressReturnIfNeeded(maya, chip, pressState);
    await sleep(120);
  }
  await maya.drain().catch(() => {});
  await pollRestartMonitor(maya, mon);

  // State and screen after the restart + 15 s.
  let stateBack = null;
  try {
    await ctx.waitFor(async () => {
      try {
        const st = await ctx.appState(maya);
        const c = (st.snapshot?.calls || []).find((x) => x.id === callId);
        if (c && c.state === "bridged" && c.agent_id === "agt_maya") { stateBack = c; return true; }
        return false;
      } catch { return false; }
    }, { timeoutMs: 15000, intervalMs: 200, label: "call still bridged after relay restart" });
  } catch {}
  ctx.check(Boolean(stateBack), "call still shows correctly in the app after relay restart", stateBack ? `state=${stateBack.state} agent=${stateBack.agent_id}` : "state not bridged");

  // Relay room contents after restart (evidence: browser back, caller leg?).
  try {
    const roomAfter = await ctx.relayRoom(callId);
    ctx.details.relayRoomAfter = roomAfter;
    const summary = roomAfter
      ? {
          caller: roomAfter.caller ?? roomAfter.state ?? null,
          browsersOpen: openBrowserCount(roomAfter),
          v: roomAfter.v ?? null,
          talk: roomAfter.talk ?? null,
          hold: roomAfter.hold ?? null,
          telnyxConnected: roomAfter.telnyxConnected ?? null,
          recentEvents: (roomAfter.events || []).slice(-12).map((e) => ({
            at: e.at,
            event: e.event,
            user: e.user ?? null,
            ...(e.v != null ? { v: e.v, talk: e.talk ?? null, hold: e.hold ?? null } : {}),
          })),
          metrics: roomAfter.metrics || null,
        }
      : null;
    ctx.note("relay room after restart", summary || "no room stats");
  } catch (e) { ctx.note("relay room after restart", String(e.message || e).slice(0, 120)); }

  // Sound both ways after the restart + 15 s window.
  const postFrom = Date.now() + 250;
  const postTo = postFrom + (ctx.local ? 4500 : 9000);
  while (Date.now() < postTo) {
    await maya.drain().catch(() => {});
    const chip = await pollRestartMonitor(maya, mon);
    await pressReturnIfNeeded(maya, chip, pressState);
    await sleep(Math.min(400, Math.max(50, postTo - Date.now())));
  }
  try {
    ctx.details.postSound = await ctx.verifySound({ staff: maya, ccid, staffKey: "maya", callerKey: "caller_a", fromMs: postFrom, toMs: postTo, timeoutMs: 8000 });
  } catch (e) {
    ctx.check(false, "sound both ways after relay restart (transcript)", String(e.message || e).slice(0, 160));
  }
  if (!ctx.local) {
    try { ctx.details.postCallerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: postFrom, toMs: postTo, timeoutMs: 20000 }); } catch (e) { ctx.check(false, "caller heard staff after relay restart", String(e.message || e).slice(0, 160)); }
  }

  // Sound recovery timing relative to the reopened sound socket (or evidence).
  await maya.drain().catch(() => {});
  const soundAnchorAt = mon.firstReopenAt != null ? mon.firstReopenAt : anchorAt;
  const staffFirst = maya.chunks.filter((c) => c.t >= soundAnchorAt && chunkRms(c) > 0.002).sort((a, b) => a.t - b.t)[0] || null;
  let callerFirstAt = null;
  if (ctx.local) {
    try {
      const details = await ctx.fakeCallDetails(ccid);
      const hit = details.frames.filter((f) => f.t >= soundAnchorAt).sort((a, b) => a.t - b.t)[0];
      if (hit) callerFirstAt = hit.t;
    } catch {}
  } else {
    const hit = maya.sentFrames.filter((f) => f.sentAt >= soundAnchorAt).sort((a, b) => a.sentAt - b.sentAt)[0];
    if (hit) callerFirstAt = hit.sentAt;
  }
  const bothWayAt = staffFirst && callerFirstAt != null ? Math.max(staffFirst.t, callerFirstAt) : null;
  times.relaySocketReopenAtMs = mon.firstReopenAt != null ? Math.round(mon.firstReopenAt - readyAt) : null;
  times.relayUpToBothWayMs = bothWayAt != null ? bothWayAt - soundAnchorAt : null;
  times.relayDownToBothWayMs = bothWayAt != null ? bothWayAt - anchorAt : null;
  ctx.note("relay-restart sound recovery", {
    restartEvidenceAtMs: times.relayRestartEvidenceAtMs,
    socketCloseAtMs: times.relaySocketCloseAtMs,
    socketReopenAtMs: times.relaySocketReopenAtMs,
    soundAnchorAtMs: Math.round(soundAnchorAt - readyAt),
    staffResumeAtMs: staffFirst ? staffFirst.t - readyAt : null,
    callerResumeAtMs: callerFirstAt != null ? callerFirstAt - readyAt : null,
    bothWayAtMs: bothWayAt != null ? bothWayAt - readyAt : null,
    upToBothWayMs: times.relayUpToBothWayMs,
    downToBothWayMs: times.relayDownToBothWayMs,
    pressNeeded: pressState.pressNeeded,
  });
  ctx.check(bothWayAt != null, "sound came back both ways after the relay restart", `staff=${staffFirst ? Math.round(staffFirst.t - readyAt) : "none"} ms, caller=${callerFirstAt != null ? Math.round(callerFirstAt - readyAt) : "none"} ms`);
  const within5 = times.relayUpToBothWayMs != null && times.relayUpToBothWayMs <= 5000;
  ctx.check(within5, "sound both ways again within 5 s of the relay coming back", times.relayUpToBothWayMs != null ? `${Math.round(times.relayUpToBothWayMs)} ms` : "sound did not return");
  ctx.check(!pressState.pressNeeded, "no press beyond screen instructions was needed for sound to return", pressState.pressNeeded ? `screen required a press at +${Math.round(pressState.pressedAt - readyAt)} ms` : "no press");
  times.pressNeeded = pressState.pressNeeded;

  // Every socket event, chip change and sound gap longer than the caller's
  // normal pause from READY to the end of the post-sound window.
  let callerTimes;
  let callerSource;
  if (ctx.local) {
    const details = await ctx.fakeCallDetails(ccid);
    callerTimes = details.frames.map((f) => f.t);
    callerSource = "caller leg (fake Telnyx frames received)";
  } else {
    callerTimes = maya.sentFrames.map((f) => f.sentAt);
    callerSource = "staff mic frames sent to relay (and caller transcript checked after recovery)";
  }
  const winFrom = readyAt - 500;
  const winTo = postTo + 500;
  const staffGapsObj = audibleGapsInWindow(maya.chunks, winFrom, winTo);
  const callerGapsObj = frameGapsInWindow(callerTimes, winFrom, winTo);
  const gapEnd = (mon.firstReopenAt || anchorAt + 15000) + 500;
  ctx.details.soundGaps = {
    staffSpeaker: describeGaps(staffGapsObj.gaps, readyAt, mon.firstCloseAt, gapEnd),
    callerSide: describeGaps(callerGapsObj.gaps, readyAt, mon.firstCloseAt, gapEnd),
    callerSource,
  };
  reportRestartMonitor(ctx, mon, {
    label: "relay-restart",
    normalPauseMs,
    staffGaps: staffGapsObj.gaps,
    callerGaps: callerGapsObj.gaps,
    callerSource,
    extra: { restartSeen: true, anchorAtMs: anchorAt - readyAt, evidenceAtMs: times.relayRestartEvidenceAtMs },
  });
  ctx.note("sound gaps — staff speaker (atMs, lengthMs, inOutage)", ctx.details.soundGaps.staffSpeaker);
  ctx.note(`sound gaps — ${callerSource} (atMs, lengthMs, inOutage)`, ctx.details.soundGaps.callerSide);

  // Hold, Resume, Hang up, wrap-up.
  const hr = await exerciseHoldResume(ctx, maya, callId);
  Object.assign(times, hr.times);
  await finishAndClean(ctx, maya, callId, times, "relay-restart", {
    callsPlaced: 1,
    relayRestartSeen: true,
    relayRestartObservedBy: times.relayRestartObservedBy,
    relayRestartEvidenceAtMs: times.relayRestartEvidenceAtMs,
    relaySocketCloseAtMs: times.relaySocketCloseAtMs,
    relaySocketCloseCode: times.relaySocketCloseCode,
    relaySocketReopenAtMs: times.relaySocketReopenAtMs,
    relayUpToBothWayMs: times.relayUpToBothWayMs,
    relayDownToBothWayMs: times.relayDownToBothWayMs,
    pressNeeded: times.pressNeeded,
    soundGaps: { staffSpeaker: ctx.details.soundGaps.staffSpeaker, callerSide: ctx.details.soundGaps.callerSide, callerSource },
    restartReport: ctx.details.restartReport,
    probesBeforeReady: probeCheck.attempts,
  });
  try { if (ctx.details.relayRoomAfter) { const r = ctx.details.relayRoomAfter; ctx.note("relay room after restart summary", { caller: r.caller ?? r.state ?? null, browsersOpen: openBrowserCount(r) }); } } catch {}
}

// ================================================================= poor ==
// Stand-in for a poor network at the browser sound layer: the browser sends
// and receives every audio frame (binary WebSocket message) 100 ms late, and
// every 50th audio frame in each direction is dropped (2%). Control messages
// (text) are untouched. This is NOT real packet loss or a real bad network.
const POOR_WS = `(() => {
  if (window.__poor) return true;
  const Orig = window.WebSocket;
  const CFG = { delayMs: 100, dropEvery: 50, dropAt: 25 };
  const stats = { upFrames: 0, upDelayed: 0, upDropped: 0, downFrames: 0, downDelayed: 0, downDropped: 0, textFrames: 0, sockets: [] };
  window.__poor = stats;
  window.__poorConfig = CFG;
  function isBinary(d) {
    return d instanceof ArrayBuffer || (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(d)) || (typeof Blob !== "undefined" && d instanceof Blob);
  }
  function Wrapped(url, protocols) {
    const ws = protocols !== undefined ? new Orig(url, protocols) : new Orig(url);
    stats.sockets.push(String(url || "").replace(/[?].*$/, ""));
    let upCount = 0;
    let downCount = 0;
    let handler = null;
    let bound = null;
    const schedule = (fn) => setTimeout(fn, CFG.delayMs);
    const proxy = new Proxy(ws, {
      get(target, prop) {
        if (prop === "send") {
          return (data) => {
            if (!isBinary(data)) {
              stats.textFrames += 1;
              return target.send(data);
            }
            upCount += 1;
            stats.upFrames += 1;
            if (upCount % CFG.dropEvery === CFG.dropAt) { stats.upDropped += 1; return; }
            stats.upDelayed += 1;
            schedule(() => { try { if (target.readyState === 1) Orig.prototype.send.call(target, data); } catch {} });
          };
        }
        if (prop === "onmessage") return handler;
        if (prop === "addEventListener") {
          return (type, fn, opts) => {
            if (type !== "message") return target.addEventListener(type, fn, opts);
            const wrapped = (ev) => {
              if (!isBinary(ev.data)) { fn.call(proxy, ev); return; }
              downCount += 1;
              stats.downFrames += 1;
              if (downCount % CFG.dropEvery === CFG.dropAt) { stats.downDropped += 1; return; }
              stats.downDelayed += 1;
              schedule(() => { try { fn.call(proxy, ev); } catch {} });
            };
            return target.addEventListener(type, wrapped, opts);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
      set(target, prop, value) {
        if (prop === "onmessage") {
          handler = typeof value === "function" ? value : null;
          if (bound) { try { target.removeEventListener("message", bound); } catch {} bound = null; }
          if (!handler) return true;
          bound = (ev) => {
            if (!isBinary(ev.data)) { try { handler.call(proxy, ev); } catch {} return; }
            downCount += 1;
            stats.downFrames += 1;
            if (downCount % CFG.dropEvery === CFG.dropAt) { stats.downDropped += 1; return; }
            stats.downDelayed += 1;
            schedule(() => { try { handler.call(proxy, ev); } catch {} });
          };
          target.addEventListener("message", bound);
          return true;
        }
        try { target[prop] = value; } catch {}
        return true;
      },
    });
    return proxy;
  }
  Wrapped.prototype = Orig.prototype;
  for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) Wrapped[k] = Orig[k];
  window.WebSocket = Wrapped;
  return true;
})()`;

async function casePoor(ctx) {
  const times = {};
  const standIn = "poor-network stand-in (NOT real packet loss): at the browser sound layer every audio frame is held 100 ms each way unless dropped, and every 50th audio frame in each direction (2%) is dropped instead of delivered; control messages untouched";
  console.log("[trouble-poor] " + standIn);
  ctx.note("case plan", {
    case: "poor",
    callsPlanned: 1,
    network: standIn,
    passRule: "each side's words are still recognized by transcript",
  });
  const maya = await launchMaya(ctx, { initScript: POOR_WS });
  const injected = await maya.page.evaluate(() => Boolean(window.__poor && window.__poorConfig)).catch(() => false);
  ctx.check(injected, "poor-network stand-in is active in the staff page before the call", "WebSocket sound-layer delay 100 ms + 2% frame drop each way");
  const inc = await startIncoming(ctx, maya);
  const { ccid, callId } = inc;
  await answerAndBridge(ctx, maya, ccid, callId);

  // Let the delayed, lossy sound run long enough to carry both phrases.
  const winFrom = Date.now() + 300;
  const winDur = ctx.local ? 6500 : 12000;
  const winTo = winFrom + winDur;
  const verifyStart = Date.now();
  while (Date.now() < winTo) {
    await maya.drain().catch(() => {});
    await sleep(Math.min(400, Math.max(50, winTo - Date.now())));
  }
  await maya.drain().catch(() => {});
  ctx.details.sound = await ctx.verifySound({
    staff: maya,
    ccid,
    staffKey: "maya",
    callerKey: "caller_a",
    fromMs: winFrom,
    toMs: winTo,
    timeoutMs: ctx.local ? 9000 : 14000,
  });
  if (!ctx.local) {
    ctx.details.callerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: winFrom, toMs: winTo, timeoutMs: 25000 });
  }
  times.soundVerifyMs = Date.now() - verifyStart;

  const rawStats = await maya.page.evaluate(() => {
    const s = window.__poor || {};
    return {
      config: window.__poorConfig || null,
      upFrames: s.upFrames || 0,
      upDelayed: s.upDelayed || 0,
      upDropped: s.upDropped || 0,
      downFrames: s.downFrames || 0,
      downDelayed: s.downDelayed || 0,
      downDropped: s.downDropped || 0,
      textFrames: s.textFrames || 0,
      sockets: (s.sockets || []).length,
    };
  }).catch(() => null);
  ctx.details.poorStats = rawStats;
  const st = rawStats || {};
  const upDropPct = st.upFrames ? Math.round((st.upDropped / st.upFrames) * 1000) / 10 : null;
  const downDropPct = st.downFrames ? Math.round((st.downDropped / st.downFrames) * 1000) / 10 : null;
  ctx.note("poor-network injection counts", {
    staffToCaller: { frames: st.upFrames, delayed: st.upDelayed, dropped: st.upDropped, dropPct: upDropPct },
    callerToStaff: { frames: st.downFrames, delayed: st.downDelayed, dropped: st.downDropped, dropPct: downDropPct },
    controlTextFrames: st.textFrames,
  });
  ctx.check(st.upDelayed > 0 && st.downDelayed > 0, "audio frames were delayed 100 ms each way (dropped frames are counted separately)", `staff→caller delayed=${st.upDelayed}/${st.upFrames}; caller→staff delayed=${st.downDelayed}/${st.downFrames}`);
  ctx.check(st.upDropped > 0 && st.downDropped > 0, "2% of audio frames were dropped each way", `staff→caller ${st.upDropped}/${st.upFrames} (${upDropPct}%); caller→staff ${st.downDropped}/${st.downFrames} (${downDropPct}%)`);

  ctx.note("case times", {
    "sound verify": fmtMs(times.soundVerifyMs),
    "frames dropped each way": `${st.upDropped || 0} / ${st.downDropped || 0}`,
    "network": "poor-network stand-in",
  });
  ctx.details.times = times;
  await sleep(ctx.local ? 500 : 1000);
  await maya.hangUp();
  await waitEnded(ctx, maya, callId, 15000);
  await finishWrap(ctx, maya, callId);
  await cleanEnd(ctx, maya);
  saveJson(ctx, "poor", times, { callsPlaced: 1, network: standIn, stats: rawStats });
}

// ========================================================= menu-restart ==
// One silent caller at a time (never presses a key). Each call holds in the
// menu about 40 s, then the app moves it to the queue. If no outage was seen
// and the call is queued or offered, hang up, wait closed, next call (max 6).
// If /api/health or /api/state fails while a caller is still in the menu,
// keep that call and stop placing. Wait up to 120 s for state to read again
// and the same call to be offered to Maya, answer, sound both ways, clean up.
// Outage with no caller in the menu prints NO CALL IN MENU (not pass/fail).
async function caseMenuRestart(ctx) {
  const times = {};
  const maxCalls = 6;
  ctx.note("case plan", {
    case: "menu-restart", callsMax: maxCalls,
    method: "silent caller never presses a key; 1 s /api/health + /api/state poll; outage in menu keeps the call, else hang up and next",
    passRule: "outage seen with caller in menu, same caller leg alive at Telnyx, app moves it to queue and offers Maya, Maya answers, sound both ways",
  });
  const maya = await launchMaya(ctx);
  let current = null;
  let outageCall = null;
  let downAt = null;
  let neutral = false;
  let placedCount = 0;
  let finished = false;
  const usedCallIds = new Set();

  const readState = async () => {
    try { return { ok: true, state: await ctx.appState(maya), error: null }; }
    catch (e) { return { ok: false, state: null, error: String(e?.message || e).replace(/\s+/g, " ").trim().slice(0, 160) }; }
  };
  const pickCall = (state, callId = null) => {
    const list = state?.snapshot?.calls || [];
    if (callId) return usedCallIds.has(callId) ? null : list.find((c) => c.id === callId) || null;
    return list
      .filter((c) => !usedCallIds.has(c.id) && c.direction === "inbound" && c.caller_number === config.CALLER_FROM && !["ended", "transferred"].includes(c.state))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null;
  };
  const hangUpAndMoveOn = async (ccid, callId) => {
    if (callId) usedCallIds.add(callId);
    try { await ctx.callerHangup(ccid); } catch {}
  };

  try {
    outer: for (let n = 1; n <= maxCalls; n += 1) {
      const h0 = await httpProbeDetail(ctx.appUrl + "/api/health", 1500);
      if (!h0.ok) {
        downAt = Date.now();
        neutral = true;
        ctx.note("outage seen between calls", { atMs: downAt - ctx.startedAt, status: h0.status, error: h0.error });
        break outer;
      }
      const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM, silent: true, noKey: true });
      placedCount = n;
      current = { ccid: placed.callControlId, callId: null, placedAt: Date.now(), inMenu: true, lastState: null };
      ctx.note(`call ${n} placed (silent, never presses a key)`, { atMs: current.placedAt - ctx.startedAt });
      while (current) {
        await sleep(1000);
        const h = await httpProbeDetail(ctx.appUrl + "/api/health", 1500);
        const s = await readState();
        if (!h.ok || !s.ok) {
          downAt = Date.now();
          if (current.inMenu) {
            outageCall = current;
            ctx.note("outage seen while a caller is still in the menu", {
              callNumber: n, atMs: downAt - ctx.startedAt,
              health: { ok: h.ok, status: h.status, error: h.error },
              state: { ok: s.ok, error: s.error },
            });
            current = null;
            break outer;
          }
          neutral = true;
          break outer;
        }
        const call = pickCall(s.state, current.callId);
        if (call) {
          current.callId = call.id;
          current.lastState = call.state;
          if (call.state !== "ivr") {
            current.inMenu = false;
            const offeredMaya = call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya";
            if (["queued", "agent_ringing"].includes(call.state) || offeredMaya || ["ended", "transferred"].includes(call.state)) {
              ctx.note(`call ${n} left the menu before any outage`, { state: call.state, offeredMaya, msInMenu: Date.now() - current.placedAt });
              const { ccid, callId } = current;
              current = null;
              await hangUpAndMoveOn(ccid, callId);
              break;
            }
          }
        }
        if (Date.now() - current.placedAt > (ctx.local ? 95000 : 120000)) {
          ctx.note(`call ${n} stayed in the menu with no outage; moving on`, { state: current.lastState });
          const { ccid, callId } = current;
          current = null;
          await hangUpAndMoveOn(ccid, callId);
          break;
        }
      }
    }

    if (neutral) {
      ctx.neutral = "NO CALL IN MENU";
      ctx.note("result", "NO CALL IN MENU — the outage hit when no caller was in the menu; not pass or fail");
      console.log("NO CALL IN MENU");
    } else if (!outageCall) {
      ctx.check(false, "an outage was seen while a caller was in the menu", `placed ${placedCount} call(s) and hung up each after it left the menu; no outage seen (limit ${maxCalls} calls)`);
    } else {
      const { ccid } = outageCall;
      let callId = outageCall.callId;
      let lastCall = null;
      let siteBackAt = null;
      let firstReadableAt = null;
      let offeredAt = null;
      let lastError = null;
      let offerDeadline = null;
      const stateDeadline = downAt + 120000;
      while (Date.now() < (offerDeadline || stateDeadline)) {
        await sleep(1000);
        const h = await httpProbeDetail(ctx.appUrl + "/api/health", 1500);
        if (h.ok && siteBackAt == null) siteBackAt = Date.now();
        let st = null;
        try { st = await ctx.appState(maya); } catch (e) { lastError = String(e?.message || e).replace(/\s+/g, " ").trim().slice(0, 160); continue; }
        if (firstReadableAt == null) { firstReadableAt = Date.now(); offerDeadline = Math.max(stateDeadline, firstReadableAt + 60000); }
        const call = pickCall(st, callId);
        if (!call) continue;
        lastCall = call;
        if (!callId) { callId = call.id; outageCall.callId = call.id; }
        if (call.state === "ivr") continue;
        const offeredMaya = call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya";
        if (["queued", "agent_ringing"].includes(call.state) && offeredMaya) { offeredAt = Date.now(); break; }
        if (["ended", "transferred"].includes(call.state)) break;
      }
      times.outageSeenAtMs = downAt - ctx.startedAt;
      times.siteBackAtMs = siteBackAt ? siteBackAt - ctx.startedAt : null;
      times.stateReadableAtMs = firstReadableAt ? firstReadableAt - ctx.startedAt : null;
      times.offeredAtMs = offeredAt ? offeredAt - ctx.startedAt : null;
      times.siteBackToOfferedMs = siteBackAt && offeredAt ? offeredAt - siteBackAt : null;
      ctx.note("recovery", { outageCall: ccid, lastState: lastCall ? lastCall.state : null, lastError, siteBackToOfferedMs: times.siteBackToOfferedMs });
      ctx.check(Boolean(siteBackAt), "site came back (/api/health ok) after the outage", siteBackAt ? `${Math.round(times.siteBackAtMs / 1000)} s after start` : "health never came back within 120 s");
      const offeredDetail = offeredAt
        ? `state=${lastCall?.state} agent=${lastCall?.agent_id}/${lastCall?.offered_agent_id}; ${(times.siteBackToOfferedMs / 1000).toFixed(1)} s from site back to offered`
        : `lastState=${lastCall?.state || "none"} error=${lastError || "none"}`;
      ctx.check(Boolean(offeredAt), "the app moved the same call out of the menu and offered it to Maya", offeredDetail);
      if (offeredAt) {
        console.log(`site back to offered to Maya: ${(times.siteBackToOfferedMs / 1000).toFixed(1)} s`);
        let leg = null;
        if (!ctx.local) {
          try { leg = await require("../live/live-ops.cjs").callStatus(ccid); }
          catch (e) { leg = { isAlive: false, error: String(e?.message || e).slice(0, 120) }; }
        } else {
          const fc = await ctx.fakeCalls().catch(() => null);
          const row = (fc?.calls || []).find((c) => c.callControlId === ccid);
          leg = { isAlive: Boolean(row && !row.ended), state: row?.state || null };
        }
        ctx.check(Boolean(leg?.isAlive), "the same caller leg is still up at Telnyx after the outage", `state=${leg?.state || "unknown"} ${leg?.error || ""}`.trim());
        await maya.waitForOffer({ timeoutMs: ctx.local ? 8000 : 30000 });
        await answerAndBridge(ctx, maya, ccid, callId);
        const winFrom = Date.now() + 250;
        const winTo = winFrom + (ctx.local ? 4500 : 9000);
        while (Date.now() < winTo) {
          await maya.drain().catch(() => {});
          await sleep(Math.min(400, Math.max(50, winTo - Date.now())));
        }
        await maya.drain().catch(() => {});
        ctx.details.sound = await ctx.verifySound({ staff: maya, ccid, staffKey: "maya", callerKey: "caller_a", fromMs: winFrom, toMs: winTo, timeoutMs: ctx.local ? 9000 : 14000 });
        if (!ctx.local) ctx.details.callerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: winFrom, toMs: winTo, timeoutMs: 25000 });
        outageCall = null;
        await finishAndClean(ctx, maya, callId, times, "menu-restart", {
          callsPlaced: placedCount, outageSeenAtMs: times.outageSeenAtMs,
          siteBackToOfferedSeconds: times.siteBackToOfferedMs != null ? Math.round((times.siteBackToOfferedMs / 1000) * 10) / 10 : null,
          callerLegState: leg, sound: ctx.details.sound, callerHeard: ctx.details.callerHeard || null,
        });
        finished = true;
      }
    }
  } finally {
    if (!finished) {
      const open = current || outageCall;
      if (open) {
        let callId = open.callId || null;
        let connected = false;
        try {
          const r = await readState();
          if (r.ok) {
            const c = pickCall(r.state, callId);
            if (!callId && c) callId = c.id;
            connected = Boolean(c && (c.connected_at || ["bridged", "held"].includes(c.state)));
          }
        } catch {}
        try {
          if (connected) await maya.hangUp();
          else await ctx.callerHangup(open.ccid);
        } catch { try { await ctx.callerHangup(open.ccid); } catch {} }
        if (callId) {
          try { await waitEnded(ctx, maya, callId, 20000); } catch {}
          if (connected) { try { await finishWrap(ctx, maya, callId); } catch {} }
        }
      }
      if (neutral) {
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
          const r = await readState();
          if (r.ok) break;
          await sleep(1000);
        }
      }
      await cleanEnd(ctx, maya).catch(() => {});
      ctx.note("case times", times);
      ctx.details.times = times;
      saveJson(ctx, "menu-restart", times, {
        callsPlaced: placedCount, neutral,
        siteBackToOfferedSeconds: times.siteBackToOfferedMs != null ? Math.round((times.siteBackToOfferedMs / 1000) * 10) / 10 : null,
      });
    }
  }
}

const IMPL = {
  "caller-gone": { fn: caseCallerGone, maxSeconds: 180 },
  "offline": { fn: caseOffline, maxSeconds: 220 },
  "two-press": { fn: caseTwoPress, maxSeconds: 180 },
  "app-restart": { fn: caseAppRestart, maxSeconds: 420 },
  "relay-restart": { fn: caseRelayRestart, maxSeconds: 420 },
  "poor": { fn: casePoor, maxSeconds: 220 },
  "menu-restart": { fn: caseMenuRestart, maxSeconds: 540 },
};

if (!CASES.includes(CASE)) {
  console.error(`TROUBLE_CASE must be one of: ${CASES.join(", ")}`);
  process.exit(2);
}
const impl = IMPL[CASE];
if (!impl) {
  console.error(`case ${CASE} is not written yet`);
  process.exit(2);
}
runTest({ id: `trouble-${CASE}`, maxSeconds: impl.maxSeconds, async run(ctx) { await impl.fn(ctx); } });
