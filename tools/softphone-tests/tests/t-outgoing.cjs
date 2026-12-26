// Version 1 live call 4: outgoing call dialed from the browser to the customer
// only, answered, sound both ways by transcript, staff hangs up, wrap-up works.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const LOCAL_AUDIO_MS = 8000;
const LIVE_AUDIO_MS = 20000;
// Slow-database rehearsal only: our own AI test number makes three test_runs
// database trips (about 12 s at 4 s each) before the dial by design.
const SLOW_DB_REHEARSAL = process.env.SOFTPHONE_SLOW_DB_REHEARSAL === "1";

runTest({
  id: "outgoing",
  maxSeconds: 110,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the call");

    const customer = config.CALLER_FROM;
    await maya.dial(customer);
    let call = null;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = (st.snapshot?.calls || []).find((c) => c.direction === "outbound");
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: SLOW_DB_REHEARSAL ? 40000 : 18000, label: "outgoing call bridged" },
    );
    if (SLOW_DB_REHEARSAL && ctx.local) {
      const bridgeCcid =
        call.telnyx_ccid || (await ctx.fakeCalls())?.calls?.slice(-1)?.[0]?.callControlId || null;
      const bridgeDetails = bridgeCcid ? await ctx.fakeCallDetails(bridgeCcid) : null;
      const answeredAt = bridgeDetails?.summary?.answeredAt ?? null;
      const bridgeMs = answeredAt && call.connected_at ? Date.parse(call.connected_at) - answeredAt : null;
      ctx.check(
        bridgeMs !== null && bridgeMs <= 3000,
        "Call bridged within 3 s of the customer answering",
        `ms=${bridgeMs}`,
      );
    }
    ctx.check(call.caller_number === customer || call.to === customer || call.destination === customer, "Outgoing call is placed to the customer number");
    ctx.check(call.agent_id === "agt_maya", "Maya owns the outgoing call");

    if (ctx.local) {
      const fake = await ctx.fakeCalls();
      const dialCmds = (fake?.commands || []).filter((c) => c.action === "dial");
      ctx.check(dialCmds.length === 1, "Exactly one number was dialed", `count=${dialCmds.length}`);
      ctx.check(dialCmds.every((c) => c.body?.to === customer), "Dialed only the customer number");
      ctx.check(dialCmds.every((c) => c.body?.from === config.SERVICE_TO), "Outgoing caller ID is the service line, not a staff phone");
      ctx.check((fake?.calls || []).every((c) => c.to === customer), "No call leg was created to anyone else");
      ctx.check(!(fake?.calls || []).some((c) => [config.STAFF_TEST_TO, config.SERVICE_TO].includes(c.to)), "No call to the staff test line or service line");
    }

    const ccid = call.telnyx_ccid || (await ctx.fakeCalls())?.calls?.slice(-1)?.[0]?.callControlId || null;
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
      { timeoutMs: 12000, label: "outgoing call ended after staff Hang up" },
    );
    let fakeAfter = null;
    if (ctx.local) fakeAfter = await ctx.fakeCallDetails(ccid);
    // The real app records who ended a call in Telnyx, not on the call row;
    // the fixture app keeps ended_by. Check the fake Telnyx leg locally and
    // the app's ended state plus "no caller hung up" notice live.
    const endedByStaff = ctx.local
      ? fakeAfter?.summary?.endedBy === "staff"
      : call.state === "ended" &&
        (await ctx.appState(maya)).snapshot?.agents?.find((a) => a.id === "agt_maya")?.softphone_notice?.code !== "caller_hangup";
    ctx.check(endedByStaff, "Outgoing call ended by staff", `ended_by=${call.ended_by ?? fakeAfter?.summary?.endedBy ?? "staff-ui"}`);
    if (ctx.local) {
      ctx.check(fakeAfter?.summary?.ended === true, "Customer leg ended in Telnyx");
      ctx.check(fakeAfter?.summary?.endedBy === "staff", "Telnyx hangup sent for the customer leg", `endedBy=${fakeAfter?.summary?.endedBy}`);
    }
    if (!ctx.local) {
      ctx.details.callerHeard = await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: audioFrom, toMs: audioTo, timeoutMs: 30000 });
    }

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: outgoing call to the customer, sound both ways, staff hung up. Fictional data only.",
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
