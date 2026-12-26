// Version 2 local rehearsal (real app only):
// 1. Hold a connected call, reload the page: the call stays held, the caller
//    keeps hearing relay hold audio through the gap, Resume works afterwards
//    and sound flows both ways again.
// 2. Reload while held with the relay's staff_connected message deliberately
//    lost: the 45 s return window passes, the runtime asks the relay for room
//    stats, sees Maya's browser back in the room, and keeps the held call.
//    Resume then brings both sides back.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const { sleep } = config;

const RETURN_MS = 8000;
const PRE_AUDIO_MS = 4000;
const HOLD_WINDOW_MS = 3500;
const POST_AUDIO_MS = 5000;
const HOLD_SETTLE_MS = 600;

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
  return { ccid, callId: call.id };
}

async function waitForHold(ctx, maya, callId) {
  await ctx.waitFor(
    async () => {
      const room = await ctx.relayRoom(callId);
      return (
        room?.control?.hold === true &&
        Array.isArray(room.control.talk) &&
        room.control.talk.length === 0
      );
    },
    { timeoutMs: 5000, intervalMs: 100, label: "relay room control put the caller on hold" },
  );
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.state === "held" && call.control_state?.hold === "confirmed";
    },
    { timeoutMs: 5000, label: "call state held after relay confirms" },
  );
}

async function waitForResume(ctx, maya, callId) {
  await ctx.waitFor(
    async () => {
      const room = await ctx.relayRoom(callId);
      return (
        room?.control?.hold === false &&
        Array.isArray(room.control.talk) &&
        room.control.talk.includes("agt_maya")
      );
    },
    { timeoutMs: 5000, intervalMs: 100, label: "relay room control resumed Maya to talk" },
  );
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.state === "bridged" && call.control_state?.hold === "confirmed";
    },
    { timeoutMs: 5000, label: "call state bridged after resume" },
  );
}

async function verifySoundWindow(ctx, maya, ccid, callerKey, label, ms = POST_AUDIO_MS) {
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
  await waitChip(ctx, maya.page, "ready", { timeoutMs: 8000, label: "browser phone ready after the call" });
}

async function holdCall(ctx, maya, callId) {
  const holdBtn = () => maya.page.getByRole("button", { name: /^Hold$/ }).first();
  const resumeBtn = () => maya.page.getByRole("button", { name: /^Resume$/ }).first();
  await holdBtn().waitFor({ state: "visible", timeout: 8000 });
  await holdBtn().click();
  await resumeBtn().waitFor({ state: "visible", timeout: 4000 });
  await waitForHold(ctx, maya, callId);
}

async function reloadHeld(ctx, maya, callId, label) {
  const reloadStartedAt = Date.now();
  await maya.page.reload({ waitUntil: "domcontentloaded" });
  await waitChip(ctx, maya.page, "connected", {
    timeoutMs: RETURN_MS,
    label: label + ": reloaded page back on the held call",
  });
  const returnedAt = Date.now();
  ctx.note(label + " reload return time", { ms: returnedAt - reloadStartedAt });
  ctx.check(
    returnedAt - reloadStartedAt <= RETURN_MS,
    label + ": reloaded page returned to the held call without pressing Answer",
    `${returnedAt - reloadStartedAt} ms`,
  );
  const st = await ctx.appState(maya);
  const call = st.snapshot.calls.find((c) => c.id === callId);
  ctx.check(
    call && call.state === "held" && call.state !== "ended" && call.control_state?.hold === "confirmed",
    label + ": call is still held after reload",
    call ? `${call.state} hold=${call.control_state?.hold}` : "missing",
  );
  ctx.check(call?.agent_id === "agt_maya", label + ": held call still belongs to Maya", `agent_id=${call?.agent_id}`);
  const resumeBtn = maya.page.getByRole("button", { name: /^Resume$/ }).first();
  await resumeBtn.waitFor({ state: "visible", timeout: 5000 });
  ctx.check(true, label + ": Resume button is shown after reload");
  return { reloadStartedAt, returnedAt };
}

