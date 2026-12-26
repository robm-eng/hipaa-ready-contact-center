// Copy test: three calls for busy lines (CC_BUSY_LINES=1, CC_CALLBACKS=0).
// Sets General Support max_waiting=1 (always restored, even on failure).
// Call 1 waits while Maya is Away -> hears live hold music at once, never a
// press-1 callback offer. While Call 1 waits, Call 2 hits the line limit ->
// hears "Our line is full right now." and ends. Maya becomes Available and
// gets Call 1 -> both hear each other. While Maya is on Call 1, Call 3 waits
// with hold music, then hangs up and leaves the line. Maya hangs up Call 1
// and finishes wrap-up. Checks History, recording off, no open lines, and
// press times. No caller waits or talks longer than 110 s. Three calls.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const copyPeople = require("../live/copy-people.cjs");
const times = require("./t-times.cjs");

const LOCAL_HOLD_MS = 3500;
const LIVE_HOLD_MS = 8000;
const LOCAL_AUDIO_MS = 5000;
const LIVE_AUDIO_MS = 11000;
const SETTLE_MS = 500;
const MAX_CALL_MS = 110000;
const LINE_FULL_WORDS = "Our line is full right now.";
const CALLBACK_WORDS_RE = /\b(press\s+1|press\s+one|call\s*back|callback)\b/i;

function holdFramesOf(room) {
  return Number(
    room?.stats?.holdFramesSent ??
      room?.metrics?.holdFramesSent ??
      room?.metrics?.holdToneFrames ??
      room?.holdToneFrames ??
      0,
  );
}

function cookiesFromResponse(res) {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie().map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  }
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(";")[0] : "";
}

async function copyAdminLogin(appUrl) {
  const doc = copyPeople.loadPeople();
  if (!doc?.admin?.username || !doc?.admin?.password) {
    throw new Error("copy admin credentials missing from people.json");
  }
  const base = appUrl.replace(/\/+$/, "");
  const body = JSON.stringify({ username: doc.admin.username, password: doc.admin.password });
  let res = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  if (res.status === 404) {
    res = await fetch(base + "/api/auth/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  }
  const cookie = cookiesFromResponse(res);
  if (!res.ok || !cookie) {
    throw new Error(`copy admin login failed (status ${res.status})`);
  }
  return cookie;
}

async function saveLineSettings(appUrl, cookie, lineId, settings) {
  const res = await fetch(appUrl.replace(/\/+$/, "") + "/api/lines", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ lineId, settings }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`POST /api/lines failed (status ${res.status}: ${json?.error || "unknown"})`);
  }
  return json;
}

