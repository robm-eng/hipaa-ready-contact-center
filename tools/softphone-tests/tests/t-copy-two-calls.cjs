// Copy test h: two calls at once. Maya answers an incoming call, then Luis
// dials the copy caller while Maya's call is still connected. Both calls stay
// bridged at the same time, sound both ways on each by transcript, both hang
// up, both wrap up, no open lines. Two calls.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");

function customerLegOf(state, callId) {
  const legs = state?.snapshot?.legs || [];
  return (
    legs.find(
      (leg) => leg && leg.work_item_id === callId && leg.leg_role === "customer" && leg.call_control_id,
    ) || null
  );
}

const LOCAL_AUDIO_MS = 8000;
const LIVE_AUDIO_MS = 20000;

runTest({
  id: "two-at-once",
  calls: 2,
  waves: 2,
  maxSeconds: 175,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const micMaya = await maya.enableMic();
    ctx.check(micMaya.ready, "Maya's microphone is ready", micMaya.blocked ? "blocked" : micMaya.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the calls");

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccidIn = placed.callControlId;
    let inCall = null;
    const offeredToMaya = async () => {
      const st = await ctx.appState(maya);
      inCall = (st.snapshot?.calls || []).find((c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM);
      return inCall && ["queued", "agent_ringing"].includes(inCall.state) && (inCall.offered_agent_id === "agt_maya" || inCall.agent_id === "agt_maya");
    };
    try {
      await ctx.waitFor(offeredToMaya, { timeoutMs: ctx.local ? 15000 : 20000, label: "incoming call offered to Maya" });
    } catch (firstError) {
      if (ctx.local) throw firstError;
      await ctx.sendCallerDtmf(ccidIn, "1");
      ctx.note("script pressed 1 on the caller leg", { afterMs: 20000 });
      await ctx.waitFor(offeredToMaya, { timeoutMs: 45000, label: "incoming call offered to Maya after script pressed 1" });
    }
    await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
    ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
    await maya.answer();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        inCall = st.snapshot.calls.find((c) => c.id === inCall.id);
        return inCall && inCall.state === "bridged" && Boolean(inCall.connected_at);
      },
      { timeoutMs: 15000, label: "Maya's incoming call bridged" },
    );
    ctx.check(inCall.agent_id === "agt_maya", "Maya owns the answered incoming call");

    // Second staff person and outgoing call while Maya's call is connected.
    const luis = await ctx.launchStaff("luis");
    const micLuis = await luis.enableMic();
    ctx.check(micLuis.ready, "Luis's microphone is ready", micLuis.blocked ? "blocked" : micLuis.timeout ? "timeout" : "");
    if (ctx.copy) {
      await luis.setAvailability("Available");
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(luis);
          return (st.snapshot?.agents || []).find((a) => a.id === "agt_luis")?.status === "Available";
        },
        { timeoutMs: 20000, intervalMs: 150, label: "Luis Available on screen before the call" },
      );
      ctx.check(true, "Luis is set Available before his call");
    }
    const customer = config.CALLER_FROM;
    if (ctx.copy) require("../copy.cjs").assertCopyNumber(customer, "outgoing customer");
    await luis.dial(customer);
    let outCall = null;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(luis);
        outCall = (st.snapshot?.calls || []).find((c) => c.direction === "outbound" && c.state === "bridged" && Boolean(c.connected_at));
        return Boolean(outCall);
      },
      { timeoutMs: ctx.local ? 18000 : 26000, label: "Luis's outgoing call bridged" },
    );
    ctx.check(outCall.agent_id === "agt_luis", "Luis owns the outgoing call");
    ctx.check(
      outCall.caller_number === customer || outCall.to === customer || outCall.destination === customer || outCall.customer_number === customer,
      "Outgoing call is placed to the copy customer number",
    );
    const inId = inCall.id;
    const outId = outCall.id;

    // Both calls are bridged at the same moment; in the app each person's
    // own state only shows their own calls.
    const [mayaBoth, luisBoth] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
    const liveIn = (mayaBoth.snapshot?.calls || []).find((c) => c.id === inId);
    const liveOut = (luisBoth.snapshot?.calls || []).find((c) => c.id === outId);
    ctx.check(inId !== outId, "Incoming and outgoing are two different app calls", `in=${inId} out=${outId}`);
    ctx.check(
      liveIn?.state === "bridged" && Boolean(liveIn?.connected_at) && liveOut?.state === "bridged" && Boolean(liveOut?.connected_at),
      "Both calls are connected at the same time",
      `in=${liveIn?.state} out=${liveOut?.state}`,
    );
    const connectedIds = new Set(
      [...(mayaBoth.snapshot?.calls || []), ...(luisBoth.snapshot?.calls || [])]
        .filter((c) => c.state === "bridged" && Boolean(c.connected_at))
        .map((c) => c.id),
    );
    ctx.check(connectedIds.size >= 2, "App states show two bridged calls at once", `connected=${connectedIds.size}`);

    // The outgoing call record has no Telnyx id in page state, so read each
    // call's own customer leg from the snapshot legs, with the local fake
    // Telnyx list and (live/copy) the Telnyx active-calls list as fallbacks.
    const legIn = customerLegOf(mayaBoth, inId) || customerLegOf(luisBoth, inId);
    const legOut = customerLegOf(luisBoth, outId) || customerLegOf(mayaBoth, outId);
    let ccidOut = legOut?.call_control_id || outCall.telnyx_ccid || outCall.customer_ccid || null;
    if (!ccidOut && ctx.local) {
      const fake = await ctx.fakeCalls();
      const row =
        (fake?.calls || []).find(
          (c) => c.callControlId && c.callControlId !== ccidIn && (c.to === customer || c.direction === "outbound"),
        ) || (fake?.calls || []).find((c) => c.callControlId && c.callControlId !== ccidIn);
      ccidOut = row?.callControlId || null;
    }
    let telnyxListIds = null;
    if (ctx.local) {
      const fake = await ctx.fakeCalls();
      telnyxListIds = (fake?.calls || []).map((c) => c.callControlId).filter(Boolean);
    } else if (!ccidOut) {
      try {
        const active = await require("../live/live-ops.cjs").inspectAccountActiveCalls();
        telnyxListIds = Array.isArray(active?.activeCallControlIds) ? active.activeCallControlIds.filter(Boolean) : null;
        const unused = (telnyxListIds || []).filter((id) => id !== ccidIn);
        if (unused.length === 1) ccidOut = unused[0];
      } catch {}
      ctx.note(
        "Telnyx active call list fallback",
        telnyxListIds ? `ids=${new Set(telnyxListIds).size}` : "unavailable",
      );
    }
    ctx.check(
      Boolean(
        legIn?.call_control_id &&
          legOut?.call_control_id &&
          legIn.work_item_id === inId &&
          legOut.work_item_id === outId &&
          (!ctx.local || legIn.call_control_id === ccidIn) &&
          legIn.call_control_id !== ccidOut &&
          legIn.call_control_id !== legOut.call_control_id,
      ),
      "Each call has its own customer leg in app state",
      `in=${String(legIn?.call_control_id || "").slice(0, 12)} out=${String(legOut?.call_control_id || "").slice(0, 12)}`,
    );
    ctx.check(
      Boolean(ccidIn) && Boolean(ccidOut) && ccidIn !== ccidOut,
      "Each call has its own caller leg control id",
      `in=${String(ccidIn || "").slice(0, 12)} out=${String(ccidOut || "").slice(0, 12)}`,
    );
    if (telnyxListIds) {
      const distinct = new Set(telnyxListIds);
      const bothListed = Boolean(ccidIn && ccidOut && distinct.has(ccidIn) && distinct.has(ccidOut));
      if (ctx.local || bothListed) {
        ctx.check(
          distinct.size >= 2 && bothListed,
          "Telnyx list has a separate caller leg for each call",
          `ids=${distinct.size}`,
        );
      }
    }
    const [relayInDuring, relayOutDuring] = await Promise.all([ctx.relayRoom(inId), ctx.relayRoom(outId)]);
    if (relayInDuring && relayOutDuring) {
      ctx.check(
        relayInDuring.room === inId &&
          relayOutDuring.room === outId &&
          inId !== outId &&
          relayInDuring.telnyxConnected !== false &&
          relayOutDuring.telnyxConnected !== false,
        "Each call has its own caller leg in the relay",
        `in=${relayInDuring.telnyxConnected} out=${relayOutDuring.telnyxConnected}`,
      );
    } else if (ctx.local) {
      ctx.check(false, "Each call has its own caller leg in the relay", "relay room stats missing");
    }
    if (ctx.local) {
      const fake = await ctx.fakeCalls();
      const dialCmds = (fake?.commands || []).filter((c) => c.action === "dial");
      ctx.check(dialCmds.length === 1, "Exactly one outgoing number was dialed", `count=${dialCmds.length}`);
      ctx.check(dialCmds.every((c) => c.body?.to === customer), "Dialed only the copy customer number");
      ctx.check(dialCmds.every((c) => c.body?.from === config.SERVICE_TO), "Outgoing caller ID is the copy service line");
      const [mayaNow, luisNow] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
      const liveNow = [...(mayaNow.snapshot?.calls || []), ...(luisNow.snapshot?.calls || [])];
      const liveIds = new Set(liveNow.filter((c) => c.state === "bridged").map((c) => c.id));
      ctx.check(liveIds.size >= 2, "Two call records stay bridged during the audio window", `ids=${[...liveIds].map((id) => String(id).slice(0, 8)).join(",")}`);
    }

    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const outConnected = Date.parse(outCall.connected_at) || Date.now();
    const audioFrom = ctx.local ? Date.now() + 250 : Math.max(0, outConnected - 200);
    const audioTo = audioFrom + audioMs;
    await ctx.waitFor(async () => Date.now() >= audioTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "audio window with both calls connected" });

    // Confirm neither call dropped while the other was talking.
    const [mayaStill, luisStill] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
    const stillIn = (mayaStill.snapshot?.calls || []).find((c) => c.id === inId);
    const stillOut = (luisStill.snapshot?.calls || []).find((c) => c.id === outId);
    ctx.check(stillIn?.state === "bridged" && stillOut?.state === "bridged", "Both calls stayed connected through the audio window", `in=${stillIn?.state} out=${stillOut?.state}`);

    ctx.details.soundIncoming = await ctx.verifySound({
      staff: maya,
      ccid: ccidIn,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: audioFrom,
      toMs: audioTo,
      timeoutMs: ctx.local ? 8000 : 30000,
    });
    // Luis calls the AI test line: the called person answers in their own
    // words, not the incoming caller phrase. Check clear speech, then check
    // no cross-talk from Maya's call (and none of Luis's on Maya's).
    ctx.details.soundOutgoing = await ctx.verifySound({
      staff: luis,
      ccid: ccidOut,
      staffKey: "luis",
      callerKey: "caller_a",
      fromMs: audioFrom,
      toMs: audioTo,
      timeoutMs: ctx.local ? 8000 : 30000,
      acceptAnyCallerSpeech: !ctx.local,
    });
    const mayaHeardText = String(ctx.details.soundIncoming?.staffHeard?.text || "");
    const luisHeardText = String(ctx.details.soundOutgoing?.staffHeard?.text || "");
    if (!ctx.local) {
      const luisSpeech = checks.clearSpeech(luisHeardText, { minWords: 3 });
      ctx.check(luisSpeech.ok, "Luis hears clear speech from the called person", `heard: ${luisHeardText.slice(0, 120)}`);
      ctx.check(
        !checks.markerHits(luisHeardText, config.CALLERS.caller_a.phrase).ok,
        "Luis does not hear the other call's caller phrase",
        `heard: ${luisHeardText.slice(0, 120)}`,
      );
    }
    ctx.check(
      !checks.markerHits(mayaHeardText, config.STAFF.luis.marker).ok,
      "Maya does not hear Luis's staff marker",
      `heard: ${mayaHeardText.slice(0, 120)}`,
    );
    for (const [otherKey, other] of Object.entries(config.STAFF)) {
      if (otherKey === "maya") continue;
      if (otherKey === "luis") continue;
      ctx.check(
        !checks.markerHits(mayaHeardText, other.marker).ok && !checks.markerHits(luisHeardText, other.marker).ok,
        `Neither call hears ${otherKey}'s staff marker`,
      );
    }
    ctx.check(
      !checks.markerHits(luisHeardText, config.STAFF.maya.marker).ok &&
        !checks.markerHits(luisHeardText, config.CALLERS.caller_b.phrase).ok,
      "Luis does not hear Maya's staff marker or caller_b phrase",
      `heard: ${luisHeardText.slice(0, 120)}`,
    );

    await ctx.measureClickDelay({ staff: maya, ccid: ccidIn });
    await ctx.measureClickDelay({ staff: luis, ccid: ccidOut });
    await maya.hangUp();
    await luis.hangUp();
    await ctx.waitFor(
      async () => {
        const [m, l] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
        inCall = (m.snapshot?.calls || []).find((c) => c.id === inId);
        outCall = (l.snapshot?.calls || []).find((c) => c.id === outId);
        return inCall?.state === "ended" && outCall?.state === "ended";
      },
      { timeoutMs: 15000, label: "both calls ended after staff Hang up" },
    );
    if (ctx.local) {
      const fakeIn = await ctx.fakeCallDetails(ccidIn);
      const fakeOut = await ctx.fakeCallDetails(ccidOut);
      ctx.check(fakeIn?.summary?.ended === true && fakeIn?.summary?.endedBy === "staff", "Incoming caller leg ended by staff hangup");
      ctx.check(fakeOut?.summary?.ended === true && fakeOut?.summary?.endedBy === "staff", "Outgoing customer leg ended by staff hangup");
    } else {
      ctx.details.callerHeardIncoming = await ctx.verifyCallerHeard({
        staffKey: "maya",
        fromMs: audioFrom,
        toMs: audioTo,
        timeoutMs: 30000,
        ccid: ccidIn,
      });
      ctx.details.callerHeardOutgoing = await ctx.verifyCallerHeard({
        staffKey: "luis",
        fromMs: audioFrom,
        toMs: audioTo,
        timeoutMs: 30000,
        ccid: ccidOut,
      });
    }
    const mayaCallerText = ctx.local
      ? String(ctx.details.soundIncoming?.callerHeard?.text || "")
      : String(ctx.details.callerHeardIncoming?.text || "");
    const luisCallerText = ctx.local
      ? String(ctx.details.soundOutgoing?.callerHeard?.text || "")
      : String(ctx.details.callerHeardOutgoing?.text || "");
    const mayaCross = checks.crossTalkProblems({
      staffHeardText: mayaHeardText,
      callerHeardText: mayaCallerText,
      staffKey: "maya",
      callerKey: "caller_a",
    });
    ctx.check(mayaCross.length === 0, "Maya's call has no cross-talk from Luis", mayaCross.join("; "));
    const luisCross = [];
    for (const [key, info] of Object.entries(config.STAFF)) {
      if (key === "luis") continue;
      if (checks.markerHits(luisHeardText, info.marker).ok) luisCross.push(`Luis heard ${key}'s staff marker`);
      if (checks.markerHits(luisCallerText, info.marker).ok) luisCross.push(`Luis's called person heard ${key}'s staff marker`);
    }
    for (const [key, info] of Object.entries(config.CALLERS)) {
      if (key === "caller_a") continue; // caller_a is Luis's own called-person phrase locally; live checked above
      if (checks.markerHits(luisHeardText, info.phrase).ok) luisCross.push(`Luis heard caller phrase ${key}`);
    }
    ctx.check(luisCross.length === 0, "Luis's call has no cross-talk from Maya", luisCross.join("; "));

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await luis.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Copy test: first of two calls at once (incoming). Fictional data only.",
    });
    await luis.finishWrapUp({
      outcome: "Resolved",
      notes: "Copy test: second of two calls at once (outgoing). Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const [m, l] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
        inCall = (m.snapshot?.calls || []).find((c) => c.id === inId);
        outCall = (l.snapshot?.calls || []).find((c) => c.id === outId);
        return inCall?.disposition === "Resolved" && outCall?.disposition === "Resolved";
      },
      { timeoutMs: 12000, label: "both wrap-ups saved" },
    );
    const [afterMaya, afterLuis] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
    const mayaAgent = (afterMaya.snapshot?.agents || []).find((a) => a.id === "agt_maya");
    const luisAgent = (afterLuis.snapshot?.agents || []).find((a) => a.id === "agt_luis");
    ctx.check(mayaAgent?.status === "Available", "Maya is Available after wrap-up", `status=${mayaAgent?.status}`);
    ctx.check(luisAgent?.status === "Available", "Luis is Available after wrap-up", `status=${luisAgent?.status}`);

    ctx.details.delay = await ctx.delayReport([maya, luis], { roomIds: [inId, outId] });
    const secretsMaya = await ctx.browserSecrets(maya);
    const secretsLuis = await ctx.browserSecrets(luis);
    ctx.details.browserTokens = { maya: secretsMaya, luis: secretsLuis };
    ctx.check(secretsMaya.ok && secretsLuis.ok, "No Telnyx key or reusable token in browser storage", [...secretsMaya.problems, ...secretsLuis.problems].join("; "));

    const clean = await ctx.noOpenLines({ staffs: [maya, luis] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
    const roomIn = await ctx.relayRoom(inId);
    const roomOut = await ctx.relayRoom(outId);
    ctx.details.relayRooms = { incoming: roomIn, outgoing: roomOut };
    if (ctx.local) {
      ctx.check(roomIn?.ended === true && roomOut?.ended === true, "Both relay rooms ended");
      ctx.check(
        [...(roomIn?.browsers || []), ...(roomOut?.browsers || [])].every((b) => !b.open),
        "Browser audio sockets closed",
      );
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