runTest({
  id: "v2-reload-hold",
  maxSeconds: 240,
  async run(ctx) {
    if (!ctx.local) throw new Error("v2-reload-hold is a local-only rehearsal");
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic();
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : "");

    // ------------------------------------------------------------------
    // 1. Hold, reload, caller keeps hearing hold audio through the gap,
    //    Resume works after reload and sound flows both ways.
    const first = await placeAndAnswer(ctx, maya, { caller: "caller_a" });
    const preFrom = Date.now() + 300;
    const preTo = preFrom + PRE_AUDIO_MS;
    await ctx.waitFor(async () => Date.now() >= preTo, {
      timeoutMs: PRE_AUDIO_MS + 5000,
      intervalMs: 200,
      label: "pre-hold audio window",
    });
    ctx.details.preSound = await ctx.verifySound({
      staff: maya,
      ccid: first.ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: preFrom,
      toMs: preTo,
      timeoutMs: 8000,
    });

    await holdCall(ctx, maya, first.callId);
    const roomBefore = await ctx.relayRoom(first.callId);
    const toneBefore = Number(roomBefore?.metrics?.holdToneFrames || 0);
    const firstReload = await reloadHeld(ctx, maya, first.callId, "first reload");

    // Hold audio must keep reaching the caller across the reload gap and after.
    const gapFrom = firstReload.reloadStartedAt + 200;
    const gapTo = Math.max(firstReload.returnedAt + 1500, gapFrom + HOLD_WINDOW_MS);
    await ctx.waitFor(async () => Date.now() >= gapTo, {
      timeoutMs: HOLD_WINDOW_MS + 8000,
      intervalMs: 200,
      label: "hold audio window across reload",
    });
    const roomAfter = await ctx.relayRoom(first.callId);
    const toneAfter = Number(roomAfter?.metrics?.holdToneFrames || 0);
    ctx.note("hold tone frames across reload", { before: toneBefore, after: toneAfter });
    ctx.check(
      toneAfter > toneBefore + 8,
      "Caller keeps hearing relay hold audio across the reload gap",
      `frames=${toneAfter - toneBefore}`,
    );
    const fakeGap = await ctx.fakeCallDetails(first.ccid);
    const gapFrames = fakeGap.frames.filter((f) => f.t >= gapFrom && f.t <= gapTo);
    ctx.check(
      gapFrames.length > 50,
      "Caller leg keeps receiving hold audio frames during the reload gap",
      `frames=${gapFrames.length}`,
    );
    const heldAfter = (await ctx.appState(maya)).snapshot.calls.find((c) => c.id === first.callId);
    ctx.check(heldAfter?.state === "held", "Call is still held while the caller hears hold audio");
    ctx.check(!heldAfter?.staff_reconnect_expires_at, "Return window closed after the reloaded page rejoined");

    const resumeBtn = maya.page.getByRole("button", { name: /^Resume$/ }).first();
    await resumeBtn.click();
    await maya.page.getByRole("button", { name: /^Hold$/ }).first().waitFor({ state: "visible", timeout: 4000 });
    await waitForResume(ctx, maya, first.callId);
    const postFrom = Date.now() + HOLD_SETTLE_MS;
    const postTo = postFrom + POST_AUDIO_MS;
    await ctx.waitFor(async () => Date.now() >= postTo, {
      timeoutMs: POST_AUDIO_MS + 5000,
      intervalMs: 200,
      label: "post-resume audio window after reload",
    });
    ctx.details.afterReloadResumeSound = await ctx.verifySound({
      staff: maya,
      ccid: first.ccid,
      staffKey: "maya",
      callerKey: "caller_a",
      fromMs: postFrom,
      toMs: postTo,
      timeoutMs: 8000,
    });
    await hangUpAndWrap(
      ctx,
      maya,
      first.callId,
      "Local test: hold, reload while held, Resume after reload. Fictional data only.",
    );

    // ------------------------------------------------------------------
    // 2. Hold + reload with staff_connected lost: stats check keeps the held
    //    call past the 45 s window, then Resume works.
    const second = await placeAndAnswer(ctx, maya, { caller: "caller_b" });
    await holdCall(ctx, maya, second.callId);
    const dropRes = await fetch(ctx.relayUrl + "/local/drop-app-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "staff_connected", room: second.callId, count: 1 }),
    });
    ctx.check(dropRes.ok, "Relay fault injection armed to lose staff_connected");
    const secondReload = await reloadHeld(ctx, maya, second.callId, "lost-event reload");
    let secondCall = null;
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        secondCall = st.snapshot.calls.find((c) => c.id === second.callId);
        return Boolean(secondCall?.staff_reconnect_expires_at);
      },
      { timeoutMs: 6000, intervalMs: 100, label: "lost staff_connected leaves the return window open" },
    );
    ctx.check(
      Boolean(secondCall?.staff_reconnect_expires_at),
      "Lost staff_connected left the 45 s return window open",
      secondCall?.staff_reconnect_expires_at || "no deadline",
    );
    const relayStatsEarly = await ctx.relayStats();
    const dropped = (relayStatsEarly?.droppedAppEvents || []).filter(
      (item) => item.event === "staff_connected" && item.room === second.callId,
    );
    ctx.check(dropped.length >= 1, "Relay confirms the staff_connected message was dropped", `dropped=${dropped.length}`);
    const deadlineMs = Date.parse(secondCall.staff_reconnect_expires_at);
    ctx.note("stats-check wait", { deadlineInMs: deadlineMs - Date.now() });
    const lateFrom = deadlineMs - 2500;
    const lateTo = deadlineMs;
    await ctx.waitFor(
      async () => {
        const now = await ctx.appState(maya);
        const current = now.snapshot.calls.find((c) => c.id === second.callId);
        secondCall = current;
        return Boolean(current && current.state === "held" && !current.staff_reconnect_expires_at);
      },
      {
        timeoutMs: Math.max(1000, deadlineMs - Date.now()) + 12000,
        intervalMs: 250,
        label: "relay stats check clears the return window and keeps the held call",
      },
    );
    const clearedAt = Date.now();
    ctx.note("return window cleared by stats", { afterDeadlineMs: clearedAt - deadlineMs });
    ctx.check(
      clearedAt >= deadlineMs,
      "Call was not taken away early: held until the 45 s deadline",
      `cleared ${clearedAt - deadlineMs} ms after the deadline`,
    );
    ctx.check(
      secondCall.state === "held" && secondCall.agent_id === "agt_maya" && secondCall.held === true,
      "Held call stayed with Maya past the 45 s window after lost staff_connected",
      secondCall ? `${secondCall.state} agent=${secondCall.agent_id}` : "missing",
    );
    ctx.check(secondCall.staff_reconnect_expires_at == null, "Return deadline cleared by the relay stats check");
    ctx.check(secondCall.disposition == null, "Call is still open for Maya, not ended or wrapped up");
    // The caller kept hearing hold audio the whole time.
    const fakeLate = await ctx.fakeCallDetails(second.ccid);
    const lateFrames = fakeLate.frames.filter((f) => f.t >= lateFrom && f.t <= lateTo);
    ctx.check(
      lateFrames.length > 50,
      "Caller still heard hold audio right up to the 45 s deadline",
      `frames=${lateFrames.length}`,
    );
    const fakeDuringGap = fakeLate.frames.filter(
      (f) => f.t >= secondReload.reloadStartedAt && f.t <= lateTo,
    );
    ctx.check(
      fakeDuringGap.length > 100,
      "Caller kept hearing hold audio during the whole lost-event gap",
      `frames=${fakeDuringGap.length}`,
    );

    const resumeBtn2 = maya.page.getByRole("button", { name: /^Resume$/ }).first();
    await resumeBtn2.waitFor({ state: "visible", timeout: 5000 });
    await resumeBtn2.click();
    await maya.page.getByRole("button", { name: /^Hold$/ }).first().waitFor({ state: "visible", timeout: 4000 });
    await waitForResume(ctx, maya, second.callId);
    await verifySoundWindow(ctx, maya, second.ccid, "caller_b", "afterLostEventResume");

    await hangUpAndWrap(
      ctx,
      maya,
      second.callId,
      "Local test: hold + reload with lost staff_connected, stats check kept the call, Resume worked. Fictional data only.",
    );

    const secrets = await ctx.browserSecrets(maya);
    ctx.details.browserTokens = secrets;
    ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));
    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
    const finalRoom = await ctx.relayRoom(second.callId);
    ctx.check(finalRoom?.ended === true, "Relay room ended");
    ctx.check((finalRoom?.browsers || []).every((b) => !b.open), "Browser audio socket closed");
  },
});