async function fetchAdminState(appUrl, cookie) {
  const base = appUrl.replace(/\/+$/, "");
  const get = async (version) => {
    const res = await fetch(base + "/api/state", {
      headers: { cookie, ...(version ? { "x-cc-page-version": version } : {}) },
      cache: "no-store",
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GET /api/state (admin) failed (status ${res.status})`);
    return json;
  };
  let state = await get(null);
  if (state?.reload === true && typeof state.pageVersion === "string" && state.pageVersion) {
    state = await get(state.pageVersion);
  }
  const finRes = await fetch(base + "/api/calls/finished?limit=50", { headers: { cookie } }).catch(() => null);
  const fin = finRes && finRes.ok ? await finRes.json().catch(() => null) : null;
  if (fin && Array.isArray(fin.calls) && state.snapshot) {
    const byId = new Map();
    for (const c of state.snapshot.calls || []) byId.set(c.id, c);
    for (const c of fin.calls) if (!byId.has(c.id)) byId.set(c.id, c);
    state.snapshot = { ...state.snapshot, calls: [...byId.values()] };
  }
  return state;
}

function speakPayloadsFor(commands, ccid = null) {
  return (commands || [])
    .filter((c) => c.action === "speak" && (!ccid || !c.callControlId || c.callControlId === ccid || c.ccid === ccid || c.call_control_id === ccid))
    .map((c) => String(c.body?.payload ?? c.payload ?? ""));
}

runTest({
  id: "busy-lines",
  calls: 3,
  waves: 2,
  maxSeconds: 260,
  async run(ctx) {
    const recorder = times.createTimingRecorder();
    const windows = (ctx.details.windows = {});
    const holdMs = ctx.local ? LOCAL_HOLD_MS : LIVE_HOLD_MS;
    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const settleMs = ctx.local ? SETTLE_MS : 1000;

    const maya = await ctx.launchStaff("maya");
    const micMaya = await maya.enableMic({ timeoutMs: ctx.local ? 12000 : 20000 });
    ctx.check(
      micMaya.ready,
      "Maya's microphone is ready",
      micMaya.blocked ? "blocked" : micMaya.timeout ? "timeout" : micMaya.detail || "",
    );

    const mayaId = config.STAFF.maya.agentId;
    const mayaMarker = config.STAFF.maya.marker;
    const callerAPhrase = config.CALLERS.caller_a.phrase;

    const readAdminState = () => (adminCookie ? fetchAdminState(ctx.appUrl, adminCookie) : ctx.appState(maya));

    const readCall = async (id, predicate, opts = {}) => {
      let found = null;
      await ctx.waitFor(async () => {
        const st = await readAdminState();
        found = (st.snapshot?.calls || []).find((c) => c.id === id);
        return Boolean(found && (!predicate || predicate(found)));
      }, { timeoutMs: 20000, intervalMs: 120, ...opts });
      return found;
    };

    const setMayaStatus = async (status) => {
      await maya.setAvailability(status);
      await ctx.waitFor(async () => {
        const st = await ctx.appState(maya);
        return (st.snapshot?.agents || []).find((a) => a.id === mayaId)?.status === status;
      }, { timeoutMs: 20000, intervalMs: 150, label: `Maya ${status} on screen` });
    };

    const pressTimed = async (name, action, waitFn, detail = "") => {
      const t0 = Date.now();
      await action();
      await waitFn();
      const ms = Date.now() - t0;
      recorder.record(name, ms, detail);
      return ms;
    };

    const recordingOff = async (label, callObj, ccid) => {
      let fakeOk = true;
      let fakeDetail = "";
      if (ctx.local && ccid) {
        const details = await ctx.fakeCallDetails(ccid);
        const commands = (await ctx.fakeCalls())?.commands || [];
        const recCmds = commands.filter((c) => c.action === "record_start" || c.action === "record_stop");
        fakeOk = details?.summary?.recordingId === null && recCmds.length === 0;
        fakeDetail = `recordingId=${details?.summary?.recordingId ?? "none"} commands=${recCmds.length}`;
      }
      const rec = callObj?.recording ?? null;
      const uiCount = await maya.page.locator(".rec-state").count().catch(() => 0);
      const off = !rec && fakeOk && uiCount === 0;
      ctx.check(
        off,
        `Recording is off (${label})`,
        `${rec ? "recording present" : "no recording"} ${fakeDetail} recUi=${uiCount}`,
      );
    };

    const playback = async (staff) => {
      await staff.drain();
      return staff.chunks;
    };

    const callerHeardText = async (sound, staffKey, fromMs, toMs, ccid) => {
      if (ctx.local) return sound?.callerHeard?.text || "";
      const heard = await ctx.verifyCallerHeard({ staffKey, fromMs, toMs, timeoutMs: 30000, ccid });
      return heard?.text || "";
    };

    const waitForCallInHistory = async (callId, label, predicate = null) => {
      let found = null;
      await ctx.waitFor(async () => {
        const st = await readAdminState();
        found = (st.snapshot?.calls || []).find((c) => c.id === callId) || null;
        return Boolean(found && found.state === "ended" && (!predicate || predicate(found)));
      }, { timeoutMs: 25000, intervalMs: 250, label });
      return found;
    };

    const placeIntoIntake = async ({ label, caller, excludeIds = [], wantState }) => {
      const placedAt = Date.now();
      const placed = await ctx.placeInbound({ caller, from: config.CALLER_FROM });
      const ccid = placed.callControlId;
      let call = null;
      const matchCall = async () => {
        const st = await readAdminState();
        call = (st.snapshot?.calls || []).find(
          (c) =>
            c.direction === "inbound" &&
            c.caller_number === config.CALLER_FROM &&
            !excludeIds.includes(c.id) &&
            wantState(c),
        );
        return Boolean(call);
      };
      try {
        await ctx.waitFor(matchCall, {
          timeoutMs: ctx.local ? 15000 : 20000,
          intervalMs: 120,
          label: `${label}: routed into line`,
        });
      } catch (firstError) {
        if (ctx.local) throw firstError;
        await ctx.sendCallerDtmf(ccid, "1");
        ctx.note(`script pressed 1 on ${label}`, { afterMs: 20000 });
        await ctx.waitFor(matchCall, {
          timeoutMs: 45000,
          intervalMs: 150,
          label: `${label}: routed into line after script pressed 1`,
        });
      }
      return { ccid, callId: call.id, call, placedAt };
    };

    let adminCookie = "";
    let intakeLineId = null;
    let originalMaxWaiting = null;
    let originalBusinessHours = null;
    let settingsChanged = false;
    let settingsRestored = false;
    let c1 = null;
    let c2 = null;
    let c3 = null;
    const seenIds = [];

    const restoreLineSettings = async () => {
      if (!settingsChanged || settingsRestored || !adminCookie || !intakeLineId) {
        return { ok: true, skipped: true };
      }
      const after = await saveLineSettings(ctx.appUrl, adminCookie, intakeLineId, {
        max_waiting: originalMaxWaiting,
        business_hours: originalBusinessHours,
      });
      const restored = (after?.snapshot?.queues || []).find((q) => q.id === intakeLineId);
      const ok =
        (restored?.max_waiting ?? null) === originalMaxWaiting &&
        JSON.stringify(restored?.business_hours ?? null) === JSON.stringify(originalBusinessHours ?? null);
      if (ok) settingsRestored = true;
      return {
        ok,
        lineId: intakeLineId,
        max_waiting: restored?.max_waiting ?? null,
        expectedMaxWaiting: originalMaxWaiting,
        business_hours_restored: JSON.stringify(restored?.business_hours ?? null) === JSON.stringify(originalBusinessHours ?? null),
      };
    };

    ctx.onCleanup(restoreLineSettings, "restore-intake-line-settings");

    try {
      // Feature switches: busy lines must be ON and callbacks must be OFF.
      const firstState = await ctx.appState(maya);
      const busyOn = firstState.switches?.busyLines === true;
      const callbacksOff = firstState.switches?.callbacks === false;
      ctx.check(busyOn, "Busy lines switch is on in the app", `busyLines=${firstState.switches?.busyLines}`);
      ctx.check(callbacksOff, "Callbacks switch is off in the app", `callbacks=${firstState.switches?.callbacks}`);
      if (!busyOn) throw new Error("busy lines are off; run with COPY_BUSY_LINES=1 (CC_BUSY_LINES=1)");
      if (!callbacksOff) throw new Error("callbacks must remain off (CC_CALLBACKS=0)");

      const intakeLine =
        (firstState.snapshot?.queues || []).find((q) => q.id === "q_intake") ||
        (firstState.snapshot?.queues || []).find((q) => /intake/i.test(String(q.name || ""))) ||
        (firstState.snapshot?.queues || [])[0];
      ctx.check(Boolean(intakeLine?.id), "Found General Support line", intakeLine?.id || "none");
      if (!intakeLine?.id) throw new Error("No intake line found in /api/state");
      intakeLineId = intakeLine.id;
      originalMaxWaiting = intakeLine.max_waiting ?? null;
      originalBusinessHours = intakeLine.business_hours ?? null;
      ctx.details.lineSettings = { lineId: intakeLineId, originalMaxWaiting, originalBusinessHours };

      // Sign in as copy admin, set max_waiting = 1 and open hours 24/7 for the test (both restored on exit/failure).
      adminCookie = await copyAdminLogin(ctx.appUrl);
      settingsChanged = true;
      const updated = await saveLineSettings(ctx.appUrl, adminCookie, intakeLineId, {
        max_waiting: 1,
        business_hours: { days: [0, 1, 2, 3, 4, 5, 6], open: "00:00", close: "00:00", timezone: "America/New_York" },
      });
      const updatedLine = (updated?.snapshot?.queues || []).find((q) => q.id === intakeLineId);
      ctx.check(
        Number(updatedLine?.max_waiting) === 1,
        "Intake line max_waiting set to 1",
        `max_waiting=${updatedLine?.max_waiting}`,
      );

      // Keep Maya signed in (Away) so the line has signed-in staff (no no_staff
      // clip) but Call 1 waits in line immediately.
      await setMayaStatus("Away");

      // ================= Call 1: waits in line, hold music at once, no callback offer =================
      c1 = await placeIntoIntake({
        label: "Call 1",
        caller: "caller_a",
        excludeIds: seenIds,
        wantState: (c) => c.state === "queued" && c.queue_id === intakeLineId,
      });
      seenIds.push(c1.callId);
      ctx.check(c1.call.state === "queued", "Call 1 enters Intake line and waits", `state=${c1.call.state}`);
      await recordingOff("Call 1 waiting", c1.call, c1.ccid);

      // Check live hold music at once and zero callback-offer words.
      const room1Before = await ctx.relayRoom(c1.callId).catch(() => null);
      const hold1From = Date.now() + settleMs;
      const hold1To = hold1From + holdMs;
      await ctx.waitFor(async () => Date.now() >= hold1To, {
        timeoutMs: holdMs + 8000,
        intervalMs: 200,
        label: "Call 1 waiting hold music window",
      });
      windows.call1Hold = { fromMs: hold1From, toMs: hold1To };
      const room1During = await ctx.relayRoom(c1.callId).catch(() => null);
      if (room1Before && room1During && holdFramesOf(room1During) > 0) {
        const delta = holdFramesOf(room1During) - holdFramesOf(room1Before);
        ctx.check(delta > 5, "Call 1 waiting caller hears live hold music at once (relay)", `holdFrames=${delta}`);
      } else if (!ctx.local) {
        const delta = holdFramesOf(room1During) - holdFramesOf(room1Before);
        ctx.check(delta > 5 || room1During?.hold === true, "Call 1 waiting caller hears live hold music at once", `holdFrames=${delta} hold=${room1During?.hold}`);
      }

      if (ctx.local) {
        const det1 = await ctx.fakeCallDetails(c1.ccid);
        const frames1 = det1.frames.filter((f) => f.t >= hold1From && f.t <= hold1To);
        const tone1 = frames1.filter((f) => times.isHoldTone(f.pcmu)).length;
        ctx.check(frames1.length > 40, "Call 1 waiting leg receives continuous hold audio", `frames=${frames1.length}`);
        ctx.check(tone1 > 15, "Call 1 waiting caller hears 440 Hz hold music", `toneFrames=${tone1}`);
        ctx.check(
          checks.isAudible(checks.framesLoudness(det1.frames, { fromMs: hold1From, toMs: hold1To })),
          "Call 1 waiting hold music is audible",
        );
        const speaks1 = speakPayloadsFor(det1?.commands);
        ctx.details.call1Speaks = speaks1;
        const bad1 = speaks1.filter((s) => CALLBACK_WORDS_RE.test(s));
        ctx.check(bad1.length === 0, "Call 1 never hears a press-1 callback offer", bad1.join(" | "));
      } else {
        const conv1 = await ctx.conversation(c1.ccid).catch(() => null);
        const text1 = String(conv1?.text || "");
        ctx.check(!CALLBACK_WORDS_RE.test(text1), "Call 1 never hears a press-1 callback offer", text1.slice(0, 120));
      }
      const stAfterC1Wait = await readAdminState();
      ctx.check((stAfterC1Wait.snapshot?.callbacks || []).length === 0, "No callback created while Call 1 waits");

      // ================= Call 2: line limit reached -> line full message =================
      c2 = await placeIntoIntake({
        label: "Call 2",
        caller: "caller_b",
        excludeIds: seenIds,
        wantState: (c) => c.line_result === "line_full" || c.state === "ended",
      });
      seenIds.push(c2.callId);
      const c2Ended = await waitForCallInHistory(c2.callId, "Call 2 ends after line full message");
      c2.endedAt = Date.now();
      ctx.check(
        c2Ended.line_result === "line_full",
        "Call 2 hits the line limit (line_full)",
        `line_result=${c2Ended.line_result} state=${c2Ended.state}`,
      );
      ctx.check(!c2Ended.agent_id && !c2Ended.connected_at, "Call 2 never connects to staff");
      ctx.check(c2.endedAt - c2.placedAt <= MAX_CALL_MS, "Call 2 stays within 110 s", `ms=${c2.endedAt - c2.placedAt}`);
      const c2Clips = Array.isArray(c2Ended.say_clips) ? c2Ended.say_clips : [];
      const badClips2 = c2Clips.filter((id) => /callback|offer/i.test(String(id)));
      ctx.details.call2Clips = c2Clips;
      ctx.check(badClips2.length === 0, "Call 2 has no callback-offer clip", c2Clips.join(","));
      if (ctx.local) {
        const det2 = await ctx.fakeCallDetails(c2.ccid);
        const speaks2 = speakPayloadsFor(det2?.commands);
        const tx2 = det2?.frames?.length > 10 ? checks.transcribeFramesWindow(det2.frames, 0, Date.now() + 1000) : { ok: false, text: "" };
        ctx.details.call2Speaks = speaks2;
        ctx.details.call2Tx = { ok: tx2.ok, text: String(tx2.text || "").slice(0, 200), frames: det2?.frames?.length || 0 };
        const heardFull =
          c2Clips.includes("line_full") ||
          speaks2.some((t) => t.includes(LINE_FULL_WORDS)) ||
          /line is full/i.test(String(tx2.text || ""));
        const bad2 = speaks2.filter((t) => CALLBACK_WORDS_RE.test(t));
        const badTx2 = CALLBACK_WORDS_RE.test(String(tx2.text || ""));
        ctx.check(heardFull, "Call 2 receives the line full message", `clips=${c2Clips.join(",")} speaks=${speaks2.join(" | ")} tx=${String(tx2.text || "").slice(0, 80)}`);
        ctx.check(bad2.length === 0 && !badTx2, "Call 2 line full message has no press-1 callback offer", `speaks=${bad2.join(" | ")} tx=${String(tx2.text || "").slice(0, 80)}`);
      } else {
        ctx.check(c2Clips.includes("line_full"), "Call 2 plays the line_full clip", `clips=${c2Clips.join(",")}`);
        const conv2 = await ctx.conversation(c2.ccid).catch(() => null);
        const text2 = String(conv2?.text || "");
        ctx.details.call2Conversation = text2.slice(0, 240);
        ctx.check(!CALLBACK_WORDS_RE.test(text2), "Call 2 has no press-1 callback offer", text2.slice(0, 120));
      }

      // ================= Maya becomes free and gets waiting Call 1 =================
      await pressTimed(
        "Maya Available→waiting Call 1 offered",
        () => maya.setAvailability("Available"),
        async () => {
          await readCall(
            c1.callId,
            (c) => (c.offered_agent_id === mayaId || c.agent_id === mayaId) && c.state !== "ended",
          );
          await maya.waitForOffer({ timeoutMs: ctx.local ? 8000 : 30000 });
        },
        "waiting caller offered to Maya",
      );
      ctx.check(await maya.offerVisible(), "Waiting Call 1 rings in Maya's browser");

      let c1Live = null;
      await pressTimed(
        "Call 1 Answer→Connected on screen",
        () => maya.answer(),
        async () => {
          c1Live = await readCall(c1.callId, (c) => c.state === "bridged" && Boolean(c.connected_at));
        },
        "call bar Connected and bridged",
      );
      ctx.check(c1Live.agent_id === mayaId, "Maya owns answered Call 1", `agent_id=${c1Live.agent_id}`);
      await recordingOff("Call 1 bridged", c1Live, c1.ccid);

      // Both hear each other on Call 1.
      const talk1From = Date.now() + settleMs;
      const talk1To = talk1From + audioMs;
      await ctx.waitFor(async () => Date.now() >= talk1To, {
        timeoutMs: audioMs + 8000,
        intervalMs: 200,
        label: "Call 1 two-way audio window",
      });
      windows.call1Talk = { fromMs: talk1From, toMs: talk1To };
      const sound1 = await ctx.verifySound({
        staff: maya,
        ccid: c1.ccid,
        staffKey: "maya",
        callerKey: "caller_a",
        fromMs: talk1From,
        toMs: talk1To,
        acceptAnyCallerSpeech: !ctx.local,
      });
      const mayaHeard1 = sound1?.staffHeard?.text || "";
      const caller1Heard = await callerHeardText(sound1, "maya", talk1From, talk1To, c1.ccid);
      ctx.details.call1Sound = {
        mayaHeard: mayaHeard1.slice(0, 200),
        callerHeard: caller1Heard.slice(0, 200),
      };
      ctx.check(
        ctx.local ? checks.markerHits(mayaHeard1, callerAPhrase).ok : checks.clearSpeech(mayaHeard1).ok,
        "Maya hears waiting Call 1 caller after answering",
        `heard: ${mayaHeard1.slice(0, 120)}`,
      );
      ctx.check(
        checks.markerHits(caller1Heard, mayaMarker).ok,
        "Call 1 caller hears Maya after answering",
        `heard: ${caller1Heard.slice(0, 120)}`,
      );

      // ================= Call 3: waits while Maya is busy, then hangs up and leaves the line =================
      c3 = await placeIntoIntake({
        label: "Call 3",
        caller: "caller_b",
        excludeIds: seenIds,
        wantState: (c) => c.state === "queued" && c.queue_id === intakeLineId,
      });
      seenIds.push(c3.callId);
      ctx.check(c3.call.state === "queued", "Call 3 waits in Intake line while Maya is busy", `state=${c3.call.state}`);

      const room3Before = await ctx.relayRoom(c3.callId).catch(() => null);
      const hold3From = Date.now() + settleMs;
      const hold3To = hold3From + holdMs;
      await ctx.waitFor(async () => Date.now() >= hold3To, {
        timeoutMs: holdMs + 8000,
        intervalMs: 200,
        label: "Call 3 waiting hold music window",
      });
      windows.call3Hold = { fromMs: hold3From, toMs: hold3To };
      const room3During = await ctx.relayRoom(c3.callId).catch(() => null);
      const hold3Delta = room3Before && room3During
        ? holdFramesOf(room3During) - holdFramesOf(room3Before)
        : holdFramesOf(room3During);
      if (holdFramesOf(room3During) > 0 || !ctx.local) {
        ctx.check(hold3Delta > 5 || room3During?.hold === true, "Call 3 waiting caller hears live hold music (relay)", `holdFrames=${hold3Delta} hold=${room3During?.hold}`);
      }
      if (ctx.local) {
        const det3 = await ctx.fakeCallDetails(c3.ccid);
        const frames3 = det3.frames.filter((f) => f.t >= hold3From && f.t <= hold3To);
        const tone3 = frames3.filter((f) => times.isHoldTone(f.pcmu)).length;
        ctx.check(frames3.length > 40, "Call 3 waiting leg receives continuous hold audio", `frames=${frames3.length}`);
        ctx.check(tone3 > 15, "Call 3 waiting caller hears 440 Hz hold music", `toneFrames=${tone3}`);
        ctx.check(checks.isAudible(checks.framesLoudness(det3.frames, { fromMs: hold3From, toMs: hold3To })), "Call 3 waiting hold music is audible");
        const speaks3 = speakPayloadsFor(det3?.commands);
        ctx.details.call3Speaks = speaks3;
        const bad3 = speaks3.filter((s) => CALLBACK_WORDS_RE.test(s));
        ctx.check(bad3.length === 0, "Call 3 never hears a press-1 callback offer", bad3.join(" | "));
      }

      // Caller 3 hangs up while waiting and leaves the line.
      await pressTimed(
        "Call 3 caller hangup→leaves line",
        () => ctx.callerHangup(c3.ccid),
        async () => {
          await waitForCallInHistory(c3.callId, "Call 3 ended after waiting caller hung up");
        },
        "waiting caller removed from line",
      );
      c3.endedAt = Date.now();
      ctx.check(c3.endedAt - c3.placedAt <= MAX_CALL_MS, "Call 3 stays within 110 s", `ms=${c3.endedAt - c3.placedAt}`);
      const stAfterC3 = await readAdminState();
      const stillQueued = (stAfterC3.snapshot?.calls || []).filter(
        (c) => c.state === "queued" && c.queue_id === intakeLineId,
      );
      ctx.check(stillQueued.length === 0, "No waiting callers remain in Intake line after Call 3 hung up", `queued=${stillQueued.length}`);
      const c1StillLive = (stAfterC3.snapshot?.calls || []).find((c) => c.id === c1.callId);
      ctx.check(c1StillLive?.state === "bridged", "Call 1 stays bridged while Call 3 leaves the line", `state=${c1StillLive?.state}`);

      // ================= Finish Call 1 + wrap-up =================
      await pressTimed(
        "Call 1 Hang up→ended",
        () => maya.hangUp(),
        async () => {
          await waitForCallInHistory(c1.callId, "Call 1 ended after Maya hangup");
        },
        "Call 1 ended",
      );
      c1.endedAt = Date.now();
      ctx.check(c1.endedAt - c1.placedAt <= MAX_CALL_MS, "Call 1 stays within 110 s", `ms=${c1.endedAt - c1.placedAt}`);

      await maya.waitForWrapUp({ timeoutMs: 15000 });
      await maya.finishWrapUp({ outcome: "Resolved", notes: "Copy busy-lines test. Fictional data only." });
      ctx.check(true, "Maya completes wrap-up for Call 1");
      await ctx.waitFor(async () => {
        const st = await readAdminState();
        return (st.snapshot?.agents || []).find((a) => a.id === mayaId)?.status === "Available";
      }, { timeoutMs: 15000, intervalMs: 150, label: "Maya Available after wrap-up" });
      ctx.check(true, "Maya returns to Available after wrap-up");

      // History check for all 3 calls.
      const finalState = await readAdminState();
      const h1 = (finalState.snapshot?.calls || []).find((c) => c.id === c1.callId);
      const h2 = (finalState.snapshot?.calls || []).find((c) => c.id === c2.callId);
      const h3 = (finalState.snapshot?.calls || []).find((c) => c.id === c3.callId);
      ctx.details.history = {
        call1: h1 ? { id: h1.id, state: h1.state, agent_id: h1.agent_id, wrap_up: Boolean(h1.wrap_up_completed_at || h1.disposition) } : null,
        call2: h2 ? { id: h2.id, state: h2.state, line_result: h2.line_result } : null,
        call3: h3 ? { id: h3.id, state: h3.state, line_result: h3.line_result, agent_id: h3.agent_id } : null,
      };
      ctx.check(Boolean(h1 && h1.state === "ended" && h1.agent_id === mayaId), "History has Call 1 answered by Maya");
      ctx.check(Boolean(h2 && h2.state === "ended" && h2.line_result === "line_full"), "History has Call 2 with line_full");
      ctx.check(Boolean(h3 && h3.state === "ended" && !h3.agent_id), "History has Call 3 ended without connecting");
      ctx.check((finalState.snapshot?.callbacks || []).length === 0, "No callbacks created during busy-lines test");

      // Restore line settings explicitly and verify.
      const restored = await restoreLineSettings();
      ctx.check(restored.ok, "Intake line max_waiting restored to original value", JSON.stringify(restored));

      ctx.details.delay = await ctx.delayReport([maya], { roomIds: [c1.callId, c2.callId, c3.callId] });
      const secretsMaya = await ctx.browserSecrets(maya);
      ctx.details.browserTokens = { maya: secretsMaya };
      ctx.check(secretsMaya.ok, "No Telnyx key or reusable token in browser storage", secretsMaya.problems.join("; "));

      const clean = await ctx.noOpenLines({ staffs: [maya] });
      ctx.details.cleanEnd = clean;
      ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
      if (ctx.local) {
        const room1 = await ctx.relayRoom(c1.callId).catch(() => null);
        const room3 = await ctx.relayRoom(c3.callId).catch(() => null);
        ctx.check(room1?.ended === true, "Call 1 relay room ended");
        ctx.check(!room3 || room3.ended === true, "Call 3 relay room ended");
        ctx.check((room1?.browsers || []).every((b) => !b.open), "Call 1 browser audio sockets closed");
      }
    } finally {
      await times.saveTimesEvidence(ctx, recorder, {
        id: "busy-lines",
        prefix: "busy-lines",
        caveats: [
          "Press times are click to the expected screen/state on this local fake-Telnyx rehearsal; live copy timings come from the same recorder.",
        ],
        extra: {
          callIds: {
            call1: c1?.callId || null,
            call2: c2?.callId || null,
            call3: c3?.callId || null,
          },
          windows,
          history: ctx.details.history || null,
          lineSettings: ctx.details.lineSettings || null,
        },
      });
    }
  },
});
