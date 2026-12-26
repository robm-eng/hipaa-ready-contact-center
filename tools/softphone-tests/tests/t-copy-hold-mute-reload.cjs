// Copy test f: one incoming call answered. Sound both ways by transcript,
// Mute (caller goes quiet, staff still hears caller), Unmute, Hold with music
// (relay hold audio, two-way talk stopped), Resume, page reload back into the
// same call with sound both ways again, staff hang up, wrap-up. One call.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");

const LIVE = !process.env.SOFTPHONE_FAKE_TELNYX_URL && process.env.SOFTPHONE_LOCAL !== "1";
const RETURN_MS = 5000;
const SOUND_MS = LIVE ? 12000 : 4500;
const RESUME_SOUND_MS = Math.max(SOUND_MS, 12000);
const SETTLE_MS = LIVE ? 900 : 400;
const HOLD_WINDOW_MS = LIVE ? 12000 : 3500;
const MUTE_WINDOW_MS = LIVE ? 8000 : 3000;
const RELOAD_SOUND_MS = LIVE ? 12000 : 5000;

async function chipStatus(page) {
  try {
    const chip = page.locator(".sp-chip").first();
    if ((await chip.count()) === 0) return null;
    return await chip.getAttribute("data-status");
  } catch {
    return null;
  }
}

// Read page state through raw CDP with userGesture false. Playwright's
// page.evaluate counts as a user gesture, which would let a reloaded page
// resume its AudioContext and skip the real "Return to call" prompt.
async function cdpEval(cdp, expression) {
  try {
    const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false });
    if (r.exceptionDetails) return null;
    return r.result ? r.result.value : null;
  } catch {
    return null;
  }
}

function holdFramesOf(room) {
  return Number(room?.stats?.holdFramesSent ?? room?.metrics?.holdFramesSent ?? room?.metrics?.holdToneFrames ?? room?.holdToneFrames ?? 0);
}

