// Version 2 local rehearsal (real app only, real Chrome): reload sound gating.
// Phase 1 runs Chrome with its normal autoplay policy (no autoplay flag). A
// reload with no click must show "Return to call" and never look connected;
// pressing Return to call must bring sound both ways within 1.5 s.
// Phase 2 runs Chrome with sites allowed to autoplay: a reload must return to
// the same call and sound by itself without any click.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const audio = require("../audio.cjs");
const { sleep } = config;

const SOUND_MS = 4000;
const RETURN_MS = 5000;
const SOUND_DEADLINE_MS = 1500;
const SOUND_WITHIN_MS = 3000;

async function cdpEval(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: false,
    userGesture: false,
  });
  if (r.exceptionDetails) return null;
  return r.result ? r.result.value : null;
}

function readPhoneState(cdp) {
  return cdpEval(
    cdp,
    `(() => {
      const chip = document.querySelector(".sp-chip");
      const panel = document.querySelector(".sp-panel");
      const btn = panel ? panel.querySelector("button.sp-action") : null;
      return {
        at: Date.now(),
        status: chip ? chip.getAttribute("data-status") : null,
        panel: panel ? panel.getAttribute("data-status") : null,
        action: btn ? (btn.textContent || "").trim() : null,
        ready: Boolean(btn && !btn.disabled && /Return to call/i.test((btn.textContent || "").trim())),
        active: Boolean(navigator.userActivation && navigator.userActivation.isActive),
        ever: Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive),
      };
    })()`,
  );
}

function rmsDb(samples) {
  let power = 0;
  for (let i = 0; i < samples.length; i += 1) power += samples[i] * samples[i];
  const rms = samples.length ? Math.sqrt(power / samples.length) : 0;
  return rms > 1e-9 ? 20 * Math.log10(rms) : -120;
}

function audibleFrameDb(frame) {
  return rmsDb(audio.pcmuToFloat(frame.pcmu));
}

async function placeAndAnswer(ctx, staff, cdp, caller = "caller_a") {
  const placed = await ctx.placeInbound({ caller, from: config.CALLER_FROM });
  const ccid = placed.callControlId;
  let call = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
      call = (st.snapshot?.calls || []).find(
        (c) =>
          c.direction === "inbound" &&
          c.caller_number === config.CALLER_FROM &&
          !["ended", "transferred"].includes(c.state),
      );
      return (
        call &&
        ["queued", "agent_ringing"].includes(call.state) &&
        (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya")
      );
    },
    { timeoutMs: 15000, intervalMs: 100, label: "incoming call offered to Maya" },
  );
  await staff.waitForOffer({ timeoutMs: 6000 });
  await staff.answer();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
      call = st.snapshot.calls.find((c) => c.id === call.id);
      return call && call.state === "bridged" && Boolean(call.connected_at);
    },
    { timeoutMs: 15000, intervalMs: 100, label: "call bridged after Answer" },
  );
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const s = await readPhoneState(cdp);
    if (s && s.status === "connected") break;
    await sleep(25);
  }
  return { ccid, callId: call.id, connectedAt: call.connected_at };
}

async function verifySoundWindow(ctx, staff, ccid, label, fromMs, toMs) {
  await ctx.waitFor(async () => Date.now() >= toMs, {
    timeoutMs: Math.max(1000, toMs - Date.now()) + 6000,
    intervalMs: 200,
    label: label + " audio window",
  });
  ctx.details[label] = await ctx.verifySound({
    staff,
    ccid,
    staffKey: "maya",
    callerKey: "caller_a",
    fromMs,
    toMs,
    timeoutMs: 8000,
  });
}

async function hangUpAndWrap(ctx, staff, callId, notes) {
  let call = null;
  await staff.hangUp();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
      call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.state === "ended";
    },
    { timeoutMs: 12000, intervalMs: 100, label: "call ended after staff Hang up" },
  );
  await staff.waitForWrapUp({ timeoutMs: 12000 });
  await staff.finishWrapUp({ outcome: "Resolved", notes });
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
      call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.disposition === "Resolved";
    },
    { timeoutMs: 10000, intervalMs: 100, label: "wrap-up saved" },
  );
}

