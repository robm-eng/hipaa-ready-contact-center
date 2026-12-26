// Version 1 live call 3: incoming call declined by the first person; the caller
// stays in line and is offered to the next ready person, who answers and
// talks both ways; wrap-up works for both.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const LOCAL_AUDIO_MS = 8000;
const LIVE_AUDIO_MS = 20000;

runTest({
  id: "incoming-decline",
  maxSeconds: 160,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const luis = await ctx.launchStaff("luis");
    const micMaya = await maya.enableMic();
    const micLuis = await luis.enableMic();
    ctx.check(micMaya.ready, "Maya's microphone is ready");
    ctx.check(micLuis.ready, "Luis's microphone is ready");
    if (ctx.copy) {
      await luis.setAvailability("Available");
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(luis);
          return (st.snapshot?.agents || []).find((a) => a.id === "agt_luis")?.status === "Available";
        },
        { timeoutMs: 20000, intervalMs: 150, label: "Luis Available on screen before the call" },
      );
      ctx.check(true, "Luis is set Available before the call");
    }

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    let call = null;
    const offeredToMaya = async () => {
      const st = await ctx.appState(maya);
      call = (st.snapshot?.calls || []).find((c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM);
      return call && ["queued", "agent_ringing"].includes(call.state) && (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya");
    };
    try {
      await ctx.waitFor(offeredToMaya, { timeoutMs: ctx.local ? 15000 : 20000, label: "incoming call offered to Maya first" });
    } catch (firstError) {
      if (ctx.local) throw firstError;
      await ctx.sendCallerDtmf(ccid, "1");
      ctx.note("script pressed 1 on the caller leg", { afterMs: 20000 });
      await ctx.waitFor(offeredToMaya, { timeoutMs: 45000, label: "incoming call offered to Maya first (after script pressed 1)" });
    }
    await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
    ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
    ctx.check(!(await luis.offerVisible()), "Luis is not offered the call yet");

    await maya.decline();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(luis);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && (call.declined_agent_ids || []).includes("agt_maya");
      },
      { timeoutMs: 10000, label: "decline recorded" },
    );
    if (ctx.local) {
      const fakeAfterDecline = await ctx.fakeCallDetails(ccid);
      ctx.check(fakeAfterDecline?.summary?.ended === false, "Caller stays in line after decline (not dropped)");
    }

    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(luis);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && ["queued", "agent_ringing"].includes(call.state) && (call.offered_agent_id === "agt_luis" || call.agent_id === "agt_luis");
      },
      { timeoutMs: ctx.local ? 30000 : 60000, label: "call offered to the next ready person (Luis)" },
    );
    ctx.check(
      call.state !== "ended" && !call.connected_at,
      "Caller stays in line after decline and is not connected",
      `state=${call.state} connected=${Boolean(call.connected_at)}`,
    );
    ctx.check((call.offered_agent_id || call.agent_id) !== "agt_maya", "Call is not offered back to Maya first", `offered=${call.offered_agent_id}`);
    ctx.check((call.declined_agent_ids || []).includes("agt_maya"), "Maya is recorded as declined");
    ctx.check(!(call.declined_agent_ids || []).includes("agt_luis"), "Luis has not declined");
    if (ctx.local) {
      const fakeWaiting = await ctx.fakeCallDetails(ccid);
      ctx.check(fakeWaiting?.summary?.ended === false, "Caller still waiting in line before Luis answers");
    }
    await ctx.waitFor(async () => luis.offerVisible(), { timeoutMs: ctx.local ? 8000 : 60000, label: "Luis's browser rings" });
    ctx.check(true, "Luis's browser rings after Maya declines");
    await ctx.waitFor(async () => !(await maya.offerVisible()), { timeoutMs: 5000, label: "Maya's offer cleared" });
    ctx.check(!(await maya.offerVisible()), "Maya's ring is cleared after decline");

    await luis.answer();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(luis);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: 15000, label: "Luis's Answer bridges the same call" },
    );
    ctx.check(call.agent_id === "agt_luis", "Luis owns the answered call", `agent_id=${call.agent_id}`);
    if (ctx.local) {
      const fakeNow = await ctx.fakeCalls();
      ctx.check((fakeNow?.calls || []).length === 1, "Same caller leg is the one call in line", `calls=${(fakeNow?.calls || []).length}`);
      ctx.check(fakeNow?.calls?.[0]?.callControlId === ccid, "Caller leg id matches the declined call");
    }

    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const audioFrom = ctx.local ? Date.now() + 250 : Math.max(0, (Date.parse(call.connected_at) || Date.now()) - 200);
    const audioTo = audioFrom + audioMs;
    await ctx.waitFor(async () => Date.now() >= audioTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "audio window" });
    ctx.details.sound = await ctx.verifySound({
      staff: luis,
      ccid,
      staffKey: "luis",
      callerKey: "caller_a",
      fromMs: audioFrom,
      toMs: audioTo,
      timeoutMs: ctx.local ? 8000 : 30000,
    });

    await ctx.measureClickDelay({ staff: luis, ccid });
    await luis.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(luis);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after Luis hangs up" },
    );
    const fakeAfterLuis = ctx.local ? await ctx.fakeCallDetails(ccid) : null;
    const endedByStaff = ctx.local
      ? fakeAfterLuis?.summary?.endedBy === "staff"
      : call.state === "ended" &&
        (await ctx.appState(luis)).snapshot?.agents?.find((a) => a.id === "agt_luis")?.softphone_notice?.code !== "caller_hangup";
    ctx.check(endedByStaff, "Call ended by staff", `ended_by=${call.ended_by ?? fakeAfterLuis?.summary?.endedBy ?? "staff-ui"}`);
    if (!ctx.local) {
      ctx.details.callerHeard = await ctx.verifyCallerHeard({ staffKey: "luis", fromMs: audioFrom, toMs: audioTo, timeoutMs: 30000 });
    }
    await luis.waitForWrapUp({ timeoutMs: 12000 });
    await luis.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: declined by Maya, answered by Luis, sound both ways. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(luis);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "Luis's wrap-up saved" },
    );
    for (const [id, person] of [["agt_maya", maya], ["agt_luis", luis]]) {
      const after = await ctx.appState(person);
      const agent = (after.snapshot?.agents || []).find((a) => a.id === id);
      ctx.check(agent?.status === "Available", `${id} is Available`, `status=${agent?.status}`);
    }

    ctx.details.delay = await ctx.delayReport([luis], { roomIds: [call.id] });
    const secrets = await ctx.browserSecrets(luis);
    ctx.details.browserTokens = secrets;
    ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));

    const clean = await ctx.noOpenLines({ staffs: [maya, luis] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
    const room = await ctx.relayRoom(call.id);
    ctx.details.relayRoom = room;
    if (ctx.local) {
      ctx.check(room?.ended === true, "Relay room ended");
      ctx.check((room?.browsers || []).every((b) => !b.open), "Browser audio sockets closed");
    }
    if (ctx.copy) {
      await luis.setAvailability("Away");
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(luis);
          return (st.snapshot?.agents || []).find((a) => a.id === "agt_luis")?.status === "Away";
        },
        { timeoutMs: 20000, intervalMs: 150, label: "Luis back to Away at the end" },
      );
      ctx.check(true, "Luis is set back to Away at the end");
    }
  },
});
