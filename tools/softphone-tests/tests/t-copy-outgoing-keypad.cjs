// Copy test e: outgoing call dialed from the browser to the copy caller,
// answered, sound both ways by transcript, Keypad tones sent on the customer
// leg, staff hangs up, wrap-up works. One call.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const TYPED_DIGITS = ["4", "8", "2", "0", "9"];
const TYPED = TYPED_DIGITS.join("");
const LOCAL_AUDIO_MS = 8000;
const LIVE_AUDIO_MS = 20000;
const SLOW_DB_REHEARSAL = process.env.SOFTPHONE_SLOW_DB_REHEARSAL === "1";

runTest({
  id: "outgoing-keypad",
  calls: 1,
  maxSeconds: 130,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "");
    await ctx.checkV1Buttons(maya, "before the call");

    const customer = config.CALLER_FROM;
    if (ctx.copy) require("../copy.cjs").assertCopyNumber(customer, "outgoing customer");
    await maya.dial(customer);
    let call = null;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = (st.snapshot?.calls || []).find((c) => c.direction === "outbound");
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: SLOW_DB_REHEARSAL ? 40000 : ctx.local ? 18000 : 26000, label: "outgoing call bridged" },
    );
    ctx.check(call.agent_id === "agt_maya", "Maya owns the outgoing call");
    ctx.check(
      call.caller_number === customer || call.to === customer || call.destination === customer || call.customer_number === customer,
      "Outgoing call is placed to the copy customer number",
    );

    if (ctx.local) {
      const fake = await ctx.fakeCalls();
      const dialCmds = (fake?.commands || []).filter((c) => c.action === "dial");
      ctx.check(dialCmds.length === 1, "Exactly one number was dialed", `count=${dialCmds.length}`);
      ctx.check(dialCmds.every((c) => c.body?.to === customer), "Dialed only the copy customer number");
      ctx.check(dialCmds.every((c) => c.body?.from === config.SERVICE_TO), "Outgoing caller ID is the copy service line");
      ctx.check((fake?.calls || []).every((c) => c.to === customer), "No call leg was created to anyone else");
      ctx.check(
        !(fake?.calls || []).some((c) => c.to !== customer),
        "No live or protected number was dialed",
      );
    }

    const ccid =
      call.telnyx_ccid ||
      call.customer_ccid ||
      (ctx.local ? (await ctx.fakeCalls())?.calls?.slice(-1)?.[0]?.callControlId : null) ||
      null;
    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const audioFrom = ctx.local ? Date.now() + 250 : Math.max(0, (Date.parse(call.connected_at) || Date.now()) - 200);
    const audioTo = audioFrom + audioMs;

    // Keypad tones during the same call while audio keeps flowing.
    const keypadBtn = () => maya.page.getByRole("button", { name: /^Keypad$/ }).first();
    await keypadBtn().waitFor({ state: "visible", timeout: 8000 });
    ctx.check(await keypadBtn().isEnabled(), "Keypad button is enabled during the connected outgoing call");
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
    ctx.check(true, "Staff see the keypad digits they typed", TYPED);
    if (ctx.local) {
      let sent = [];
      await ctx.waitFor(
        async () => {
          const list = await ctx.fakeCalls();
          sent = (list?.commands || []).filter((cmd) => cmd.action === "send_dtmf");
          return sent.map((cmd) => String(cmd.body?.digits || "")).join("") === TYPED;
        },
        { timeoutMs: 6000, intervalMs: 100, label: "send_dtmf commands in typed order" },
      );
      ctx.check(
        sent.every((cmd) => cmd.callControlId === ccid && /\/actions\/send_dtmf$/.test(String(cmd.path || ""))),
        "Keypad tones go to the customer leg only",
        sent.map((cmd) => cmd.callControlId).join(","),
      );
    }
    const lastDigit = TYPED_DIGITS.at(-1);
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && typeof call.last_dtmf === "string" && call.last_dtmf.endsWith(lastDigit);
      },
      { timeoutMs: 6000, label: "call record shows the last keypad digit" },
    );
    ctx.check(true, "Call record shows the last keypad digit sent", `last_dtmf=${call?.last_dtmf}`);
    await maya.page.keyboard.press("Escape").catch(() => {});

    await ctx.waitFor(async () => Date.now() >= audioTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "audio window" });
    ctx.details.sound = await ctx.verifySound({
      staff: maya,
      ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: audioFrom,
      toMs: audioTo,
      timeoutMs: ctx.local ? 8000 : 30000,
      acceptAnyCallerSpeech: true,
    });
    if (!ctx.local) {
      ctx.details.callerHeard = await ctx.verifyCallerHeard({
        staffKey: "maya",
        fromMs: audioFrom,
        toMs: audioTo,
        timeoutMs: 30000,
        ccid,
      });
    }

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
    const fakeAfter = ctx.local ? await ctx.fakeCallDetails(ccid) : null;
    const endedByStaff = ctx.local
      ? fakeAfter?.summary?.endedBy === "staff"
      : call.state === "ended" &&
        (await ctx.appState(maya)).snapshot?.agents?.find((a) => a.id === "agt_maya")?.softphone_notice?.code !== "caller_hangup";
    ctx.check(endedByStaff, "Outgoing call ended by staff", `ended_by=${call.ended_by ?? fakeAfter?.summary?.endedBy ?? "staff-ui"}`);
    if (ctx.local) {
      ctx.check(fakeAfter?.summary?.ended === true, "Customer leg ended in Telnyx");
      ctx.check(fakeAfter?.summary?.endedBy === "staff", "Telnyx hangup sent for the customer leg", `endedBy=${fakeAfter?.summary?.endedBy}`);
    }

    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Copy test: outgoing call with keypad tones. Fictional data only.",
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
