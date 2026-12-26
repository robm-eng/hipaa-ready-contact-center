// Version 1 live call 2: incoming call answered in the browser, sound both
// ways, then the caller hangs up first; browser clears, wrap-up works.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const LOCAL_AUDIO_MS = 8000;
const LIVE_AUDIO_MS = 20000;

runTest({
  id: "incoming-caller-hangup",
  maxSeconds: 100,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the call");

    const placed = await ctx.placeInbound({ caller: "caller_b", from: config.CALLER_FROM });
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
    ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
    await maya.answer();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: 15000, label: "call bridged after Answer" },
    );

    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const audioFrom = ctx.local ? Date.now() + 250 : Math.max(0, (Date.parse(call.connected_at) || Date.now()) - 200);
    const audioTo = audioFrom + audioMs;
    await ctx.waitFor(async () => Date.now() >= audioTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "audio window" });
    ctx.details.sound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_b",
      fromMs: audioFrom,
      toMs: audioTo,
      timeoutMs: ctx.local ? 8000 : 30000,
    });

    await ctx.measureClickDelay({ staff: maya, ccid });
    // Caller hangs up first.
    await ctx.callerHangup(ccid);
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after caller hang up" },
    );
    const fakeAfter = ctx.local ? await ctx.fakeCallDetails(ccid) : null;
    const endedByCaller = ctx.local
      ? fakeAfter?.summary?.endedBy === "caller"
      : (await ctx.appState(maya)).snapshot?.agents?.find((a) => a.id === "agt_maya")?.softphone_notice?.code === "caller_hangup";
    ctx.check(endedByCaller, "Call ended by caller", `ended_by=${call.ended_by ?? fakeAfter?.summary?.endedBy ?? "caller-notice"}`);
    if (ctx.local) {
      ctx.check(fakeAfter?.summary?.ended === true, "Caller leg ended in Telnyx");
      ctx.check(fakeAfter?.summary?.streamOpen === false, "Media stream closed in Telnyx");
    }
    if (!ctx.local) {
      ctx.details.callerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: audioFrom, toMs: audioTo, timeoutMs: 30000 });
    }

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    ctx.check(/Finish wrap-up/i.test(await maya.text()), "Wrap-up panel is shown after caller hang up");
    const bodyWhileWrap = await maya.text();
    ctx.check(!/Connected/.test(bodyWhileWrap), "Call screen cleared when caller hung up");
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: caller hung up first, browser cleared, wrap-up saved. Fictional data only.",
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
