// Local between-ships test (old site aa60d6d with the new relay, --relay=real).
// Proves the old site's old-way shared-password sign-in, its room routes,
// signatures, frames and version fields work against the new relay through an
// incoming call (Answer, sound both ways, Mute/Unmute, Hold/Resume, reload
// during the call, Hang up, wrap-up) and an outgoing call with Keypad tones.
// Run with the old site build:
//   node tools/softphone-tests/local/run-all.cjs --app-dir=../save-oldsite \
//     --app-port=3171 --relay=real --skip-build --only=old-site-between
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");

const OPERATOR_PASSWORD = process.env.SOFTPHONE_OPERATOR_PASSWORD || "local-test-password";
const RETURN_MS = 5000;
const TYPED_DIGITS = ["4", "8", "2", "0", "9"];
const TYPED = TYPED_DIGITS.join("");

function holdFramesOf(room) {
  return Number(
    room?.stats?.holdFramesSent ??
      room?.metrics?.holdFramesSent ??
      room?.metrics?.holdToneFrames ??
      0,
  );
}

async function chipStatus(page) {
  try {
    const chip = page.locator(".sp-chip").first();
    if ((await chip.count()) === 0) return null;
    return await chip.getAttribute("data-status");
  } catch {
    return null;
  }
}

function controlOf(room) {
  if (room && typeof room.hold === "boolean" && Array.isArray(room.talk)) {
    return { hold: room.hold, talk: room.talk };
  }
  return room?.control || { hold: false, talk: [] };
}

// Old relay local stats do not carry these newer fields; only compare when present.
function rejectTotal(room) {
  if (!room || typeof room.rejects !== "object" || room.rejects === null) return null;
  return Object.values(room.rejects).reduce((n, v) => n + (Number(v) || 0), 0);
}

