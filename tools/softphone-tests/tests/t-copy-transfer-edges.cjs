// Copy test: two calls for the transfer edges. Call 1: Maya answers, starts
// Talk first with Luis, goes back so the caller is with Maya again, then a
// second Talk first is declined by Luis and the caller returns to Maya.
// Call 2: Maya sends the caller to Luis from the private talk, and the caller
// hangs up while Luis has the call. Checks spoken marker words, History
// records, recording off, wrap-up for each person, no open lines. Two calls.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const times = require("./t-times.cjs");

const LOCAL_AUDIO_MS = 4500;
const LIVE_AUDIO_MS = 12000;
const LOCAL_PRIVATE_MS = 5000;
const LIVE_PRIVATE_MS = 10000;
const SETTLE_MS = 500;

function holdFramesOf(room) {
  return Number(room?.stats?.holdFramesSent ?? room?.metrics?.holdFramesSent ?? room?.metrics?.holdToneFrames ?? room?.holdToneFrames ?? 0);
}

runTest({
  id: "transfer-edges",
  calls: 2,
  waves: 2,
  maxSeconds: 300,
  async run(ctx) {
    const recorder = times.createTimingRecorder();
    const windows = (ctx.details.windows = {});
    const audioMs = ctx.local ? LOCAL_AUDIO_MS : LIVE_AUDIO_MS;
    const privateMs = ctx.local ? LOCAL_PRIVATE_MS : LIVE_PRIVATE_MS;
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
    const pressTimed = async (name, action, waitFn, detail = "") => {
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
      if (ctx.local && ccid) {
        const details = await ctx.fakeCallDetails(ccid);
        const commands = (await ctx.fakeCalls())?.commands || [];
        const recCmds = commands.filter((c) => c.action === "record_start" || c.action === "record_stop");
        fakeOk = details?.summary?.recordingId === null && recCmds.length === 0;
        fakeDetail = `recordingId=${details?.summary?.recordingId ?? "none"} commands=${recCmds.length}`;
      }
      const rec = callObj?.recording ?? null;
      let uiCount = 0;
      for (const staff of [maya, luis]) {
        uiCount += await staff.page.locator(".rec-state").count().catch(() => 0);
      }
      const off = !rec && fakeOk && uiCount === 0;
      ctx.check(off, `Recording is off (${label})`, `${rec ? "recording present" : "no recording"} ${fakeDetail} recUi=${uiCount}`);
    };
    const playback = async (staff) => {
      await staff.drain();
      return staff.chunks;
    };
    const callerHeardText = async (sound, staffKey, fromMs, toMs, ccid) => {
      if (ctx.local) return sound?.callerHeard?.text || "";
      const heard = await ctx.verifyCallerHeard({ staffKey, fromMs, toMs, timeoutMs: 30000, ccid });
      return heard?.text || "";
    };
    const historyRecord = async (callId, predicate, label) => {
      const since = new Date(ctx.startedAt - 60000).toISOString();
      const fetchFinished = async () => {
        const got = await maya.page.evaluate(async (s) => {
          const r = await fetch("/api/calls/finished?since=" + encodeURIComponent(s), { cache: "no-store" });
          return r.ok ? r.json() : { calls: [] };
        }, since).catch(() => ({ calls: [] }));
        return got?.calls || [];
      };
      let found = null;
      await ctx.waitFor(async () => {
        const calls = await fetchFinished();
        found = calls.find((c) => c.id === callId) || null;
        return Boolean(found && (!predicate || predicate(found)));
      }, { timeoutMs: 25000, intervalMs: 300, label });
      return found;
    };
    const ensureAvailable = async (staff, id, label) => {
      if (!ctx.copy) return;
      await staff.setAvailability("Available");
      await ctx.waitFor(async () => {
        const st = await ctx.appState(staff);
        return (st.snapshot?.agents || []).find((a) => a.id === id)?.status === "Available";
      }, { timeoutMs: 20000, intervalMs: 150, label: `${label} Available on screen` });
    };
    const callerPhrase = config.CALLERS.caller_a.phrase;
    const mayaMarker = config.STAFF.maya.marker;
    const luisMarker = config.STAFF.luis.marker;
    const mayaId = config.STAFF.maya.agentId;
    const luisId = config.STAFF.luis.agentId;

    let c1 = null;
    let c2 = null;
    try {
      // Feature switch must be on for this run.
      const firstState = await ctx.appState(maya);
      const transfersOn = firstState.transfersEnabled === true && firstState.switches?.transfers === true;
      ctx.check(transfersOn, "Transfers are on in the app", `transfersEnabled=${firstState.transfersEnabled} switch=${firstState.switches?.transfers}`);
      if (!transfersOn) throw new Error("transfers are off; run with COPY_TRANSFERS=1 (CC_TRANSFERS=1)");

      for (const [staff, id, label] of [[maya, mayaId, "Maya"], [luis, luisId, "Luis"]]) {
        await ensureAvailable(staff, id, label);
      }

      const placeIncomingToMaya = async ({ label, excludeIds = [] }) => {
        const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
        const ccid = placed.callControlId;
        let call = null;
        const offeredToMaya = async () => {
          const st = await ctx.appState(maya);
          call = (st.snapshot?.calls || []).find((c) => c.direction === "inbound" && c.caller_number === config.CALLER_FROM && !excludeIds.includes(c.id) && c.state !== "ended");
          return call && ["queued", "agent_ringing"].includes(call.state) && (call.offered_agent_id === mayaId || call.agent_id === mayaId);
        };
        try {
          await ctx.waitFor(offeredToMaya, { timeoutMs: ctx.local ? 15000 : 20000, label: `${label}: incoming call offered to Maya` });
        } catch (firstError) {
          if (ctx.local) throw firstError;
          await ctx.sendCallerDtmf(ccid, "1");
          ctx.note(`script pressed 1 on the ${label} caller leg`, { afterMs: 20000 });
          await ctx.waitFor(offeredToMaya, { timeoutMs: 45000, label: `${label}: incoming call offered to Maya after script pressed 1` });
        }
        await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
        ctx.check(await maya.offerVisible(), `Incoming call rings in Maya's browser (${label})`);
        await pressTimed(`${label} Answer→Connected on screen`, () => maya.answer(), async () => {
          call = await readCall(maya, call.id, (c) => c.state === "bridged" && Boolean(c.connected_at));
        }, "call bar Connected and bridged");
        ctx.check(call.agent_id === mayaId, `Maya owns the answered incoming call (${label})`, `agent_id=${call.agent_id}`);
        await recordingOff(`${label} connected`, call, ccid);
        return { ccid, callId: call.id, call };
      };

      const startTalkFirst = async (label, callId) => {
        await btn(maya, /^Transfer$/).waitFor({ state: "visible", timeout: 8000 });
        await btn(maya, /^Transfer$/).click();
        const luisRadio = maya.page.getByRole("radio", { name: /Luis Ortega/ }).first();
        await luisRadio.waitFor({ state: "visible", timeout: 8000 });
        await ctx.waitFor(async () => luisRadio.isEnabled().catch(() => false), { timeoutMs: 15000, intervalMs: 150, label: `${label}: Luis is selectable in the transfer list` });
        await luisRadio.check();
        let call = null;
        await pressTimed(`${label} Talk first→Asking Luis`, () => btn(maya, /^Talk first$/).click(), async () => {
          call = await readCall(maya, callId, (c) => c.transfer?.kind === "talk_first" && c.transfer?.state === "offering" && c.transfer?.target?.id === luisId);
        }, "transfer offer saved");
        ctx.check(call.agent_id === mayaId, `${label}: Maya still owns the call while Luis is offered it`);
        return call;
      };

      const luisAnswersTalkFirst = async (label, callId) => {
        await luis.waitForOffer({ timeoutMs: ctx.local ? 8000 : 60000 });
        ctx.check(await luis.offerVisible(), `${label}: Luis sees the Talk first offer`);
        let call = null;
        await pressTimed(`${label} Luis Answer→private talk`, () => luis.answer(), async () => {
          call = await readCall(maya, callId, (c) => c.transfer?.state === "consulting");
        }, "transfer consulting state");
        await btn(maya, /^Go back to /).waitFor({ state: "visible", timeout: 8000 });
        ctx.check(await maya.page.getByText(/Private talk with Luis Ortega/).first().isVisible().catch(() => false), `${label}: Maya's screen shows private talk with Luis`);
        ctx.check(await luis.page.getByText(/Private talk with Maya Chen/).first().isVisible().catch(() => false), `${label}: Luis's screen shows private talk with Maya`);
        await recordingOff(`${label} private talk`, call, ccidForCall(callId));
        return call;
      };

      const ccidForCall = (callId) => {
        if (c1 && callId === c1.callId) return c1.ccid;
        if (c2 && callId === c2.callId) return c2.ccid;
        return null;
      };

      // ================= Call 1 =================
      c1 = await placeIncomingToMaya({ label: "Call 1" });
      await startTalkFirst("Call 1", c1.callId);
      let call = await luisAnswersTalkFirst("Call 1", c1.callId);
      await btn(maya, /^Bring .+ in$/).waitFor({ state: "visible", timeout: 8000 });
      await btn(luis, /^Leave$/).waitFor({ state: "visible", timeout: 8000 });
      await recordingOff("Call 1 private talk ready", call, c1.ccid);

      // Call 1 private talk: caller hears hold music and neither marker; Maya
      // and Luis hear each other privately.
      const roomBeforePrivate1 = await ctx.relayRoom(c1.callId).catch(() => null);
      const priv1From = Date.now() + settleMs;
      const priv1To = priv1From + privateMs;
      await ctx.waitFor(async () => Date.now() >= priv1To, { timeoutMs: privateMs + 8000, intervalMs: 200, label: "Call 1 private talk audio window" });
      windows.call1Private = { fromMs: priv1From, toMs: priv1To };
      const roomDuringPrivate1 = await ctx.relayRoom(c1.callId).catch(() => null);
      if (roomBeforePrivate1 && roomDuringPrivate1) {
        const delta = holdFramesOf(roomDuringPrivate1) - holdFramesOf(roomBeforePrivate1);
        ctx.check(delta > 5, "Call 1 private talk sends hold music to the caller", `frames=${delta}`);
      }
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(c1.ccid);
        const frames = det.frames.filter((f) => f.t >= priv1From && f.t <= priv1To);
        const toneFrames = frames.filter((f) => times.isHoldTone(f.pcmu)).length;
        ctx.check(frames.length > 50, "Call 1 caller leg keeps receiving audio during private talk", `frames=${frames.length}`);
        ctx.check(toneFrames > 15, "Call 1 caller hears 440 Hz hold music during private talk", `toneFrames=${toneFrames}`);
        ctx.check(checks.isAudible(checks.framesLoudness(det.frames, { fromMs: priv1From, toMs: priv1To })), "Call 1 caller audio is audible during private talk");
        const tx = checks.transcribeFramesWindow(det.frames, priv1From, priv1To);
        ctx.details.call1PrivateCallerTx = { text: tx.text.slice(0, 200), ok: tx.ok };
        ctx.check(tx.ok, "Call 1 private talk hold audio transcribed", tx.error || "");
        ctx.check(!checks.markerHits(tx.text, mayaMarker).ok, "Call 1 caller does not hear Maya during private talk", `heard: ${tx.text.slice(0, 120)}`);
        ctx.check(!checks.markerHits(tx.text, luisMarker).ok, "Call 1 caller does not hear Luis during private talk", `heard: ${tx.text.slice(0, 120)}`);
      } else {
        await ctx.verifyCallerQuiet({ staffKey: "maya", fromMs: priv1From, toMs: priv1To, timeoutMs: 12000 });
        await ctx.verifyCallerQuiet({ staffKey: "luis", fromMs: priv1From, toMs: priv1To, timeoutMs: 12000 });
      }
      const mayaPriv1 = checks.analyzePlaybackWindow(await playback(maya), priv1From, priv1To);
      const luisPriv1 = checks.analyzePlaybackWindow(await playback(luis), priv1From, priv1To);
      ctx.details.call1Private = {
        maya: { text: mayaPriv1.text.slice(0, 200), loud: mayaPriv1.loudness.maxDb },
        luis: { text: luisPriv1.text.slice(0, 200), loud: luisPriv1.loudness.maxDb },
      };
      ctx.check(mayaPriv1.transcriptOk && checks.markerHits(mayaPriv1.text, luisMarker).ok, "Call 1 Maya hears Luis in private talk", `heard: ${mayaPriv1.text.slice(0, 120)}`);
      ctx.check(luisPriv1.transcriptOk && checks.markerHits(luisPriv1.text, mayaMarker).ok, "Call 1 Luis hears Maya in private talk", `heard: ${luisPriv1.text.slice(0, 120)}`);
      ctx.check(!checks.markerHits(mayaPriv1.text, callerPhrase).ok && !checks.markerHits(luisPriv1.text, callerPhrase).ok, "Call 1 neither staff hears the caller during private talk");

      // Go back: caller back with Maya; Luis is closed and released.
      await pressTimed("Call 1 Go back→caller back with Maya", () => btn(maya, /^Go back to /).click(), async () => {
        call = await readCall(maya, c1.callId, (c) => c.agent_id === mayaId && c.state === "bridged" && !c.transfer && !c.joining && !(Array.isArray(c.gate_staff) && c.gate_staff.length));
      }, "transfer cleared, gate opened, Maya owns the bridged call", 20000);
      ctx.check(call.agent_id === mayaId, "Call 1 Go back leaves Maya owning the call", `agent_id=${call.agent_id}`);
      ctx.check(!(call.parts || []).some((p) => p.agent_id === luisId && p.ended_at == null), "Call 1 Luis has no open part after Go back");
      await ctx.waitFor(async () => {
        const room = await ctx.relayRoom(c1.callId).catch(() => null);
        const row = (room?.browsers || []).find((b) => b.user === luisId);
        return !row || row.open === false;
      }, { timeoutMs: 10000, intervalMs: 150, label: "Luis's browser audio socket closed after Go back" });
      ctx.check(true, "Luis's browser audio socket closed after Go back");
      await ctx.waitFor(async () => {
        const st = await ctx.appState(luis);
        return (st.snapshot?.agents || []).find((a) => a.id === luisId)?.status === "Available";
      }, { timeoutMs: 15000, intervalMs: 150, label: "Luis Available after Go back" });
      ctx.check(true, "Luis is Available after Go back");
      ctx.check(!(await luis.offerVisible()), "Luis no longer sees a transfer offer after Go back");
      await recordingOff("Call 1 after Go back", call, c1.ccid);

      const goBackFrom = Date.now() + settleMs;
      const goBackTo = goBackFrom + audioMs;
      await ctx.waitFor(async () => Date.now() >= goBackTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "Call 1 Go back audio window" });
      windows.call1GoBack = { fromMs: goBackFrom, toMs: goBackTo };
      const goBackSound = await ctx.verifySound({
        staff: maya, ccid: c1.ccid, staffKey: "maya", callerKey: "caller_a",
        fromMs: goBackFrom, toMs: goBackTo, timeoutMs: ctx.local ? 8000 : 30000,
      });
      ctx.details.call1GoBackSound = goBackSound;
      const goBackCallerText = await callerHeardText(goBackSound, "maya", goBackFrom, goBackTo, c1.ccid);
      ctx.check(!checks.markerHits(goBackCallerText, luisMarker).ok, "Call 1 caller does not hear Luis after Go back", `heard: ${goBackCallerText.slice(0, 120)}`);

      // Second Talk first on call 1; Luis declines and the caller returns to Maya.
      await startTalkFirst("Call 1 second", c1.callId);
      await luis.waitForOffer({ timeoutMs: ctx.local ? 8000 : 60000 });
      ctx.check(await luis.offerVisible(), "Call 1 second Talk first: Luis sees the transfer offer");
      ctx.check(await luis.page.getByText(/Transfer from Maya Chen/).first().isVisible().catch(() => false), "Call 1 second Talk first: Luis's screen shows the offer from Maya");
      await pressTimed("Call 1 second Luis Decline→caller back with Maya", () => luis.decline(), async () => {
        call = await readCall(maya, c1.callId, (c) => c.agent_id === mayaId && c.state === "held" && !c.transfer && !c.joining);
      }, "declined transfer cleared, call held by Maya", 15000);
      ctx.check(call.agent_id === mayaId, "Call 1 decline leaves Maya owning the call", `agent_id=${call.agent_id}`);
      ctx.check((call.parts || []).some((p) => p.agent_id === mayaId && p.ended_at == null), "Call 1 Maya still has an open part after decline");
      ctx.check(!(call.parts || []).some((p) => p.agent_id === luisId && p.ended_at == null), "Call 1 Luis has no open part after declining");
      await ctx.waitFor(async () => {
        const st = await ctx.appState(luis);
        return (st.snapshot?.agents || []).find((a) => a.id === luisId)?.status === "Available";
      }, { timeoutMs: 15000, intervalMs: 150, label: "Luis Available after declining" });
      ctx.check(true, "Luis is Available after declining");
      ctx.check(!(await luis.offerVisible()), "Luis no longer sees the declined transfer offer");
      await btn(maya, /^Resume$/).waitFor({ state: "visible", timeout: 8000 });
      ctx.check(true, "Maya's screen shows Resume after the declined transfer");
      await pressTimed("Call 1 Resume→Connected with Maya", () => btn(maya, /^Resume$/).click(), async () => {
        call = await readCall(maya, c1.callId, (c) => c.agent_id === mayaId && c.state === "bridged" && !c.transfer);
      }, "call bridged back with Maya", 12000);
      await recordingOff("Call 1 after decline", call, c1.ccid);

      const resumeFrom = Date.now() + settleMs;
      const resumeTo = resumeFrom + audioMs;
      await ctx.waitFor(async () => Date.now() >= resumeTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "Call 1 back with Maya audio window" });
      windows.call1Resume = { fromMs: resumeFrom, toMs: resumeTo };
      const resumeSound = await ctx.verifySound({
        staff: maya, ccid: c1.ccid, staffKey: "maya", callerKey: "caller_a",
        fromMs: resumeFrom, toMs: resumeTo, timeoutMs: ctx.local ? 8000 : 30000,
      });
      ctx.details.call1ResumeSound = resumeSound;
      const resumeCallerText = await callerHeardText(resumeSound, "maya", resumeFrom, resumeTo, c1.ccid);
      ctx.check(!checks.markerHits(resumeCallerText, luisMarker).ok, "Call 1 caller hears only Maya after decline", `heard: ${resumeCallerText.slice(0, 120)}`);

      // Maya hangs up call 1 and finishes wrap-up.
      await pressTimed("Call 1 Hang up→wrap-up", () => maya.hangUp(), async () => {
        call = await readCall(maya, c1.callId, (c) => c.state === "ended" && Boolean(c.ends_at || c.ended_at) && (c.parts || []).some((p) => p.agent_id === mayaId && p.ended_at != null));
      }, "call ended and Maya part closed", 15000);
      await maya.waitForWrapUp({ timeoutMs: 12000 });
      await recordingOff("Call 1 ended", call, c1.ccid);
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(c1.ccid);
        ctx.check(det?.summary?.ended === true && det?.summary?.endedBy === "staff", "Call 1 ended by Maya hanging up", `ended=${det?.summary?.ended} by=${det?.summary?.endedBy}`);
      }
      await pressTimed("Call 1 Maya Finish wrap-up", () => maya.finishWrapUp({ outcome: "Resolved", notes: "Copy test: Go back then declined transfer on call 1. Fictional data only." }), async () => {
        call = await readCall(maya, c1.callId, (c) => c.disposition === "Resolved" && (c.parts || []).some((p) => p.agent_id === mayaId && p.outcome === "Resolved"));
      }, "call 1 Resolved and Maya outcome saved", 12000);
      const hist1 = await historyRecord(c1.callId, (rec) => rec.state === "ended" && rec.disposition === "Resolved" && (rec.parts || []).some((p) => p.agent_id === mayaId && p.outcome === "Resolved"), "Call 1 History record");
      const rec1 = (await ctx.appState(maya)).snapshot?.calls?.find((c) => c.id === c1.callId) || null;
      ctx.details.history = ctx.details.history || {};
      ctx.details.history.call1 = rec1
        ? {
            id: rec1.id, state: rec1.state, disposition: rec1.disposition,
            parts: (rec1.parts || []).map((p) => ({ agent_id: p.agent_id, outcome: p.outcome, end_reason: p.end_reason, preset: p.preset })),
            recording: rec1.recording ?? null,
          }
        : null;
      ctx.check(Boolean(hist1 && rec1), "Call 1 is in History");
      ctx.check(rec1?.state === "ended" && rec1?.disposition === "Resolved", "Call 1 History record is ended with final result Resolved", `state=${rec1?.state} disposition=${rec1?.disposition}`);
      const rec1Maya = (rec1?.parts || []).find((p) => p.agent_id === mayaId);
      ctx.check(rec1Maya?.outcome === "Resolved", "Call 1 History shows Maya's outcome Resolved", `outcome=${rec1Maya?.outcome}`);
      ctx.check(!(rec1?.parts || []).some((p) => p.agent_id === luisId), "Call 1 History has no part for Luis after Go back and decline");
      await recordingOff("Call 1 History", rec1, c1.ccid);
      await ctx.waitFor(async () => {
        const st = await ctx.appState(maya);
        return (st.snapshot?.agents || []).find((a) => a.id === mayaId)?.status === "Available";
      }, { timeoutMs: 15000, intervalMs: 150, label: "Maya Available after call 1 wrap-up" });
      ctx.check(true, "Maya is Available after call 1 wrap-up");

      // ================= Call 2 =================
      c2 = await placeIncomingToMaya({ label: "Call 2", excludeIds: [c1.callId] });
      await startTalkFirst("Call 2", c2.callId);
      call = await luisAnswersTalkFirst("Call 2", c2.callId);
      await btn(maya, /^Send to Luis$/).waitFor({ state: "visible", timeout: 8000 });
      await btn(luis, /^Leave$/).waitFor({ state: "visible", timeout: 8000 });
      await recordingOff("Call 2 private talk", call, c2.ccid);

      // Call 2 private talk: caller hears hold music while Maya and Luis talk.
      const roomBeforePrivate2 = await ctx.relayRoom(c2.callId).catch(() => null);
      const priv2From = Date.now() + settleMs;
      const priv2To = priv2From + (ctx.local ? 2500 : 8000);
      await ctx.waitFor(async () => Date.now() >= priv2To, { timeoutMs: priv2To - Date.now() + 8000, intervalMs: 200, label: "Call 2 private talk hold window" });
      windows.call2Private = { fromMs: priv2From, toMs: priv2To };
      const roomDuringPrivate2 = await ctx.relayRoom(c2.callId).catch(() => null);
      if (roomBeforePrivate2 && roomDuringPrivate2) {
        const delta = holdFramesOf(roomDuringPrivate2) - holdFramesOf(roomBeforePrivate2);
        ctx.check(delta > 5, "Call 2 private talk sends hold music to the caller", `frames=${delta}`);
      }
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(c2.ccid);
        const frames = det.frames.filter((f) => f.t >= priv2From && f.t <= priv2To);
        const toneFrames = frames.filter((f) => times.isHoldTone(f.pcmu)).length;
        ctx.check(frames.length > 50, "Call 2 caller leg keeps receiving audio during private talk", `frames=${frames.length}`);
        ctx.check(toneFrames > 15, "Call 2 caller hears 440 Hz hold music during private talk", `toneFrames=${toneFrames}`);
      }

      // Maya sends the caller to Luis from the private talk. Luis confirms
      // live, becomes owner, and Maya goes to wrap-up while Luis has the call.
      await pressTimed("Call 2 Send to Luis→Luis owns call", () => btn(maya, /^Send to Luis$/).click(), async () => {
        call = await readCall(luis, c2.callId, (c) => c.agent_id === luisId && c.state === "bridged" && !c.transfer && !c.joining && !(Array.isArray(c.gate_staff) && c.gate_staff.length) && (c.parts || []).some((p) => p.agent_id === luisId && p.ended_at == null) && (c.parts || []).some((p) => p.agent_id === mayaId && p.ended_at != null));
      }, "handover complete: Luis owns the live call, Maya part ended", 20000);
      ctx.check(call.agent_id === luisId, "Call 2 Send leaves Luis owning the call", `agent_id=${call.agent_id}`);
      const mayaC2Part = (call.parts || []).find((p) => p.agent_id === mayaId);
      ctx.check(mayaC2Part?.end_reason === "handed_off" && mayaC2Part?.preset === "Passed to Luis Ortega", "Call 2 Maya's part shows handed off to Luis", JSON.stringify({ end_reason: mayaC2Part?.end_reason, preset: mayaC2Part?.preset }));
      ctx.check((call.parts || []).some((p) => p.agent_id === luisId && p.ended_at == null), "Call 2 Luis has an open owner part");
      await ctx.waitFor(async () => {
        const room = await ctx.relayRoom(c2.callId).catch(() => null);
        const row = (room?.browsers || []).find((b) => b.user === mayaId);
        return !row || row.open === false;
      }, { timeoutMs: 10000, intervalMs: 150, label: "Maya's browser audio socket closed after Send" });
      ctx.check(true, "Maya's browser audio socket closed after Send");
      await maya.waitForWrapUp({ timeoutMs: 12000 });
      ctx.check(true, "Maya has wrap-up while Luis has the caller");
      await recordingOff("Call 2 after Send", call, c2.ccid);
      await pressTimed("Call 2 Maya Finish wrap-up", () => maya.finishWrapUp({ outcome: "Transferred", notes: "Copy test: sent the caller to Luis and wrapped up while Luis had the call. Fictional data only." }), async () => {
        call = await readCall(luis, c2.callId, (c) => c.state === "bridged" && c.agent_id === luisId && (c.parts || []).some((p) => p.agent_id === mayaId && p.outcome === "Transferred"));
      }, "Maya outcome Transferred saved while Luis keeps the call", 12000);
      ctx.check(call.state === "bridged" && call.agent_id === luisId, "Call 2 stays live with Luis after Maya wraps up", `state=${call.state} agent=${call.agent_id}`);
      await ctx.waitFor(async () => {
        const st = await ctx.appState(maya);
        return (st.snapshot?.agents || []).find((a) => a.id === mayaId)?.status === "Available";
      }, { timeoutMs: 15000, intervalMs: 150, label: "Maya Available after wrap-up while Luis has the call" });
      ctx.check(true, "Maya is Available after wrap-up while Luis still has the call");

      // Luis and caller hear each other; caller does not hear Maya.
      const sendFrom = Date.now() + settleMs;
      const sendTo = sendFrom + audioMs;
      await ctx.waitFor(async () => Date.now() >= sendTo, { timeoutMs: audioMs + 8000, intervalMs: 200, label: "Call 2 Luis and caller audio window" });
      windows.call2Send = { fromMs: sendFrom, toMs: sendTo };
      const sendSound = await ctx.verifySound({
        staff: luis, ccid: c2.ccid, staffKey: "luis", callerKey: "caller_a",
        fromMs: sendFrom, toMs: sendTo, timeoutMs: ctx.local ? 8000 : 30000,
      });
      ctx.details.call2SendSound = sendSound;
      const sendCallerText = await callerHeardText(sendSound, "luis", sendFrom, sendTo, c2.ccid);
      ctx.check(!checks.markerHits(sendCallerText, mayaMarker).ok, "Call 2 caller does not hear Maya after Send", `heard: ${sendCallerText.slice(0, 120)}`);
      await recordingOff("Luis has the call", call, c2.ccid);

      // Caller hangs up while Luis has the call.
      const hangupAt = Date.now();
      await ctx.callerHangup(c2.ccid);
      const ended = await readCall(luis, c2.callId, (c) => c.state === "ended" && Boolean(c.ends_at || c.ended_at) && (c.parts || []).some((p) => p.agent_id === luisId && p.ended_at != null), { timeoutMs: 15000 });
      recorder.record("Call 2 Caller hang up→ended", Date.now() - hangupAt, "call ended with Luis as owner");
      ctx.check(ended.agent_id === luisId, "Call 2 ended with Luis as the owner", `agent_id=${ended.agent_id}`);
      await luis.waitForWrapUp({ timeoutMs: 12000 });
      ctx.check(true, "Luis wrap-up is shown after the caller hangs up");
      await recordingOff("Call 2 ended", ended, c2.ccid);
      if (ctx.local) {
        const det = await ctx.fakeCallDetails(c2.ccid);
        ctx.check(det?.summary?.ended === true && det?.summary?.endedBy === "caller", "Call 2 ended by the caller hanging up", `ended=${det?.summary?.ended} by=${det?.summary?.endedBy}`);
      }
      await pressTimed("Call 2 Luis Finish wrap-up", () => luis.finishWrapUp({ outcome: "Resolved", notes: "Copy test: took the call from Maya; the caller hung up while I had it. Fictional data only." }), async () => {
        call = await readCall(luis, c2.callId, (c) => c.disposition === "Resolved" && (c.parts || []).some((p) => p.agent_id === luisId && p.outcome === "Resolved"));
      }, "Luis outcome Resolved saved and final result Resolved", 12000);

      const hist2 = await historyRecord(c2.callId, (rec) => rec.state === "ended" && rec.disposition === "Resolved" && (rec.parts || []).some((p) => p.agent_id === mayaId && p.outcome === "Transferred") && (rec.parts || []).some((p) => p.agent_id === luisId && p.outcome === "Resolved"), "Call 2 History record with both outcomes");
      const rec2 = ((await ctx.appState(maya)).snapshot?.calls || []).find((c) => c.id === c2.callId) || ((await ctx.appState(luis)).snapshot?.calls || []).find((c) => c.id === c2.callId) || null;
      ctx.details.history = ctx.details.history || {};
      ctx.details.history.call2 = rec2
        ? {
            id: rec2.id, state: rec2.state, disposition: rec2.disposition,
            parts: (rec2.parts || []).map((p) => ({ agent_id: p.agent_id, outcome: p.outcome, end_reason: p.end_reason, preset: p.preset })),
            recording: rec2.recording ?? null,
          }
        : null;
      ctx.check(Boolean(hist2 && rec2), "Call 2 is in History");
      ctx.check(rec2?.state === "ended" && rec2?.disposition === "Resolved", "Call 2 History record is ended with final result Resolved", `state=${rec2?.state} disposition=${rec2?.disposition}`);
      const rec2Maya = (rec2?.parts || []).find((p) => p.agent_id === mayaId);
      const rec2Luis = (rec2?.parts || []).find((p) => p.agent_id === luisId);
      ctx.check(rec2Maya?.outcome === "Transferred", "Call 2 History shows Maya's outcome Transferred", `outcome=${rec2Maya?.outcome}`);
      ctx.check(rec2Luis?.outcome === "Resolved", "Call 2 History shows Luis's outcome Resolved", `outcome=${rec2Luis?.outcome}`);
      await recordingOff("Call 2 History", rec2, c2.ccid);

      let mayaAgent = null;
      let luisAgent = null;
      await ctx.waitFor(async () => {
        const [afterMaya, afterLuis] = await Promise.all([ctx.appState(maya), ctx.appState(luis)]);
        mayaAgent = (afterMaya.snapshot?.agents || []).find((a) => a.id === mayaId) || null;
        luisAgent = (afterLuis.snapshot?.agents || []).find((a) => a.id === luisId) || null;
        return mayaAgent?.status === "Available" && luisAgent?.status === "Available";
      }, { timeoutMs: 15000, intervalMs: 200, label: "Maya and Luis Available after both calls" });
      ctx.check(mayaAgent?.status === "Available", "Maya is Available after both calls", `status=${mayaAgent?.status}`);
      ctx.check(luisAgent?.status === "Available", "Luis is Available after both calls", `status=${luisAgent?.status}`);

      ctx.details.delay = await ctx.delayReport([maya, luis], { roomIds: [c1.callId, c2.callId] });
      const secretsMaya = await ctx.browserSecrets(maya);
      const secretsLuis = await ctx.browserSecrets(luis);
      ctx.details.browserTokens = { maya: secretsMaya, luis: secretsLuis };
      ctx.check(secretsMaya.ok && secretsLuis.ok, "No Telnyx key or reusable token in browser storage", [...secretsMaya.problems, ...secretsLuis.problems].join("; "));

      const clean = await ctx.noOpenLines({ staffs: [maya, luis] });
      ctx.details.cleanEnd = clean;
      ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
      const room1 = await ctx.relayRoom(c1.callId).catch(() => null);
      const room2 = await ctx.relayRoom(c2.callId).catch(() => null);
      ctx.details.relayRooms = { call1: room1, call2: room2 };
      if (ctx.local) {
        ctx.check(room1?.ended === true, "Call 1 relay room ended");
        ctx.check(room2?.ended === true, "Call 2 relay room ended");
        ctx.check((room1?.browsers || []).every((b) => !b.open), "Call 1 browser audio sockets closed");
        ctx.check((room2?.browsers || []).every((b) => !b.open), "Call 2 browser audio sockets closed");
      }
    } finally {
      await times.saveTimesEvidence(ctx, recorder, {
        id: "transfer-edges",
        prefix: "transfer-edges",
        caveats: ["Press times are click to the expected screen/state on this local fake-Telnyx rehearsal; live copy timings come from the same recorder."],
        extra: {
          callIds: { call1: c1?.callId || null, call2: c2?.callId || null },
          windows,
          history: ctx.details.history || null,
        },
      });
    }
  },
});
