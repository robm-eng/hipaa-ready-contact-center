// Version 2 local rehearsal (real app only): during a connected softphone call
// Hold makes the caller hear the relay's hold audio, neither side hears the
// other, Resume brings both back, the H key works, and the caller hanging up
// while held still ends the call and frees the person after wrap-up.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const PRE_AUDIO_MS = 4500;
const HOLD_SETTLE_MS = 700;
const HOLD_WINDOW_MS = 3500;
const POST_AUDIO_MS = 5000;

runTest({
  id: "v2-hold",
  maxSeconds: 140,
  async run(ctx) {
    if (!ctx.local) throw new Error("v2-hold is a local-only rehearsal");
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the call");
    const holdBtn = () => maya.page.getByRole("button", { name: /^Hold$/ }).first();
    const resumeBtn = () => maya.page.getByRole("button", { name: /^Resume$/ }).first();
    ctx.check((await holdBtn().count()) === 0, "No Hold button before a call");

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    let call = null;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = (st.snapshot?.calls || []).find(
          (c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM,
        );
        return (
          call &&
          ["queued", "agent_ringing"].includes(call.state) &&
          (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya")
        );
      },
      { timeoutMs: 15000, label: "incoming call offered to Maya" },
    );
    await maya.waitForOffer({ timeoutMs: 6000 });
    ctx.check((await holdBtn().count()) === 0, "No Hold button while the call is ringing");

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

    await holdBtn().waitFor({ state: "visible", timeout: 8000 });
    ctx.check(await holdBtn().isEnabled(), "Hold button is enabled during a connected call");
    const keypadCount = await maya.page.getByRole("button", { name: /^Keypad$/ }).count();
    ctx.check(keypadCount > 0, "Keypad button is shown during a connected call");
    const transferCount = await maya.page.getByRole("button", { name: /^Transfer$/ }).count();
    ctx.check(transferCount === 0, "Transfer stays hidden for browser calls");

    // 1. Sound both ways before hold.
    const preFrom = Date.now() + 300;
    const preTo = preFrom + PRE_AUDIO_MS;
    await ctx.waitFor(async () => Date.now() >= preTo, {
      timeoutMs: PRE_AUDIO_MS + 5000,
      intervalMs: 200,
      label: "pre-hold audio window",
    });
    ctx.details.preSound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: preFrom,
      toMs: preTo,
      timeoutMs: 8000,
    });

    const before = await ctx.relayRoom(call.id);
    const holdToneBefore = Number(before?.metrics?.holdToneFrames || 0);

    // 2. Click Hold: the button flips to Resume at once and the relay is told.
    const clickAt = Date.now();
    await holdBtn().click();
    await resumeBtn().waitFor({ state: "visible", timeout: 4000 });
    const heldVisibleAt = Date.now();
    ctx.note("hold UI label change", { uiMs: heldVisibleAt - clickAt });
    ctx.check(heldVisibleAt - clickAt < 1500, "Hold button changes to Resume at once", `uiMs=${heldVisibleAt - clickAt}`);
    ctx.check((await resumeBtn().getAttribute("aria-pressed")) === "true", "Resume button is pressed while held");
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        return room?.control?.hold === true && Array.isArray(room.control.talk) && room.control.talk.length === 0;
      },
      { timeoutMs: 5000, intervalMs: 100, label: "relay room control put the caller on hold" },
    );
    ctx.check(true, "Relay is told to hold: talk empty, hold true");
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "held" && call.control_state?.hold === "confirmed";
      },
      { timeoutMs: 5000, label: "call state held after relay confirms" },
    );
    ctx.check(true, "Call state is held and confirmed");

    // 3. Caller hears the relay's hold audio while staff hears no caller phrase.
    const holdFrom = heldVisibleAt + HOLD_SETTLE_MS;
    const holdTo = holdFrom + HOLD_WINDOW_MS;
    await ctx.waitFor(async () => Date.now() >= holdTo, {
      timeoutMs: HOLD_WINDOW_MS + 4000,
      intervalMs: 200,
      label: "hold audio window",
    });
    const during = await ctx.relayRoom(call.id);
    const holdToneAfter = Number(during?.metrics?.holdToneFrames || 0);
    ctx.note("hold tone frames", { before: holdToneBefore, after: holdToneAfter });
    ctx.check(holdToneAfter > holdToneBefore + 5, "Caller hears hold audio from the relay", `frames=${holdToneAfter - holdToneBefore}`);
    const fakeDuring = await ctx.fakeCallDetails(ccid);
    const callerFramesDuringHold = fakeDuring.frames.filter((f) => f.t >= holdFrom && f.t <= holdTo);
    ctx.check(callerFramesDuringHold.length > 50, "Caller leg keeps receiving hold audio frames", `frames=${callerFramesDuringHold.length}`);

    // 4. Resume: button flips back and the relay puts Maya back in talk.
    const resumeClickAt = Date.now();
    await resumeBtn().click();
    await holdBtn().waitFor({ state: "visible", timeout: 4000 });
    const resumedVisibleAt = Date.now();
    ctx.note("resume UI label change", { uiMs: resumedVisibleAt - resumeClickAt });
    ctx.check(resumedVisibleAt - resumeClickAt < 1500, "Resume button changes back to Hold at once", `uiMs=${resumedVisibleAt - resumeClickAt}`);
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        return (
          room?.control?.hold === false &&
          Array.isArray(room.control.talk) &&
          room.control.talk.includes("agt_maya")
        );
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

    // Sound both ways again by transcript.
    const postFrom = resumedVisibleAt + HOLD_SETTLE_MS;
    const postTo = postFrom + POST_AUDIO_MS;
    await ctx.waitFor(async () => Date.now() >= postTo, {
      timeoutMs: POST_AUDIO_MS + 5000,
      intervalMs: 200,
      label: "post-resume audio window",
    });
    ctx.details.postSound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: postFrom,
      toMs: postTo,
      timeoutMs: 8000,
    });

    // 5. H key holds again; then the caller hangs up while held.
    await maya.page.keyboard.press("h");
    await resumeBtn().waitFor({ state: "visible", timeout: 4000 });
    ctx.check(true, "H key puts the call on hold");
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        return room?.control?.hold === true;
      },
      { timeoutMs: 5000, intervalMs: 100, label: "relay hold after H key" },
    );
    await ctx.callerHangup(ccid);
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after caller hung up while held" },
    );
    const fakeAfter = await ctx.fakeCallDetails(ccid);
    ctx.check(fakeAfter?.summary?.ended === true, "Caller leg ended in Telnyx");
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: browser hold and resume during a call. Fictional data only.",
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
    ctx.check((await holdBtn().count()) === 0 && (await resumeBtn().count()) === 0, "No Hold or Resume button after the call ends");

    ctx.details.delay = await ctx.delayReport([maya], { roomIds: [call.id] });
    const secrets = await ctx.browserSecrets(maya);
    ctx.details.browserTokens = secrets;
    ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));

    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
    const room = await ctx.relayRoom(call.id);
    ctx.details.relayRoom = room;
    ctx.check(room?.ended === true, "Relay room ended");
    ctx.check((room?.browsers || []).every((b) => !b.open), "Browser audio socket closed");
  },
});
