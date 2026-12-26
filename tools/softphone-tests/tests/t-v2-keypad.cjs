// Version 2 local rehearsal (real app only): during a connected softphone call
// the Keypad panel sends digits as Telnyx send_dtmf on the customer leg, fast
// typing keeps its order, and staff see what they typed.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const TYPED_DIGITS = ["4", "8", "2", "0", "9"];
const TYPED = TYPED_DIGITS.join("");

runTest({
  id: "v2-keypad",
  maxSeconds: 130,
  async run(ctx) {
    if (!ctx.local) throw new Error("v2-keypad is a local-only rehearsal");
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    await ctx.checkV1Buttons(maya, "before the call");
    const keypadBtn = () => maya.page.getByRole("button", { name: /^Keypad$/ }).first();
    ctx.check((await keypadBtn().count()) === 0, "No Keypad button before a call");

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    // The app sends DTMF to the customer leg by the call control id it was
    // given in call.initiated, which for an inbound two-leg call is the app leg.
    const ccid = placed.appCallControlId || placed.callControlId;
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
    ctx.check((await keypadBtn().count()) === 0, "No Keypad button while the call is ringing");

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

    await keypadBtn().waitFor({ state: "visible", timeout: 8000 });
    ctx.check(await keypadBtn().isEnabled(), "Keypad button is enabled during a connected call");
    const transferCount = await maya.page.getByRole("button", { name: /^Transfer$/ }).count();
    ctx.check(transferCount === 0, "Transfer stays hidden for browser calls");

    await keypadBtn().click();
    const panel = maya.page.locator(".bar-panel.keys").first();
    await panel.waitFor({ state: "visible", timeout: 4000 });
    ctx.check(true, "Keypad panel opens");
    const typedView = panel.locator("output").first();
    ctx.check(/None/.test(await typedView.innerText().catch(() => "")), "Keypad starts with no digits typed");

    // Fast typing: press the keys back to back.
    const pressStart = Date.now();
    for (const digit of TYPED_DIGITS) {
      await panel.getByRole("button", { name: digit, exact: true }).click();
    }
    ctx.note("keypad press time", { ms: Date.now() - pressStart });
    await ctx.waitFor(
      async () => (await typedView.innerText().catch(() => "")).includes(TYPED),
      { timeoutMs: 3000, intervalMs: 50, label: "typed digits shown" },
    );
    ctx.check(true, "Staff see the digits they typed", TYPED);

    // Telnyx receives send_dtmf on the customer leg in the typed order.
    let sent = [];
    await ctx.waitFor(
      async () => {
        const list = await ctx.fakeCalls();
        sent = (list?.commands || []).filter((cmd) => cmd.action === "send_dtmf");
        return sent.map((cmd) => String(cmd.body?.digits || "")).join("") === TYPED;
      },
      { timeoutMs: 6000, intervalMs: 100, label: "send_dtmf commands in typed order" },
    );
    const joined = sent.map((cmd) => String(cmd.body?.digits || "")).join("");
    ctx.check(joined === TYPED, "Digits arrive at Telnyx in typed order", `sent=${JSON.stringify(sent.map((c) => c.body?.digits))}`);
    ctx.check(
      sent.every((cmd) => cmd.callControlId === ccid && /\/actions\/send_dtmf$/.test(String(cmd.path || ""))),
      "send_dtmf goes to the customer leg only",
      sent.map((cmd) => cmd.callControlId).join(","),
    );
    const lastDigits = String(sent.at(-1)?.body?.digits || "");
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.last_dtmf === lastDigits && call.control_state?.dtmf === "confirmed";
      },
      { timeoutMs: 5000, label: "call record shows last digits sent" },
    );
    ctx.check(true, "Call record shows the last digits sent", lastDigits);

    const list = await ctx.fakeCalls();
    const conferenceCommands = (list?.commands || []).filter((cmd) => /conference/i.test(String(cmd.action || "")));
    ctx.check(conferenceCommands.length === 0, "Keypad sends no conference commands", String(conferenceCommands.length));

    // Escape closes the keypad; it can be opened again while the call is live.
    await maya.page.keyboard.press("Escape");
    await ctx.waitFor(async () => !(await panel.isVisible().catch(() => false)), {
      timeoutMs: 3000,
      intervalMs: 50,
      label: "keypad panel closes on Escape",
    });
    ctx.check(true, "Escape closes the keypad panel");
    await keypadBtn().click();
    await panel.waitFor({ state: "visible", timeout: 4000 });
    await keypadBtn().click();
    await ctx.waitFor(async () => !(await panel.isVisible().catch(() => false)), {
      timeoutMs: 3000,
      intervalMs: 50,
      label: "keypad panel closes on button",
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
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: browser keypad during a call. Fictional data only.",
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
    ctx.check((await keypadBtn().count()) === 0, "No Keypad button after the call ends");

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
