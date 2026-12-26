// Version 2 reload test (real app, live or local rehearsal): one incoming
// call. Sound both ways by transcript, reload the page and measure how long
// until the phone is back in the same call and sound flows both ways again,
// mute + reload stays muted with the caller hearing nothing, unmute restores
// sound both ways, staff hangs up, wrap-up, person Available, no open lines.
// Goal: back in the call within 5 s, plus the relay/stream resume allowance
// (1.7-3.2 s) in live mode.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");

const RETURN_MS = 5000; // reload -> browser phone back in the call (chip connected)
const RELAY_SOUND_GRACE_MS = 3200; // live allowance on top of RETURN_MS for sound both ways
const RING_BEFORE_ANSWER_MS = 5000;

async function chipStatus(page) {
  try {
    const chip = page.locator(".sp-chip").first();
    if ((await chip.count()) === 0) return null;
    return await chip.getAttribute("data-status");
  } catch {
    return null;
  }
}

async function waitChip(ctx, page, status, { timeoutMs, label }) {
  await ctx.waitFor(async () => (await chipStatus(page)) === status, {
    timeoutMs,
    intervalMs: 60,
    label: label || `phone status ${status}`,
  });
  return Date.now();
}

// First audible wall-clock time in the browser speaker tap, at or after afterMs.
function firstAudiblePlaybackMs(chunks, afterMs) {
  let best = null;
  for (const c of chunks || []) {
    if (!c || !Number.isFinite(c.t) || !c.samples || !c.samples.length) continue;
    const durMs = (c.samples.length / c.rate) * 1000;
    if (c.t + durMs < afterMs) continue;
    const step = Math.max(1, Math.round(c.rate * 0.02));
    for (let i = 0; i < c.samples.length; i += step) {
      const start = Math.max(i, Math.floor(((afterMs - c.t) / 1000) * c.rate));
      const end = Math.min(c.samples.length, start + step);
      if (start < 0 || end - start < 8) continue;
      let power = 0;
      for (let j = start; j < end; j += 1) power += c.samples[j] * c.samples[j];
      const rms = Math.sqrt(power / (end - start));
      const db = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
      if (db > checks.AUDIBLE_MIN_DB) {
        const t = c.t + (start / c.rate) * 1000;
        if (best === null || t < best) best = t;
        break;
      }
    }
  }
  return best === null ? null : Math.max(best, afterMs);
}

// First transcript segment containing a marker word; returns ms from window start.
function firstMarkerSegmentMs(segments, marker) {
  const wanted = new Set(checks.markerWords(marker));
  for (const seg of Array.isArray(segments) ? segments : []) {
    const hit = checks.words(seg.text || "").some((w) => wanted.has(w));
    if (hit) {
      const start = Number(seg.start);
      if (Number.isFinite(start)) return Math.max(0, start * 1000);
    }
  }
  return null;
}

// Live only: when did the caller AI first hear the staff marker after reload.
async function liveCallerHeardAt(ctx, { fromMs, toMs, marker, reloadAt }) {
  const liveOps = require("../live/live-ops.cjs");
  const msgs = await liveOps.readConversationMessages({ appUrl: ctx.appUrl, sinceMs: ctx.startedAt });
  const inWindow = checks.messagesInWindow(msgs.caller, { fromMs, toMs, role: "user" });
  const usable = inWindow.filter((m) => Number.isFinite(m.ts));
  const direct = usable.filter((m) => checks.markerHits(m.text, marker).ok && m.ts >= reloadAt - 150);
  if (direct.length) return Math.min(...direct.map((m) => m.ts));
  // The transcript may split the phrase across two messages.
  let acc = "";
  for (const m of usable) {
    acc = `${acc} ${m.text}`.trim();
    if (checks.markerHits(acc, marker).ok && m.ts >= reloadAt - 150) return m.ts;
  }
  return null;
}

