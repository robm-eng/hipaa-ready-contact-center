// Copy test g: one incoming call stays connected for about five minutes
// (just inside the 5 minute copy per-call limit). The test caller's AI stops
// itself after its own 120 s limit, so the same assistant is started again on
// this test's own caller leg with Call Control ai_assistant_start at about
// 105 s and every 105 s after. Sound both ways is checked at the start, at
// half time and near the end; the longest gap of incoming frames is printed
// and over 3 s outside a restart fails. Staff hangs up and finishes wrap-up.
// One call.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LIVE = !process.env.SOFTPHONE_FAKE_TELNYX_URL && process.env.SOFTPHONE_LOCAL !== "1";
const DEFAULT_SECONDS = 285;
const RESTART_EVERY_MS = 105000;
const MAX_GAP_MS = 3000;
const SOUND_MS = LIVE ? 12000 : 4500;

function durationMs(ctx) {
  const raw = Number(process.env.SOFTPHONE_COPY_FIVE_MINUTE_SECONDS);
  if (ctx.local && Number.isFinite(raw) && raw > 0) return Math.min(285, Math.max(5, raw)) * 1000;
  return DEFAULT_SECONDS * 1000;
}

function roundMs(value) {
  return Number.isFinite(value) ? Math.round(value) : null;
}

// Gaps between incoming frames at the staff browser's sound socket, with the
// windows around assistant restarts reported separately so a short restart
// pause is allowed while any other gap over 3 s fails.
function frameGapReport(wsLog, fromMs, toMs, restartAts) {
  const times = (wsLog || [])
    .map((e) => (e && Number.isFinite(e.recvAt) ? e.recvAt : null))
    .filter((t) => t != null && t >= fromMs && t <= toMs)
    .sort((a, b) => a - b);
  const windows = (restartAts || []).map((at) => ({ fromMs: at - 1000, toMs: at + 5000 }));
  const gaps = [];
  let cursor = fromMs;
  for (const t of times) {
    if (t > cursor) gaps.push({ fromMs: cursor, toMs: t, ms: t - cursor });
    if (t > cursor) cursor = t;
  }
  if (toMs > cursor) gaps.push({ fromMs: cursor, toMs, ms: toMs - cursor });
  const overlapsRestart = (g) => windows.some((w) => g.fromMs <= w.toMs && g.toMs >= w.fromMs);
  const pickLongest = (list) => list.reduce((best, g) => (!best || g.ms > best.ms ? g : best), null);
  const longest = pickLongest(gaps);
  const outside = gaps.filter((g) => !overlapsRestart(g));
  const longestOutside = pickLongest(outside);
  const nearestRestart = (g) => {
    if (!windows.length || !g) return null;
    const d = windows.map((w) => Math.max(0, g.fromMs - w.toMs, w.fromMs - g.toMs));
    return Math.min(...d);
  };
  return {
    frames: times.length,
    gaps: gaps.length,
    longestMs: roundMs(longest?.ms ?? 0),
    longest: longest
      ? { fromOffsetMs: roundMs(longest.fromMs - fromMs), toOffsetMs: roundMs(longest.toMs - fromMs), ms: roundMs(longest.ms) }
      : null,
    longestOutsideRestartsMs: roundMs(longestOutside?.ms ?? 0),
    longestOutside: longestOutside
      ? { fromOffsetMs: roundMs(longestOutside.fromMs - fromMs), toOffsetMs: roundMs(longestOutside.toMs - fromMs), ms: roundMs(longestOutside.ms) }
      : null,
    restartWindows: windows.map((w) => ({ fromOffsetMs: roundMs(w.fromMs - fromMs), toOffsetMs: roundMs(w.toMs - fromMs) })),
    gapOutsideNearestRestartMs: roundMs(nearestRestart(longestOutside)),
  };
}

