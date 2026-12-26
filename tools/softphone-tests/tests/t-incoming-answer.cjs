// Version 1 live call 1: incoming call rings in the browser, Answer, sound both
// ways by transcript, staff hangs up, wrap-up works, person is Available again.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const LOCAL_AUDIO_MS = 8000;
const LIVE_AUDIO_MS = 20000;
const RING_BEFORE_ANSWER_MS = 5000;

runTest({
  id: "incoming-answer",
  maxSeconds: 110,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the call");

    // A person whose microphone is blocked is not offered the call, and the
    // page says what to do about it.
    const blocked = await ctx.launchStaff("priya", { blockMic: true });
    const blockedMic = await blocked.enableMic({ timeoutMs: 8000 });
    const blockedText = await blocked.text();
    ctx.check(blockedMic.ready === false, "Blocked microphone is not ready", blockedMic.blocked ? "blocked" : "no blocked message");
    ctx.check(
      /microphone/i.test(blockedText) && /(blocked|allow|permission|enable)/i.test(blockedText),
      "Page says what to do when the microphone is blocked",
      blockedText.replace(/\s+/g, " ").slice(0, 120),
    );

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    let call = null;
    const offeredToMaya = async () => {
      const st = await ctx.appState(maya);
      call = (st.snapshot?.calls || []).find((c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM);
      return call && ["queued", "agent_ringing"].includes(call.state) && (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya");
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
        extraKeys: Object.keys(st || {}),
      });
      throw new Error(String(error.message || error) + " :: state=" + summary);
    }
    await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
    ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
    ctx.check(!(await blocked.offerVisible()), "Person with a blocked microphone is not offered the call");
    const offerText = await maya.text();
    ctx.check(/Incoming call/i.test(offerText), "Page shows Incoming call");
    await ctx.checkV1Buttons(maya, "while ringing");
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

    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const audioFrom = ctx.local ? Date.now() + 250 : Math.max(0, (Date.parse(call.connected_at) || Date.now()) - 200);
    const audioTo = audioFrom + audioMs;
    await ctx.waitFor(async () => Date.now() >= audioTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "audio window" });
    ctx.details.sound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: audioFrom,
      toMs: audioTo,
      timeoutMs: ctx.local ? 8000 : 30000,
    });

    await ctx.measureClickDelay({ staff: maya, ccid });
    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after staff Hang up" },
    );
    const fakeAfter = ctx.local ? await ctx.fakeCallDetails(ccid) : null;
    const endedByStaff = ctx.local
      ? fakeAfter?.summary?.endedBy === "staff"
      : call.state === "ended" &&
        (await ctx.appState(maya)).snapshot?.agents?.find((a) => a.id === "agt_maya")?.softphone_notice?.code !== "caller_hangup";
    ctx.check(endedByStaff, "Call ended by staff", `ended_by=${call.ended_by ?? fakeAfter?.summary?.endedBy ?? "staff-ui"}`);
    if (ctx.local) {
      ctx.check(fakeAfter?.summary?.ended === true, "Caller leg ended in Telnyx");
      ctx.check(fakeAfter?.summary?.endedBy === "staff", "Telnyx hangup sent for the caller leg", `endedBy=${fakeAfter?.summary?.endedBy}`);
    }
    if (!ctx.local) {
      // Poll the caller AI transcript after the call for up to 30 s.
      ctx.details.callerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: audioFrom, toMs: audioTo, timeoutMs: 30000 });
    }

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    ctx.check(/Finish wrap-up/i.test(await maya.text()), "Wrap-up panel is shown");
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: incoming call answered, sound both ways, staff hung up. Fictional data only.",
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

    const clean = await ctx.noOpenLines({ staffs: [maya, blocked] });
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