runTest({
  id: "v2-reload-autoplay",
  maxSeconds: 260,
  async run(ctx) {
    if (!ctx.local) throw new Error("v2-reload-autoplay is a local-only rehearsal");

    // ------------------------------------------------------------------
    // 1. Normal Chrome autoplay policy (no autoplay flag): reload without a
    //    click shows Return to call, never connected; the click restores
    //    sound both ways within 1.5 s.
    const maya = await ctx.launchStaff("maya", { allowAutoplay: false });
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready (normal autoplay policy)", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    const savedMic = await maya.page.evaluate(() => localStorage.getItem("cc-softphone-mic-granted"));
    ctx.check(savedMic === "1", "Browser remembers the microphone was allowed", String(savedMic));

    let cdp = await maya.context.newCDPSession(maya.page);
    const first = await placeAndAnswer(ctx, maya, cdp, "caller_a");
    const preFrom = Date.now() + 300;
    await verifySoundWindow(ctx, maya, first.ccid, "strictPreSound", preFrom, preFrom + SOUND_MS);

    await maya.drain();
    const reloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded", timeout: 22000 });
    const timeline = [];
    let lastStatus = null;
    let readyState = null;
    const reloadDeadline = reloadAt + RETURN_MS;
    while (Date.now() < reloadDeadline) {
      const s = await readPhoneState(cdp);
      if (s && s.status !== lastStatus) {
        lastStatus = s.status;
        timeline.push({ at: s.at - reloadAt, status: s.status, panel: s.panel, action: s.action, ready: s.ready });
      }
      if (s && s.status === "return" && !s.panel) {
        // Open the phone panel with a script click (not a user gesture).
        await cdpEval(cdp, `(() => { const chip = document.querySelector(".sp-chip"); if (chip) chip.click(); return true; })()`);
        await sleep(25);
        continue;
      }
      if (s && s.status === "return" && s.panel === "return" && s.ready) {
        readyState = s;
        break;
      }
      await sleep(25);
    }
    ctx.note("strict reload timeline", { reloadAt, timeline, readyState });
    ctx.check(Boolean(readyState), "Reloaded page without a click shows Return to call and its action is usable");
    if (!readyState) throw new Error("no Return to call state after reload");
    ctx.check(
      !timeline.some((item) => item.status === "connected"),
      "Reloaded page without a click never shows connected",
      JSON.stringify(timeline),
    );
    const preClickWatch = Date.now();
    while (readyState && Date.now() - preClickWatch < 1000) {
      const s = await readPhoneState(cdp);
      if (s && s.status !== lastStatus) {
        lastStatus = s.status;
        timeline.push({ at: s.at - reloadAt, status: s.status, panel: s.panel, action: s.action, ready: s.ready });
      }
      if (s && s.status === "connected") break;
      await sleep(25);
    }
    ctx.check(
      !timeline.some((item) => item.status === "connected"),
      "Return to call stays up with no click for 1 s and never flips to connected",
      JSON.stringify(timeline),
    );
    ctx.check(
      readyState && readyState.ever === false && readyState.active === false,
      "No user activation existed before the test clicked Return to call",
      readyState ? `active=${readyState.active} ever=${readyState.ever}` : "missing",
    );

    await maya.drain();
    const clickAt = Date.now();
    await maya.page.locator(".sp-panel button.sp-action").first().click();
    let connectedAt = null;
    const connectDeadline = clickAt + 4000;
    while (Date.now() < connectDeadline) {
      const s = await readPhoneState(cdp);
      if (s && s.status === "connected") {
        connectedAt = s.at;
        break;
      }
      await sleep(10);
    }
    const connectedMs = connectedAt == null ? null : connectedAt - clickAt;
    ctx.note("Return to call click to connected", { clickAt, connectedAt, connectedMs });
    ctx.check(
      connectedAt != null && connectedMs <= SOUND_DEADLINE_MS,
      "Return to call click shows connected within 1.5 s",
      connectedMs == null ? "timeout" : `${connectedMs} ms`,
    );

    const settleUntil = clickAt + SOUND_DEADLINE_MS + 250;
    await sleep(Math.max(0, settleUntil - Date.now()));
    await maya.drain();
    const details = await ctx.fakeCallDetails(first.ccid);
    const deadline = clickAt + SOUND_DEADLINE_MS;
    const playback = maya.chunks.filter((c) => c.t >= clickAt && c.t <= deadline);
    const audibleChunks = playback.filter((c) => rmsDb(c.samples) > checks.AUDIBLE_MIN_DB);
    const firstPlaybackMs = audibleChunks.length ? Math.min(...audibleChunks.map((c) => c.t)) - clickAt : null;
    const frames = details.frames.filter((f) => f.t >= clickAt && f.t <= deadline);
    const audibleFrames = frames.filter((f) => audibleFrameDb(f) > checks.AUDIBLE_MIN_DB);
    const firstFrameMs = frames.length ? Math.min(...frames.map((f) => f.t)) - clickAt : null;
    const firstAudibleFrameMs = audibleFrames.length ? Math.min(...audibleFrames.map((f) => f.t)) - clickAt : null;
    ctx.note("sound within 1.5 s after Return to call click", {
      staffHeardFirstAudibleMs: firstPlaybackMs,
      staffHeardAudibleChunks: audibleChunks.length,
      callerFirstFrameMs: firstFrameMs,
      callerFirstAudibleFrameMs: firstAudibleFrameMs,
      callerAudibleFrames: audibleFrames.length,
    });
    ctx.check(
      firstPlaybackMs != null && firstPlaybackMs <= SOUND_DEADLINE_MS,
      "Click brings caller sound to staff within 1.5 s",
      firstPlaybackMs == null ? "no audible playback" : `${firstPlaybackMs} ms`,
    );
    ctx.check(
      firstAudibleFrameMs != null && firstAudibleFrameMs <= SOUND_DEADLINE_MS,
      "Click brings staff sound to the caller within 1.5 s",
      firstAudibleFrameMs == null ? "no audible frames" : `${firstAudibleFrameMs} ms, first frame=${firstFrameMs}`,
    );
    const afterClickFrom = clickAt + SOUND_DEADLINE_MS + 250;
    await verifySoundWindow(
      ctx,
      maya,
      first.ccid,
      "afterReturnClick",
      afterClickFrom,
      afterClickFrom + SOUND_MS,
    );
    const stAfter = await ctx.appState(maya);
    const callAfter = stAfter.snapshot.calls.find((c) => c.id === first.callId);
    ctx.check(
      callAfter && callAfter.state === "bridged" && callAfter.connected_at === first.connectedAt,
      "Same call stayed bridged across the strict reload",
      callAfter ? `${callAfter.state} connected_at=${callAfter.connected_at}` : "missing",
    );
    await hangUpAndWrap(
      ctx,
      maya,
      first.callId,
      "Local test: strict autoplay reload shows Return to call, click returns sound. Fictional data only.",
    );
    await maya.browser.close().catch(() => {});
    await sleep(5500);

    // ------------------------------------------------------------------
    // 2. Sites allowed to autoplay (autoplay flag present): reload returns
    //    to the call and sound by itself without any click.
    const auto = await ctx.launchStaff("maya", { allowAutoplay: true });
    const autoMic = await auto.enableMic();
    ctx.check(autoMic.ready, "Maya's microphone is ready (autoplay allowed)", autoMic.blocked ? "blocked" : autoMic.timeout ? "timeout" : "");
    cdp = await auto.context.newCDPSession(auto.page);
    const second = await placeAndAnswer(ctx, auto, cdp, "caller_a");
    const autoPreFrom = Date.now() + 300;
    await verifySoundWindow(ctx, auto, second.ccid, "autoPreSound", autoPreFrom, autoPreFrom + SOUND_MS);

    await auto.drain();
    const autoReloadAt = Date.now();
    await auto.page.reload({ waitUntil: "domcontentloaded", timeout: 22000 });
    const autoTimeline = [];
    let autoLast = null;
    let autoConnectedAt = null;
    const autoDeadline = autoReloadAt + RETURN_MS;
    while (Date.now() < autoDeadline) {
      const s = await readPhoneState(cdp);
      if (s && s.status !== autoLast) {
        autoLast = s.status;
        autoTimeline.push({ at: s.at - autoReloadAt, status: s.status, panel: s.panel, action: s.action, ready: s.ready });
      }
      if (s && s.status === "connected") {
        autoConnectedAt = s.at;
        break;
      }
      await sleep(25);
    }
    const autoConnectedMs = autoConnectedAt == null ? null : autoConnectedAt - autoReloadAt;
    ctx.note("autoplay-allowed reload timeline", { autoReloadAt, autoTimeline, autoConnectedMs });
    ctx.check(
      autoConnectedAt != null && autoConnectedMs <= SOUND_WITHIN_MS,
      "With autoplay allowed, reload returns to sound within 3 s without any click",
      autoConnectedMs == null ? JSON.stringify(autoTimeline) : `${autoConnectedMs} ms`,
    );

    await sleep(Math.max(0, autoReloadAt + SOUND_WITHIN_MS + 500 - Date.now()));
    await auto.drain();
    const autoDetails = await ctx.fakeCallDetails(second.ccid);
    const autoAfterPlayback = auto.chunks.filter(
      (c) => c.t >= autoReloadAt && c.t <= autoReloadAt + SOUND_WITHIN_MS,
    );
    const autoAfterChunks = autoAfterPlayback.filter((c) => rmsDb(c.samples) > checks.AUDIBLE_MIN_DB);
    const autoAfterFrames = autoDetails.frames.filter(
      (f) => f.t >= autoReloadAt && f.t <= autoReloadAt + SOUND_WITHIN_MS,
    );
    const autoAfterAudibleFrames = autoAfterFrames.filter(
      (f) => audibleFrameDb(f) > checks.AUDIBLE_MIN_DB,
    );
    const firstAutoPlaybackMs = autoAfterChunks.length
      ? Math.min(...autoAfterChunks.map((c) => c.t)) - autoReloadAt
      : null;
    const firstAutoFrameMs = autoAfterFrames.length
      ? Math.min(...autoAfterFrames.map((f) => f.t)) - autoReloadAt
      : null;
    const firstAutoAudibleFrameMs = autoAfterAudibleFrames.length
      ? Math.min(...autoAfterAudibleFrames.map((f) => f.t)) - autoReloadAt
      : null;
    ctx.note("autoplay-allowed sound within 3 s after reload", {
      staffHeardFirstAudibleMs: firstAutoPlaybackMs,
      staffAudibleChunks: autoAfterChunks.length,
      callerFirstFrameMs: firstAutoFrameMs,
      callerFirstAudibleFrameMs: firstAutoAudibleFrameMs,
      callerAudibleFrames: autoAfterAudibleFrames.length,
    });
    ctx.check(
      firstAutoPlaybackMs != null && firstAutoPlaybackMs <= SOUND_WITHIN_MS,
      "With autoplay allowed, staff hears the caller within 3 s after reload",
      firstAutoPlaybackMs == null ? "no audible playback" : `${firstAutoPlaybackMs} ms`,
    );
    ctx.check(
      firstAutoAudibleFrameMs != null && firstAutoAudibleFrameMs <= SOUND_WITHIN_MS,
      "With autoplay allowed, caller hears staff within 3 s after reload",
      firstAutoAudibleFrameMs == null
        ? "no audible frames"
        : `${firstAutoAudibleFrameMs} ms, first frame=${firstAutoFrameMs}`,
    );
    const autoAfterFrom = autoReloadAt + SOUND_WITHIN_MS + 500;
    const autoAfterTo = autoAfterFrom + SOUND_MS;
    ctx.details.autoAfterSound = await ctx.verifySound({
      staff: auto,
      ccid: second.ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: autoAfterFrom,
      toMs: autoAfterTo,
      timeoutMs: 8000,
    });
    const autoSt = await ctx.appState(auto);
    const autoCall = autoSt.snapshot.calls.find((c) => c.id === second.callId);
    ctx.check(
      autoCall && autoCall.state === "bridged" && autoCall.connected_at === second.connectedAt,
      "Same call stayed bridged across the autoplay-allowed reload",
      autoCall ? `${autoCall.state} connected_at=${autoCall.connected_at}` : "missing",
    );
    await hangUpAndWrap(
      ctx,
      auto,
      second.callId,
      "Local test: autoplay-allowed reload returns straight to sound. Fictional data only.",
    );
  },
});