runTest({
  id: "five-minute",
  calls: 1,
  maxSeconds: 340,
  async run(ctx) {
    const maya = await ctx.launchStaff("maya");
    const mic = await maya.enableMic({ timeoutMs: ctx.local ? 12000 : 20000 });
    ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "");
    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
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
    const connectedAtMs = Date.parse(call.connected_at) || Date.now();
    const plannedMs = durationMs(ctx);
    const endAt = connectedAtMs + plannedMs;
    const scale = plannedMs / (DEFAULT_SECONDS * 1000);
    // Full 5-minute copy runs restart at 105 s and 210 s. A shortened local
    // rehearsal scales the same schedule so both restarts are still exercised.
    const restartIntervalMs =
      plannedMs >= DEFAULT_SECONDS * 1000 ? RESTART_EVERY_MS : Math.max(2000, Math.round(RESTART_EVERY_MS * scale));
    ctx.note("five minute plan", { connectedMs: plannedMs, local: ctx.local, restartIntervalMs });

    const sound = async (label, fromMs, toMs) => {
      if (Date.now() < fromMs) {
        await ctx.waitFor(async () => Date.now() >= fromMs, { timeoutMs: Math.max(0, fromMs - Date.now()) + 8000, intervalMs: 100, label: `${label} start` });
      }
      if (Date.now() < toMs) {
        await ctx.waitFor(async () => Date.now() >= toMs, { timeoutMs: toMs - Date.now() + 8000, intervalMs: 100, label: `${label} window` });
      }
      await ctx.verifySound({
        staff: maya,
        ccid,
        staffKey: "maya",
        callerKey: "caller_a",
        fromMs,
        toMs,
        timeoutMs: ctx.local ? 8000 : 30000,
      });
      if (!ctx.local) {
        await ctx.verifyCallerHeard({ staffKey: "maya", fromMs, toMs, timeoutMs: 15000, ccid });
      }
    };

    // Sound both ways right after Answer, at half time and near the end.
    const firstFrom = Math.max(Date.now() + 250, connectedAtMs + 300);
    const firstTo = firstFrom + SOUND_MS;
    ctx.details.firstSoundWindow = { fromMs: firstFrom, toMs: firstTo };

    const halfCenter = connectedAtMs + Math.round(plannedMs * 0.5);
    const halfFrom = Math.max(firstTo + 500, halfCenter - Math.round(SOUND_MS / 2));
    const halfTo = halfFrom + SOUND_MS;
    ctx.details.halfSoundWindow = { fromMs: halfFrom, toMs: halfTo };

    const restartPlan = [];
    const minRestartTailMs = ctx.local ? 1500 : 5000;
    for (let n = 1; ; n += 1) {
      const at = connectedAtMs + n * restartIntervalMs;
      if (at >= endAt - minRestartTailMs) break;
      restartPlan.push({ at, index: n, doneAt: null });
    }
    const lastRestartAt = restartPlan.length ? restartPlan[restartPlan.length - 1].at : connectedAtMs;
    const restartSettleMs = ctx.local ? 1000 : 3000;
    const tailMarginMs = Math.max(2500, Math.min(60000, Math.round(plannedMs * 0.25)));
    // Start the last window after the last restart has settled (and before the
    // end mark); the copy transcript check can then see the newest conversation.
    const lastFrom = Math.max(
      Math.min(endAt - 500 - SOUND_MS, endAt - tailMarginMs - SOUND_MS),
      lastRestartAt + restartSettleMs,
    );
    const lastTo = lastFrom + SOUND_MS;
    ctx.details.lastSoundWindow = { fromMs: lastFrom, toMs: lastTo };
    ctx.details.restartPlan = restartPlan.map((r) => ({ index: r.index, atOffsetMs: r.at - connectedAtMs }));

    // Assistant restarts run on their own clock so a sound/transcript check
    // (local whisper is slow) never pushes a restart time around.
    const restarts = [];
    const soundWindows = [];
    let restartError = null;
    const restartTask = (async () => {
      for (const r of restartPlan) {
        const waitMs = r.at - Date.now();
        if (waitMs > 0) {
          await ctx.waitFor(async () => Date.now() >= r.at, {
            timeoutMs: waitMs + 8000,
            intervalMs: Math.min(100, Math.max(20, waitMs)),
            label: `caller assistant restart ${r.index}`,
          });
        }
        const at = Date.now();
        const out = await ctx.startCallerAssistant(ccid);
        const entry = {
          index: r.index,
          at,
          offsetMs: roundMs(at - connectedAtMs),
          assistantId: out?.assistantId || null,
          conversationId: out?.conversationId || null,
        };
        restarts.push(entry);
        r.doneAt = at;
        ctx.details.restarts = restarts;
        ctx.note("caller assistant restarted", entry);
        ctx.check(
          Boolean(out?.ok) && Boolean(out?.conversationId),
          `Caller assistant restarted on this caller leg (restart ${entry.index})`,
          `offsetMs=${entry.offsetMs}`,
        );
      }
    })().catch((error) => {
      restartError = error;
    });
    const waitForRestartsBefore = async (atMs) => {
      const due = restartPlan.filter((r) => r.at <= atMs).length;
      while (restarts.length < due) {
        if (restartError) throw restartError;
        await sleep(50);
      }
      if (restartError) throw restartError;
    };

    for (const win of [
      { label: "first sound", fromMs: firstFrom, toMs: firstTo },
      { label: "half-time sound", fromMs: halfFrom, toMs: halfTo },
      { label: "last sound", fromMs: lastFrom, toMs: lastTo },
    ]) {
      soundWindows.push(win);
      ctx.details.soundWindows = soundWindows;
      await waitForRestartsBefore(win.fromMs);
      await sound(win.label, win.fromMs, win.toMs);
    }
    await restartTask;
    if (restartError) throw restartError;
    ctx.check(
      restarts.length === restartPlan.length && restarts.length >= 1,
      "Caller assistant restart ran on schedule before the end",
      `restarts=${restarts.length} planned=${restartPlan.length}`,
    );
    const assistantIds = [...new Set(restarts.map((r) => r.assistantId).filter(Boolean))];
    ctx.check(assistantIds.length === 1, "Every restart used the same caller assistant", `ids=${assistantIds.length}`);

    // Keep the call connected to the full planned mark.
    if (Date.now() < endAt) {
      await ctx.waitFor(async () => Date.now() >= endAt, { timeoutMs: endAt - Date.now() + 8000, intervalMs: 100, label: "five minute mark" });
    }
    const connectedForMs = Date.now() - connectedAtMs;
    ctx.note("connected before hang up", { seconds: Math.round(connectedForMs / 1000) });
    ctx.check(
      connectedForMs >= plannedMs - 2500,
      "Call stayed connected for the full planned duration",
      `heldMs=${connectedForMs} plannedMs=${plannedMs}`,
    );

    // Measure incoming frames at the staff browser's sound socket before
    // hanging up, then print the longest gap and check gaps outside restarts.
    const measureUntil = Date.now();
    await maya.drain();
    const wsStats = checks.wsArrivalStats(maya.wsLog);
    const gaps = frameGapReport(
      maya.wsLog,
      connectedAtMs,
      measureUntil,
      restarts.map((r) => r.at),
    );
    gaps.wsArrivalLongestGapMs = wsStats.gaps.max;
    gaps.wsFrames = wsStats.n;
    gaps.connectedMs = roundMs(measureUntil - connectedAtMs);
    ctx.details.incomingFrameGaps = gaps;
    console.log(
      `Incoming frame gaps: longest ${gaps.longestMs} ms; longest outside restarts ${gaps.longestOutsideRestartsMs} ms; ` +
        `socket longest ${gaps.wsArrivalLongestGapMs} ms; frames ${gaps.frames}`,
    );
    ctx.check(gaps.frames > 0, "Incoming frames reached the staff browser during the call", `frames=${gaps.frames}`);
    ctx.check(
      gaps.longestOutsideRestartsMs <= MAX_GAP_MS,
      "Longest gap of incoming frames outside a restart is 3 s or less",
      `gapMs=${gaps.longestOutsideRestartsMs} longestMs=${gaps.longestMs}`,
    );

    if (ctx.local) {
      const fake = await ctx.fakeCalls();
      const summary = (fake?.calls || []).find((c) => c.callControlId === ccid) || null;
      const fakeRestarts = summary?.assistantRestarts || [];
      ctx.details.fakeRestarts = fakeRestarts;
      ctx.check(fakeRestarts.length === restartPlan.length, "Fake Telnyx recorded one assistant restart per scheduled restart", `count=${fakeRestarts.length}`);
      ctx.check(
        fakeRestarts.every((r) => r.assistantId === assistantIds[0]),
        "Fake restarts all name the same caller assistant",
        `ids=${[...new Set(fakeRestarts.map((r) => r.assistantId))].join(",")}`,
      );
      const startCmds = (fake?.commands || []).filter((c) => c.action === "ai_assistant_start");
      ctx.check(
        startCmds.length === restartPlan.length &&
          startCmds.every((c) => c.callControlId === ccid && c.body?.assistant?.id === assistantIds[0]),
        "ai_assistant_start was sent only for this caller leg with the same assistant",
        `count=${startCmds.length}`,
      );
      const convEvents = (fake?.webhooks || []).filter((w) => w.eventType === "call.conversation.created");
      ctx.check(convEvents.length >= restartPlan.length, "call.conversation.created webhook sent for each restart", `count=${convEvents.length}`);
      const conversations = summary?.conversations || [];
      const latest = conversations[conversations.length - 1] || null;
      ctx.details.latestConversation = {
        conversationId: latest?.id || null,
        conversationSeq: latest?.seq || null,
        count: conversations.length,
        restarts: restarts.map((r) => r.conversationId),
      };
      ctx.check(
        conversations.length === restartPlan.length + 1 && latest?.seq === restartPlan.length + 1,
        "Newest caller conversation is the restarted one",
        `seq=${latest?.seq} count=${conversations.length} expected=${restartPlan.length + 1}`,
      );
      ctx.check(
        latest?.id === (restarts[restarts.length - 1]?.conversationId || null),
        "Newest conversation id matches the last restart response",
        `id=${String(latest?.id || "").slice(0, 16)}`,
      );
    }

    await maya.hangUp();
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.state === "ended";
      },
      { timeoutMs: 12000, label: "call ended after staff Hang up" },
    );
    const lastedMs = call.ended_at ? Date.parse(call.ended_at) - connectedAtMs : connectedForMs;
    ctx.details.callDurationMs = lastedMs;
    ctx.check(lastedMs >= plannedMs - 2500, "Call record shows the long connected time", `lastedMs=${lastedMs}`);
    ctx.check(lastedMs <= 300000, "Call stayed inside the 5 minute copy limit", `lastedMs=${lastedMs}`);
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({
      outcome: "Resolved",
      notes: "Copy test: long five-minute call. Fictional data only.",
    });
    await ctx.waitFor(
      async () => {
        const st = await ctx.appState(maya);
        call = st.snapshot.calls.find((c) => c.id === callId);
        return call && call.disposition === "Resolved";
      },
      { timeoutMs: 10000, label: "wrap-up saved" },
    );
    const after = await ctx.appState(maya);
    const mayaAgent = (after.snapshot?.agents || []).find((a) => a.id === "agt_maya");
    ctx.check(mayaAgent?.status === "Available", "Maya is Available after wrap-up", `status=${mayaAgent?.status}`);

    ctx.details.delay = await ctx.delayReport([maya], { roomIds: [callId] });
    const secrets = await ctx.browserSecrets(maya);
    ctx.details.browserTokens = secrets;
    ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));
    const clean = await ctx.noOpenLines({ staffs: [maya] });
    ctx.details.cleanEnd = clean;
    ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
    const room = await ctx.relayRoom(callId);
    ctx.details.relayRoom = room;
    if (ctx.local) {
      ctx.check(room?.ended === true, "Relay room ended");
      ctx.check((room?.browsers || []).every((b) => !b.open), "Browser audio socket closed");
    }
  },
});