runTest({
  id: "hold-mute-reload",
  calls: 1,
  maxSeconds: 260,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic({ timeoutMs: ctx.local ? 12000 : 20000 });
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "");
    const muteBtn = () => maya.page.getByRole("button", { name: /^Mute$/ }).first();
    const unmuteBtn = () => maya.page.getByRole("button", { name: /^Unmute$/ }).first();
    const holdBtn = () => maya.page.getByRole("button", { name: /^Hold$/ }).first();
    const resumeBtn = () => maya.page.getByRole("button", { name: /^Resume$/ }).first();

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    let call = null;
    const offeredToMaya = async () => {
      const st = await ctx.appState(maya);
      call = (st.snapshot?.calls || []).find((c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM);
      return call && ["queued", "agent_ringing"].includes(call.state) && (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya");
    };
    try {
      await ctx.waitFor(offeredToMaya, { timeoutMs: ctx.local ? 15000 : 20000, label: "incoming call offered to Maya" });
    } catch (firstError) {
      if (ctx.local) throw firstError;
      await ctx.sendCallerDtmf(ccid, "1");
      ctx.note("script pressed 1 on the caller leg", { afterMs: 20000 });
      await ctx.waitFor(offeredToMaya, { timeoutMs: 45000, label: "incoming call offered to Maya after script pressed 1" });
    }
    await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
    await maya.answer();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: 15000, label: "call bridged after Answer" },
    );
    const callId = call.id;
    const connectedAt = call.connected_at;
    ctx.check(call.agent_id === "agt_maya", "Maya owns the answered call", `agent_id=${call.agent_id}`);

    const sound = async (label, ms, { minWords = 2 } = {}) => {
      const fromMs = Date.now() + SETTLE_MS;
      const toMs = fromMs + ms;
      await ctx.waitFor(async () => Date.now() >= toMs, { timeoutMs: ms + 8000, intervalMs: 200, label: `${label} audio window` });
      await ctx.verifySound({
        staff: maya,
        ccid,
        staffKey: "maya",
        callerKey: "caller_a",
        fromMs,
        toMs,
        timeoutMs: ctx.local ? 8000 : 30000,
        minWords,
      });
      if (!ctx.local) {
        await ctx.verifyCallerHeard({ staffKey: "maya", fromMs, toMs, timeoutMs: 30000, ccid, minWords });
      }
      return { fromMs, toMs };
    };

    // 1. Sound both ways before controls.
    ctx.details.preSound = await sound("pre-controls", SOUND_MS);

    // 2. Mute: caller hears no staff phrase, staff still hears the caller; unmute restores.
    await muteBtn().waitFor({ state: "visible", timeout: 8000 });
    const muteClickAt = Date.now();
    await muteBtn().click();
    await unmuteBtn().waitFor({ state: "visible", timeout: 4000 });
    const mutedVisibleAt = Date.now();
    ctx.check((await unmuteBtn().getAttribute("aria-pressed")) === "true", "Unmute button is pressed while muted");
    ctx.check(mutedVisibleAt - muteClickAt < 1500, "Mute flips to Unmute at once", `uiMs=${mutedVisibleAt - muteClickAt}`);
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
    const muteFrom = mutedVisibleAt + SETTLE_MS;
    const muteTo = muteFrom + MUTE_WINDOW_MS;
    await ctx.waitFor(async () => Date.now() >= muteTo, { timeoutMs: MUTE_WINDOW_MS + 6000, intervalMs: 200, label: "muted window" });
    if (ctx.local) {
      await maya.drain();
      const play = checks.analyzePlaybackWindow(maya.chunks, muteFrom, muteTo);
      const playHits = checks.markerHits(play.text, config.CALLERS.caller_a.phrase);
      ctx.note("staff playback while muted", { text: play.text.slice(0, 140), maxDb: play.loudness.maxDb, hits: playHits.hits });
      ctx.check(checks.isAudible(play.loudness), "Staff still hears the caller while muted", `maxDb=${play.loudness.maxDb}`);
      ctx.check(playHits.ok, "Staff hears the caller phrase while muted", `heard: ${play.text.slice(0, 100)}`);
      const details = await ctx.fakeCallDetails(ccid);
      const during = details.frames.filter((f) => f.t >= muteFrom && f.t <= muteTo);
      ctx.check(during.length === 0, "Caller receives no audio frames while muted", `frames=${during.length}`);
    } else {
      ctx.details.muteQuiet = await ctx.verifyCallerQuiet({ staffKey: "maya", fromMs: muteFrom, toMs: muteTo, clickAtMs: muteClickAt, timeoutMs: 8000 });
    }
    await unmuteBtn().click();
    await muteBtn().waitFor({ state: "visible", timeout: 4000 });
    ctx.check(true, "Unmute restores the Mute button");
    ctx.details.afterUnmuteSound = await sound("after-unmute", SOUND_MS);

    // 3. Hold with music.
    const beforeHold = await ctx.relayRoom(callId).catch(() => null);
    const holdBefore = holdFramesOf(beforeHold);
    const holdClickAt = Date.now();
    await holdBtn().click();
    await resumeBtn().waitFor({ state: "visible", timeout: 4000 });
    ctx.check((await resumeBtn().getAttribute("aria-pressed")) === "true", "Resume button is pressed while held");
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "held" && call.control_state?.hold === "confirmed";
      },
      { timeoutMs: 8000, label: "call state held and confirmed" },
    );
    ctx.check(true, "Call state is held and confirmed");
    const holdFrom = Date.now() + SETTLE_MS;
    const holdTo = holdFrom + HOLD_WINDOW_MS;
    await ctx.waitFor(async () => Date.now() >= holdTo, { timeoutMs: HOLD_WINDOW_MS + 6000, intervalMs: 200, label: "hold music window" });
    const duringHold = await ctx.relayRoom(callId).catch(() => null);
    let holdFramesHeard = false;
    if (duringHold) {
      if (beforeHold) {
        const holdAfter = holdFramesOf(duringHold);
        ctx.note("hold tone frames", { before: holdBefore, after: holdAfter });
        ctx.check(holdAfter > holdBefore + 5, "Hold sends hold music to the caller", `frames=${holdAfter - holdBefore}`);
        holdFramesHeard = holdAfter > holdBefore + 5;
      } else {
        ctx.note("hold tone before-count unavailable; hold frame delta not checked", { relayRoom: true });
      }
      const holdControl = duringHold?.control || duringHold;
      ctx.check(holdControl?.hold === true, "Relay room is on hold", JSON.stringify(duringHold?.control || null));
    } else {
      ctx.note("relay room stats not available; hold music frames and relay control not checked", { relayRoom: null });
    }
    if (ctx.local) {
      const fakeHold = await ctx.fakeCallDetails(ccid);
      const callerFrames = fakeHold.frames.filter((f) => f.t >= holdFrom && f.t <= holdTo);
      ctx.check(callerFrames.length > 50, "Caller leg keeps receiving hold music frames", `frames=${callerFrames.length}`);
    } else {
      ctx.details.callerQuietHold = await ctx.verifyCallerQuiet({
        staffKey: "maya",
        fromMs: holdFrom,
        toMs: holdTo,
        clickAtMs: holdClickAt,
        timeoutMs: 6000,
      });
    }
    if (!ctx.local && !holdFramesHeard) {
      ctx.note("caller leg hold music not checked", {
        relayRoom: Boolean(duringHold),
        reason: duringHold ? "relay room stats had no usable frame delta" : "no relay room stats on this target",
      });
    }
    await resumeBtn().click();
    await holdBtn().waitFor({ state: "visible", timeout: 4000 });
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "bridged" && call.control_state?.hold === "confirmed";
      },
      { timeoutMs: 8000, label: "call bridged again after Resume" },
    );
    ctx.check(true, "Resume puts the call back in two-way talk");
    ctx.details.afterHoldSound = await sound("after-resume", RESUME_SOUND_MS, { minWords: 1 });

    // Optional wait (local investigation/regression): reload a set time after connect.
    const preReloadMs = Number(process.env.SOFTPHONE_PRE_RELOAD_MS || 0);
    if (preReloadMs > 0) {
      const until = Date.parse(connectedAt) + preReloadMs;
      await ctx.waitFor(async () => Date.now() >= until, {
        timeoutMs: preReloadMs + 15000,
        intervalMs: 200,
        label: "wait before reload",
      });
      ctx.note("reload time after connect", { ms: Date.now() - Date.parse(connectedAt) });
    }

    // 4. Reload the page during the call: same call, fresh document, sound again.
    // Read the phone status through raw CDP (userGesture false) so checking it
    // does not itself grant user activation and skip "Return to call". If the
    // page shows Return to call, open its panel with a script click (not a user
    // gesture) and press the real button.
    const cdp = await maya.context.newCDPSession(maya.page);
    await maya.page.evaluate(() => {
      window.__copyBeforeReload = Date.now();
    });
    const reloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded", timeout: 22000 });
    const readReload = () =>
      cdpEval(
        cdp,
        `(() => {
          const chip = document.querySelector(".sp-chip");
          const panel = document.querySelector(".sp-panel");
          const btn = panel ? panel.querySelector("button.sp-action") : null;
          return {
            status: chip ? chip.getAttribute("data-status") : null,
            panel: panel ? panel.getAttribute("data-status") : null,
            ready: Boolean(btn && !btn.disabled && /Return to call/i.test((btn.textContent || "").trim())),
          };
        })()`,
      );
    let reloadState = null;
    let returnShownAt = null;
    let returnClickAt = null;
    let pressedReturn = false;
    const reloadDeadline = reloadAt + RETURN_MS + 6000;
    while (Date.now() < reloadDeadline) {
      reloadState = await readReload();
      if (reloadState?.status === "connected") break;
      if (reloadState?.status === "return") {
        if (returnShownAt == null) returnShownAt = Date.now();
        if (!reloadState.panel) {
          await cdpEval(cdp, `(() => { const chip = document.querySelector(".sp-chip"); if (chip) chip.click(); return true; })()`);
        } else if (reloadState.ready && !pressedReturn) {
          pressedReturn = true;
          returnClickAt = Date.now();
          await maya.page.locator(".sp-panel button.sp-action").first().click();
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    await ctx.waitFor(async () => (await readReload())?.status === "connected", {
      timeoutMs: 4000,
      intervalMs: 40,
      label: "reloaded page back on the call",
    });
    const uiBackMs = Date.now() - reloadAt;
    ctx.note("reload UI return time", {
      uiBackMs,
      returnShownMs: returnShownAt == null ? null : returnShownAt - reloadAt,
      returnClickMs: returnClickAt == null ? null : returnClickAt - reloadAt,
    });
    if (returnShownAt != null) {
      ctx.check(pressedReturn, "Reloaded page showed Return to call and the test pressed it", `shownMs=${returnShownAt - reloadAt}`);
    }
    ctx.check(uiBackMs <= RETURN_MS + 3500, "Reloaded page is back in the call quickly", `ms=${uiBackMs}`);
    ctx.check(await maya.page.evaluate(() => typeof window.__copyBeforeReload === "undefined"), "Page loaded a fresh document on reload");
    const stAfterReload = await ctx.appState(maya);
    call = stAfterReload.snapshot.calls.find((c) => c.id === callId);
    ctx.check(
      call && call.id === callId && call.state === "bridged" && call.connected_at === connectedAt,
      "Same call stayed bridged across the reload",
      call ? `${call.state} connected_at=${call.connected_at}` : "missing",
    );
    ctx.check(call?.agent_id === "agt_maya", "Call still belongs to Maya after reload", `agent_id=${call?.agent_id}`);
    ctx.check((await maya.page.getByRole("button", { name: /^Answer$/ }).count()) === 0, "No Answer button was needed after reload");
    ctx.details.afterReloadSound = await sound("post-reload", RELOAD_SOUND_MS);

    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after staff Hang up" },
    );
    ctx.check(true, "Staff Hang up ended the call");
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Copy test: hold with music, mute, reload during the call. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "wrap-up saved" },
    );
    const after = await ctx.appState(maya);
    const mayaAgent = (after.snapshot?.agents || []).find((a) => a.id === "agt_maya");
    ctx.check(mayaAgent?.status === "Available", "Maya is Available after wrap-up", `status=${mayaAgent?.status}`);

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
