// Version 2 local rehearsal (real app only): when the page reloads and the
// person does not return within 45 s, the waiting caller goes back to the
// front of the line, is not offered back to that person, and is not dropped.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");

const RETURN_WINDOW_MS = 45000;
const RETURN_MS = 5000;

async function chipStatus(page) {
  try {
    const chip = page.locator(".sp-chip").first();
    if ((await chip.count()) === 0) return null;
    return await chip.getAttribute("data-status");
  } catch {
    return null;
  }
}

runTest({
  id: "v2-reload-timeout",
  maxSeconds: 130,
  async run(ctx) {
    if (!ctx.local) throw new Error("v2-reload-timeout is a local-only rehearsal");
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");

    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    const ccid = placed.callControlId;
    let call = null;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = (st.snapshot?.calls || []).find(
          (c) =>
            c.direction === "inbound" &&
            c.caller_number === config.CALLER_FROM &&
            !["ended", "transferred"].includes(c.state),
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
    await maya.answer();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === call.id);
        return call && call.state === "bridged" && Boolean(call.connected_at);
      },
      { timeoutMs: 15000, label: "call bridged after Answer" },
    );
    const callId = call.id;
    await ctx.waitFor(async () => (await chipStatus(maya.page)) === "connected", {
      timeoutMs: 8000,
      intervalMs: 60,
      label: "browser phone connected before reload",
    });

    // Reload without the remembered microphone flag: the page waits on
    // Return to call, and the person never clicks it.
    await maya.page.evaluate(() => {
      localStorage.removeItem("cc-softphone-mic-granted");
      window.__v2BeforeReload = Date.now();
    });
    await maya.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.waitFor(async () => (await chipStatus(maya.page)) === "return", {
      timeoutMs: RETURN_MS,
      intervalMs: 60,
      label: "reloaded page waiting on Return to call",
    });
    ctx.check(true, "Reloaded page waits on Return to call when the microphone is not remembered");

    // The relay reports the browser lost, which opens the 45 s window.
    let expiresAt = 0;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return Boolean(call?.staff_lost_at && call?.staff_reconnect_expires_at);
      },
      { timeoutMs: 10000, label: "staff_lost return window opened" },
    );
    expiresAt = Date.parse(call.staff_reconnect_expires_at);
    const lostAt = Date.parse(call.staff_lost_at);
    ctx.note("return window", {
      lostAt: call.staff_lost_at,
      expiresAt: call.staff_reconnect_expires_at,
      windowMs: expiresAt - lostAt,
    });
    ctx.check(
      expiresAt - lostAt === RETURN_WINDOW_MS,
      "Return window is 45 s",
      `${expiresAt - lostAt} ms`,
    );
    ctx.check(call.state === "bridged", "Call stays bridged while the 45 s window is open", call.state);
    let stNow = await ctx.appState(maya);
    let mayaNow = stNow.snapshot.agents.find((a) => a.id === "agt_maya");
    ctx.check(mayaNow?.status === "Busy", "Maya stays Busy during the return window", `status=${mayaNow?.status}`);
    ctx.check(
      mayaNow?.softphone_notice?.code === "browser_lost",
      "Maya is told plainly that the browser lost the call",
      mayaNow?.softphone_notice?.message || "",
    );

    // Before the deadline nothing changes.
    if (Date.now() < expiresAt - 4000) {
      await ctx.waitFor(async () => Date.now() >= expiresAt - 4000, {
        timeoutMs: Math.max(1000, expiresAt - Date.now()),
        intervalMs: 250,
        label: "wait until just before the 45 s deadline",
      });
      const early = await ctx.appState(maya);
      const earlyCall = early.snapshot.calls.find((c) => c.id === callId);
      ctx.check(
        earlyCall?.state === "bridged" && Boolean(earlyCall.staff_reconnect_expires_at),
        "Caller is not returned before the 45 s deadline",
        `${earlyCall?.state} expires=${earlyCall?.staff_reconnect_expires_at}`,
      );
    }

    // After the deadline the caller goes back to the front of the line.
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "queued";
      },
      { timeoutMs: Math.max(1000, expiresAt - Date.now()) + 12000, intervalMs: 250, label: "caller returned to the queue after 45 s" },
    );
    const expiredAt = Date.now();
    ctx.check(expiredAt >= expiresAt, "Caller returned only after the 45 s deadline", `${expiredAt - expiresAt} ms after deadline`);
    ctx.check(
      expiredAt - expiresAt <= 8000,
      "Caller returned promptly after the deadline",
      `${expiredAt - expiresAt} ms after deadline`,
    );
    ctx.check(call.offered_agent_id == null, "Caller is not offered back to Maya", `offered=${call.offered_agent_id}`);
    ctx.check(call.agent_id == null, "Returned call is no longer assigned to Maya", `agent_id=${call.agent_id}`);
    ctx.check(Number(call.priority) >= 1, "Returned caller is at the front of the line", `priority=${call.priority}`);
    stNow = await ctx.appState(maya);
    mayaNow = stNow.snapshot.agents.find((a) => a.id === "agt_maya");
    ctx.check(mayaNow?.status === "Available", "Maya is freed after the return timeout", `status=${mayaNow?.status}`);
    ctx.check(
      mayaNow?.softphone_notice?.code === "browser_lost_timeout",
      "Maya is told the caller is back in line",
      mayaNow?.softphone_notice?.message || "",
    );
    const fakeEarly = await ctx.fakeCallDetails(ccid);
    ctx.check(fakeEarly?.summary?.ended !== true, "Caller leg is still open in Telnyx while waiting");

    // The page's Return to call screen clears on its own once the call is no
    // longer Maya's, and the plain notice is shown.
    await ctx.waitFor(async () => (await chipStatus(maya.page)) === "idle", {
      timeoutMs: 6000,
      intervalMs: 100,
      label: "Return to call screen clears after the timeout",
    });
    await ctx.waitFor(
      async () => /The caller is back in line/i.test(await maya.text()),
      { timeoutMs: 6000, intervalMs: 150, label: "page shows the caller is back in line notice" },
    );
    ctx.check(true, "Page cleared Return to call and shows The caller is back in line");
    ctx.check(
      (await maya.page.getByRole("button", { name: /^Return to call$/ }).count()) === 0,
      "No Return to call action remains after the timeout",
    );

    // Clean up: the waiting caller hangs up; nothing is left on the line.
    await ctx.callerHangup(ccid);
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "waiting caller ended after hang up" },
    );
    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
  },
});