runTest({
  id: "reload",
  maxSeconds: 240,
  async run(ctx) {
    const live = !ctx.local;
    const SOUND_BUDGET_MS = live ? RETURN_MS + RELAY_SOUND_GRACE_MS : RETURN_MS;
    // Live staff mic loops a short phrase + 3 s silence (~5.3 s cycle), and the
    // AI caller needs a full phrase in the window to transcribe it.
    const PRE_MS = live ? 12000 : 4500;
    const SETTLE_MS = 900;
    const AFTER_RELOAD_MS = live ? 12000 : 5000;
    const MUTE_SETTLE_MS = live ? 900 : 400;
    const AFTER_RELOAD_MUTED_MS = live ? 12000 : 3500;
    const AFTER_UNMUTE_MS = live ? 12000 : 5000;
    const QUIET_POLL_MS = 6000;

    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "");
    const savedMic = await maya.page.evaluate(() => localStorage.getItem("cc-softphone-mic-granted"));
    ctx.check(savedMic === "1", "Browser remembers the microphone was allowed", String(savedMic));
    const muteBtn = () => maya.page.getByRole("button", { name: /^Mute$/ }).first();
    const unmuteBtn = () => maya.page.getByRole("button", { name: /^Unmute$/ }).first();

    // ---- Incoming call: ring, Answer, bridged --------------------------------
    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    let call = null;
    const offeredToMaya = async () => {
      const st = await ctx.appState(maya);
      call = (st.snapshot?.calls || []).find(
        (c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM,
      );
      return (
        call &&
        ["queued", "agent_ringing"].includes(call.state) &&
        (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya")
      );
    };
    try {
      try {
        await ctx.waitFor(offeredToMaya, { timeoutMs: ctx.local ? 15000 : 20000, label: "incoming call offered to Maya" });
      } catch (firstError) {
        if (ctx.local) throw firstError;
        // Fallback: the caller AI did not press the menu key in time, so send
        // the digit from the script on the caller's own leg.
        await ctx.sendCallerDtmf(ccid, "1");
        ctx.note("script pressed 1 on the caller leg", { afterMs: 20000 });
        await ctx.waitFor(offeredToMaya, { timeoutMs: 45000, label: "incoming call offered to Maya after script pressed 1" });
      }
    } catch (error) {
      const st = await ctx.appState(maya).catch(() => null);
      const snap = st?.snapshot || {};
      const summary = JSON.stringify({
        call: call && { id: call.id, state: call.state, offered: call.offered_agent_id, agent: call.agent_id, queue: call.queue_id, skill: call.skill, staff_audio: call.staff_audio },
        agents: (snap.agents || []).map((a) => [a.id, a.status, a.skills]),
        settings: { softphone: snap.settings?.softphone, autoRing: snap.settings?.autoRing },
      });
      throw new Error(String(error.message || error) + " :: state=" + summary);
    }
    const callId = call.id;
    await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
    ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
    const ringStartAt = Date.now();
    const ringUntil = ringStartAt + RING_BEFORE_ANSWER_MS;
    await ctx.waitFor(async () => Date.now() >= ringUntil, {
      timeoutMs: RING_BEFORE_ANSWER_MS + 4000,
      intervalMs: 100,
      label: "5 s of ringing before Answer",
    });
    const ringMs = Date.now() - ringStartAt;
    ctx.note("ring before Answer", { ms: ringMs });
    ctx.check(ringMs >= RING_BEFORE_ANSWER_MS, "Waited at least 5 s of ringing before Answer", `ringMs=${ringMs}`);
    await maya.answer();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: 15000, label: "call bridged after Answer" },
    );
    const connectedAt = call.connected_at;
    ctx.check(call.agent_id === "agt_maya", "Maya owns the answered call", `agent_id=${call.agent_id}`);
    await waitChip(ctx, maya.page, "connected", {
      timeoutMs: live ? 15000 : 8000,
      label: "browser phone connected after Answer",
    });

    // ---- 1. Sound both ways before the reload -------------------------------
    const preFrom = Date.now() + 300;
    const preTo = preFrom + PRE_MS;
    await ctx.waitFor(async () => Date.now() >= preTo, {
      timeoutMs: PRE_MS + 6000,
      intervalMs: 200,
      label: "pre-reload audio window",
    });
    ctx.details.preSound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: preFrom,
      toMs: preTo,
      timeoutMs: live ? 30000 : 8000,
    });

    // ---- 2. Reload the page: back on the same call, measure UI return -------
    await maya.page.evaluate(() => {
      window.__v2BeforeReload = Date.now();
    });
    const reloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded" });
    await waitChip(ctx, maya.page, "connected", {
      timeoutMs: RETURN_MS + 2500,
      label: "reloaded page back on the call",
    });
    const uiBackMs = Date.now() - reloadAt;
    const reloadedDoc = await maya.page.evaluate(() => typeof window.__v2BeforeReload === "undefined");
    ctx.check(reloadedDoc, "Page loaded a fresh document on reload");
    ctx.note("reload UI return time", { uiBackMs });
    ctx.check(uiBackMs <= RETURN_MS, "Reloaded page back in the call within 5 s without pressing Answer", `${uiBackMs} ms`);

    let st = await ctx.appState(maya);
    call = st.snapshot.calls.find((c) => c.id === callId);
    ctx.check(
      call && call.id === callId && call.state === "bridged" && call.connected_at === connectedAt,
      "Same call stayed bridged across the reload",
      call ? `${call.state} connected_at=${call.connected_at}` : "missing",
    );
    ctx.check(call?.agent_id === "agt_maya", "Call still belongs to Maya after reload", `agent_id=${call?.agent_id}`);
    ctx.check(!call?.staff_reconnect_expires_at, "Return window closed after the browser came back");
    ctx.check(
      (await maya.page.getByRole("button", { name: /^Answer$/ }).count()) === 0,
      "No Answer button was needed after reload",
    );

    // ---- 3. Sound both ways again after the reload --------------------------
    const afterReloadFrom = Date.now() + SETTLE_MS;
    const afterReloadTo = afterReloadFrom + AFTER_RELOAD_MS;
    await ctx.waitFor(async () => Date.now() >= afterReloadTo, {
      timeoutMs: AFTER_RELOAD_MS + 6000,
      intervalMs: 200,
      label: "post-reload audio window",
    });
    ctx.details.afterReloadSound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: afterReloadFrom,
      toMs: afterReloadTo,
      timeoutMs: live ? 30000 : 8000,
    });
    await maya.drain();
    const staffBackAt = firstAudiblePlaybackMs(maya.chunks, reloadAt);
    const staffBackMs = staffBackAt == null ? null : Math.round(staffBackAt - reloadAt);
    let callerBackMs = null;
    if (ctx.local) {
      const callerSegMs = firstMarkerSegmentMs(ctx.details.afterReloadSound?.callerHeard?.segments, config.STAFF.maya.marker);
      callerBackMs = callerSegMs == null ? null : Math.round(afterReloadFrom + callerSegMs - reloadAt);
      const soundBackMs = staffBackMs != null && callerBackMs != null ? Math.max(staffBackMs, callerBackMs) : null;
      ctx.details.returnTiming = { uiBackMs, staffBackMs, callerBackMs, soundBackMs, budgetMs: SOUND_BUDGET_MS };
      ctx.note("reload return timing", ctx.details.returnTiming);
      ctx.check(
        staffBackMs != null && callerBackMs != null && soundBackMs <= SOUND_BUDGET_MS,
        "Sound flows both ways again after reload within budget",
        `soundBackMs=${soundBackMs} staff=${staffBackMs} caller=${callerBackMs} budget=${SOUND_BUDGET_MS}`,
      );
    }

    // ---- 4. Mute, then reload while muted: stays muted, caller hears nothing -
    await muteBtn().waitFor({ state: "visible", timeout: 8000 });
    const muteClickAt = Date.now();
    await muteBtn().click();
    await unmuteBtn().waitFor({ state: "visible", timeout: 4000 });
    const mutedVisibleAt = Date.now();
    ctx.note("mute UI label change", { uiMs: mutedVisibleAt - muteClickAt });
    ctx.check((await unmuteBtn().getAttribute("aria-pressed")) === "true", "Unmute button is pressed while muted");
    const muteStatus = await maya.page.locator(".callbar [role=status]").first().innerText().catch(() => "");
    ctx.check(/muted/i.test(muteStatus), "Call bar says the call is muted", muteStatus.slice(0, 80));
    const storedMute = await maya.page.evaluate(() => sessionStorage.getItem("cc-softphone-call-mute"));
    let parsedMute = null;
    try {
      parsedMute = JSON.parse(storedMute || "null");
    } catch {}
    ctx.check(
      parsedMute && parsedMute.callId === callId && parsedMute.muted === true,
      "Mute is remembered in sessionStorage with this call id",
      String(storedMute),
    );
    if (ctx.local) {
      await ctx.waitFor(
        async () => {
          const room = await ctx.relayRoom(callId);
          const latest = room?.browsers?.length ? room.browsers[room.browsers.length - 1] : null;
          return Boolean(latest && latest.open && latest.muted === true);
        },
        { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as muted" },
      );
      ctx.check(true, "Relay records the browser as muted");
    }
    const muteQuietFrom = mutedVisibleAt + MUTE_SETTLE_MS;

    await maya.page.evaluate(() => {
      window.__v2MuteReload = Date.now();
    });
    const mutedReloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded" });
    await waitChip(ctx, maya.page, "connected", {
      timeoutMs: RETURN_MS + 2500,
      label: "reloaded muted page back on the call",
    });
    const mutedReturnedAt = Date.now();
    const mutedBackMs = mutedReturnedAt - mutedReloadAt;
    ctx.note("muted reload UI return time", { uiBackMs: mutedBackMs });
    ctx.check(mutedBackMs <= RETURN_MS, "Reloaded muted page back in the call within 5 s", `${mutedBackMs} ms`);
    const mutedReloadedDoc = await maya.page.evaluate(() => typeof window.__v2MuteReload === "undefined");
    ctx.check(mutedReloadedDoc, "Muted reload loaded a fresh document");

    await unmuteBtn().waitFor({ state: "visible", timeout: 4000 });
    ctx.check((await unmuteBtn().getAttribute("aria-pressed")) === "true", "Call bar shows the call still muted after reload");
    const storedAfter = await maya.page.evaluate(() => sessionStorage.getItem("cc-softphone-call-mute"));
    let parsedAfter = null;
    try {
      parsedAfter = JSON.parse(storedAfter || "null");
    } catch {}
    ctx.check(
      parsedAfter && parsedAfter.callId === callId && parsedAfter.muted === true,
      "Same-call mute is still remembered by the reloaded page",
      String(storedAfter),
    );
    st = await ctx.appState(maya);
    call = st.snapshot.calls.find((c) => c.id === callId);
    ctx.check(
      call && call.state === "bridged" && call.connected_at === connectedAt,
      "Same call stayed bridged across the muted reload",
      call ? `${call.state} connected_at=${call.connected_at}` : "missing",
    );
    ctx.check(!call?.staff_reconnect_expires_at, "Return window closed after the muted reload");
    if (ctx.local) {
      await ctx.waitFor(
        async () => {
          const room = await ctx.relayRoom(callId);
          const latest = room?.browsers?.length ? room.browsers[room.browsers.length - 1] : null;
          return Boolean(latest && latest.open && latest.muted === true);
        },
        { timeoutMs: 4000, intervalMs: 100, label: "rejoined relay socket starts muted" },
      );
      ctx.check(true, "Rejoined relay socket started muted");
    }

    const mutedReloadFrom = mutedReturnedAt + MUTE_SETTLE_MS;
    const mutedReloadTo = mutedReloadFrom + AFTER_RELOAD_MUTED_MS;
    await ctx.waitFor(async () => Date.now() >= mutedReloadTo, {
      timeoutMs: AFTER_RELOAD_MUTED_MS + 6000,
      intervalMs: 200,
      label: "muted window after reload",
    });
    await maya.drain();
    const mutedPlay = checks.analyzePlaybackWindow(maya.chunks, mutedReloadFrom, mutedReloadTo);
    const mutedPlayHits = checks.markerHits(mutedPlay.text, config.CALLERS.caller_a.phrase);
    ctx.note("staff playback while muted after reload", {
      text: mutedPlay.text.slice(0, 140),
      hits: mutedPlayHits.hits,
      maxDb: mutedPlay.loudness.maxDb,
    });
    if (ctx.local) {
      ctx.check(checks.isAudible(mutedPlay.loudness), "Staff still hears the caller while muted after reload", `maxDb=${mutedPlay.loudness.maxDb}`);
      ctx.check(
        mutedPlayHits.ok,
        "Staff hears the caller phrase by transcript while muted after reload",
        `heard: ${mutedPlay.text.slice(0, 100)}`,
      );
      const mutedDetails = await ctx.fakeCallDetails(ccid);
      const framesDuringMute = mutedDetails.frames.filter((f) => f.t >= mutedReloadFrom && f.t <= mutedReloadTo);
      ctx.check(
        framesDuringMute.length === 0,
        "Caller receives zero audio frames while the reloaded call stays muted",
        `frames=${framesDuringMute.length}`,
      );
    }

    // ---- 5. Unmute: sound both ways again -----------------------------------
    const unmuteClickAt = Date.now();
    await unmuteBtn().click();
    await muteBtn().waitFor({ state: "visible", timeout: 4000 });
    const unmutedVisibleAt = Date.now();
    ctx.note("unmute UI label change", { uiMs: unmutedVisibleAt - unmuteClickAt });
    if (ctx.local) {
      await ctx.waitFor(
        async () => {
          const room = await ctx.relayRoom(callId);
          const latest = room?.browsers?.length ? room.browsers[room.browsers.length - 1] : null;
          return Boolean(latest && latest.open && latest.muted !== true);
        },
        { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as unmuted after reload" },
      );
      ctx.check(true, "Relay records the browser as unmuted after reload");
    }
    const afterUnmuteFrom = unmutedVisibleAt + SETTLE_MS;
    const afterUnmuteTo = afterUnmuteFrom + AFTER_UNMUTE_MS;
    await ctx.waitFor(async () => Date.now() >= afterUnmuteTo, {
      timeoutMs: AFTER_UNMUTE_MS + 6000,
      intervalMs: 200,
      label: "post-unmute audio window",
    });
    ctx.details.afterUnmuteSound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: afterUnmuteFrom,
      toMs: afterUnmuteTo,
      timeoutMs: live ? 30000 : 8000,
    });

    // ---- 6. Staff hangs up, transcript polls (live), wrap-up ----------------
    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after staff Hang up" },
    );
    if (ctx.local) {
      const fakeAfter = await ctx.fakeCallDetails(ccid);
      ctx.check(fakeAfter?.summary?.ended === true, "Caller leg ended in Telnyx");
      ctx.check(
        fakeAfter?.summary?.endedBy === "staff",
        "Telnyx hangup sent for the caller leg",
        `endedBy=${fakeAfter?.summary?.endedBy}`,
      );
    } else {
      const stAfter = await ctx.appState(maya);
      const notice = (stAfter.snapshot?.agents || []).find((a) => a.id === "agt_maya")?.softphone_notice?.code;
      ctx.check(notice !== "caller_hangup", "Call ended by staff", `notice=${notice ?? "none"}`);
      // Caller-side transcript proof, polled after the call.
      ctx.details.callerHeardAfterReload = await ctx.verifyCallerHeard({
        staffKey: "maya",
        fromMs: afterReloadFrom,
        toMs: afterReloadTo,
        timeoutMs: 30000,
      });
      ctx.details.callerHeardUnmute = await ctx.verifyCallerHeard({
        staffKey: "maya",
        fromMs: afterUnmuteFrom,
        toMs: afterUnmuteTo,
        timeoutMs: 12000,
      });
      ctx.details.callerHeardPre = await ctx.verifyCallerHeard({
        staffKey: "maya",
        fromMs: preFrom,
        toMs: preTo,
        timeoutMs: 12000,
      });
      const muteStats = (await ctx.relayRoom(call.id))?.stats;
      ctx.check(
        muteStats?.browserFramesWhileMuted === 0 && muteStats?.browserFramesAfterMuteArrived === 0,
        "Relay received no staff sound while muted",
        `while=${muteStats?.browserFramesWhileMuted} after=${muteStats?.browserFramesAfterMuteArrived}`,
      );
      ctx.details.callerQuietMute = await ctx.verifyCallerQuiet({
        clickAtMs: muteClickAt,
        staffKey: "maya",
        fromMs: muteQuietFrom,
        toMs: mutedReloadTo,
        timeoutMs: QUIET_POLL_MS,
      });
      const callerHeardAt = await liveCallerHeardAt(ctx, {
        fromMs: afterReloadFrom,
        toMs: afterReloadTo,
        marker: config.STAFF.maya.marker,
        reloadAt,
      });
      callerBackMs = callerHeardAt == null ? null : Math.round(callerHeardAt - reloadAt);
      const soundBackMs = staffBackMs != null && callerBackMs != null ? Math.max(staffBackMs, callerBackMs) : null;
      ctx.details.returnTiming = { uiBackMs, staffBackMs, callerBackMs, soundBackMs, budgetMs: SOUND_BUDGET_MS };
      ctx.note("reload return timing", ctx.details.returnTiming);
      ctx.check(
        staffBackMs != null && callerBackMs != null && soundBackMs <= SOUND_BUDGET_MS,
        "Sound flows both ways again after reload within budget",
        `soundBackMs=${soundBackMs} staff=${staffBackMs} caller=${callerBackMs} budget=${SOUND_BUDGET_MS}`,
      );
    }

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Test: page reload during a browser call, mute + reload, unmute. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === callId);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "wrap-up saved" },
    );
    const after = await ctx.appState(maya);
    const mayaAgent = (after.snapshot?.agents || []).find((a) => a.id === "agt_maya");
    ctx.check(mayaAgent?.status === "Available", "Maya is Available after wrap-up", `status=${mayaAgent?.status}`);
    ctx.check(
      (await muteBtn().count()) === 0 && (await unmuteBtn().count()) === 0,
      "No Mute or Unmute button after the call ends",
    );

    ctx.details.delay = await ctx.delayReport([maya], { roomIds: [callId] });
    const secrets = await ctx.browserSecrets(maya);
    ctx.details.browserTokens = secrets;
    ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));

    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
    const room = await ctx.relayRoom(callId);
    ctx.details.relayRoom = room;
    if (ctx.local) {
      ctx.check(room?.ended === true, "Relay room ended");
      ctx.check((room?.browsers || []).every((b) => !b.open), "Browser audio socket closed");
    }
  },
});