runTest({
  id: "old-site-between",
  calls: 2,
  maxSeconds: 300,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya", { autoLogin: false });
    const check = (ok, label, detail) => ctx.check(ok, label, detail);

    // ---- 1. Old-way sign-in: shared operator password at /__login -----------
    await maya.page.goto(ctx.appUrl + "/", { waitUntil: "domcontentloaded" });
    await maya.page.locator("#password").waitFor({ state: "visible", timeout: 15000 });
    check(true, "Unauthenticated visit on the old site shows the shared-password login page");
    const loginPage = await maya.page.goto(ctx.appUrl + "/__login", { waitUntil: "domcontentloaded" });
    check(loginPage && loginPage.status() === 200, "Old site serves the shared-password login page at /__login", `status=${loginPage?.status()}`);
    await maya.page.locator("#password").waitFor({ state: "visible", timeout: 15000 });
    const usernameFields = await maya.page
      .locator(
        'input[autocomplete="username"], input[aria-label="Username" i], input[name="username"], #login-username, input[type="text"], input[type="email"]',
      )
      .count();
    check(usernameFields === 0, "Old-way login page has no username field", `fields=${usernameFields}`);
    const passwordFields = await maya.page.locator('input[type="password"]').count();
    check(passwordFields === 1, "Old-way login page has one shared password field", `fields=${passwordFields}`);
    const label = await maya.page.locator('label[for="password"]').innerText();
    check(/Operator password/i.test(label), "Old-way login asks for the operator password", label.trim());
    const formAction = await maya.page.locator("form").getAttribute("action");
    check(formAction === "/__login", "Old-way login posts the shared password to /__login", String(formAction));

    await maya.page.locator("#password").fill("not-the-operator-password");
    const wrongWait = maya.page.waitForResponse(
      (r) => r.url().endsWith("/__login") && r.request().method() === "POST",
      { timeout: 10000 },
    );
    await maya.page.getByRole("button", { name: /^Sign in$/ }).click();
    const wrongResp = await wrongWait;
    check(wrongResp.status() === 401, "Wrong shared password is refused with 401", `status=${wrongResp.status()}`);
    await maya.page.locator("#password").waitFor({ state: "visible", timeout: 8000 });

    await maya.page.locator("#password").fill(OPERATOR_PASSWORD);
    await Promise.all([
      maya.page.waitForURL((url) => url.pathname === "/", { timeout: 20000 }),
      maya.page.getByRole("button", { name: /^Sign in$/ }).click(),
    ]);
    const agentSel = maya.page.locator('select[aria-label="Agent"]').first();
    await agentSel.waitFor({ state: "visible", timeout: 25000 });
    check((await agentSel.locator("option").count()) >= 4, "Old-way 'working as' picker lists staff");
    await agentSel.selectOption("agt_maya");
    check((await agentSel.inputValue()) === "agt_maya", "Old-way 'working as' picker selects Maya", await agentSel.inputValue());
    await maya.page.locator('select[aria-label="Availability"]').first().waitFor({ state: "visible", timeout: 10000 });
    check(true, "Old-way workspace shows Availability after sign-in");

    const mic = await maya.enableMic({ timeoutMs: 15000 });
    check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "");

    const sound = async (label, ms, { minWords = 2 } = {}) => {
      const fromMs = Date.now() + 400;
      const toMs = fromMs + ms;
      await ctx.waitFor(async () => Date.now() >= toMs, {
        timeoutMs: ms + 8000,
        intervalMs: 200,
        label: `${label} audio window`,
      });
      await ctx.verifySound({
        staff: maya,
        ccid: currentCcid,
        staffKey: "maya",
        callerKey: "caller_a",
        fromMs,
        toMs,
        timeoutMs: 8000,
        minWords,
      });
      return { fromMs, toMs };
    };
    let currentCcid = null;

    // ---- 2. Incoming call through old site + new relay -----------------------
    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    currentCcid = ccid;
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
    await ctx.waitFor(offeredToMaya, { timeoutMs: 15000, label: "incoming call offered to Maya" });
    await maya.waitForOffer({ timeoutMs: 6000 });
    check(await maya.offerVisible(), "Incoming call rings on the old site with Answer");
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
    check(call.agent_id === "agt_maya", "Maya owns the answered call", `agent_id=${call.agent_id}`);
    const vAfterAnswer = Number((await ctx.relayRoom(callId))?.v || 0);
    check(vAfterAnswer > 0, "New relay accepted the old site's answer control and version", `v=${vAfterAnswer}`);

    ctx.details.preSound = await sound("pre-controls", 4500);

    // Mute / Unmute.
    const muteBtn = () => maya.page.getByRole("button", { name: /^Mute$/ }).first();
    const unmuteBtn = () => maya.page.getByRole("button", { name: /^Unmute$/ }).first();
    await muteBtn().waitFor({ state: "visible", timeout: 8000 });
    const muteClickAt = Date.now();
    await muteBtn().click();
    await unmuteBtn().waitFor({ state: "visible", timeout: 4000 });
    const mutedVisibleAt = Date.now();
    check((await unmuteBtn().getAttribute("aria-pressed")) === "true", "Unmute button is pressed while muted");
    check(mutedVisibleAt - muteClickAt < 1500, "Mute flips to Unmute at once", `uiMs=${mutedVisibleAt - muteClickAt}`);
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(callId);
        return Boolean(room?.browsers?.some((b) => b.muted === true));
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as muted" },
    );
    check(true, "New relay records the old site's browser as muted");
    const muteFrom = mutedVisibleAt + 400;
    const muteTo = muteFrom + 3000;
    await ctx.waitFor(async () => Date.now() >= muteTo, { timeoutMs: 7000, intervalMs: 200, label: "muted window" });
    await maya.drain();
    const mutePlay = checks.analyzePlaybackWindow(maya.chunks, muteFrom, muteTo);
    const muteHits = checks.markerHits(mutePlay.text, config.CALLERS.caller_a.phrase);
    check(checks.isAudible(mutePlay.loudness), "Staff still hears the caller while muted", `maxDb=${mutePlay.loudness.maxDb}`);
    check(muteHits.ok, "Staff hears the caller phrase while muted", `heard: ${mutePlay.text.slice(0, 100)}`);
    const mutedDetails = await ctx.fakeCallDetails(ccid);
    const duringMute = mutedDetails.frames.filter((f) => f.t >= muteFrom && f.t <= muteTo);
    check(duringMute.length === 0, "Caller receives no audio frames while muted", `frames=${duringMute.length}`);
    const clears = (mutedDetails.clearEvents || []).filter((e) => e.t >= muteClickAt - 100 && e.t <= muteTo);
    check(clears.length >= 1, "Mute sends a clear to Telnyx", `clears=${clears.length}`);
    await unmuteBtn().click();
    await muteBtn().waitFor({ state: "visible", timeout: 4000 });
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(callId);
        return (room?.browsers || []).length > 0 && room.browsers.every((b) => b.muted !== true);
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as unmuted" },
    );
    check(true, "New relay records the old site's browser as unmuted");
    ctx.details.afterUnmuteSound = await sound("after-unmute", 4500);

    // Hold / Resume.
    const beforeHold = await ctx.relayRoom(callId);
    const holdFramesBefore = holdFramesOf(beforeHold);
    const holdBtn = () => maya.page.getByRole("button", { name: /^Hold$/ }).first();
    const resumeBtn = () => maya.page.getByRole("button", { name: /^Resume$/ }).first();
    await holdBtn().click();
    await resumeBtn().waitFor({ state: "visible", timeout: 4000 });
    check((await resumeBtn().getAttribute("aria-pressed")) === "true", "Resume button is pressed while held");
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(callId);
        const ctl = controlOf(room);
        return ctl.hold === true && Array.isArray(ctl.talk) && ctl.talk.length === 0;
      },
      { timeoutMs: 5000, intervalMs: 100, label: "relay room put the caller on hold" },
    );
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "held" && call.control_state?.hold === "confirmed";
      },
      { timeoutMs: 8000, label: "call state held and confirmed" },
    );
    const vAfterHold = Number((await ctx.relayRoom(callId))?.v || 0);
    check(vAfterHold > vAfterAnswer, "Hold control version rose on the new relay", `${vAfterAnswer} -> ${vAfterHold}`);
    check(true, "New relay accepted the old site's hold control");
    const holdFrom = Date.now() + 400;
    const holdTo = holdFrom + 3500;
    await ctx.waitFor(async () => Date.now() >= holdTo, { timeoutMs: 7500, intervalMs: 200, label: "hold window" });
    await maya.drain();
    const duringHold = await ctx.relayRoom(callId);
    check(holdFramesOf(duringHold) > holdFramesBefore + 5, "New relay sends hold audio to the caller", `frames=${holdFramesOf(duringHold) - holdFramesBefore}`);
    const fakeDuringHold = await ctx.fakeCallDetails(ccid);
    const callerFramesDuringHold = fakeDuringHold.frames.filter((f) => f.t >= holdFrom && f.t <= holdTo);
    check(callerFramesDuringHold.length > 50, "Caller leg receives hold audio frames", `frames=${callerFramesDuringHold.length}`);
    const holdPlay = checks.analyzePlaybackWindow(maya.chunks, holdFrom, holdTo);
    const holdHits = checks.markerHits(holdPlay.text, config.CALLERS.caller_a.phrase);
    check(checks.isSilent(holdPlay.loudness), "Staff hears nothing while held", `maxDb=${holdPlay.loudness.maxDb}`);
    check(!holdHits.ok, "Staff playback has no caller phrase while held");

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
    const vAfterResume = Number((await ctx.relayRoom(callId))?.v || 0);
    check(vAfterResume > vAfterHold, "Resume control version rose on the new relay", `${vAfterHold} -> ${vAfterResume}`);
    check(true, "New relay accepted the old site's resume control");
    ctx.details.afterResumeSound = await sound("after-resume", 4500);

    // Reload during the call: same call, fresh document, sound both ways again.
    await maya.page.evaluate(() => {
      window.__betweenBeforeReload = Date.now();
    });
    const reloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded", timeout: 22000 });
    await ctx.waitFor(async () => (await chipStatus(maya.page)) === "connected", {
      timeoutMs: RETURN_MS + 2500,
      intervalMs: 50,
      label: "reloaded old-site page back on the call",
    });
    const uiBackMs = Date.now() - reloadAt;
    ctx.note("reload UI return time", { uiBackMs });
    check(uiBackMs <= RETURN_MS, "Reloaded old-site page is back in the call within 5 s", `ms=${uiBackMs}`);
    check(
      await maya.page.evaluate(() => typeof window.__betweenBeforeReload === "undefined"),
      "Page loaded a fresh document on reload",
    );
    const stAfterReload = await ctx.appState(maya);
    call = stAfterReload.snapshot.calls.find((c) => c.id === callId);
    check(
      call && call.id === callId && call.state === "bridged" && call.connected_at === connectedAt,
      "Same call stayed bridged across the reload",
      call ? `${call.state} connected_at=${call.connected_at}` : "missing",
    );
    check(call?.agent_id === "agt_maya", "Call still belongs to Maya after reload", `agent_id=${call?.agent_id}`);
    check(
      (await maya.page.getByRole("button", { name: /^Answer$/ }).count()) === 0,
      "No Answer button was needed after reload",
    );
    ctx.details.afterReloadSound = await sound("post-reload", 5000);

    // Hang up + wrap-up.
    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "incoming call ended after staff Hang up" },
    );
    const fakeAfter = await ctx.fakeCallDetails(ccid);
    check(fakeAfter?.summary?.ended === true, "Caller leg ended in Telnyx");
    check(fakeAfter?.summary?.endedBy === "staff", "Telnyx hangup sent for the caller leg", `endedBy=${fakeAfter?.summary?.endedBy}`);
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Between test: old site incoming call with new relay. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "incoming wrap-up saved" },
    );
    const afterInbound = await ctx.appState(maya);
    const mayaAfterInbound = (afterInbound.snapshot?.agents || []).find((a) => a.id === "agt_maya");
    check(mayaAfterInbound?.status === "Available", "Maya is Available after incoming wrap-up", `status=${mayaAfterInbound?.status}`);
    const inboundRoom = await ctx.relayRoom(callId);
    ctx.details.inboundRoom = inboundRoom;
    check(inboundRoom?.version === "ccv1", "New relay room speaks ccv1", String(inboundRoom?.version));
    check(inboundRoom?.ended === true, "New relay ended the old-site incoming room");
    check((inboundRoom?.browsers || []).every((b) => !b.open), "Old-site browser audio socket closed");
    check(
      Number(inboundRoom?.metrics?.browserFramesIn || 0) > 0 && Number(inboundRoom?.metrics?.telnyxFramesIn || 0) > 0,
      "New relay accepted old-site frames both ways",
      `browserFramesIn=${inboundRoom?.metrics?.browserFramesIn} telnyxFramesIn=${inboundRoom?.metrics?.telnyxFramesIn}`,
    );
    const inboundRejects = rejectTotal(inboundRoom);
    if (inboundRejects !== null) {
      check(inboundRejects === 0, "New relay rejected no old-site signatures or tokens", `rejects=${inboundRejects}`);
    }
    if (typeof inboundRoom?.appEventsFailed === "number") {
      check(inboundRoom.appEventsFailed === 0, "New relay recorded no failed old-site app events", `failed=${inboundRoom.appEventsFailed}`);
      if (typeof inboundRoom.appEventsRejected === "number") {
        check(inboundRoom.appEventsRejected > 0, "New relay rejected old-site 400 app events once without retry", `rejected=${inboundRoom.appEventsRejected}`);
      }
    }

    // ---- 3. Outgoing call with Keypad tones ---------------------------------
    const customer = config.CALLER_FROM;
    await maya.dial(customer);
    let outCall = null;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        outCall = (st.snapshot?.calls || []).find((c) => c.direction === "outbound");
        return outCall && outCall.state === "bridged" && Boolean(outCall.connected_at);
      },
      { timeoutMs: 18000, label: "outgoing call bridged" },
    );
    check(outCall.agent_id === "agt_maya", "Maya owns the outgoing call");
    check(
      outCall.caller_number === customer ||
        outCall.to === customer ||
        outCall.destination === customer ||
        outCall.customer_number === customer,
      "Outgoing call is placed to the customer number",
    );
    const fakeCalls = await ctx.fakeCalls();
    const dialCmds = (fakeCalls?.commands || []).filter((c) => c.action === "dial");
    check(dialCmds.length === 1 && dialCmds.every((c) => c.body?.to === customer), "Exactly one customer number was dialed", `count=${dialCmds.length}`);
    const outCcid =
      outCall.telnyx_ccid ||
      outCall.customer_ccid ||
      fakeCalls?.calls?.slice(-1)?.[0]?.callControlId ||
      null;
    currentCcid = outCcid;
    const outCallId = outCall.id;
    const outVStart = Number((await ctx.relayRoom(outCallId))?.v || 0);
    check(outVStart > 0, "New relay accepted the old site's outgoing control", `v=${outVStart}`);

    const audioFrom = Date.now() + 250;
    const audioTo = audioFrom + 8000;
    const keypadBtn = () => maya.page.getByRole("button", { name: /^Keypad$/ }).first();
    await keypadBtn().waitFor({ state: "visible", timeout: 8000 });
    await keypadBtn().click();
    const panel = maya.page.locator(".bar-panel.keys").first();
    await panel.waitFor({ state: "visible", timeout: 4000 });
    const typedView = panel.locator("output").first();
    for (const digit of TYPED_DIGITS) {
      await panel.getByRole("button", { name: digit, exact: true }).click();
    }
    await ctx.waitFor(async () => (await typedView.innerText().catch(() => "")).includes(TYPED), {
      timeoutMs: 3000,
      intervalMs: 50,
      label: "typed digits shown on the keypad",
    });
    check(true, "Staff see the keypad digits they typed", TYPED);
    let sent = [];
    await ctx.waitFor(
      async () => {
        const list = await ctx.fakeCalls();
        sent = (list?.commands || []).filter((cmd) => cmd.action === "send_dtmf");
        return sent.map((cmd) => String(cmd.body?.digits || "")).join("") === TYPED;
      },
      { timeoutMs: 6000, intervalMs: 100, label: "send_dtmf commands in typed order" },
    );
    check(
      sent.every((cmd) => cmd.callControlId === outCcid && /\/actions\/send_dtmf$/.test(String(cmd.path || ""))),
      "Keypad tones go to the customer leg only",
      sent.map((cmd) => cmd.callControlId).join(","),
    );
    const lastDigit = TYPED_DIGITS.at(-1);
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        outCall = st.snapshot.calls.find((c) => c.id === outCallId);
        return outCall && typeof outCall.last_dtmf === "string" && outCall.last_dtmf.endsWith(lastDigit);
      },
      { timeoutMs: 6000, label: "call record shows the last keypad digit" },
    );
    check(true, "Call record shows the last keypad digit sent", `last_dtmf=${outCall?.last_dtmf}`);
    await maya.page.keyboard.press("Escape").catch(() => {});

    await ctx.waitFor(async () => Date.now() >= audioTo, { timeoutMs: 16000, intervalMs: 200, label: "outgoing audio window" });
    ctx.details.outgoingSound = await ctx.verifySound({
      staff: maya,
      ccid: outCcid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: audioFrom,
      toMs: audioTo,
      timeoutMs: 8000,
      acceptAnyCallerSpeech: true,
    });

    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        outCall = st.snapshot.calls.find((c) => c.id === outCallId);
        return outCall && outCall.state === "ended";
      },
      { timeoutMs: 12000, label: "outgoing call ended after staff Hang up" },
    );
    const outFakeAfter = await ctx.fakeCallDetails(outCcid);
    check(outFakeAfter?.summary?.ended === true, "Outgoing customer leg ended in Telnyx");
    check(outFakeAfter?.summary?.endedBy === "staff", "Telnyx hangup sent for the outgoing customer leg", `endedBy=${outFakeAfter?.summary?.endedBy}`);
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Between test: old site outgoing call with keypad and new relay. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        outCall = st.snapshot.calls.find((c) => c.id === outCallId);
        return outCall && outCall.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "outgoing wrap-up saved" },
    );
    const afterOutbound = await ctx.appState(maya);
    const mayaAfterOutbound = (afterOutbound.snapshot?.agents || []).find((a) => a.id === "agt_maya");
    check(mayaAfterOutbound?.status === "Available", "Maya is Available after outgoing wrap-up", `status=${mayaAfterOutbound?.status}`);
    const outRoom = await ctx.relayRoom(outCallId);
    ctx.details.outboundRoom = outRoom;
    check(outRoom?.version === "ccv1", "Outgoing relay room speaks ccv1", String(outRoom?.version));
    check(outRoom?.ended === true, "New relay ended the old-site outgoing room");
    check((outRoom?.browsers || []).every((b) => !b.open), "Old-site browser audio socket closed after outgoing call");
    check(
      Number(outRoom?.metrics?.browserFramesIn || 0) > 0 && Number(outRoom?.metrics?.telnyxFramesIn || 0) > 0,
      "New relay accepted old-site outgoing frames both ways",
      `browserFramesIn=${outRoom?.metrics?.browserFramesIn} telnyxFramesIn=${outRoom?.metrics?.telnyxFramesIn}`,
    );
    const outRejects = rejectTotal(outRoom);
    if (outRejects !== null) check(outRejects === 0, "New relay rejected no old-site signatures or tokens on outgoing", `rejects=${outRejects}`);

    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    check(clean.ok, "No lines left open", clean.problems.join("; "));
    const secrets = await ctx.browserSecrets(maya);
    ctx.details.browserTokens = secrets;
    check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));
  },
});
