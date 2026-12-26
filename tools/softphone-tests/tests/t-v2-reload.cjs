// Version 2 local rehearsal (real app only): page reload during a connected
// call returns to the same call without pressing Answer, mute survives only
// for the same call, a caller hang-up during the gap clears the return screen,
// and a second tab opens as Another tab until Use it here takes the phone over.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const { sleep } = config;

const RETURN_MS = 5000;
const TWO_TAB_MS = 8000;
const AUDIO_MS = 5000;
const MUTE_SETTLE_MS = 700;
const MUTE_WINDOW_MS = 3000;

async function chipStatus(page) {
  try {
    const chip = page.locator(".sp-chip").first();
    if ((await chip.count()) === 0) return null;
    return await chip.getAttribute("data-status");
  } catch {
    return null;
  }
}

async function waitChip(ctx, page, status, { timeoutMs, label }) {
  await ctx.waitFor(async () => (await chipStatus(page)) === status, {
    timeoutMs,
    intervalMs: 60,
    label: label || `phone status ${status}`,
  });
  return Date.now();
}

async function openPanel(page) {
  if ((await page.locator(".sp-panel").count()) === 0) {
    await page.locator(".sp-chip").first().click().catch(() => {});
    await sleep(180);
  }
}

async function placeAndAnswer(ctx, maya, { caller = "caller_a" } = {}) {
  const placed = await ctx.placeInbound({ caller, from: config.CALLER_FROM });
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
  await waitChip(ctx, maya.page, "connected", { timeoutMs: 8000, label: "browser phone connected after Answer" });
  return { ccid, callId: call.id, connectedAt: call.connected_at };
}

async function verifySoundWindow(ctx, maya, ccid, callerKey, label, ms = AUDIO_MS) {
  const fromMs = Date.now() + 300;
  const toMs = fromMs + ms;
  await ctx.waitFor(async () => Date.now() >= toMs, {
    timeoutMs: ms + 6000,
    intervalMs: 200,
    label: label + " audio window",
  });
  ctx.details[label] = await ctx.verifySound({
    staff: maya,
    ccid,
    staffKey: "maya",
    callerKey,
    fromMs,
    toMs,
    timeoutMs: 8000,
  });
}

async function hangUpAndWrap(ctx, maya, callId, notes) {
  let call = null;
  await maya.hangUp();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.state === "ended";
    },
    { timeoutMs: 12000, label: "call ended after staff Hang up" },
  );
  await maya.waitForWrapUp({ timeoutMs: 12000 });
  await maya.finishWrapUp({ outcome: "Resolved", notes });
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.disposition === "Resolved";
    },
    { timeoutMs: 10000, label: "wrap-up saved" },
  );
  const after = await ctx.appState(maya);
  const agent = (after.snapshot?.agents || []).find((a) => a.id === "agt_maya");
  ctx.check(agent?.status === "Available", "Maya is Available after wrap-up", `status=${agent?.status}`);
  await ctx.waitFor(async () => (await chipStatus(maya.page)) === "ready", {
    timeoutMs: 8000,
    intervalMs: 100,
    label: "browser phone returns to ready after the call",
  });
}

async function finishWrapUpOn(page, outcome, notes) {
  const finish = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
  await finish.waitFor({ state: "visible", timeout: 12000 });
  const radio = page.getByRole("radio", { name: new RegExp(`^${outcome}$`, "i") }).first();
  await radio.check({ force: true }).catch(async () => {
    await radio.click();
  });
  const notesBox = page.locator('textarea[placeholder="Write what you discussed"]').first();
  if ((await notesBox.count()) > 0) await notesBox.fill(notes).catch(() => {});
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await finish.isEnabled().catch(() => false)) break;
    await sleep(80);
  }
  await finish.click();
  await sleep(150);
}

