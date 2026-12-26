// Version 2A single live/rehearsal test (real app): an incoming browser call
// goes through Mute (the caller hears nothing from staff), Unmute, Hold 6 s
// (relay hold frames go up, staff hears nothing), Resume (both heard again by
// transcript), Keypad 4 8 2 (Telnyx accepts send_dtmf in order), and staff
// hangs up. Local rehearsals run the same steps with fake Telnyx + real relay.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");

const DIGITS = ["4", "8", "2"];
const KEYPAD_TYPED = DIGITS.join("");

const RING_BEFORE_ANSWER_MS = 5000;

function holdFramesOf(room) {
  return Number(
    room?.stats?.holdFramesSent ??
      room?.metrics?.holdFramesSent ??
      room?.metrics?.holdToneFrames ??
      0,
  );
}

// Live relay /v1/rooms/:id/stats returns top-level hold/talk; the local
// stand-in also carries room.control, kept as a fallback.
function controlOf(room) {
  if (room && typeof room.hold === "boolean" && Array.isArray(room.talk)) {
    return { hold: room.hold, talk: room.talk };
  }
  return room?.control || { hold: false, talk: [] };
}

runTest({
  id: "controls",
  maxSeconds: 190,
  async run(ctx) {
    const live = !ctx.local;
    // Live staff mic loops a short phrase + 3 s silence (~5.3 s cycle), so these
    // windows each contain at least one full staff phrase when audio flows.
    const PRE_MS = live ? 12000 : 4500;
    const SETTLE_MS = 900;
    const MUTE_MS = live ? 9000 : 4000;
    const UNMUTE_MS = live ? 10000 : 5000;
    const HOLD_MS = 6000;
    const RESUME_MS = live ? 14000 : 5000;

    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the call");
    const muteBtn = () => maya.page.getByRole("button", { name: /^Mute$/ }).first();
    const unmuteBtn = () => maya.page.getByRole("button", { name: /^Unmute$/ }).first();
    const holdBtn = () => maya.page.getByRole("button", { name: /^Hold$/ }).first();
    const resumeBtn = () => maya.page.getByRole("button", { name: /^Resume$/ }).first();
    const keypadBtn = () => maya.page.getByRole("button", { name: /^Keypad$/ }).first();
    for (const [label, fn] of [["Mute", muteBtn], ["Hold", holdBtn], ["Keypad", keypadBtn]]) {
      ctx.check((await fn().count()) === 0, `No ${label} button before a call`);
    }

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    // The app sends DTMF to the customer leg by the call control id it was
    // given in call.initiated, which for an inbound two-leg call is the app leg.
    const dtmfCcid = placed.appCallControlId || placed.callControlId;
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
    await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
    ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
    for (const [label, fn] of [["Mute", muteBtn], ["Hold", holdBtn], ["Keypad", keypadBtn]]) {
      ctx.check((await fn().count()) === 0, `No ${label} button while the call is ringing`);
    }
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
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: 15000, label: "call bridged after Answer" },
    );
    ctx.check(call.agent_id === "agt_maya", "Maya owns the answered call", `agent_id=${call.agent_id}`);

    await muteBtn().waitFor({ state: "visible", timeout: 8000 });
    await holdBtn().waitFor({ state: "visible", timeout: 8000 });
    await keypadBtn().waitFor({ state: "visible", timeout: 8000 });
    const enabledFromAt = Date.now();
    let buttonsEnabled = false;
    let buttonsEnabledMs = null;
    try {
      await ctx.waitFor(
        async () =>
          (await muteBtn().isEnabled()) && (await holdBtn().isEnabled()) && (await keypadBtn().isEnabled()),
        { timeoutMs: 10000, intervalMs: 100, label: "Mute, Hold and Keypad buttons become enabled" },
      );
      buttonsEnabled = true;
      buttonsEnabledMs = Date.now() - enabledFromAt;
    } catch (error) {
      buttonsEnabledMs = Date.now() - enabledFromAt;
      ctx.note("buttons enabled timeout", { ms: buttonsEnabledMs, error: String(error.message || error).slice(0, 160) });
    }
    ctx.note("buttons enabled", { ms: buttonsEnabledMs });
    ctx.check(
      buttonsEnabled,
      "Mute, Hold and Keypad buttons are enabled during a connected call",
      `waitMs=${buttonsEnabledMs}`,
    );
    ctx.check(
      (await maya.page.getByRole("button", { name: /^Transfer$/ }).count()) === 0,
      "Transfer stays hidden for browser calls",
    );

    // 1. Sound both ways before touching any control.
    const preFrom = Date.now() + 300;
    const preTo = preFrom + PRE_MS;
    await ctx.waitFor(async () => Date.now() >= preTo, {
      timeoutMs: PRE_MS + 6000,
      intervalMs: 200,
      label: "pre-control audio window",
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

    // 2. Mute: UI flips, relay marks the browser muted, caller receives nothing.
    const muteClickAt = Date.now();
    await muteBtn().click();
    await unmuteBtn().waitFor({ state: "visible", timeout: 4000 });
    const mutedVisibleAt = Date.now();
    ctx.note("mute UI label change", { uiMs: mutedVisibleAt - muteClickAt });
    const muteStatus = await maya.page.locator(".callbar [role=status]").first().innerText().catch(() => "");
    ctx.check(/muted/i.test(muteStatus), "Call bar says the call is muted", muteStatus.slice(0, 80));
    ctx.check((await unmuteBtn().getAttribute("aria-pressed")) === "true", "Unmute button is pressed while muted");
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        return Boolean(room?.browsers?.some((b) => b.muted === true));
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as muted" },
    );
    ctx.check(true, "Relay records the browser as muted");

    const muteFrom = mutedVisibleAt + SETTLE_MS;
    const muteTo = muteFrom + MUTE_MS;
    await ctx.waitFor(async () => Date.now() >= muteTo, {
      timeoutMs: MUTE_MS + 6000,
      intervalMs: 200,
      label: "muted audio window",
    });
    await maya.drain();
    const mutePlay = checks.analyzePlaybackWindow(maya.chunks, muteFrom, muteTo);
    const muteCallerHits = checks.markerHits(mutePlay.text, config.CALLERS.caller_a.phrase);
    ctx.note("staff playback while muted", {
      text: mutePlay.text.slice(0, 140),
      hits: muteCallerHits.hits,
      maxDb: mutePlay.loudness.maxDb,
    });
    if (ctx.local) {
      ctx.check(checks.isAudible(mutePlay.loudness), "Staff still hears the caller while muted", `maxDb=${mutePlay.loudness.maxDb}`);
      ctx.check(
        muteCallerHits.ok,
        "Staff hears the caller phrase by transcript while muted",
        `heard: ${mutePlay.text.slice(0, 100)}`,
      );
      const mutedDetails = await ctx.fakeCallDetails(ccid);
      const receivedDuringMute = mutedDetails.frames.filter((f) => f.t >= muteFrom && f.t <= muteTo);
      ctx.check(
        receivedDuringMute.length === 0,
        "Caller receives zero audio frames while Mute is on",
        `frames=${receivedDuringMute.length}`,
      );
      const clears = (mutedDetails.clearEvents || []).filter((e) => e.t >= muteClickAt - 100 && e.t <= muteTo);
      ctx.check(clears.length >= 1, "Mute sends a clear to Telnyx", `clears=${clears.length}`);
    }

    // 3. Unmute: relay clears mute and both sides hear each other again.
    const unmuteClickAt = Date.now();
    await unmuteBtn().click();
    await muteBtn().waitFor({ state: "visible", timeout: 4000 });
    const unmutedVisibleAt = Date.now();
    ctx.note("unmute UI label change", { uiMs: unmutedVisibleAt - unmuteClickAt });
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        return (room?.browsers || []).length > 0 && room.browsers.every((b) => b.muted !== true);
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as unmuted" },
    );
    ctx.check(true, "Relay records the browser as unmuted");

    const unmuteFrom = unmutedVisibleAt + SETTLE_MS;
    const unmuteTo = unmuteFrom + UNMUTE_MS;
    await ctx.waitFor(async () => Date.now() >= unmuteTo, {
      timeoutMs: UNMUTE_MS + 6000,
      intervalMs: 200,
      label: "unmuted audio window",
    });
    ctx.details.unmuteSound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: unmuteFrom,
      toMs: unmuteTo,
      timeoutMs: live ? 30000 : 8000,
    });

    // 4. Hold: relay sends hold audio, staff hears nothing for 6 s.
    const beforeHold = await ctx.relayRoom(call.id);
    const holdFramesBefore = holdFramesOf(beforeHold);
    const holdClickAt = Date.now();
    await holdBtn().click();
    await resumeBtn().waitFor({ state: "visible", timeout: 4000 });
    const heldVisibleAt = Date.now();
    ctx.note("hold UI label change", { uiMs: heldVisibleAt - holdClickAt });
    ctx.check(heldVisibleAt - holdClickAt < 1500, "Hold button changes to Resume at once", `uiMs=${heldVisibleAt - holdClickAt}`);
    ctx.check((await resumeBtn().getAttribute("aria-pressed")) === "true", "Resume button is pressed while held");
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        const ctl = controlOf(room);
        return ctl.hold === true && Array.isArray(ctl.talk) && ctl.talk.length === 0;
      },
      { timeoutMs: 5000, intervalMs: 100, label: "relay room control put the caller on hold" },
    );
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "held" && call.control_state?.hold === "confirmed";
      },
      { timeoutMs: 5000, label: "call state held after relay confirms" },
    );
    ctx.check(true, "Relay and app both confirm Hold");

    const holdFrom = heldVisibleAt + SETTLE_MS;
    const holdTo = holdFrom + HOLD_MS;
    await ctx.waitFor(async () => Date.now() >= holdTo, {
      timeoutMs: HOLD_MS + 6000,
      intervalMs: 200,
      label: "hold 6 s audio window",
    });
    await maya.drain();
    const duringHold = await ctx.relayRoom(call.id);
    const holdFramesAfter = holdFramesOf(duringHold);
    ctx.note("hold tone frames", { before: holdFramesBefore, after: holdFramesAfter });
    ctx.check(
      holdFramesAfter > holdFramesBefore + 5,
      "Relay hold frames go up while the caller is held",
      `frames=${holdFramesAfter - holdFramesBefore}`,
    );
    if (ctx.local) {
      const fakeDuring = await ctx.fakeCallDetails(ccid);
      const callerFramesDuringHold = fakeDuring.frames.filter((f) => f.t >= holdFrom && f.t <= holdTo);
      ctx.check(callerFramesDuringHold.length > 50, "Caller leg keeps receiving hold audio frames", `frames=${callerFramesDuringHold.length}`);
    }
    const holdPlay = checks.analyzePlaybackWindow(maya.chunks, holdFrom, holdTo);
    const holdCallerHits = checks.markerHits(holdPlay.text, config.CALLERS.caller_a.phrase);
    ctx.note("staff playback while held", {
      text: holdPlay.text.slice(0, 140),
      hits: holdCallerHits.hits,
      maxDb: holdPlay.loudness.maxDb,
    });
    ctx.check(checks.isSilent(holdPlay.loudness), "Staff hears nothing while the caller is held", `maxDb=${holdPlay.loudness.maxDb}`);
    ctx.check(!holdCallerHits.ok, "Staff playback has no caller phrase while held", `heard: ${holdPlay.text.slice(0, 100)}`);

    // 5. Resume: relay puts Maya back in talk and both sides hear each other.
    const resumeClickAt = Date.now();
    await resumeBtn().click();
    await holdBtn().waitFor({ state: "visible", timeout: 4000 });
    const resumedVisibleAt = Date.now();
    ctx.note("resume UI label change", { uiMs: resumedVisibleAt - resumeClickAt });
    ctx.check(resumedVisibleAt - resumeClickAt < 1500, "Resume button changes back to Hold at once", `uiMs=${resumedVisibleAt - resumeClickAt}`);
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        const ctl = controlOf(room);
        return ctl.hold === false && Array.isArray(ctl.talk) && ctl.talk.includes("agt_maya");
      },
      { timeoutMs: 5000, intervalMs: 100, label: "relay room control resumed Maya to talk" },
    );
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "bridged" && call.control_state?.hold === "confirmed";
      },
      { timeoutMs: 5000, label: "call state bridged after resume" },
    );
    ctx.check(true, "Relay puts Maya back in talk and the call is bridged again");

    const resumeFrom = resumedVisibleAt + SETTLE_MS;
    const resumeTo = resumeFrom + RESUME_MS;
    await ctx.waitFor(async () => Date.now() >= resumeTo, {
      timeoutMs: RESUME_MS + 6000,
      intervalMs: 200,
      label: "post-resume audio window",
    });
    ctx.details.resumeSound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: resumeFrom,
      toMs: resumeTo,
      timeoutMs: live ? 30000 : 8000,
    });

    // 6. Keypad 4 8 2: each digit is sent as Telnyx send_dtmf in order.
    await keypadBtn().click();
    const panel = maya.page.locator(".bar-panel.keys").first();
    await panel.waitFor({ state: "visible", timeout: 4000 });
    const typedView = panel.locator("output").first();
    ctx.check(/None/.test(await typedView.innerText().catch(() => "")), "Keypad panel opens with no digits typed");
    const digitTimes = [];
    for (const digit of DIGITS) {
      const at = Date.now();
      await panel.getByRole("button", { name: digit, exact: true }).click();
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(maya);
          call = st.snapshot.calls.find((c) => c.id === call.id);
          return call && call.last_dtmf === digit && call.control_state?.dtmf === "confirmed";
        },
        { timeoutMs: 9000, label: `send_dtmf ${digit} confirmed` },
      );
      digitTimes.push({ digit, ms: Date.now() - at });
    }
    ctx.check(true, "Telnyx accepted send_dtmf 4, 8, 2 in order", JSON.stringify(digitTimes));
    ctx.check(
      (await typedView.innerText().catch(() => "")).includes(KEYPAD_TYPED),
      "Staff see the digits they typed",
      KEYPAD_TYPED,
    );
    if (ctx.local) {
      const list = await ctx.fakeCalls();
      const sent = (list?.commands || []).filter((cmd) => cmd.action === "send_dtmf");
      const joined = sent.map((cmd) => String(cmd.body?.digits || "")).join("");
      ctx.check(joined === KEYPAD_TYPED, "Digits arrive at Telnyx in typed order", `sent=${JSON.stringify(sent.map((c) => c.body?.digits))}`);
      ctx.check(
        sent.length === DIGITS.length &&
          sent.every((cmd) => cmd.callControlId === dtmfCcid && /\/actions\/send_dtmf$/.test(String(cmd.path || ""))),
        "send_dtmf goes to the customer leg only",
        sent.map((cmd) => `${cmd.callControlId}:${cmd.path}`).join(","),
      );
      const conferenceCommands = (list?.commands || []).filter((cmd) => /conference/i.test(String(cmd.action || "")));
      ctx.check(conferenceCommands.length === 0, "Keypad sends no conference commands", String(conferenceCommands.length));
    }
    await maya.page.keyboard.press("Escape");
    await ctx.waitFor(async () => !(await panel.isVisible().catch(() => false)), {
      timeoutMs: 3000,
      intervalMs: 50,
      label: "keypad panel closes on Escape",
    });

    // 7. Staff hangs up.
    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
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
      // Caller-side transcript proof, polled after the call:
      ctx.details.callerHeardResume = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: resumeFrom, toMs: resumeTo, timeoutMs: 30000 });
      ctx.details.callerHeardUnmute = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: unmuteFrom, toMs: unmuteTo, timeoutMs: 12000 });
      ctx.details.callerHeardPre = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: preFrom, toMs: preTo, timeoutMs: 12000 });
      const muteStats = (await ctx.relayRoom(call.id))?.stats;
      ctx.check(
        muteStats?.browserFramesWhileMuted === 0 && muteStats?.browserFramesAfterMuteArrived === 0,
        "Relay received no staff sound while muted",
        `while=${muteStats?.browserFramesWhileMuted} after=${muteStats?.browserFramesAfterMuteArrived}`,
      );
      ctx.details.callerQuietMute = await ctx.verifyCallerQuiet({ staffKey: "maya", fromMs: muteFrom, toMs: muteTo, clickAtMs: muteClickAt, timeoutMs: 6000 });
      ctx.details.callerQuietHold = await ctx.verifyCallerQuiet({ staffKey: "maya", fromMs: holdFrom, toMs: holdTo, clickAtMs: holdClickAt, timeoutMs: 6000 });
    }

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Test: browser mute, hold and keypad controls during a call. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "wrap-up saved" },
    );
    const after = await ctx.appState(maya);
    const mayaAgent = (after.snapshot?.agents || []).find((a) => a.id === "agt_maya");
    ctx.check(mayaAgent?.status === "Available", "Maya is Available after wrap-up", `status=${mayaAgent?.status}`);
    ctx.check((await muteBtn().count()) === 0 && (await holdBtn().count()) === 0, "No Mute or Hold button after the call ends");

    ctx.details.delay = await ctx.delayReport([maya], { roomIds: [call.id] });
    const secrets = await ctx.browserSecrets(maya);
    ctx.details.browserTokens = secrets;
    ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));

    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
    const room = await ctx.relayRoom(call.id);
    ctx.details.relayRoom = room;
    if (ctx.local) {
      ctx.check(room?.ended === true, "Relay room ended");
      ctx.check((room?.browsers || []).every((b) => !b.open), "Browser audio socket closed");
    }
  },
});
