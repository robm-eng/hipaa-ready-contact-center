// Version 2 local rehearsal (real app only): during a connected softphone call
// the browser Mute button stops the caller's audio at once while staff still
// hears the caller, and Unmute brings the caller's audio back by transcript.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");

const PRE_AUDIO_MS = 5000;
const MUTE_SETTLE_MS = 700;
const MUTE_WINDOW_MS = 4000;
const POST_AUDIO_MS = 6000;

runTest({
  id: "v2-mute",
  maxSeconds: 130,
  async run(ctx) {
    if (!ctx.local) throw new Error("v2-mute is a local-only rehearsal");
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the call");
    const anyMute = () => maya.page.getByRole("button", { name: /^(Mute|Unmute)$/ });
    ctx.check((await anyMute().count()) === 0, "No Mute button before a call");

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
    await ctx.checkV1Buttons(maya, "while ringing");
    ctx.check((await anyMute().count()) === 0, "No Mute button while the call is ringing");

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

    const muteBtn = maya.page.getByRole("button", { name: /^Mute$/ }).first();
    await muteBtn.waitFor({ state: "visible", timeout: 8000 });
    ctx.check(await muteBtn.isEnabled(), "Mute button is enabled during a connected call");

    // 1. Sound both ways before muting.
    const preFrom = Date.now() + 300;
    const preTo = preFrom + PRE_AUDIO_MS;
    await ctx.waitFor(async () => Date.now() >= preTo, {
      timeoutMs: PRE_AUDIO_MS + 5000,
      intervalMs: 200,
      label: "pre-mute audio window",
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

    // 2. Mute: the button flips to Unmute and the status says muted.
    const clickAt = Date.now();
    await muteBtn.click();
    const unmuteBtn = maya.page.getByRole("button", { name: /^Unmute$/ }).first();
    await ctx.waitFor(async () => unmuteBtn.isVisible().catch(() => false), {
      timeoutMs: 4000,
      intervalMs: 60,
      label: "Unmute label after Mute click",
    });
    const mutedVisibleAt = Date.now();
    ctx.note("mute UI label change", { uiMs: mutedVisibleAt - clickAt });
    const statusText = await maya.page.locator(".callbar [role=status]").first().innerText().catch(() => "");
    ctx.check(/muted/i.test(statusText), "Call bar says the call is muted", statusText.slice(0, 80));
    ctx.check((await unmuteBtn.getAttribute("aria-pressed")) === "true", "Unmute button is pressed while muted");
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        return Boolean(room?.browsers?.some((b) => b.muted === true));
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as muted" },
    );
    ctx.check(true, "Relay records the browser as muted");

    // 3. While muted the caller receives no audio frames; staff still hears the caller.
    const muteFrom = mutedVisibleAt + MUTE_SETTLE_MS;
    const muteTo = muteFrom + MUTE_WINDOW_MS;
    await ctx.waitFor(async () => Date.now() >= muteTo, {
      timeoutMs: MUTE_WINDOW_MS + 4000,
      intervalMs: 200,
      label: "muted audio window",
    });
    await maya.drain();
    const mutedDetails = await ctx.fakeCallDetails(ccid);
    const receivedDuringMute = mutedDetails.frames.filter((f) => f.t >= muteFrom && f.t <= muteTo);
    ctx.check(
      receivedDuringMute.length === 0,
      "Caller receives zero audio frames while Mute is on",
      `frames=${receivedDuringMute.length}`,
    );
    const clears = (mutedDetails.clearEvents || []).filter((e) => e.t >= clickAt - 100 && e.t <= muteTo);
    ctx.check(clears.length >= 1, "Mute sends a clear to Telnyx", `clears=${clears.length}`);
    const callerPlay = checks.analyzePlaybackWindow(maya.chunks, muteFrom, muteTo);
    const callerHits = checks.markerHits(callerPlay.text, config.CALLERS.caller_a.phrase);
    ctx.note("staff heard caller while muted", {
      text: callerPlay.text.slice(0, 140),
      hits: callerHits.hits,
      maxDb: callerPlay.loudness.maxDb,
    });
    ctx.check(checks.isAudible(callerPlay.loudness), "Staff still hears the caller while muted", `maxDb=${callerPlay.loudness.maxDb}`);
    ctx.check(
      callerHits.ok,
      "Staff hears the caller phrase by transcript while muted",
      `heard: ${callerPlay.text.slice(0, 100)}`,
    );

    // 4. Unmute: the caller hears the staff phrase again by transcript.
    const unmuteClickAt = Date.now();
    await unmuteBtn.click();
    await ctx.waitFor(async () => muteBtn.isVisible().catch(() => false), {
      timeoutMs: 4000,
      intervalMs: 60,
      label: "Mute label after Unmute click",
    });
    const unmutedVisibleAt = Date.now();
    ctx.note("unmute UI label change", { uiMs: unmutedVisibleAt - unmuteClickAt });
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(call.id);
        return (room?.browsers || []).every((b) => b.muted !== true);
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as unmuted" },
    );
    ctx.check(true, "Relay records the browser as unmuted");

    const postFrom = unmutedVisibleAt + MUTE_SETTLE_MS;
    const postTo = postFrom + POST_AUDIO_MS;
    await ctx.waitFor(async () => Date.now() >= postTo, {
      timeoutMs: POST_AUDIO_MS + 5000,
      intervalMs: 200,
      label: "post-unmute audio window",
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

    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after staff Hang up" },
    );
    const fakeAfter = await ctx.fakeCallDetails(ccid);
    ctx.check(fakeAfter?.summary?.ended === true, "Caller leg ended in Telnyx");
    ctx.check(
      fakeAfter?.summary?.endedBy === "staff",
      "Telnyx hangup sent for the caller leg",
      `endedBy=${fakeAfter?.summary?.endedBy}`,
    );

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: browser mute and unmute during a call. Fictional data only.",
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
    ctx.check((await anyMute().count()) === 0, "No Mute button after the call ends");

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
