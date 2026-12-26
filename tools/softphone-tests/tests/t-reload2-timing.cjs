// Reload-2s timing test (real app, real relay, real Chrome, strict autoplay):
// every HTTP request is delayed 50 ms to mimic hosted round trips. A reload
// must show Return to call without ever connecting; while it waits, state,
// token, relay socket and worklets are prepared without a click, and the
// microphone stays off until the click. The click to first caller frame and
// first staff playback must both stay under 400 ms.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const audio = require("../audio.cjs");
const { decodePlayback } = require("../staff-browser.cjs");
const { sleep } = config;

const REQUEST_DELAY_MS = 50;
const SOUND_LIMIT_MS = 400;
const RETURN_MS = 8000;

async function cdpEval(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: false,
    userGesture: false,
  });
  if (r.exceptionDetails) return null;
  return r.result ? r.result.value : null;
}

function readPhoneState(cdp) {
  return cdpEval(
    cdp,
    `(() => {
      const chip = document.querySelector(".sp-chip");
      const panel = document.querySelector(".sp-panel");
      const btn = panel ? panel.querySelector("button.sp-action") : null;
      return {
        at: Date.now(),
        status: chip ? chip.getAttribute("data-status") : null,
        panel: panel ? panel.getAttribute("data-status") : null,
        action: btn ? (btn.textContent || "").trim() : null,
        ready: Boolean(btn && !btn.disabled && /Return to call/i.test((btn.textContent || "").trim())),
        active: Boolean(navigator.userActivation && navigator.userActivation.isActive),
        ever: Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive),
      };
    })()`,
  );
}

function rmsDb(samples) {
  let power = 0;
  for (let i = 0; i < samples.length; i += 1) power += samples[i] * samples[i];
  const rms = samples.length ? Math.sqrt(power / samples.length) : 0;
  return rms > 1e-9 ? 20 * Math.log10(rms) : -120;
}

function audibleFrameDb(frame) {
  return rmsDb(audio.pcmuToFloat(frame.pcmu));
}

async function placeAndAnswer(ctx, staff, cdp, caller = "caller_a") {
  const placed = await ctx.placeInbound({ caller, from: config.CALLER_FROM });
  const ccid = placed.callControlId;
  let call = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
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
    { timeoutMs: 15000, intervalMs: 100, label: "incoming call offered to Maya" },
  );
  await staff.waitForOffer({ timeoutMs: 6000 });
  await staff.answer();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
      call = st.snapshot.calls.find((c) => c.id === call.id);
      return call && call.state === "bridged" && Boolean(call.connected_at);
    },
    { timeoutMs: 15000, intervalMs: 100, label: "call bridged after Answer" },
  );
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const s = await readPhoneState(cdp);
    if (s && s.status === "connected") break;
    await sleep(25);
  }
  return { ccid, callId: call.id, connectedAt: call.connected_at };
}

async function hangUpAndWrap(ctx, staff, callId) {
  let call = null;
  await staff.hangUp();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
      call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.state === "ended";
    },
    { timeoutMs: 12000, intervalMs: 100, label: "call ended after staff Hang up" },
  );
  await staff.waitForWrapUp({ timeoutMs: 12000 });
  await staff.finishWrapUp({ outcome: "Resolved", notes: "Reload timing test. Fictional data only." });
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(staff);
      call = st.snapshot.calls.find((c) => c.id === callId);
      return call && call.disposition === "Resolved";
    },
    { timeoutMs: 10000, intervalMs: 100, label: "wrap-up saved" },
  );
}