runTest({
  id: "v2-reload",
  maxSeconds: 240,
  async run(ctx) {
    if (!ctx.local) throw new Error("v2-reload is a local-only rehearsal");
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");
    const savedMic = await maya.page.evaluate(() => localStorage.getItem("cc-softphone-mic-granted"));
    ctx.check(savedMic === "1", "browser remembers the microphone was allowed", String(savedMic));

    // ------------------------------------------------------------------
    // 1. Incoming call: reload returns to the same call within 5 s without
    //    pressing Answer, sound both ways by transcript.
    const inbound = await placeAndAnswer(ctx, maya, { caller: "caller_a" });
    const call1 = inbound.callId;
    ctx.check(inbound.callId === call1, "Incoming call bridged to Maya", inbound.callId);
    await maya.page.evaluate(() => {
      window.__v2BeforeReload = Date.now();
    });
    const reloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded" });
    await waitChip(ctx, maya.page, "connected", {
      timeoutMs: RETURN_MS,
      label: "reloaded page back on the call within 5 s",
    });
    const reloadedDoc = await maya.page.evaluate(() => typeof window.__v2BeforeReload === "undefined");
    ctx.check(reloadedDoc, "Page loaded a fresh document on reload");
    const backMs = Date.now() - reloadAt;
    ctx.note("reload return time", { ms: backMs });
    ctx.check(backMs <= RETURN_MS, "Reloaded page returned to the call within 5 s without pressing Answer", `${backMs} ms`);
    let st = await ctx.appState(maya);
    let call = st.snapshot.calls.find((c) => c.id === call1);
    ctx.check(
      call && call.state === "bridged" && call.connected_at === inbound.connectedAt,
      "Same call stayed bridged across the reload",
      call ? `${call.state} connected_at=${call.connected_at}` : "missing",
    );
    ctx.check(call?.agent_id === "agt_maya", "Call still belongs to Maya", `agent_id=${call?.agent_id}`);
    ctx.check(!call?.staff_reconnect_expires_at, "Return window closed after the browser came back");
    ctx.check(
      (await maya.page.getByRole("button", { name: /^Answer$/ }).count()) === 0,
      "No Answer button was needed after reload",
    );
    await verifySoundWindow(ctx, maya, inbound.ccid, "caller_a", "afterReload");
    await hangUpAndWrap(
      ctx,
      maya,
      call1,
      "Local test: page reload during an inbound call, returned without Answer. Fictional data only.",
    );

    // ------------------------------------------------------------------
    // 2. Outgoing call: reload returns to the same call with sound both ways.
    await maya.dial(config.CALLER_FROM);
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = (now.snapshot?.calls || []).find(
          (c) => c.direction === "outbound" && c.state === "bridged" && Boolean(c.connected_at),
        );
        return Boolean(call);
      },
      { timeoutMs: 18000, label: "outgoing call bridged" },
    );
    const outboundId = call.id;
    const outboundConnectedAt = call.connected_at;
    const outboundCcid =
      call.telnyx_ccid || (await ctx.fakeCalls())?.calls?.slice(-1)?.[0]?.callControlId || null;
    await waitChip(ctx, maya.page, "connected", { timeoutMs: 8000, label: "browser phone connected on outgoing call" });
    const outReloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded" });
    await waitChip(ctx, maya.page, "connected", {
      timeoutMs: RETURN_MS,
      label: "reloaded page back on the outgoing call within 5 s",
    });
    const outBackMs = Date.now() - outReloadAt;
    ctx.note("outgoing reload return time", { ms: outBackMs });
    ctx.check(outBackMs <= RETURN_MS, "Reloaded page returned to the outgoing call within 5 s", `${outBackMs} ms`);
    st = await ctx.appState(maya);
    call = st.snapshot.calls.find((c) => c.id === outboundId);
    ctx.check(
      call && call.state === "bridged" && call.connected_at === outboundConnectedAt,
      "Same outgoing call stayed bridged across the reload",
      call ? `${call.state} connected_at=${call.connected_at}` : "missing",
    );
    ctx.check(!call?.staff_reconnect_expires_at, "Return window closed after the outgoing reload");
    await verifySoundWindow(ctx, maya, outboundCcid, "caller_a", "afterOutgoingReload");
    await hangUpAndWrap(
      ctx,
      maya,
      outboundId,
      "Local test: page reload during an outgoing call. Fictional data only.",
    );

    // ------------------------------------------------------------------
    // 3. Reload while muted: stays muted for the same call, caller gets no
    //    sound, staff still hears the caller, Unmute restores sound both ways.
    const mutedCall = await placeAndAnswer(ctx, maya, { caller: "caller_b" });
    const muteBtn = maya.page.getByRole("button", { name: /^Mute$/ }).first();
    await muteBtn.waitFor({ state: "visible", timeout: 8000 });
    await muteBtn.click();
    const unmuteBtn = maya.page.getByRole("button", { name: /^Unmute$/ }).first();
    await ctx.waitFor(async () => unmuteBtn.isVisible().catch(() => false), {
      timeoutMs: 4000,
      intervalMs: 60,
      label: "Unmute label after Mute click",
    });
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(mutedCall.callId);
        return Boolean(room?.browsers?.some((b) => b.muted === true && b.open));
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as muted" },
    );
    const storedMute = await maya.page.evaluate(() => sessionStorage.getItem("cc-softphone-call-mute"));
    let parsedMute = null;
    try {
      parsedMute = JSON.parse(storedMute || "null");
    } catch {}
    ctx.check(
      parsedMute && parsedMute.callId === mutedCall.callId && parsedMute.muted === true,
      "Mute is remembered in sessionStorage with this call id",
      String(storedMute),
    );
    const oldPref = await maya.page.evaluate(() => localStorage.getItem("cc-softphone-muted"));
    ctx.check(oldPref === null, "No browser-wide saved mute preference is written", String(oldPref));

    const mutedReloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded" });
    await waitChip(ctx, maya.page, "connected", {
      timeoutMs: RETURN_MS,
      label: "reloaded muted page back on the call within 5 s",
    });
    const mutedReturnedAt = Date.now();
    const mutedBackMs = mutedReturnedAt - mutedReloadAt;
    ctx.note("muted reload return time", { ms: mutedBackMs });
    ctx.check(mutedBackMs <= RETURN_MS, "Reloaded muted page returned to the call within 5 s", `${mutedBackMs} ms`);
    await ctx.waitFor(async () => unmuteBtn.isVisible().catch(() => false), {
      timeoutMs: 4000,
      intervalMs: 60,
      label: "Unmute label after reload",
    });
    ctx.check(
      (await unmuteBtn.getAttribute("aria-pressed")) === "true",
      "Call bar shows the call still muted after reload",
    );
    const storedAfter = await maya.page.evaluate(() => sessionStorage.getItem("cc-softphone-call-mute"));
    let parsedAfter = null;
    try {
      parsedAfter = JSON.parse(storedAfter || "null");
    } catch {}
    ctx.check(
      parsedAfter && parsedAfter.callId === mutedCall.callId && parsedAfter.muted === true,
      "Same-call mute is still remembered by the reloaded page",
      String(storedAfter),
    );
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(mutedCall.callId);
        const latest = room?.browsers?.length ? room.browsers[room.browsers.length - 1] : null;
        return Boolean(latest && latest.open && latest.muted === true);
      },
      { timeoutMs: 4000, intervalMs: 100, label: "rejoined relay socket starts muted" },
    );
    ctx.check(true, "Rejoined relay socket started muted");

    const muteFrom = mutedReturnedAt + 300;
    const muteTo = muteFrom + MUTE_WINDOW_MS;
    await ctx.waitFor(async () => Date.now() >= muteTo, {
      timeoutMs: MUTE_WINDOW_MS + 4000,
      intervalMs: 200,
      label: "muted window after reload",
    });
    await maya.drain();
    const mutedDetails = await ctx.fakeCallDetails(mutedCall.ccid);
    const framesAfterReload = mutedDetails.frames.filter((f) => f.t >= muteFrom && f.t <= muteTo);
    ctx.check(
      framesAfterReload.length === 0,
      "Caller receives zero audio frames while the reloaded call stays muted",
      `frames=${framesAfterReload.length}`,
    );
    const callerVoice = config.CALLERS.caller_b;
    const staffPlay = checks.analyzePlaybackWindow(maya.chunks, muteFrom, muteTo);
    ctx.check(
      checks.isAudible(staffPlay.loudness),
      "Staff still hears the caller while muted after reload",
      `maxDb=${staffPlay.loudness.maxDb}`,
    );
    ctx.note("staff heard caller while muted after reload", {
      text: staffPlay.text.slice(0, 140),
      maxDb: staffPlay.loudness.maxDb,
      callerKey: callerVoice.voice,
    });

    await unmuteBtn.click();
    await ctx.waitFor(async () => muteBtn.isVisible().catch(() => false), {
      timeoutMs: 4000,
      intervalMs: 60,
      label: "Mute label after Unmute click",
    });
    await ctx.waitFor(
      async () => {
        const room = await ctx.relayRoom(mutedCall.callId);
        const latest = room?.browsers?.length ? room.browsers[room.browsers.length - 1] : null;
        return Boolean(latest && latest.open && latest.muted !== true);
      },
      { timeoutMs: 3000, intervalMs: 100, label: "relay records the browser as unmuted after reload" },
    );
    await verifySoundWindow(ctx, maya, mutedCall.ccid, "caller_b", "afterReloadUnmute");
    await hangUpAndWrap(
      ctx,
      maya,
      mutedCall.callId,
      "Local test: reload while muted, still muted, then unmute. Fictional data only.",
    );

    // ------------------------------------------------------------------
    // 4. Caller hangs up during the gap: Return to call clears, wrap-up works,
    //    the phone is not stuck and nothing is left open.
    const gapCall = await placeAndAnswer(ctx, maya, { caller: "caller_a" });
    await maya.page.evaluate(() => localStorage.removeItem("cc-softphone-mic-granted"));
    await maya.page.reload({ waitUntil: "domcontentloaded" });
    await waitChip(ctx, maya.page, "return", {
      timeoutMs: 8000,
      label: "reloaded page waits on Return to call",
    });
    await openPanel(maya.page);
    const returnText = await maya.page.locator(".sp-panel").innerText().catch(() => "");
    ctx.check(
      /You are still on a call/i.test(returnText) && /Return to call/i.test(returnText),
      "Page shows the Return to call screen while the call is still open",
      returnText.replace(/\s+/g, " ").slice(0, 120),
    );
    ctx.check((await maya.page.locator(".sp-panel [role=alert]").count()) === 0, "Return to call screen shows no error");
    await ctx.callerHangup(gapCall.ccid);
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === gapCall.callId);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after caller hung up during the gap" },
    );
    await ctx.waitFor(async () => (await chipStatus(maya.page)) === "idle", {
      timeoutMs: 6000,
      intervalMs: 100,
      label: "return screen clears to phone off after caller hang-up",
    });
    ctx.check(
      (await maya.page.getByRole("button", { name: /^Return to call$/ }).count()) === 0,
      "Return to call button is gone after the caller hangs up",
    );
    const fakeGap = await ctx.fakeCallDetails(gapCall.ccid);
    ctx.check(fakeGap?.summary?.ended === true, "Caller leg ended in Telnyx");
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Local test: caller hung up while the page was waiting to return. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === gapCall.callId);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "wrap-up saved after gap hang-up" },
    );
    st = await ctx.appState(maya);
    ctx.check(
      st.snapshot.agents.find((a) => a.id === "agt_maya")?.status === "Available",
      "Maya is Available after the gap hang-up wrap-up",
    );

    // Turn the phone back on for the two-tab check.
    const micAgain = await maya.enableMic();
    ctx.check(micAgain.ready, "Maya's microphone starts again after the cleared return", micAgain.detail || "");

    // ------------------------------------------------------------------
    // 5. Two tabs: a second tab opens as Another tab and does not steal the
    //    call; Use it here moves the phone to the new tab, and the old tab
    //    stops sound and shows another tab.
    const tabCall = await placeAndAnswer(ctx, maya, { caller: "caller_a" });
    const pageB = await maya.context.newPage();
    const bStarted = Date.now();
    await pageB.goto(ctx.appUrl, { waitUntil: "domcontentloaded" });
    await waitChip(ctx, pageB, "other-tab", {
      timeoutMs: TWO_TAB_MS,
      label: "new tab opened as Another tab",
    });
    ctx.note("new tab other-tab time", { ms: Date.now() - bStarted });
    await waitChip(ctx, maya.page, "connected", {
      timeoutMs: 3000,
      label: "old tab keeps the live call",
    });
    const roomWhileOther = await ctx.relayRoom(tabCall.callId);
    const openWhileOther = (roomWhileOther?.browsers || []).filter((b) => b.open);
    ctx.check(
      openWhileOther.length === 1,
      "Only the old tab has the call audio socket open while the new tab waits",
      `open=${openWhileOther.length}`,
    );
    ctx.check(
      !(roomWhileOther?.browsers || []).some((b) => b.closeCode === 4001),
      "Second tab did not take the call over on its own",
    );

    // Use it here claims the phone and joins the same live call.
    await pageB.locator(".sp-chip").first().click();
    const useHere = pageB.locator(".sp-panel button.sp-action").first();
    await useHere.waitFor({ state: "visible", timeout: 4000 });
    await useHere.click();
    await waitChip(ctx, pageB, "connected", {
      timeoutMs: TWO_TAB_MS,
      label: "new tab joined the live call after Use it here",
    });
    await waitChip(ctx, maya.page, "other-tab", {
      timeoutMs: 5000,
      label: "old tab shows another tab",
    });
    ctx.check(true, "Use it here took the call over and the old tab shows Another tab");
    const tabRoom = await ctx.relayRoom(tabCall.callId);
    const openBrowsers = (tabRoom?.browsers || []).filter((b) => b.open);
    ctx.check(openBrowsers.length === 1, "Only one tab has the call audio socket open", `open=${openBrowsers.length}`);
    const closedBrowsers = (tabRoom?.browsers || []).filter((b) => !b.open);
    ctx.check(
      closedBrowsers.some((b) => b.closeCode === 4001),
      "Old tab socket was closed as taken over (4001)",
      closedBrowsers.map((b) => b.closeCode).join(","),
    );
    st = await ctx.appState(maya);
    call = st.snapshot.calls.find((c) => c.id === tabCall.callId);
    ctx.check(call && call.state === "bridged", "Call stayed bridged while the second tab took over");
    ctx.check(!call?.staff_reconnect_expires_at, "Return window closed after the second tab took over");

    await pageB.getByRole("button", { name: /^Hang up$/ }).first().click();
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === tabCall.callId);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after Hang up in the new tab" },
    );
    await pageB.getByRole("button", { name: /^Finish wrap-up$/ }).first().waitFor({ state: "visible", timeout: 12000 });
    await finishWrapUpOn(
      pageB,
      "Resolved",
      "Local test: second tab took over with Use it here, hung up and wrapped up. Fictional data only.",
    );
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        call = now.snapshot.calls.find((c) => c.id === tabCall.callId);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "wrap-up saved from the new tab" },
    );
    st = await ctx.appState(maya);
    ctx.check(
      st.snapshot.agents.find((a) => a.id === "agt_maya")?.status === "Available",
      "Maya is Available after the new tab wrapped up",
    );
    await pageB.close().catch(() => {});

    // ------------------------------------------------------------------
    // Clean end: no relay rooms, calls or browser storage leaks.
    const secrets = await ctx.browserSecrets(maya);
    ctx.details.browserTokens = secrets;
    ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));
    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
  },
});
