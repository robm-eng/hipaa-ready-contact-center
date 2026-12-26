// Copy test: one incoming call, Maya answers, Talk first to Luis, caller hears
// hold music and neither of them, Maya brings everyone in, all three hear each
// other, Maya leaves and Luis owns the call, Luis hangs up. Checks spoken
// marker words, History record, recording off, each person's wrap-up, no open
// lines. One call.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const times = require("./t-times.cjs");

const LOCAL_AUDIO_MS = 5000;
const LIVE_AUDIO_MS = 12000;
const SETTLE_MS = 500;

function holdFramesOf(room) {
  return Number(room?.stats?.holdFramesSent ?? room?.metrics?.holdFramesSent ?? room?.metrics?.holdToneFrames ?? room?.holdToneFrames ?? 0);
}

runTest({
  id: "talk-then-all",
  calls: 1,
  maxSeconds: 300,
  async run(ctx) {
    const recorder = times.createTimingRecorder();
    const windows = (ctx.details.windows = {});
    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const settleMs = ctx.local ? SETTLE_MS : 1000;
    const maya = await ctx.launchStaff("maya");
    const micMaya = await maya.enableMic({ timeoutMs: ctx.local ? 12000 : 20000 });
    ctx.check(micMaya.ready, "Maya's microphone is ready", micMaya.blocked ? "blocked" : micMaya.timeout ? "timeout" : micMaya.detail || "");
    const luis = await ctx.launchStaff("luis");
    const micLuis = await luis.enableMic({ timeoutMs: ctx.local ? 12000 : 20000 });
    ctx.check(micLuis.ready, "Luis's microphone is ready", micLuis.blocked ? "blocked" : micLuis.timeout ? "timeout" : micLuis.detail || "");

    const btn = (staff, re) => staff.page.getByRole("button", { name: re }).first();
    const readCall = async (staff, id, predicate, opts = {}) => {
      let found = null;
      await ctx.waitFor(async () => {
        const st = await ctx.appState(staff);
        found = (st.snapshot?.calls || []).find((c) => c.id === id);
        return Boolean(found && (!predicate || predicate(found)));
      }, { timeoutMs: 15000, intervalMs: 120, ...opts });
      return found;
    };
    const pressTimed = async (name, action, waitFn, detail = "", timeoutMs = 15000) => {
      const t0 = Date.now();
      await action();
      await waitFn();
      const ms = Date.now() - t0;
      recorder.record(name, ms, detail);
      return ms;
    };
    const recordingOff = async (label, callObj, ccid) => {
      let fakeOk = true;
      let fakeDetail = "";
      if (ctx.local) {
        const details = await ctx.fakeCallDetails(ccid);
        const commands = (await ctx.fakeCalls())?.commands || [];
        const recCmds = commands.filter((c) => c.action === "record_start" || c.action === "record_stop");
        fakeOk = details?.summary?.recordingId === null && recCmds.length === 0;
        fakeDetail = `recordingId=${details?.summary?.recordingId ?? "none"} commands=${recCmds.length}`;
      }
      const rec = callObj?.recording ?? null;
      const ui = maya.page.locator(".rec-state");
      const uiCount = await ui.count().catch(() => 0);
      const off = !rec && fakeOk && uiCount === 0;
      ctx.check(off, `Recording is off (${label})`, `${rec ? "recording present" : "no recording"} ${fakeDetail} recUi=${uiCount}`);
    };
    const playback = async (staff) => {
      await staff.drain();
      return staff.chunks;
    };
    const callerPhrase = config.CALLERS.caller_a.phrase;
    const mayaMarker = config.STAFF.maya.marker;
    const luisMarker = config.STAFF.luis.marker;
    const mayaId = config.STAFF.maya.agentId;
    const luisId = config.STAFF.luis.agentId;

    let ccid = null;
    let callId = null;
    try {
      // Feature switch must be on for this run.
      const firstState = await ctx.appState(maya);
      const transfersOn = firstState.transfersEnabled === true && firstState.switches?.transfers === true;
      ctx.check(transfersOn, "Transfers are on in the app", `transfersEnabled=${firstState.transfersEnabled} switch=${firstState.switches?.transfers}`);
      if (!transfersOn) throw new Error("transfers are off; run with COPY_TRANSFERS=1 (CC_TRANSFERS=1)");

      for (const [staff, id, label] of [[maya, mayaId, "Maya"], [luis, luisId, "Luis"]]) {
        if (ctx.copy) {
          await staff.setAvailability("Available");
          await ctx.waitFor(async () => {
            const st = await ctx.appState(staff);
            return (st.snapshot?.agents || []).find((a) => a.id === id)?.status === "Available";
          }, { timeoutMs: 20000, intervalMs: 150, label: `${label} Available on screen` });
        }
      }

      // 1. Incoming call to Maya.
      const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
      ccid = placed.callControlId;
      let call = null;
      const offeredToMaya = async () => {
        const st = await ctx.appState(maya);
        call = (st.snapshot?.calls || []).find((c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM);
        return call && ["queued", "agent_ringing"].includes(call.state) && (call.offered_agent_id === mayaId || call.agent_id === mayaId);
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
      ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
      await pressTimed("Answer→Connected on screen", () => maya.answer(), async () => {
        call = await readCall(maya, call.id, (c) => c.state === "bridged" && Boolean(c.connected_at));
      }, "call bar Connected and bridged");
      callId = call.id;
      ctx.check(call.agent_id === mayaId, "Maya owns the answered call", `agent_id=${call.agent_id}`);
      await recordingOff("connected", call, ccid);

      // 2. Maya starts Talk first with Luis.
      await btn(maya, /^Transfer$/).waitFor({ state: "visible", timeout: 8000 });
      await btn(maya, /^Transfer$/).click();
      const luisRadio = maya.page.getByRole("radio", { name: /Luis Ortega/ }).first();
      await luisRadio.waitFor({ state: "visible", timeout: 8000 });
      await ctx.waitFor(async () => luisRadio.isEnabled().catch(() => false), { timeoutMs: 15000, intervalMs: 150, label: "Luis is selectable in the transfer list" });
      await luisRadio.check();
      await pressTimed("Talk first→Asking Luis", () => btn(maya, /^Talk first$/).click(), async () => {
        call = await readCall(maya, callId, (c) => c.transfer?.kind === "talk_first" && c.transfer?.state === "offering" && c.transfer?.target?.id === luisId);
      }, "transfer offer saved", 15000);
      ctx.check(call.agent_id === mayaId, "Maya still owns the call while Luis is offered it");

      // Luis answers the private talk offer.
      await luis.waitForOffer({ timeoutMs: ctx.local ? 8000 : 60000 });
      ctx.check(await luis.offerVisible(), "Luis sees the transfer offer");
      await pressTimed("Luis Answer→private talk", () => luis.answer(), async () => {
        call = await readCall(maya, callId, (c) => c.transfer?.state === "consulting");
      }, "transfer consulting state", 20000);
      await btn(maya, /^Bring .+ in$/).waitFor({ state: "visible", timeout: 8000 });
      await btn(luis, /^Leave$/).waitFor({ state: "visible", timeout: 8000 });
      ctx.check(await maya.page.getByText(/Private talk with Luis Ortega/).first().isVisible().catch(() => false), "Maya's screen shows private talk with Luis");
      ctx.check(await luis.page.getByText(/Private talk with Maya Chen/).first().isVisible().catch(() => false), "Luis's screen shows private talk with Maya");
      await recordingOff("private talk", call, ccid);

      // Private talk: caller hears hold music and neither staff marker.
      const roomBeforePrivate = await ctx.relayRoom(callId).catch(() => null);
      const privFrom = Date.now() + settleMs;
      const privTo = privFrom + audioMs;
      await ctx.waitFor(async () => Date.now() >= privTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "private talk audio window" });
      windows.private = { fromMs: privFrom, toMs: privTo };
      const roomDuringPrivate = await ctx.relayRoom(callId).catch(() => null);
      if (roomBeforePrivate && roomDuringPrivate) {
        const delta = holdFramesOf(roomDuringPrivate) - holdFramesOf(roomBeforePrivate);
        ctx.note("private talk hold tone frames", { before: holdFramesOf(roomBeforePrivate), after: holdFramesOf(roomDuringPrivate) });
        ctx.check(delta > 5, "Private talk sends hold music to the caller", `frames=${delta}`);
      }
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(ccid);
        const frames = det.frames.filter((f) => f.t >= privFrom && f.t <= privTo);
        const toneFrames = frames.filter((f) => times.isHoldTone(f.pcmu)).length;
        ctx.check(frames.length > 50, "Caller leg keeps receiving audio during private talk", `frames=${frames.length}`);
        ctx.check(toneFrames > 15, "Caller hears 440 Hz hold music during private talk", `toneFrames=${toneFrames}`);
        ctx.check(checks.isAudible(checks.framesLoudness(det.frames, { fromMs: privFrom, toMs: privTo })), "Caller audio is audible during private talk");
        const tx = checks.transcribeFramesWindow(det.frames, privFrom, privTo);
        ctx.details.privateCallerTx = { text: tx.text.slice(0, 200), ok: tx.ok };
        ctx.check(tx.ok, "Caller hold audio transcribed", tx.error || "");
        ctx.check(!checks.markerHits(tx.text, mayaMarker).ok, "Caller does not hear Maya during private talk", `heard: ${tx.text.slice(0, 120)}`);
        ctx.check(!checks.markerHits(tx.text, luisMarker).ok, "Caller does not hear Luis during private talk", `heard: ${tx.text.slice(0, 120)}`);
      } else {
        await ctx.verifyCallerQuiet({ staffKey: "maya", fromMs: privFrom, toMs: privTo, timeoutMs: 12000 });
        await ctx.verifyCallerQuiet({ staffKey: "luis", fromMs: privFrom, toMs: privTo, timeoutMs: 12000 });
      }
      // Maya and Luis hear each other privately, not the caller.
      const mayaPriv = checks.analyzePlaybackWindow(await playback(maya), privFrom, privTo);
      const luisPriv = checks.analyzePlaybackWindow(await playback(luis), privFrom, privTo);
      ctx.details.privateTalk = {
        maya: { text: mayaPriv.text.slice(0, 200), loud: mayaPriv.loudness.maxDb },
        luis: { text: luisPriv.text.slice(0, 200), loud: luisPriv.loudness.maxDb },
      };
      ctx.check(mayaPriv.transcriptOk && checks.markerHits(mayaPriv.text, luisMarker).ok, "Maya hears Luis in private talk", `heard: ${mayaPriv.text.slice(0, 120)}`);
      ctx.check(luisPriv.transcriptOk && checks.markerHits(luisPriv.text, mayaMarker).ok, "Luis hears Maya in private talk", `heard: ${luisPriv.text.slice(0, 120)}`);
      ctx.check(!checks.markerHits(mayaPriv.text, callerPhrase).ok && !checks.markerHits(luisPriv.text, callerPhrase).ok, "Neither staff hears the caller during private talk");

      // 3. Maya presses Bring <caller> in; all three hear each other.
      await pressTimed("Bring in→all three live", () => btn(maya, /^Bring .+ in$/).click(), async () => {
        call = await readCall(maya, callId, (c) => c.state === "bridged" && !c.transfer && !c.joining && (c.parts || []).filter((p) => p.ended_at == null).length >= 2);
      }, "Maya and Luis have open parts, caller off hold", 20000);
      ctx.check(call.agent_id === mayaId, "Maya still owns the three-way call", `agent_id=${call.agent_id}`);
      await btn(maya, /^Leave$/).waitFor({ state: "visible", timeout: 8000 });
      await btn(luis, /^Leave$/).waitFor({ state: "visible", timeout: 8000 });
      await recordingOff("three-way", call, ccid);
      const relayMuted = async (agentId, want) => {
        await ctx.waitFor(async () => {
          const room = await ctx.relayRoom(callId);
          const row = (room?.browsers || []).find((b) => b.user === agentId);
          return Boolean(row && row.open && Boolean(row.muted) === want);
        }, { timeoutMs: 5000, intervalMs: 120, label: `${agentId} relay muted=${want}` });
      };
      const toggleMute = async (staff, on) => {
        const from = on ? /^Mute$/ : /^Unmute$/;
        const to = on ? /^Unmute$/ : /^Mute$/;
        await staff.page.getByRole("button", { name: from }).first().click();
        await staff.page.getByRole("button", { name: to }).first().waitFor({ state: "visible", timeout: 5000 });
      };
      const waitWindow = async (fromMs, ms) => {
        const toMs = fromMs + ms;
        await ctx.waitFor(async () => Date.now() >= toMs, { timeoutMs: ms + 8000, intervalMs: 200, label: "three-way audio window" });
        return toMs;
      };

      // All three are connected; audio reaches everyone. To keep the spoken
      // markers clear while proving every pair hears every other pair, one
      // staff person is muted at a time (the other pair and the caller stay
      // live together). Private talk above already proved Maya<->Luis.
      const allFrom = Date.now() + settleMs;
      const allTo = await waitWindow(allFrom, 2500);
      windows.all = { fromMs: allFrom, toMs: allTo };
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(ccid);
        ctx.check(checks.isAudible(checks.framesLoudness(det.frames, { fromMs: allFrom, toMs: allTo })), "Caller hears audio in three-way");
      }
      const mayaAll = checks.analyzePlaybackWindow(await playback(maya), allFrom, allTo);
      const luisAll = checks.analyzePlaybackWindow(await playback(luis), allFrom, allTo);
      ctx.check(checks.isAudible(mayaAll.loudness), "Maya hears audio in three-way", `maxDb=${mayaAll.loudness.maxDb}`);
      ctx.check(checks.isAudible(luisAll.loudness), "Luis hears audio in three-way", `maxDb=${luisAll.loudness.maxDb}`);

      // Luis muted: caller and Maya still hear each other; Luis's marker is absent.
      await toggleMute(luis, true);
      await relayMuted(luisId, true);
      const isoMayaFrom = Date.now() + settleMs;
      const isoMayaTo = await waitWindow(isoMayaFrom, audioMs);
      windows.isoMaya = { fromMs: isoMayaFrom, toMs: isoMayaTo };
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(ccid);
        const tx = checks.transcribeFramesWindow(det.frames, isoMayaFrom, isoMayaTo);
        const loud = checks.framesLoudness(det.frames, { fromMs: isoMayaFrom, toMs: isoMayaTo });
        ctx.details.threeWayCallerMaya = { text: tx.text.slice(0, 200), ok: tx.ok, loud: loud.maxDb };
        ctx.check(tx.ok, "Three-way caller audio transcribed with Luis muted", tx.error || "");
        ctx.check(checks.isAudible(loud), "Caller hears audio with Luis muted", `maxDb=${loud.maxDb}`);
        ctx.check(checks.markerHits(tx.text, mayaMarker).ok, "Caller hears Maya in three-way", `heard: ${tx.text.slice(0, 160)}`);
        ctx.check(!checks.markerHits(tx.text, luisMarker).ok, "Caller does not hear muted Luis in three-way", `heard: ${tx.text.slice(0, 160)}`);
      } else {
        await ctx.verifyCallerHeard({ staffKey: "maya", fromMs: isoMayaFrom, toMs: isoMayaTo, timeoutMs: 30000, ccid });
        await ctx.verifyCallerQuiet({ staffKey: "luis", fromMs: isoMayaFrom, toMs: isoMayaTo, timeoutMs: 8000 });
      }
      const mayaWithCaller = checks.analyzePlaybackWindow(await playback(maya), isoMayaFrom, isoMayaTo);
      ctx.details.threeWayMaya = { text: mayaWithCaller.text.slice(0, 200), loud: mayaWithCaller.loudness.maxDb };
      ctx.check(checks.isAudible(mayaWithCaller.loudness), "Maya hears audio with Luis muted", `maxDb=${mayaWithCaller.loudness.maxDb}`);
      ctx.check(mayaWithCaller.transcriptOk && checks.markerHits(mayaWithCaller.text, callerPhrase).ok, "Maya hears the caller in three-way", `heard: ${mayaWithCaller.text.slice(0, 160)}`);
      ctx.check(!checks.markerHits(mayaWithCaller.text, luisMarker).ok, "Maya does not hear muted Luis in three-way", `heard: ${mayaWithCaller.text.slice(0, 160)}`);
      await toggleMute(luis, false);
      await relayMuted(luisId, false);

      // Maya muted: caller and Luis still hear each other; Maya's marker is absent.
      await toggleMute(maya, true);
      await relayMuted(mayaId, true);
      const isoLuisFrom = Date.now() + settleMs + 400;
      const isoLuisTo = await waitWindow(isoLuisFrom, audioMs);
      windows.isoLuis = { fromMs: isoLuisFrom, toMs: isoLuisTo };
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(ccid);
        const tx = checks.transcribeFramesWindow(det.frames, isoLuisFrom, isoLuisTo);
        const loud = checks.framesLoudness(det.frames, { fromMs: isoLuisFrom, toMs: isoLuisTo });
        ctx.details.threeWayCallerLuis = { text: tx.text.slice(0, 200), ok: tx.ok, loud: loud.maxDb };
        ctx.check(tx.ok, "Three-way caller audio transcribed with Maya muted", tx.error || "");
        ctx.check(checks.isAudible(loud), "Caller hears audio with Maya muted", `maxDb=${loud.maxDb}`);
        ctx.check(checks.markerHits(tx.text, luisMarker).ok, "Caller hears Luis in three-way", `heard: ${tx.text.slice(0, 160)}`);
        ctx.check(!checks.markerHits(tx.text, mayaMarker).ok, "Caller does not hear muted Maya in three-way", `heard: ${tx.text.slice(0, 160)}`);
      } else {
        await ctx.verifyCallerHeard({ staffKey: "luis", fromMs: isoLuisFrom, toMs: isoLuisTo, timeoutMs: 30000, ccid });
        await ctx.verifyCallerQuiet({ staffKey: "maya", fromMs: isoLuisFrom, toMs: isoLuisTo, timeoutMs: 8000 });
      }
      const luisWithCaller = checks.analyzePlaybackWindow(await playback(luis), isoLuisFrom, isoLuisTo);
      ctx.details.threeWayLuis = { text: luisWithCaller.text.slice(0, 200), loud: luisWithCaller.loudness.maxDb };
      ctx.check(checks.isAudible(luisWithCaller.loudness), "Luis hears audio with Maya muted", `maxDb=${luisWithCaller.loudness.maxDb}`);
      ctx.check(luisWithCaller.transcriptOk && checks.markerHits(luisWithCaller.text, callerPhrase).ok, "Luis hears the caller in three-way", `heard: ${luisWithCaller.text.slice(0, 160)}`);
      ctx.check(!checks.markerHits(luisWithCaller.text, mayaMarker).ok, "Luis does not hear muted Maya in three-way", `heard: ${luisWithCaller.text.slice(0, 160)}`);
      await toggleMute(maya, false);
      await relayMuted(mayaId, false);
      call = await readCall(maya, callId, (c) => c.state === "bridged" && !c.transfer && (c.parts || []).filter((p) => p.ended_at == null).length >= 2);
      ctx.check(call.agent_id === mayaId, "All three stay live together after the checks", `agent_id=${call.agent_id}`);

      // 4. Maya leaves; Luis owns the call with the caller.
      await pressTimed("Maya Leave→Luis owns call", () => btn(maya, /^Leave$/).click(), async () => {
        call = await readCall(maya, callId, (c) => c.agent_id === luisId && (c.parts || []).some((p) => p.agent_id === mayaId && p.ended_at != null));
      }, "owner changed to Luis, Maya part ended", 20000);
      await ctx.waitFor(async () => {
        const room = await ctx.relayRoom(callId).catch(() => null);
        const row = (room?.browsers || []).find((b) => b.user === mayaId);
        return !row || row.open === false;
      }, { timeoutMs: 10000, intervalMs: 150, label: "Maya's browser audio socket closed after Leave" });
      ctx.check(true, "Maya's browser audio socket closed after Leave");
      await maya.waitForWrapUp({ timeoutMs: 12000 });
      call = await readCall(maya, callId, (c) => c.state !== "ended" && c.agent_id === luisId);
      const mayaPart = (call.parts || []).find((p) => p.agent_id === mayaId);
      ctx.check(mayaPart?.end_reason === "handed_off" && mayaPart?.preset === "Passed to Luis Ortega", "Maya's part shows handed off to Luis", JSON.stringify({ end_reason: mayaPart?.end_reason, preset: mayaPart?.preset }));
      ctx.check((call.parts || []).some((p) => p.agent_id === luisId && p.ended_at == null), "Luis has an open part and the caller stays on the line");
      await recordingOff("after Maya leaves", call, ccid);
      await pressTimed("Maya Finish wrap-up", () => maya.finishWrapUp({ outcome: "Transferred", notes: "Copy test: Talk first then bring everyone in; Maya handed over. Fictional data only." }), async () => {
        call = await readCall(maya, callId, (c) => (c.parts || []).some((p) => p.agent_id === mayaId && p.outcome === "Transferred"));
      }, "Maya outcome Transferred saved", 12000);

      // Luis and caller go on with sound both ways.
      const luisFrom = Date.now() + settleMs;
      const luisTo = luisFrom + audioMs;
      await ctx.waitFor(async () => Date.now() >= luisTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "Luis and caller audio window" });
      windows.luis = { fromMs: luisFrom, toMs: luisTo };
      ctx.details.luisSound = await ctx.verifySound({
        staff: luis, ccid, staffKey: "luis", callerKey: "caller_a",
        fromMs: luisFrom, toMs: luisTo, timeoutMs: ctx.local ? 8000 : 30000,
      });
      if (!ctx.local) await ctx.verifyCallerHeard({ staffKey: "luis", fromMs: luisFrom, toMs: luisTo, timeoutMs: 30000, ccid });

      // 5. Luis hangs up; both wrap-ups done.
      await pressTimed("Luis Hang up→wrap-up", () => luis.hangUp(), async () => {
        call = await readCall(luis, callId, (c) => c.state === "ended" && Boolean(c.ends_at || c.ended_at) && (c.parts || []).some((p) => p.agent_id === luisId && p.ended_at != null));
      }, "call ended and Luis part closed", 15000);
      await luis.waitForWrapUp({ timeoutMs: 12000 });
      await recordingOff("ended", call, ccid);
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(ccid);
        ctx.check(det?.summary?.ended === true && det?.summary?.endedBy === "staff", "Caller leg ended by Luis hanging up", `ended=${det?.summary?.ended} by=${det?.summary?.endedBy}`);
      }
      await pressTimed("Luis Finish wrap-up", () => luis.finishWrapUp({ outcome: "Resolved", notes: "Copy test: took the call from Maya and finished it. Fictional data only." }), async () => {
        call = await readCall(luis, callId, (c) => c.disposition === "Resolved" && (c.parts || []).some((p) => p.agent_id === luisId && p.outcome === "Resolved"));
      }, "Luis outcome Resolved saved and final result Resolved", 12000);

      // Recording still off, and History holds the call for both people.
      const finished = await maya.page.evaluate(async (since) => {
        const r = await fetch("/api/calls/finished?since=" + encodeURIComponent(since), { cache: "no-store" });
        return r.ok ? r.json() : { calls: [] };
      }, new Date(ctx.startedAt - 60000).toISOString()).catch(() => ({ calls: [] }));
      const hist = (finished.calls || []).find((c) => c.id === callId) || null;
      if (!hist) {
        await ctx.waitFor(async () => {
          const got = await maya.page.evaluate(async (since) => {
            const r = await fetch("/api/calls/finished?since=" + encodeURIComponent(since), { cache: "no-store" });
            return r.ok ? r.json() : { calls: [] };
          }, new Date(ctx.startedAt - 60000).toISOString()).catch(() => ({ calls: [] }));
          return (got.calls || []).some((c) => c.id === callId && c.disposition === "Resolved" && (c.parts || []).some((p) => p.agent_id === mayaId && p.outcome === "Transferred") && (c.parts || []).some((p) => p.agent_id === luisId && p.outcome === "Resolved"));
        }, { timeoutMs: 25000, intervalMs: 300, label: "History record with both outcomes" });
      }
      const st = await ctx.appState(maya);
      const record = (st.snapshot?.calls || []).find((c) => c.id === callId) || null;
      ctx.details.history = record
        ? {
            id: record.id, state: record.state, disposition: record.disposition,
            parts: (record.parts || []).map((p) => ({ agent_id: p.agent_id, outcome: p.outcome, end_reason: p.end_reason, preset: p.preset })),
            recording: record.recording ?? null,
          }
        : null;
      ctx.check(Boolean(record), "Call is in History");
      ctx.check(record?.state === "ended" && record?.disposition === "Resolved", "History record is ended with final result Resolved", `state=${record?.state} disposition=${record?.disposition}`);
      const isMayaPart = (record?.parts || []).find((p) => p.agent_id === mayaId);
      const isLuisPart = (record?.parts || []).find((p) => p.agent_id === luisId);
      ctx.check(isMayaPart?.outcome === "Transferred", "History shows Maya's outcome Transferred", `outcome=${isMayaPart?.outcome}`);
      ctx.check(isLuisPart?.outcome === "Resolved", "History shows Luis's outcome Resolved", `outcome=${isLuisPart?.outcome}`);
      await recordingOff("History", record, ccid);
      let mayaAgent = null;
      let luisAgent = null;
      await ctx.waitFor(async () => {
        const [afterMaya, afterLuis] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
        mayaAgent = (afterMaya.snapshot?.agents || []).find((a) => a.id === mayaId) || null;
        luisAgent = (afterLuis.snapshot?.agents || []).find((a) => a.id === luisId) || null;
        return mayaAgent?.status === "Available" && luisAgent?.status === "Available";
      }, { timeoutMs: 15000, intervalMs: 200, label: "Maya and Luis Available after wrap-up" });
      ctx.check(mayaAgent?.status === "Available", "Maya is Available after wrap-up", `status=${mayaAgent?.status}`);
      ctx.check(luisAgent?.status === "Available", "Luis is Available after wrap-up", `status=${luisAgent?.status}`);

      ctx.details.delay = await ctx.delayReport([maya, luis], { roomIds: [callId] });
      const secretsMaya = await ctx.browserSecrets(maya);
      const secretsLuis = await ctx.browserSecrets(luis);
      ctx.details.browserTokens = { maya: secretsMaya, luis: secretsLuis };
      ctx.check(secretsMaya.ok && secretsLuis.ok, "No Telnyx key or reusable token in browser storage", [...secretsMaya.problems, ...secretsLuis.problems].join("; "));

      const clean = await ctx.noOpenLines({ staffs: [maya, luis] });
      ctx.details.cleanEnd = clean;
      ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
      const room = await ctx.relayRoom(callId);
      ctx.details.relayRoom = room;
      if (ctx.local) {
        ctx.check(room?.ended === true, "Relay room ended");
        ctx.check((room?.browsers || []).every((b) => !b.open), "Browser audio sockets closed");
      }
    } finally {
      await times.saveTimesEvidence(ctx, recorder, {
        id: "talk-then-all",
        prefix: "talk-then-all",
        caveats: ["Press times are click to the expected screen/state on this local fake-Telnyx rehearsal; live copy timings come from the same recorder."],
        extra: {
          callId,
          windows,
          history: ctx.details.history || null,
        },
      });
    }
  },
});