const TRACE_SCRIPT = `
(() => {
  try {
    window.__trace = [];
    const T = (kind, info) => {
      try {
        window.__trace.push(Object.assign({ at: Date.now(), kind }, info || {}));
      } catch {}
    };
    document.addEventListener("click", (event) => {
      const target = event.target && event.target.closest ? event.target.closest(".sp-panel button.sp-action") : null;
      if (target) T("click", { text: String(target.textContent || "").trim().slice(0, 40) });
    }, true);
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const method = (init && init.method) || "GET";
      let body = "";
      try { body = init && init.body ? String(init.body).slice(0, 100) : ""; } catch {}
      const id = window.__trace.length + ":" + Math.random().toString(36).slice(2, 7);
      T("fetch-start", { id, url, method, body });
      const p = origFetch(input, init);
      p.then((res) => T("fetch-end", { id, url, method, status: res.status }), (e) => T("fetch-fail", { id, url, err: String(e && e.message) }));
      return p;
    };
    const OrigWS = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      T("ws-open-request", { url: String(url).slice(0, 140) });
      const ws = new OrigWS(url, protocols);
      ws.addEventListener("open", () => T("ws-open", { url: String(url).slice(0, 140) }));
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") {
          if (!window.__wsFirstBinary) {
            window.__wsFirstBinary = true;
            T("ws-first-binary", { bytes: ev.data && ev.data.byteLength ? ev.data.byteLength : (ev.data && ev.data.size) || 0 });
          }
        }
      });
      ws.addEventListener("close", (ev) => T("ws-close", { code: ev.code, reason: ev.reason }));
      return ws;
    };
    window.WebSocket.prototype = OrigWS.prototype;
    Object.assign(window.WebSocket, OrigWS);
    const OrigAC = window.AudioContext;
    if (OrigAC) {
      window.AudioContext = function (...args) {
        const ctx = new OrigAC(...args);
        T("audio-context-new", { state: ctx.state });
        const origResume = ctx.resume.bind(ctx);
        ctx.resume = function (...a) {
          T("audio-context-resume-call", { state: ctx.state });
          const p = origResume(...a);
          if (p && p.then) p.then(() => T("audio-context-resume-resolved", { state: ctx.state }), (e) => T("audio-context-resume-fail", { err: String(e) }));
          return p;
        };
        return ctx;
      };
      window.AudioContext.prototype = OrigAC.prototype;
    }
    const OrigWP = window.AudioWorklet && window.AudioWorklet.prototype;
    if (OrigWP && OrigWP.addModule) {
      const origAdd = OrigWP.addModule;
      OrigWP.addModule = function (url, ...a) {
        T("worklet-add-start", { url: String(url) });
        const p = origAdd.call(this, url, ...a);
        if (p && p.then) p.then(() => T("worklet-add-end", { url: String(url) }), (e) => T("worklet-add-fail", { url: String(url), err: String(e) }));
        return p;
      };
    }
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      const origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = function (c) {
        T("gum-start");
        const p = origGum(c);
        if (p && p.then) p.then((s) => T("gum-end", { tracks: s.getTracks().length }), (e) => T("gum-fail", { err: String(e && e.name) }));
        return p;
      };
    }
    const OrigAWN = window.AudioWorkletNode;
    if (OrigAWN) {
      window.AudioWorkletNode = function (ctx, name, ...a) {
        T("worklet-node-new", { name });
        return new OrigAWN(ctx, name, ...a);
      };
      window.AudioWorkletNode.prototype = OrigAWN.prototype;
    }
  } catch {}
})();
`;

runTest({
  id: "reload2-timing",
  maxSeconds: 180,
  async run(ctx) {
    if (!ctx.local) throw new Error("reload2-timing is a local-only rehearsal");
    const maya = await ctx.launchStaff("maya", { allowAutoplay: false });
    const mic = await maya.enableMic();
    ctx.check(
      mic.ready,
      "Maya's microphone is ready (strict autoplay policy)",
      mic.blocked ? "blocked" : mic.timeout ? "timeout" : "",
    );
    const savedMic = await maya.page.evaluate(() => localStorage.getItem("cc-softphone-mic-granted"));
    ctx.check(savedMic === "1", "Browser remembers the microphone was allowed", String(savedMic));

    const cdp = await maya.context.newCDPSession(maya.page);
    const first = await placeAndAnswer(ctx, maya, cdp, "caller_a");

    // 50 ms on every HTTP request: static assets, worklet modules and API.
    await maya.context.addInitScript({ content: TRACE_SCRIPT });
    await maya.context.route("**/*", async (route) => {
      await sleep(REQUEST_DELAY_MS);
      await route.continue().catch(() => {});
    });

    await maya.drain();
    const reloadAt = Date.now();
    await maya.page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    const timeline = [];
    let lastStatus = null;
    let readyState = null;
    const reloadDeadline = reloadAt + RETURN_MS;
    while (Date.now() < reloadDeadline) {
      const s = await readPhoneState(cdp);
      if (s && s.status !== lastStatus) {
        lastStatus = s.status;
        timeline.push({
          at: s.at - reloadAt,
          status: s.status,
          panel: s.panel,
          action: s.action,
          ready: s.ready,
        });
      }
      if (s && s.status === "return" && !s.panel) {
        // Open the phone panel with a script click, not a user gesture.
        await cdpEval(
          cdp,
          `(() => { const chip = document.querySelector(".sp-chip"); if (chip) chip.click(); return true; })()`,
        );
        await sleep(25);
        continue;
      }
      if (s && s.status === "return" && s.panel === "return" && s.ready) {
        readyState = s;
        break;
      }
      await sleep(25);
    }
    ctx.check(Boolean(readyState), "Reloaded page shows Return to call with no click");
    if (!readyState) throw new Error("no Return to call state after reload");
    ctx.check(
      !timeline.some((item) => item.status === "connected"),
      "Reloaded page without a click never shows connected",
      JSON.stringify(timeline),
    );
    ctx.check(
      readyState.ever === false && readyState.active === false,
      "No user activation existed before Return to call was pressed",
      `active=${readyState.active} ever=${readyState.ever}`,
    );

    // Wait for the prewarm to finish (token + relay socket joined) without
    // any click; no fixed delay, just the observable socket-open event.
    let preClickTrace = [];
    const prewarmDeadline = Date.now() + 6000;
    while (Date.now() < prewarmDeadline) {
      // Read via CDP with userGesture:false; Playwright page.evaluate would
      // grant user activation and defeat the strict-autoplay check.
      preClickTrace = (await cdpEval(cdp, "window.__trace || []")) || [];
      if (preClickTrace.some((item) => item.kind === "ws-open")) break;
      await sleep(20);
    }
    const wsOpenBeforeClick = preClickTrace.find((item) => item.kind === "ws-open");
    ctx.check(
      Boolean(wsOpenBeforeClick),
      "Relay socket was opened before the click with no user activation",
      wsOpenBeforeClick ? `${wsOpenBeforeClick.at - reloadAt} ms after reload` : "missing",
    );
    const preRec = await cdpEval(
      cdp,
      `(() => (typeof window.__spRecTake === "function" ? window.__spRecTake() : []))()`,
    );
    const preClickPlayback = (Array.isArray(preRec) ? decodePlayback(preRec) : []).filter(
      (c) => c.t >= reloadAt,
    );
    const preClickAudible = preClickPlayback.filter((c) => rmsDb(c.samples) > checks.AUDIBLE_MIN_DB);
    ctx.check(
      !preClickAudible.length,
      "No caller sound reached staff before the click",
      `${preClickPlayback.length} chunks, ${preClickAudible.length} audible`,
    );
    const sBefore = await readPhoneState(cdp);
    ctx.check(
      sBefore && sBefore.status === "return" && sBefore.ever === false,
      "Phone is still Return to call with no page activation just before the click",
      sBefore ? `status=${sBefore.status} active=${sBefore.active} ever=${sBefore.ever}` : "missing",
    );

    const preTraceCount = preClickTrace.length;
    const clickAt = Date.now();
    await maya.page.locator(".sp-panel button.sp-action").first().click();
    let connectedAt = null;
    const connectDeadline = clickAt + 4000;
    while (Date.now() < connectDeadline) {
      const s = await readPhoneState(cdp);
      if (s && s.status === "connected") {
        connectedAt = s.at;
        break;
      }
      await sleep(10);
    }
    await sleep(Math.max(0, clickAt + 1200 - Date.now()));
    const trace = (await cdpEval(cdp, "window.__trace || []")) || [];
    const clickEvent = trace.slice(preTraceCount).find((item) => item.kind === "click");
    const actualClickAt = clickEvent ? clickEvent.at : clickAt;
    const connectedMs = connectedAt == null ? null : connectedAt - actualClickAt;
    ctx.note("Return to call click to connected", { clickAt, actualClickAt, connectedAt, connectedMs });
    ctx.check(
      connectedAt != null && connectedMs < 1000,
      "Return to call click shows connected within 1 s",
      connectedMs == null ? "timeout" : `${connectedMs} ms`,
    );

    await maya.drain();
    const details = await ctx.fakeCallDetails(first.ccid);
    const frames = details.frames.filter((f) => f.t >= actualClickAt).slice(0, 40);
    const firstFrameAt = frames.length ? Math.min(...frames.map((f) => f.t)) : null;
    const audibleFrames = frames.filter((f) => audibleFrameDb(f) > checks.AUDIBLE_MIN_DB);
    const firstAudibleFrameAt = audibleFrames.length
      ? Math.min(...audibleFrames.map((f) => f.t))
      : null;
    const playback = maya.chunks.filter((c) => c.t >= actualClickAt);
    const firstPlaybackAt = playback.length ? Math.min(...playback.map((c) => c.t)) : null;
    const audiblePlayback = playback.filter((c) => rmsDb(c.samples) > checks.AUDIBLE_MIN_DB);
    const firstAudiblePlaybackAt = audiblePlayback.length
      ? Math.min(...audiblePlayback.map((c) => c.t))
      : null;
    const firstFrameMs = firstFrameAt == null ? null : firstFrameAt - actualClickAt;
    const firstPlaybackMs = firstPlaybackAt == null ? null : firstPlaybackAt - actualClickAt;
    const firstAudiblePlaybackMs =
      firstAudiblePlaybackAt == null ? null : firstAudiblePlaybackAt - actualClickAt;
    const firstAudibleFrameMs =
      firstAudibleFrameAt == null ? null : firstAudibleFrameAt - actualClickAt;

    const relTrace = trace.slice(preTraceCount).map((e) => ({
      t: e.at - actualClickAt,
      kind: e.kind,
      url: e.url ? e.url.replace(/^https?:\/\/[^/]+/, "").slice(0, 80) : undefined,
      method: e.method,
      body: e.body,
      state: e.state,
      name: e.name,
      status: e.status,
      err: e.err,
    }));
    ctx.note("preload trace before click", {
      events: preClickTrace.filter((e) => ["fetch-end", "ws-open-request", "ws-open", "worklet-add-end", "audio-context-new", "click"].includes(e.kind)).map((e) => ({
        t: e.at - reloadAt,
        kind: e.kind,
        url: e.url ? e.url.replace(/^https?:\/\/[^/]+/, "").slice(0, 80) : undefined,
        method: e.method,
        body: e.body,
        state: e.state,
      })),
    });
    ctx.note("trace after click", relTrace);
    ctx.note("reload timing", {
      reloadAt,
      clickAt: actualClickAt,
      requestDelayMs: REQUEST_DELAY_MS,
      connectedMs,
      firstFrameMs,
      firstAudibleFrameMs,
      firstPlaybackMs,
      firstAudiblePlaybackMs,
      framesAfterClick: frames.length,
      audibleFrames: audibleFrames.length,
      playbackChunks: playback.length,
      audiblePlaybackChunks: audiblePlayback.length,
    });
    ctx.check(
      firstFrameMs != null && firstFrameMs < SOUND_LIMIT_MS,
      "Click to first caller sound frame is under 400 ms",
      firstFrameMs == null ? "no frame" : `${firstFrameMs} ms`,
    );
    ctx.check(
      firstAudibleFrameMs != null && firstAudibleFrameMs < SOUND_LIMIT_MS,
      "Click to first audible caller frame is under 400 ms",
      firstAudibleFrameMs == null ? "no audible frame" : `${firstAudibleFrameMs} ms`,
    );
    ctx.check(
      firstAudiblePlaybackMs != null && firstAudiblePlaybackMs < SOUND_LIMIT_MS,
      "Click to first caller sound heard by staff is under 400 ms",
      firstAudiblePlaybackMs == null
        ? `no audible playback (first chunk ${firstPlaybackMs})`
        : `${firstAudiblePlaybackMs} ms (first chunk ${firstPlaybackMs})`,
    );

    await maya.context.unroute("**/*");
    await hangUpAndWrap(ctx, maya, first.callId);
  },
});
