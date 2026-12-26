// Times: one timing run on the real page with real Chrome.
// Measures press-to-screen and press-to-sound timings for the softphone
// workflow, prints one table (count, median, slowest), saves JSON under the
// live evidence directory (or tools/softphone-tests/out or --out locally) and
// supports --compare <before.json> <after.json> (or --compare=a.json,b.json)
// without opening a browser or the live gate.
//
// Options: TIMES_ANSWER_AFTER_MS (default 0 = press Answer as soon as the
// ringing offer is ready; otherwise wait that long after the ringing offer
// shows, with separate action names so instant and person-like answers never
// mix) and TIMES_CALLS=n (n extra short incoming+outgoing call pairs in the
// same run; capped by the 30-call hard cap). JSON also records whether the
// ring-time stream was already started when Answer was pressed (null when the
// app state does not expose stream fields) and refused-then-retried Answer/Call
// presses. --summary a.json b.json ... prints one table over many JSON files.
//
// Default calls: 2 (one incoming +12028675302, one outgoing to +12028675302).
// Our own numbers only; never touches staff test or protected lines.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const audio = require("../audio.cjs");
const selectors = require("../selectors.cjs");
const { runTest } = require("../scenario.cjs");
const CALL_BUTTON_NAME = selectors.CALL_BUTTON_NAME;

const STATUS_TOGGLES = ["Away", "Available", "Away", "Available", "Away", "Available"];
const OUT_DIR = path.join(__dirname, "..", "out");
const DRAFT_SELECTOR = 'textarea[placeholder="Write what you discussed"]';

// ---------------------------------------------------------------- compare --
function summarizeSamples(samples) {
  const order = [];
  const map = new Map();
  for (const s of samples || []) {
    if (!s || typeof s.name !== "string") continue;
    if (!map.has(s.name)) {
      map.set(s.name, []);
      order.push(s.name);
    }
    map.get(s.name).push(s);
  }
  return order.map((name) => {
    const rows = map.get(name).filter((r) => Number.isFinite(r.ms));
    const st = checks.stats(rows.map((r) => r.ms));
    const note = rows.map((r) => r.detail).filter(Boolean)[0] || "";
    return { name, n: st.n, median: st.median, slowest: st.max, min: st.min, p95: st.p95, note };
  });
}

function parseCompareArgs() {
  const args = config.parseArgs();
  let files = [];
  if (typeof args.compare === "string") {
    files = args.compare.split(",").map((s) => s.trim()).filter(Boolean);
    if (files.length === 1 && args._.length) files.push(String(args._[0]));
  } else if (args.compare === true) {
    files = args._.slice(0, 2).map(String);
  }
  return files.length >= 2 ? files.slice(0, 2) : null;
}

function parseSummaryArgs() {
  const args = config.parseArgs();
  if (args.summary === undefined) return null;
  let files = [];
  if (typeof args.summary === "string") {
    files = args.summary.split(",").map((s) => s.trim()).filter(Boolean);
    for (const extra of args._) if (!files.includes(String(extra))) files.push(String(extra));
  } else if (args.summary === true) {
    files = args._.map(String);
  }
  return files;
}

function fmtMs(v) {
  return v == null || !Number.isFinite(v) ? "—" : Number(v).toFixed(1);
}

// --summary a.json b.json ...: one table over many times-style JSON files.
function runSummary(files) {
  if (!files || !files.length) {
    console.error("times --summary: give at least one JSON file");
    return 2;
  }
  const all = [];
  const sources = [];
  for (const file of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      const rows = Array.isArray(doc.times) ? doc.times : [];
      all.push(...rows);
      sources.push({ file, mode: doc.mode || "?", startedAt: doc.startedAt || "?", samples: rows.length });
    } catch (error) {
      console.error(`times --summary: could not read ${file}: ${String(error.message || error).slice(0, 180)}`);
      return 2;
    }
  }
  const summary = summarizeSamples(all);
  console.log(`Times summary — ${sources.length} file${sources.length === 1 ? "" : "s"}, all values in milliseconds`);
  for (const s of sources) console.log(`  ${s.file} [mode=${s.mode}, startedAt=${s.startedAt}, samples=${s.samples}]`);
  const wAction = 66;
  const header = "Action".padEnd(wAction) + "n".padStart(4) + "typical (median)".padStart(19) + "slowest".padStart(12);
  console.log("");
  console.log(header);
  console.log("-".repeat(header.length));
  for (const row of summary) {
    console.log(
      row.name.slice(0, wAction - 1).padEnd(wAction) +
        String(row.n).padStart(4) +
        fmtMs(row.median).padStart(19) +
        fmtMs(row.slowest).padStart(12),
    );
  }
  if (!summary.length) console.log("  (no timings found)");
  console.log("-".repeat(header.length));
  return 0;
}

function runCompare([beforeFile, afterFile]) {
  let before = null;
  let after = null;
  try {
    before = JSON.parse(fs.readFileSync(beforeFile, "utf8"));
    after = JSON.parse(fs.readFileSync(afterFile, "utf8"));
  } catch (error) {
    console.error("times --compare: could not read both JSON files: " + String(error.message || error).slice(0, 180));
    return 2;
  }
  const a = summarizeSamples(before.times || []);
  const b = summarizeSamples(after.times || []);
  const byName = new Map(b.map((r) => [r.name, r]));
  const names = [...new Set([...a.map((r) => r.name), ...b.map((r) => r.name)])];
  console.log("Times compare (all values in milliseconds)");
  console.log(
    `before: ${beforeFile} [mode=${before.mode || "?"}, startedAt=${before.startedAt || "?"}, durationMs=${before.durationMs ?? "?"}]`,
  );
  console.log(
    `after:  ${afterFile} [mode=${after.mode || "?"}, startedAt=${after.startedAt || "?"}, durationMs=${after.durationMs ?? "?"}]`,
  );
  const durDelta =
    Number.isFinite(before.durationMs) && Number.isFinite(after.durationMs) ? after.durationMs - before.durationMs : null;
  if (durDelta != null) console.log(`duration change: ${durDelta >= 0 ? "+" : ""}${durDelta} ms`);
  console.log("");
  const wName = 56;
  const header =
    "Timing".padEnd(wName) +
    "before n".padStart(9) +
    "before med".padStart(11) +
    "before slow".padStart(12) +
    "after n".padStart(8) +
    "after med".padStart(11) +
    "after slow".padStart(11) +
    "Δ median".padStart(10) +
    " " +
    "Δ %".padStart(7);
  console.log(header);
  console.log("-".repeat(header.length));
  for (const name of names) {
    const ra = a.find((r) => r.name === name) || null;
    const rb = byName.get(name) || null;
    const delta = ra && rb && ra.median != null && rb.median != null ? rb.median - ra.median : null;
    const pct = delta != null && ra.median > 0 ? (delta / ra.median) * 100 : null;
    const row =
      name.slice(0, wName - 1).padEnd(wName) +
      String(ra ? ra.n : "—").padStart(9) +
      fmtMs(ra?.median).padStart(11) +
      fmtMs(ra?.slowest).padStart(12) +
      String(rb ? rb.n : "—").padStart(8) +
      fmtMs(rb?.median).padStart(11) +
      fmtMs(rb?.slowest).padStart(11) +
      (delta == null ? "—" : (delta >= 0 ? "+" : "") + delta.toFixed(1)).padStart(10) +
      " " +
      (pct == null ? "—" : (pct >= 0 ? "+" : "") + pct.toFixed(0) + "%").padStart(7);
    console.log(row);
  }
  console.log("-".repeat(header.length));
  return 0;
}

// ---------------------------------------------------------- page helpers ---
async function installHelpers(page) {
  const callButtonSource = CALL_BUTTON_NAME.source;
  await page.evaluate((callButtonReSource) => {
    if (window.__timesHelpers) return true;
    const txt = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
    const btnByRe = (re) => [...document.querySelectorAll("button")].find((b) => re.test(txt(b)));
    const callButtonRe = new RegExp(callButtonReSource, "i");
    const progress = () => document.querySelector('div[role="status"].progress');
    const selectAvail = () => document.querySelector('select[aria-label="Availability" i]');
    const callbarStatus = () => txt(document.querySelector(".callbar [role='status']"));
    const chip = () => document.querySelector(".sp-chip");
    const dialInput = () => document.querySelector('input[aria-label="Phone number or contact"], input[aria-label="Contact or phone number"]');
    const check = (cond, arg) => {
      switch (cond) {
        case "availabilitySettled": {
          // Settled = server state applied (select shows the chosen value),
          // no pending progress bar, and the desk controls are usable again.
          const sel = selectAvail();
          if (!sel || sel.disabled || progress()) return false;
          if (sel.value !== arg) return false;
          if (arg === "Available") {
            const call = btnByRe(callButtonRe);
            return Boolean(call && !call.disabled);
          }
          // Away/Busy intentionally disables Call; the dial field and the
          // availability select themselves stay usable.
          const dial = dialInput();
          return Boolean(sel && !sel.disabled && dial);
        }
        case "availabilityNotice": {
          const sel = selectAvail();
          if (!sel || sel.disabled || progress()) return false;
          if (sel.value !== arg.target) return false;
          return (document.body.innerText || "").includes(arg.text);
        }
        case "statusMatches": {
          const s = callbarStatus();
          if (!s) return false;
          return arg.re ? new RegExp(arg.re, "i").test(s) : s === arg.text;
        }
        case "holdScreen": {
          const s = callbarStatus();
          const resume = btnByRe(/^Resume$/i);
          return /On hold/i.test(s) && Boolean(resume && !resume.disabled && resume.getAttribute("aria-busy") !== "true");
        }
        case "resumeScreen": {
          const s = callbarStatus();
          const hold = btnByRe(/^Hold$/i);
          return /Connected/i.test(s) && Boolean(hold && !hold.disabled);
        }
        case "muteScreen": {
          const b = btnByRe(/^Unmute$/i);
          return Boolean(b && b.getAttribute("aria-pressed") === "true");
        }
        case "unmutedScreen": {
          const b = btnByRe(/^Mute$/i);
          return Boolean(b && !b.disabled && b.getAttribute("aria-pressed") !== "true");
        }
        case "wrapReady": {
          // Wrap-up gone, idle call bar, Available selected and enabled, no
          // pending progress, dial field back and editable.
          const sel = selectAvail();
          if (!sel || sel.disabled || progress()) return false;
          if (sel.value !== "Available") return false;
          if (btnByRe(/^Finish wrap-up$/i)) return false;
          if (!document.querySelector(".callbar.idle")) return false;
          const dial = dialInput();
          return Boolean(dial && !dial.disabled);
        }
        case "chipStatus":
          return chip()?.getAttribute("data-status") === arg;
        default:
          return false;
      }
    };
    window.__timesHelpers = { check, txt, btnByRe, progress, selectAvail, callbarStatus, chip };
    return true;
  });
}

async function armPress(page, events = ["click"]) {
  await page.evaluate((eventTypes) => {
    try {
      if (typeof window.__timesOff === "function") window.__timesOff();
    } catch {}
    const state = { pressAt: null, pressEpoch: null, events: [] };
    window.__times = state;
    const handler = (e) => {
      const at = performance.now();
      const epoch = Date.now();
      state.pressAt = at;
      state.pressEpoch = epoch;
      state.events.push({
        type: e.type,
        at,
        tag: e.target && e.target.tagName,
        value: e.target && typeof e.target.value === "string" ? e.target.value : null,
      });
    };
    for (const type of eventTypes) document.addEventListener(type, handler, true);
    window.__timesOff = () => {
      for (const type of eventTypes) document.removeEventListener(type, handler, true);
    };
  }, events);
}

async function armWait(page, { condition, arg = null, timeoutMs = 15000 }) {
  await page.evaluate(
    ({ condition, arg, timeoutMs }) => {
      try {
        if (typeof window.__timesWaitStop === "function") window.__timesWaitStop();
      } catch {}
      const W = { readyAt: null, done: false, timeout: false, text: "" };
      window.__timesWait = W;
      const started = performance.now();
      let stopped = false;
      let obs = null;
      let timer = null;
      const finish = (timeout) => {
        if (stopped) return;
        stopped = true;
        W.timeout = Boolean(timeout);
        W.done = true;
        if (timer != null) clearTimeout(timer);
        if (obs) {
          try {
            obs.disconnect();
          } catch {}
        }
      };
      const inspect = () => {
        if (stopped) return;
        let ok = false;
        try {
          ok = Boolean(window.__timesHelpers && window.__timesHelpers.check(condition, arg));
        } catch {}
        if (ok) {
          W.readyAt = performance.now();
          try {
            W.text = window.__timesHelpers.callbarStatus();
          } catch {}
          finish(false);
          return;
        }
        if (performance.now() - started > timeoutMs) finish(true);
      };
      window.__timesWaitStop = () => finish(false);
      try {
        obs = new MutationObserver(inspect);
        obs.observe(document.documentElement, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
        });
      } catch {}
      const tick = () => {
        if (stopped) return;
        inspect();
        if (!stopped) timer = setTimeout(tick, 1);
      };
      tick();
    },
    { condition, arg, timeoutMs },
  );
}

// Arms the press recorder and the in-page waiter, performs the real click or
// change, then returns the in-page press-to-ready time (performance.now, so
// brief states like "Calling" are caught by the observer, not Node polling).
async function pressAndWait(page, { action, condition, arg = null, timeoutMs = 15000, events = ["click"] }) {
  await installHelpers(page);
  await armPress(page, events);
  await armWait(page, { condition, arg, timeoutMs });
  await action();
  const deadline = Date.now() + timeoutMs + 4000;
  while (Date.now() < deadline) {
    let res = null;
    try {
      res = await page.evaluate(() => {
        const W = window.__timesWait || {};
        const T = window.__times || {};
        if (!W.done) return null;
        return {
          done: true,
          timeout: Boolean(W.timeout),
          readyAt: W.readyAt,
          pressAt: T.pressAt,
          pressEpoch: T.pressEpoch,
          text: W.text || "",
        };
      });
    } catch {}
    if (res && res.done) {
      const ms =
        res.readyAt != null && res.pressAt != null ? Math.round((res.readyAt - res.pressAt) * 10) / 10 : null;
      return {
        ok: !res.timeout && ms != null && ms >= 0,
        ms,
        pressAt: res.pressAt,
        pressEpoch: res.pressEpoch,
        readyAt: res.readyAt,
        text: res.text,
        timeout: res.timeout,
      };
    }
    await config.sleep(5);
  }
  return { ok: false, ms: null, timeout: true, pressAt: null, pressEpoch: null, text: "" };
}

function firstAudiblePlaybackMs(chunks, afterMs) {
  let best = null;
  for (const c of chunks || []) {
    if (!c || !Number.isFinite(c.t) || !c.samples || !c.samples.length) continue;
    // Only chunks that start at/after the press count as "sound after the
    // press"; audio already in flight before the click (for example just
    // before Hold/Resume) must not report 0 ms.
    if (c.t < afterMs) continue;
    const durMs = (c.samples.length / c.rate) * 1000;
    if (c.t + durMs < afterMs) continue;
    const step = Math.max(1, Math.round(c.rate * 0.02));
    for (let i = 0; i < c.samples.length; i += step) {
      const start = Math.max(i, Math.floor(((afterMs - c.t) / 1000) * c.rate), 0);
      const end = Math.min(c.samples.length, start + step);
      if (start >= c.samples.length || end - start < 8) continue;
      let power = 0;
      for (let j = start; j < end; j += 1) power += c.samples[j] * c.samples[j];
      const rms = Math.sqrt(power / (end - start));
      const db = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
      if (db > checks.AUDIBLE_MIN_DB) {
        const t = c.t + (start / c.rate) * 1000;
        if (best === null || t < best) best = t;
        break;
      }
    }
  }
  return best === null ? null : Math.max(best, afterMs);
}

async function waitAudible(ctx, staff, afterMs, { timeoutMs = 12000, label = "audible playback" } = {}) {
  let hit = null;
  await ctx.waitFor(
    async () => {
      await staff.drain();
      const t = firstAudiblePlaybackMs(staff.chunks, afterMs);
      if (t != null) {
        hit = t;
        return true;
      }
      return false;
    },
    { timeoutMs, intervalMs: 120, label },
  );
  return hit;
}

// First incoming caller frame that is audible (> AUDIBLE_MIN_DB) at the
// browser sound WebSocket, from the browser-tap per-frame db log. Same wall
// clock (page Date.now) as pressEpoch and the playback tap.
function firstAudibleSocketMs(wsLog, afterMs) {
  let best = null;
  for (const e of wsLog || []) {
    if (!e || !Number.isFinite(e.recvAt) || !Number.isFinite(e.db)) continue;
    if (e.recvAt < afterMs) continue;
    if (e.db > checks.AUDIBLE_MIN_DB && (best === null || e.recvAt < best)) best = e.recvAt;
  }
  return best;
}

// First incoming caller sound frame at the browser socket after the press,
// however quiet, from the browser-tap frame log. Used to tell "caller was
// silent" (frames arrive at once) from "nothing reached the browser".
function firstFrameSocketMs(wsLog, afterMs) {
  let best = null;
  for (const e of wsLog || []) {
    if (!e || !Number.isFinite(e.recvAt)) continue;
    if (e.recvAt < afterMs) continue;
    if (best === null || e.recvAt < best) best = e.recvAt;
  }
  return best;
}

// Longest stretch with no sound frame at all between the press and the first
// audible frame (both inclusive bounds on the frame timestamps).
function longestNoFrameBetween(wsLog, fromMs, toMs) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  const end = Math.max(fromMs, toMs);
  const frames = [];
  for (const e of wsLog || []) {
    if (!e || !Number.isFinite(e.recvAt)) continue;
    if (e.recvAt < fromMs || e.recvAt > end) continue;
    frames.push(e.recvAt);
  }
  frames.sort((a, b) => a - b);
  let cursor = fromMs;
  let longest = 0;
  for (const t of frames) {
    if (t > cursor) longest = Math.max(longest, t - cursor);
    if (t > cursor) cursor = t;
  }
  if (end > cursor) longest = Math.max(longest, end - cursor);
  return longest;
}

function round1(v) {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
}

async function captureSoundSplit(staff, pressEpoch, playedAt, { afterMs = pressEpoch - 20 } = {}) {
  await staff.drain().catch(() => {});
  const socketAt = firstAudibleSocketMs(staff.wsLog, afterMs);
  const firstFrameAt = firstFrameSocketMs(staff.wsLog, pressEpoch);
  const playedAtMs = Number.isFinite(playedAt) ? playedAt : null;
  const socketMs = socketAt != null ? Math.max(0, socketAt - pressEpoch) : null;
  const playedMs = playedAtMs != null ? Math.max(0, playedAtMs - pressEpoch) : null;
  const firstFrameMs = firstFrameAt != null ? Math.max(0, firstFrameAt - pressEpoch) : null;
  const longestNoFrameMs = socketAt != null ? longestNoFrameBetween(staff.wsLog, pressEpoch, socketAt) : null;
  return {
    pressAt: pressEpoch,
    socketAt,
    playedAt: playedAtMs,
    firstFrameAt,
    firstFrameMs: round1(firstFrameMs),
    longestNoFrameMs: round1(longestNoFrameMs),
    socketMs: round1(socketMs),
    playedMs: round1(playedMs),
    differenceMs: round1(socketAt != null && playedAtMs != null ? playedAtMs - socketAt : null),
  };
}

function formatSoundSplit(split) {
  if (!split) return "sound split unavailable";
  return `socket ${fmtMs(split.socketMs)} ms, played ${fmtMs(split.playedMs)} ms, played-socket ${fmtMs(split.differenceMs)} ms, first-frame ${fmtMs(split.firstFrameMs)} ms, longest-no-frame ${fmtMs(split.longestNoFrameMs)} ms`;
}

// Narrowband check for hold audio: the stand-in relay's 440 Hz tone and the
// real relay's hold tune notes.
const HOLD_FREQS = [440, 523.251, 587.33, 659.255, 783.991, 880, 1046.502, 1174.659];
function toneInfo(pcmu, freq = 440) {
  const x = audio.pcmuToFloat(pcmu);
  if (!x || !x.length) return { amp: 0, frac: 0, db: -120 };
  let re = 0;
  let im = 0;
  let power = 0;
  for (let i = 0; i < x.length; i += 1) {
    const w = (2 * Math.PI * freq * i) / 8000;
    re += x[i] * Math.cos(w);
    im += x[i] * Math.sin(w);
    power += x[i] * x[i];
  }
  const amp = (2 * Math.sqrt(re * re + im * im)) / x.length;
  const mean = power / x.length;
  const frac = mean > 1e-12 ? (amp * amp) / 2 / mean : 0;
  const db = mean > 1e-12 ? 20 * Math.log10(Math.sqrt(mean)) : -120;
  return { amp, frac, db };
}

function isHoldTone(pcmu) {
  for (const freq of HOLD_FREQS) {
    const info = toneInfo(pcmu, freq);
    const minAmp = freq === 440 ? 0.12 : 0.06;
    if (info.amp > minAmp && info.frac > 0.55 && info.db > -30) return true;
  }
  return false;
}

function isAudibleFrame(pcmu) {
  const x = audio.pcmuToFloat(pcmu);
  if (!x || !x.length) return false;
  let power = 0;
  for (let i = 0; i < x.length; i += 1) power += x[i] * x[i];
  const rms = Math.sqrt(power / x.length);
  const db = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
  return db > checks.AUDIBLE_MIN_DB;
}

// Read page state through raw CDP with userGesture false. Playwright's
// page.evaluate counts as a user gesture, which would let a reloaded page
// resume its AudioContext and skip the real "Return to call" prompt.
async function cdpEval(session, expression) {
  try {
    const r = await session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false });
    if (r.exceptionDetails) return null;
    return r.result ? r.result.value : null;
  } catch {
    return null;
  }
}

async function chipStatus(page) {
  try {
    const chip = page.locator(".sp-chip").first();
    if ((await chip.count()) === 0) return null;
    return await chip.getAttribute("data-status");
  } catch {
    return null;
  }
}

async function waitChip(ctx, page, wanted, timeoutMs = 12000) {
  let last = null;
  await ctx.waitFor(
    async () => {
      last = await chipStatus(page);
      return typeof wanted === "string" ? last === wanted : wanted.includes(last);
    },
    { timeoutMs, intervalMs: 30, label: `phone chip ${Array.isArray(wanted) ? wanted.join("/") : wanted}` },
  );
  return last;
}

// Automated Chrome often lets AudioContext resume after a reload because the
// old capture is still active; real browsers block sound until a click. Force
// the same post-reload block letter G simulated (resume() does not settle
// before user activation in this document) so the app's own "Return to call"
// (needsClick) path is exercised.
const AUTOPLAY_BLOCK = `(() => {
  try {
    if (window.top !== window) return;
    const Orig = window.AudioContext || window.webkitAudioContext;
    if (!Orig) return;
    const log = (window.__timesAuto = { patched: true, calls: [] });
    const origResume = Orig.prototype.resume;
    Orig.prototype.resume = function () {
      const ua = navigator.userActivation;
      log.calls.push({
        at: Math.round(performance.now() * 10) / 10,
        hasBeenActive: ua ? ua.hasBeenActive : null,
        isActive: ua ? ua.isActive : null,
        stateBefore: this.state,
      });
      if (ua && !ua.hasBeenActive && !ua.isActive) return new Promise(() => {});
      return origResume.apply(this, arguments);
    };
  } catch {}
})();`;

// After reload: wait for the "Return to call" panel action to become enabled
// and stay enabled for 150 ms (a brief early flicker before the auto-return
// attempt fails is not "usable"). Records ms from navigation start.
const RELOAD_WATCH = `(() => {
  try {
    if (window.top !== window) return;
    const S = window.__timesReload = { returnAt: null, connectedAt: null, panelAt: null, actionEnabledAt: null, log: [], clicks: 0 };
    const now = () => performance.now();
    const chipStatus = () => { const c = document.querySelector(".sp-chip"); return c ? c.getAttribute("data-status") : null; };
    let lastClick = -1000;
    let usableSince = null;
    const step = () => {
      const t = now();
      const st = chipStatus();
      if (st) {
        const last = S.log[S.log.length - 1];
        if (!last || last.status !== st) S.log.push({ at: Math.round(t * 10) / 10, status: st });
        if (st === "return" && S.returnAt == null) S.returnAt = t;
        if (st === "connected" && S.connectedAt == null) S.connectedAt = t;
      }
      if (st === "return" && !document.querySelector(".sp-panel") && t - lastClick > 60) {
        lastClick = t;
        S.clicks += 1;
        const chip = document.querySelector(".sp-chip");
        if (chip) { try { chip.click(); } catch {} }
      }
      const panel = document.querySelector(".sp-panel");
      let usable = false;
      if (panel && panel.getAttribute("data-status") === "return" && st === "return") {
        if (S.panelAt == null) S.panelAt = t;
        const btn = panel.querySelector("button.sp-action");
        usable = Boolean(btn && !btn.disabled && /Return to call/i.test((btn.textContent || "").trim()));
      }
      if (usable) {
        if (usableSince == null) usableSince = t;
        if (S.actionEnabledAt == null && t - usableSince >= 150) S.actionEnabledAt = usableSince;
      } else {
        usableSince = null;
      }
      // Keep watching until the phone actually reconnects (or the page goes
      // away); this keeps the Return to call panel open if a re-render closes
      // it during hydration, and lets the test click the real button.
      if (S.connectedAt == null) setTimeout(step, 2);
    };
    step();
  } catch {}
})();`;

function defaultOutPath(local, { prefix = "times", useEnv = true, outArg = null } = {}) {
  const args = config.parseArgs();
  let p = outArg || (useEnv && args.out && args.out !== true ? String(args.out) : useEnv ? process.env.SOFTPHONE_TIMES_OUT || "" : "");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fallback = local
    ? path.join(OUT_DIR, `${prefix}-${stamp}.json`)
    : path.join(config.LIVE_EVIDENCE_DIR, `${prefix}-${stamp}.json`);
  if (!p) return fallback;
  p = path.resolve(p);
  try {
    if (fs.statSync(p).isDirectory()) p = path.join(p, `${prefix}-${stamp}.json`);
  } catch {}
  return p;
}

function createTimingRecorder() {
  const times = [];
  return {
    times,
    record(name, ms, detail = "", extra = {}) {
      if (!Number.isFinite(ms)) return;
      times.push({
        name,
        ms: Math.round(ms * 10) / 10,
        detail: String(detail || ""),
        ...(extra && typeof extra === "object" ? extra : {}),
      });
    },
  };
}

// Seconds shown in timing names so instant (0) and person-like (for example
// 3 s) answers are never merged under the same action name.
function ringWaitSuffix(waitMs) {
  const ms = Number(waitMs) || 0;
  if (ms <= 0) return "";
  const sec = Math.round((ms / 1000) * 10) / 10;
  return ` (after ${Number.isInteger(sec) ? sec : sec.toFixed(1)} s ringing)`;
}

function answerActionNames(waitMs) {
  const suffix = ringWaitSuffix(waitMs);
  return {
    connected: `incoming: Answer${suffix}→Connected on screen`,
    sound: `incoming: Answer${suffix}→first caller sound (browser playback)`,
    staffSound: `incoming: Answer${suffix}→first staff sound (relay frame to caller leg)`,
  };
}

// Whether the caller media stream was already starting/started while ringing
// at the moment Answer was pressed, from app state fields. null when the app
// state does not expose stream fields (older build or no call object).
function ringStreamAtPress(call) {
  if (!call || typeof call !== "object") return { value: null, fields: null, reason: "no call in state" };
  const keys = [
    "stream_state",
    "stream_started_at",
    "stream_via_dial",
    "stream_answer_sent",
    "stream_ring",
    "ring_stream_attempted",
  ];
  if (!keys.some((k) => k in call)) return { value: null, fields: null, reason: "app state has no stream fields" };
  const fields = Object.fromEntries(keys.map((k) => [k, call[k] ?? null]));
  const ringActive =
    (call.stream_ring === true || call.ring_stream_attempted === true) &&
    (["starting", "started"].includes(call.stream_state) || Boolean(call.stream_started_at));
  return { value: Boolean(ringActive), fields, reason: ringActive ? "ring stream active" : "ring stream not active" };
}

// Tracks POST /api/calls for Answer/outgoing: refused attempts (non-2xx) and
// whether a later attempt retried the same action. Works in-page and live.
function attachPressRefusalTracker(staff) {
  const rows = [];
  const listener = async (res) => {
    try {
      const req = res.request();
      if (req.method() !== "POST") return;
      const u = new URL(res.url());
      if (u.pathname !== "/api/calls") return;
      let body = {};
      try {
        body = JSON.parse(req.postData() || "{}");
      } catch {}
      if (!["answer", "outbound"].includes(body.action)) return;
      const row = {
        at: Date.now(),
        action: body.action === "answer" ? "answer" : "call",
        status: res.status(),
        ok: res.ok(),
        code: null,
        detail: null,
      };
      if (!res.ok()) {
        try {
          const payload = await res.json();
          row.code = typeof payload?.code === "string" ? payload.code : null;
          row.detail = typeof payload?.error === "string" ? payload.error.slice(0, 120) : null;
        } catch {}
      }
      rows.push(row);
    } catch {}
  };
  staff.page.on("response", listener);
  return {
    rows,
    detach() {
      try {
        staff.page.off("response", listener);
      } catch {}
    },
  };
}

async function typeNoteAndWaitSaved(ctx, staff, { draftSink, suffix, timeoutMs = 15000 }) {
  const page = staff.page;
  const notes = page.locator(DRAFT_SELECTOR).first();
  await notes.waitFor({ state: "visible", timeout: 10000 });
  const beforeCount = draftSink.length;
  const current = await notes.inputValue();
  await notes.fill(current + suffix);
  let resp = null;
  await ctx.waitFor(async () => draftSink.length > beforeCount, {
    timeoutMs,
    intervalMs: 20,
    label: "draft save HTTP response",
  });
  resp = draftSink[beforeCount];
  const lastInputAt = await page.evaluate(() => window.__timesInput?.lastAt ?? null);
  const ms = lastInputAt == null ? null : Math.max(0, resp.at - lastInputAt);
  return { resp, ms, lastInputAt };
}

function summarizeRefusals(trackers) {
  const rows = [];
  for (const t of trackers || []) if (t && Array.isArray(t.rows)) rows.push(...t.rows);
  rows.sort((a, b) => a.at - b.at);
  const out = {
    answer: { refused: 0, retried: 0, refusedThenSucceeded: 0, attempts: 0 },
    call: { refused: 0, retried: 0, refusedThenSucceeded: 0, attempts: 0 },
    totalRefused: 0,
    totalRetried: 0,
    attempts: rows.map((r) => ({ at: r.at, action: r.action, status: r.status, code: r.code })),
  };
  for (const action of ["answer", "call"]) {
    const list = rows.filter((r) => r.action === action);
    out[action].attempts = list.length;
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].ok) continue;
      out[action].refused += 1;
      out.totalRefused += 1;
      const next = list[i + 1];
      if (next && next.at - list[i].at <= 15000) {
        out[action].retried += 1;
        out.totalRetried += 1;
        if (next.ok) out[action].refusedThenSucceeded += 1;
      }
    }
  }
  return out;
}

async function installNoteInputTimer(page) {
  await page.evaluate(() => {
    if (window.__timesInputOff) window.__timesInputOff();
    window.__timesInput = { lastAt: null };
    const handler = (e) => {
      const t = e.target;
      if (t && t.matches && t.matches('textarea[placeholder="Write what you discussed"]')) {
        window.__timesInput.lastAt = Date.now();
      }
    };
    document.addEventListener("input", handler, true);
    window.__timesInputOff = () => document.removeEventListener("input", handler, true);
  });
}

function attachDraftResponseListener(page, sink) {
  const listener = (res) => {
    try {
      const req = res.request();
      if (req.method() !== "POST") return;
      const u = new URL(res.url());
      if (u.pathname.startsWith("/api/calls/") && u.pathname.endsWith("/draft")) {
        sink.push({ at: Date.now(), status: res.status(), path: u.pathname });
      }
    } catch {}
  };
  page.on("response", listener);
  return () => {
    try {
      page.off("response", listener);
    } catch {}
  };
}

function printSoundSplits(soundSplits, ctx) {
  if (!soundSplits.length) return;
  const wName = 64;
  console.log("SOUND-SPLIT-BEGIN");
  console.log("Sound split — press→first sound frame (any loudness) and first audible caller frame at browser socket vs playback (ms)");
  console.log(
    "Timing".padEnd(wName) +
      "press→socket".padStart(14) +
      "press→played".padStart(14) +
      "played−socket".padStart(15) +
      "first-frame".padStart(14) +
      "longest-gap".padStart(14),
  );
  for (const s of soundSplits) {
    console.log(
      s.name.slice(0, wName - 1).padEnd(wName) +
        fmtMs(s.socketMs).padStart(14) +
        fmtMs(s.playedMs).padStart(14) +
        fmtMs(s.differenceMs).padStart(15) +
        fmtMs(s.firstFrameMs).padStart(14) +
        fmtMs(s.longestNoFrameMs).padStart(14),
    );
    ctx.note("sound split", {
      name: s.name,
      socketMs: s.socketMs,
      playedMs: s.playedMs,
      differenceMs: s.differenceMs,
      firstFrameMs: s.firstFrameMs,
      longestNoFrameMs: s.longestNoFrameMs,
      pressAt: s.pressAt,
      socketAt: s.socketAt,
      playedAt: s.playedAt,
      firstFrameAt: s.firstFrameAt,
    });
  }
  console.log("SOUND-SPLIT-END");
}

function saveTimesEvidence(ctx, recorder, { id = "times", prefix = "times", caveats = [], extra = {}, outPath = null, print = true } = {}) {
  const times = recorder.times;
  const summary = summarizeSamples(times);
  const soundSplits = times
    .filter((r) => r && r.soundSplit)
    .map((r) => ({ name: r.name, ms: r.ms, ...r.soundSplit }));
  ctx.details.times = times;
  ctx.details.summary = summary;
  ctx.details.soundSplit = soundSplits;
  if (print) {
    printTable(summary, ctx);
    printSoundSplits(soundSplits, ctx);
  }
  let file = null;
  try {
    file = outPath || defaultOutPath(ctx.local, { prefix, useEnv: id === "times" });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const evidence = {
      id,
      version: 1,
      mode: ctx.mode,
      local: ctx.local,
      copy: Boolean(ctx.copy),
      source: ctx.local ? "local-stand-in" : ctx.copy ? "copy" : "live",
      startedAt: new Date(ctx.startedAt).toISOString(),
      durationMs: Date.now() - ctx.startedAt,
      times,
      summary,
      soundSplit: soundSplits,
      caveats: [
        "notes saved: the page has no visible saved badge; timed to the draft POST HTTP 200 received by the page and verified by /api/state drafts read-back.",
        ...caveats,
      ],
      ...extra,
      checks: ctx.checks,
      problems: ctx.problems,
    };
    fs.writeFileSync(file, JSON.stringify(evidence, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
    console.log(`times json: ${file}`);
    ctx.details.timesFile = file;
    return file;
  } catch (error) {
    ctx.check(false, "Times JSON saved", String(error?.message || error).slice(0, 180));
    console.log(`times json save failed: ${String(error?.message || error).slice(0, 180)}`);
    return null;
  }
}

function printTable(summary, ctx) {
  const label = ctx.local ? "LOCAL STAND-IN (not live)" : ctx.copy ? "COPY" : "LIVE";
  console.log("TIMES-TABLE-BEGIN");
  console.log(`Times — ${label} — all values in milliseconds (count, median, slowest)`);
  const wName = 56;
  console.log("Timing".padEnd(wName) + "n".padStart(3) + "median".padStart(10) + "slowest".padStart(10) + "  note");
  for (const row of summary) {
    const note = String(row.note || "").replace(/\s+/g, " ").slice(0, 72);
    console.log(
      row.name.slice(0, wName - 1).padEnd(wName) +
        String(row.n).padStart(3) +
        fmtMs(row.median).padStart(10) +
        fmtMs(row.slowest).padStart(10) +
        (note ? "  " + note : ""),
    );
  }
  if (!summary.length) console.log("  (no timings recorded)");
  console.log(
    ctx.local
      ? "Note: local stand-in rehearsal only (fake Telnyx + stand-in relay + real app build). Not a live result."
      : ctx.copy
        ? "Note: COPY run. Notes save is timed to the draft-save HTTP 200 and server read-back; the page has no visible on-screen saved badge."
        : "Note: live run. Notes save is timed to the draft-save HTTP 200 and server read-back; the page has no visible on-screen saved badge.",
  );
  console.log("TIMES-TABLE-END");
}

// ------------------------------------------------------------- test body ---
function main() {
  const summaryFiles = parseSummaryArgs();
  if (summaryFiles) {
    process.exit(runSummary(summaryFiles));
  }
  const compareFiles = parseCompareArgs();
  if (compareFiles) {
    process.exit(runCompare(compareFiles));
  }
  const answerAfterMs = config.timesAnswerAfterMs();
  const extraCalls = config.timesExtraCalls();
  const actionNames = answerActionNames(answerAfterMs);

runTest({
  id: "times",
  maxSeconds: 240 + 70 * extraCalls,
  async run(ctx) {
    const recorder = createTimingRecorder();
    const times = recorder.times;
    const record = recorder.record;
    let maya = null;
    let incoming = null; // { ccid, callId }
    let outgoing = null; // { ccid, callId }
    const placedCalls = []; // { ccid, callId, direction }
    const ringStreamReports = [];
    const refusalTrackers = [];
    let completed = false;
    let draftListener = null;
    const draftResponses = [];

    try {
      // Strict autoplay policy: after a reload there is no user gesture yet,
      // so the page must show "Return to call" instead of auto-connecting.
      maya = await ctx.launchStaff("maya", { allowAutoplay: false });
      refusalTrackers.push(attachPressRefusalTracker(maya));
      const page = maya.page;
      // Accept the notes-draft beforeunload dialog when reloading.
      page.on("dialog", (d) => d.accept().catch(() => {}));
      const mic = await maya.enableMic();
      ctx.check(
        mic.ready,
        "Maya's microphone is ready",
        mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "",
      );
      await ctx.checkV1Buttons(maya, "before the call");
      if (await maya.clearLeftoverWrapUp().catch(() => false)) {
        ctx.note("Finished a wrap-up left by an earlier run");
      }
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(maya);
          const a = (st.snapshot?.agents || []).find((x) => x.id === "agt_maya");
          return a && a.status === "Available" && !a.pending_status;
        },
        { timeoutMs: 30000, intervalMs: 150, label: "Maya Available before timing" },
      );
      await waitChip(ctx, page, ["ready", "connected"], 15000);
      await installHelpers(page);

      // Fill the dial field so "controls usable" includes an enabled Call button
      // when Available.
      const dialInput = page.getByLabel(/Phone number or contact|Contact or phone number/i).first();
      await dialInput.waitFor({ state: "visible", timeout: 10000 });
      await dialInput.fill(config.CALLER_FROM);
      await ctx.waitFor(
        async () => {
          const btn = page.getByRole("button", { name: CALL_BUTTON_NAME }).first();
          return (await btn.count()) > 0 && (await btn.isEnabled().catch(() => false));
        },
        { timeoutMs: 10000, intervalMs: 80, label: "Call button enabled before status toggles" },
      );

      // 1. Status change alone, 6 times (ends Available).
      for (let i = 0; i < STATUS_TOGGLES.length; i += 1) {
        const target = STATUS_TOGGLES[i];
        const res = await pressAndWait(page, {
          action: () => page.locator('select[aria-label="Availability" i]').first().selectOption(target),
          condition: "availabilitySettled",
          arg: target,
          timeoutMs: 20000,
          events: ["change"],
        });
        const ok = ctx.check(
          res.ok && res.ms != null,
          `status change alone ${i + 1}/6 to ${target}: settled and controls usable`,
          res.ok ? `${res.ms} ms` : `timeout pressAt=${res.pressAt}`,
        );
        if (ok) record("status change alone: press→settled & usable", res.ms, `to ${target}`);
      }

      // 2. One incoming call answered by Maya.
      const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
      const ccid = placed.callControlId;
      incoming = { ccid, callId: null };
      let call = null;
      const offeredToMaya = async () => {
        const st = await ctx.appState(maya);
        call = (st.snapshot?.calls || []).find(
          (c) =>
            c.direction === "inbound" &&
            c.caller_number === config.CALLER_FROM &&
            Date.parse(c.created_at || 0) >= ctx.startedAt - 5000,
        );
        return (
          call &&
          ["queued", "agent_ringing"].includes(call.state) &&
          (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya")
        );
      };
      try {
        await ctx.waitFor(offeredToMaya, {
          timeoutMs: ctx.local ? 15000 : 20000,
          intervalMs: 100,
          label: "incoming call offered to Maya",
        });
      } catch (firstError) {
        if (ctx.local) throw firstError;
        await ctx.sendCallerDtmf(ccid, "1");
        ctx.note("script pressed 1 on the caller leg", { afterMs: 20000 });
        await ctx.waitFor(offeredToMaya, {
          timeoutMs: 45000,
          intervalMs: 120,
          label: "incoming call offered to Maya after DTMF 1",
        });
      }
      const callId = call.id;
      incoming.callId = callId;
      placedCalls.push({ ccid, callId, direction: "inbound" });
      await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
      ctx.check(await maya.offerVisible(), "Incoming call rings in Maya's browser");
      const ringShownAt = Date.now();
      if (answerAfterMs > 0) await config.sleep(answerAfterMs);
      const preAnswerState = await ctx.appState(maya);
      const preAnswerCall = (preAnswerState.snapshot?.calls || []).find((c) => c.id === callId) || call;
      const ringInfo = ringStreamAtPress(preAnswerCall);
      ringStreamReports.push({
        callId,
        direction: "inbound",
        answerAfterMs,
        waitedMs: Date.now() - ringShownAt,
        ...ringInfo,
      });

      await maya.drain();
      maya.chunks.length = 0;
      const answerPress = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: /^Answer$/ }).first().click(),
        condition: "statusMatches",
        arg: { re: "Connected" },
        timeoutMs: 20000,
      });
      ctx.check(
        answerPress.ok && answerPress.ms != null,
        `Answer${ringWaitSuffix(answerAfterMs)} shows Connected on screen`,
        answerPress.ok ? `${answerPress.ms} ms` : "timeout",
      );
      if (answerPress.ok) {
        record(actionNames.connected, answerPress.ms, `call bar status Connected${ringWaitSuffix(answerAfterMs)}`);
      }
      const answerPressEpoch = answerPress.pressEpoch ?? Date.now();
      if (answerPress.pressEpoch != null) {
        try {
          const soundAt = await waitAudible(ctx, maya, answerPressEpoch - 20, {
            timeoutMs: 15000,
            label: "first caller sound in staff playback after Answer",
          });
          const soundMs = Math.max(0, soundAt - answerPressEpoch);
          const soundSplit = await captureSoundSplit(maya, answerPressEpoch, soundAt, { afterMs: answerPressEpoch - 20 });
          record(
            actionNames.sound,
            soundMs,
            `speaker tap first audible chunk; ${formatSoundSplit(soundSplit)}${ringWaitSuffix(answerAfterMs)}`,
            { soundSplit },
          );
          ctx.check(true, "First caller sound plays in the browser after Answer", `${soundMs.toFixed(1)} ms (${formatSoundSplit(soundSplit)})`);
        } catch (error) {
          ctx.check(false, "First caller sound plays in the browser after Answer", String(error.message || error).slice(0, 160));
        }
      }
      // First staff sound frame the relay sends to the caller's leg after
      // Answer, same meaning as golive/answer-time.mjs. Local: first audible
      // frame in the fake caller's received media. Copy/live: relay room
      // stats record the first staff frame forwarded to the caller leg.
      if (ctx.local && answerPress.pressEpoch != null) {
        const answerEpoch = answerPress.pressEpoch;
        let staffFrame = null;
        try {
          await ctx.waitFor(
            async () => {
              const det = await ctx.fakeCallDetails(ccid);
              const hit = (det.frames || []).find(
                (f) => f.t >= answerEpoch && isAudibleFrame(f.pcmu) && !isHoldTone(f.pcmu),
              );
              if (hit) {
                staffFrame = hit;
                return true;
              }
              return false;
            },
            { timeoutMs: 15000, intervalMs: 60, label: "first staff sound frame sent to caller leg" },
          );
          const staffMs = Math.max(0, staffFrame.t - answerEpoch);
          record(
            actionNames.staffSound,
            staffMs,
            "first audible relay frame on the caller leg after Answer (fake caller frames)",
          );
          ctx.check(true, "First staff sound reaches the caller leg after Answer", `${staffMs.toFixed(1)} ms`);
        } catch (error) {
          ctx.check(false, "First staff sound reaches the caller leg after Answer", String(error.message || error).slice(0, 160));
        }
      }
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(maya);
          call = (st.snapshot?.calls || []).find((c) => c.id === callId);
          return call && call.state === "bridged" && Boolean(call.connected_at);
        },
        { timeoutMs: 15000, intervalMs: 100, label: "call bridged after Answer" },
      );
      await waitChip(ctx, page, "connected", 15000);

      // 3. Hold: screen shows On hold; locally the caller gets the relay hold tone.
      const holdPress = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: /^Hold$/ }).first().click(),
        condition: "holdScreen",
        timeoutMs: 20000,
      });
      ctx.check(
        holdPress.ok && holdPress.ms != null,
        "Hold press shows On hold screen",
        holdPress.ok ? `${holdPress.ms} ms` : "timeout",
      );
      if (holdPress.ok) record("Hold→On hold on screen", holdPress.ms, "call bar status On hold + Resume enabled");
      if (ctx.local && holdPress.pressEpoch != null) {
        const holdEpoch = holdPress.pressEpoch;
        let toneFrame = null;
        try {
          await ctx.waitFor(
            async () => {
              const det = await ctx.fakeCallDetails(ccid);
              const hit = (det.frames || []).find((f) => f.t >= holdEpoch && isHoldTone(f.pcmu));
              if (hit) {
                toneFrame = hit;
                return true;
              }
              return false;
            },
            { timeoutMs: 15000, intervalMs: 120, label: "caller receives 440 Hz hold tone" },
          );
        } catch (error) {
          ctx.check(false, "Caller hears hold tone after Hold (local)", String(error.message || error).slice(0, 140));
        }
        if (toneFrame) {
          const toneMs = Math.max(0, toneFrame.t - holdEpoch);
          record("Hold→caller hears hold tone (local caller frames)", toneMs, "440 Hz tone in caller frames");
          ctx.check(true, "Caller hears hold tone after Hold (local)", `${toneMs.toFixed(1)} ms`);
        }
      }

      // 4. Resume: screen Connected and browser sound plays again.
      await maya.drain();
      maya.chunks.length = 0;
      const resumePress = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: /^Resume$/ }).first().click(),
        condition: "resumeScreen",
        timeoutMs: 20000,
      });
      ctx.check(
        resumePress.ok && resumePress.ms != null,
        "Resume press shows Connected screen",
        resumePress.ok ? `${resumePress.ms} ms` : "timeout",
      );
      if (resumePress.ok) record("Resume→Connected on screen", resumePress.ms, "call bar status Connected");
      if (resumePress.pressEpoch != null) {
        const resumeEpoch = resumePress.pressEpoch;
        try {
          const soundAt = await waitAudible(ctx, maya, resumeEpoch - 5, {
            timeoutMs: 15000,
            label: "staff playback audible again after Resume",
          });
          const ms = Math.max(0, soundAt - resumeEpoch);
          const soundSplit = await captureSoundSplit(maya, resumeEpoch, soundAt, { afterMs: resumeEpoch - 5 });
          record(
            "Resume→sound again (browser playback)",
            ms,
            `speaker tap first audible chunk; ${formatSoundSplit(soundSplit)}`,
            { soundSplit },
          );
          ctx.check(true, "Sound plays again in the browser after Resume", `${ms.toFixed(1)} ms (${formatSoundSplit(soundSplit)})`);
        } catch (error) {
          ctx.check(false, "Sound plays again in the browser after Resume", String(error.message || error).slice(0, 160));
        }
      }

      // 5. Mute: effect on screen; locally the caller receives no frames.
      const mutePress = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: /^Mute$/ }).first().click(),
        condition: "muteScreen",
        timeoutMs: 10000,
      });
      ctx.check(
        mutePress.ok && mutePress.ms != null,
        "Mute press shows Unmute and muted state on screen",
        mutePress.ok ? `${mutePress.ms} ms` : "timeout",
      );
      let muteDetail = "Unmute button + aria-pressed";
      if (mutePress.ok && ctx.local && mutePress.pressEpoch != null) {
        const muteEpoch = mutePress.pressEpoch;
        const waitMs = muteEpoch + 2300 - Date.now();
        if (waitMs > 0) await config.sleep(waitMs);
        const detM = await ctx.fakeCallDetails(ccid);
        const quiet = detM.frames.filter((f) => f.t >= muteEpoch + 1200 && f.t <= muteEpoch + 2100);
        const clears = (detM.clearEvents || []).filter(
          (e) => e.t >= muteEpoch - 150 && e.t <= muteEpoch + 2500,
        );
        const okQuiet = quiet.length === 0;
        ctx.check(okQuiet, "Mute: caller receives zero frames while muted (local)", `frames=${quiet.length} clears=${clears.length}`);
        muteDetail += `; local caller frames=${quiet.length} clears=${clears.length}`;
      }
      if (mutePress.ok) record("Mute→effect (Unmute shown; caller quiet local)", mutePress.ms, muteDetail);

      const unmutePress = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: /^Unmute$/ }).first().click(),
        condition: "unmutedScreen",
        timeoutMs: 10000,
      });
      ctx.check(unmutePress.ok, "Unmute press restores the Mute button", unmutePress.ok ? `${unmutePress.ms} ms` : "timeout");
      if (ctx.local && unmutePress.pressEpoch != null) {
        const unmuteEpoch = unmutePress.pressEpoch;
        let restored = 0;
        try {
          await ctx.waitFor(
            async () => {
              const det = await ctx.fakeCallDetails(ccid);
              restored = det.frames.filter(
                (f) => f.t >= unmuteEpoch + 400 && f.t <= unmuteEpoch + 4000,
              ).length;
              return restored >= 5;
            },
            { timeoutMs: 8000, intervalMs: 150, label: "caller hears staff again after Unmute" },
          );
          ctx.check(true, "Unmute: caller receives staff audio again (local)", `frames=${restored}`);
        } catch (error) {
          ctx.check(false, "Unmute: caller receives staff audio again (local)", String(error.message || error).slice(0, 140));
        }
      }

      // 6. Notes: typing stopped -> draft saved, 4 times.
      // The page has no on-screen "saved" badge (only static helper text), so
      // this times the draft POST HTTP 200 received by the page and verifies
      // the server read-back; the missing badge is recorded as a caveat.
      const notesCaveat = "page has no visible saved badge; timed to draft POST HTTP 200 + server read-back";
      ctx.note("Notes saved indicator", { visibleSavedBadge: false, evidence: notesCaveat });
      const notes = page.locator(DRAFT_SELECTOR).first();
      await notes.waitFor({ state: "visible", timeout: 10000 });
      await page.evaluate(() => {
        if (window.__timesInputOff) window.__timesInputOff();
        window.__timesInput = { lastAt: null };
        const handler = (e) => {
          const t = e.target;
          if (t && t.matches && t.matches('textarea[placeholder="Write what you discussed"]')) {
            window.__timesInput.lastAt = Date.now();
          }
        };
        document.addEventListener("input", handler, true);
        window.__timesInputOff = () => document.removeEventListener("input", handler, true);
      });
      draftListener = (res) => {
        try {
          const req = res.request();
          if (req.method() !== "POST") return;
          const u = new URL(res.url());
          if (u.pathname.startsWith("/api/calls/") && u.pathname.endsWith("/draft")) {
            draftResponses.push({ at: Date.now(), status: res.status(), path: u.pathname });
          }
        } catch {}
      };
      page.on("response", draftListener);
      let typedSoFar = "";
      for (let i = 1; i <= 4; i += 1) {
        const suffix = ` note ${i}.`;
        typedSoFar += suffix;
        const beforeCount = draftResponses.length;
        await notes.evaluate((el) => {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        });
        await page.keyboard.type(suffix, { delay: 12 });
        let resp = null;
        try {
          await ctx.waitFor(async () => draftResponses.length > beforeCount, {
            timeoutMs: 15000,
            intervalMs: 20,
            label: `draft save HTTP response ${i}/4`,
          });
          resp = draftResponses[beforeCount];
        } catch (error) {
          ctx.check(false, `notes draft ${i}/4 saved`, String(error.message || error).slice(0, 140));
          continue;
        }
        const lastInputAt = await page.evaluate(() => window.__timesInput?.lastAt ?? null);
        const ms = lastInputAt == null ? null : Math.max(0, resp.at - lastInputAt);
        let saved = false;
        try {
          await ctx.waitFor(
            async () => {
              const st = await ctx.appState(maya);
              const row = (st.drafts || []).find((d) => d.call_id === callId);
              saved = Boolean(row && typeof row.notes === "string" && row.notes.includes(typedSoFar));
              return saved;
            },
            { timeoutMs: 15000, intervalMs: 150, label: `draft read-back ${i}/4` },
          );
        } catch {}
        const ok = ctx.check(
          resp.status === 200 && saved && ms != null,
          `notes ${i}/4: typing stopped → draft saved (HTTP ${resp.status}; no UI saved badge)`,
          `ms=${fmtMs(ms)} readBack=${saved}`,
        );
        if (ok) {
          record("notes: typing stop→saved (HTTP 200, no UI badge)", ms, notesCaveat);
        }
      }

      // 7. Reload in the call: "Return to call" usable, then sound again.
      await maya.drain();
      maya.chunks.length = 0;
      await maya.context.addInitScript({ content: AUTOPLAY_BLOCK });
      await maya.context.addInitScript({ content: RELOAD_WATCH });
      const cdp = await maya.context.newCDPSession(page);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 25000 });
      let rl = null;
      await ctx.waitFor(
        async () => {
          rl = await cdpEval(
            cdp,
            `(() => {
              const S = window.__timesReload;
              if (!S) return null;
              return {
                returnAt: S.returnAt,
                connectedAt: S.connectedAt,
                panelAt: S.panelAt,
                actionEnabledAt: S.actionEnabledAt,
                log: S.log,
                clicks: S.clicks,
                auto: window.__timesAuto || null,
              };
            })()`,
          );
          return Boolean(rl && (rl.actionEnabledAt != null || rl.connectedAt != null));
        },
        { timeoutMs: 15000, intervalMs: 25, label: "reloaded page reaches Return to call or connected" },
      );
      ctx.details.reload = rl;
      if (rl.actionEnabledAt != null) {
        const reloadMs = Math.round(rl.actionEnabledAt * 10) / 10;
        ctx.check(rl.returnAt != null, "Reloaded page shows Return to call", `in-page actionEnabledAt=${reloadMs} ms`);
        record(
          "reload→Return to call usable",
          reloadMs,
          `in-page from navigation start; returnAt=${fmtMs(rl.returnAt)} panelAt=${fmtMs(rl.panelAt)}`,
        );
        const actionBtn = page.locator(".sp-panel button.sp-action").first();
        await actionBtn.waitFor({ state: "visible", timeout: 3000 });
        ctx.check(await actionBtn.isEnabled(), "Return to call button is enabled");
        await maya.drain();
        maya.chunks.length = 0;
        await installHelpers(page);
        await armPress(page, ["click"]);
        const returnClickAt = Date.now();
        await actionBtn.click();
        const clickedAt = await page.evaluate(() => window.__times?.pressEpoch ?? null).catch(() => null);
        const returnEpoch = clickedAt ?? returnClickAt;
        try {
          const soundAt = await waitAudible(ctx, maya, returnEpoch - 5, {
            timeoutMs: 15000,
            label: "sound returns after Return to call",
          });
          const ms = Math.max(0, soundAt - returnEpoch);
          const soundSplit = await captureSoundSplit(maya, returnEpoch, soundAt, { afterMs: returnEpoch - 5 });
          record(
            "Return to call→sound (browser playback)",
            ms,
            `from real click on Return to call; ${formatSoundSplit(soundSplit)}`,
            { soundSplit },
          );
          ctx.check(true, "Sound returns after Return to call", `${ms.toFixed(1)} ms (${formatSoundSplit(soundSplit)})`);
        } catch (error) {
          ctx.check(false, "Sound returns after Return to call", String(error.message || error).slice(0, 160));
        }
        await waitChip(ctx, page, "connected", 15000);
        const stAfter = await ctx.appState(maya);
        const cAfter = (stAfter.snapshot?.calls || []).find((c) => c.id === callId);
        ctx.check(
          cAfter && cAfter.state === "bridged" && cAfter.connected_at === call.connected_at,
          "Same call stayed bridged across the reload",
          cAfter ? `${cAfter.state} connected_at=${cAfter.connected_at}` : "missing",
        );
      } else {
        ctx.check(
          false,
          "Reloaded page shows Return to call (not auto-return)",
          `connectedAt=${fmtMs(rl.connectedAt)} ms log=${JSON.stringify(rl.log)}`,
        );
      }

      // Draft notes survived the reload.
      try {
        const noteVal = await page.locator(DRAFT_SELECTOR).first().inputValue({ timeout: 5000 });
        ctx.check(noteVal.includes(typedSoFar), "Reloaded page keeps draft notes", `chars=${noteVal.length}`);
      } catch (error) {
        ctx.note("Reloaded notes read", String(error.message || error).slice(0, 120));
      }

      // 8. Status change once with a call running (pending notice).
      const duringPress = await pressAndWait(page, {
        action: () => page.locator('select[aria-label="Availability" i]').first().selectOption("Away"),
        condition: "availabilityNotice",
        arg: { target: "Away", text: "Switching to Away after wrap-up" },
        timeoutMs: 20000,
        events: ["change"],
      });
      ctx.check(
        duringPress.ok && duringPress.ms != null,
        "Status change during call shows pending notice and settles",
        duringPress.ok ? `${duringPress.ms} ms` : "timeout",
      );
      if (duringPress.ok) {
        record("status change during call: press→pending notice", duringPress.ms, "Switching to Away after wrap-up");
      }
      const restoreRes = await pressAndWait(page, {
        action: () => page.locator('select[aria-label="Availability" i]').first().selectOption("Available"),
        condition: "availabilityNotice",
        arg: { target: "Available", text: "Switching to Available after wrap-up" },
        timeoutMs: 20000,
        events: ["change"],
      });
      ctx.check(
        restoreRes.ok,
        "Availability restored to pending Available before hang up",
        restoreRes.ok ? `${restoreRes.ms} ms` : "timeout",
      );

      // 9. Hang up -> wrap-up -> Finish wrap-up -> ready again.
      const hangupPress = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: /^Hang up$/ }).first().click(),
        condition: "statusMatches",
        arg: { re: "Wrap-up" },
        timeoutMs: 20000,
      });
      ctx.check(hangupPress.ok, "Hang up shows Wrap-up on screen", hangupPress.ok ? `${hangupPress.ms} ms` : "timeout");
      const finishBtn = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
      await finishBtn.waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("radio", { name: /^Resolved$/i }).first().check({ force: true });
      await ctx.waitFor(async () => finishBtn.isEnabled().catch(() => false), {
        timeoutMs: 8000,
        intervalMs: 60,
        label: "Finish wrap-up enabled after Resolved",
      });
      const finishRes = await pressAndWait(page, {
        action: () => finishBtn.click(),
        condition: "wrapReady",
        timeoutMs: 20000,
      });
      ctx.check(
        finishRes.ok && finishRes.ms != null,
        "Finish wrap-up press returns to ready with controls usable",
        finishRes.ok ? `${finishRes.ms} ms` : "timeout",
      );
      if (finishRes.ok) record("wrap-up submit→ready again", finishRes.ms, "wrap-up gone, Available enabled, idle call bar");
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(maya);
          const c = (st.snapshot?.calls || []).find((x) => x.id === callId);
          const a = (st.snapshot?.agents || []).find((x) => x.id === "agt_maya");
          return c && c.disposition === "Resolved" && a && a.status === "Available" && !a.pending_status;
        },
        { timeoutMs: 15000, intervalMs: 120, label: "incoming wrap-up saved and Maya Available" },
      );
      ctx.check(true, "Incoming wrap-up saved with disposition Resolved and Maya Available");

      // Copy/live: first staff sound from the call record. The relay posts a
      // first_staff_frame event when it sends the first staff frame to the
      // caller's leg, and the Center saves that time on the call. Works
      // without the relay secret or a stats read.
      if (!ctx.local && answerPress.pressEpoch != null) {
        const stAfterWrap = await ctx.appState(maya);
        const wrappedCall = (stAfterWrap.snapshot?.calls || []).find((x) => x.id === callId);
        const firstAt = Date.parse(wrappedCall?.first_staff_frame_at ?? "");
        if (!Number.isFinite(firstAt)) {
          ctx.check(
            false,
            "First staff sound reaches the caller leg after Answer",
            "call record missing first_staff_frame_at",
          );
        } else {
          const staffMs = Math.max(0, firstAt - answerPress.pressEpoch);
          record(
            actionNames.staffSound,
            staffMs,
            "call record first_staff_frame_at (relay first staff frame sent to caller leg)",
          );
          ctx.check(true, "First staff sound reaches the caller leg after Answer", `${staffMs.toFixed(1)} ms`);
        }
      }

      // 10. One outgoing call: Call press -> Calling/Ringing on screen.
      const dial2 = page.getByLabel(/Phone number or contact|Contact or phone number/i).first();
      await dial2.waitFor({ state: "visible", timeout: 10000 });
      await dial2.fill(config.CALLER_FROM);
      ctx.check(
        config.CALLER_FROM !== config.PROTECTED_NUMBER &&
          config.CALLER_FROM !== config.STAFF_TEST_TO &&
          config.isE164(config.CALLER_FROM),
        "Outgoing target is our own test caller number",
        config.maskNumber(config.CALLER_FROM),
      );
      await ctx.waitFor(
        async () => {
          const btn = page.getByRole("button", { name: CALL_BUTTON_NAME }).first();
          return (await btn.count()) > 0 && (await btn.isEnabled().catch(() => false));
        },
        { timeoutMs: 10000, intervalMs: 60, label: "Call button enabled for outgoing call" },
      );
      const ringPress = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: CALL_BUTTON_NAME }).first().click(),
        condition: "statusMatches",
        arg: { re: "Calling|Ringing|Dialing" },
        timeoutMs: 20000,
      });
      ctx.check(
        ringPress.ok && ringPress.ms != null,
        "Outgoing Call press shows Calling/Ringing on screen",
        ringPress.ok ? `${ringPress.ms} ms (${ringPress.text})` : "timeout",
      );
      if (ringPress.ok) {
        record("outgoing: Call→ringing on screen", ringPress.ms, `label "${ringPress.text}"`);
      }
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(maya);
          const c = (st.snapshot?.calls || [])
            .filter((x) => x.direction === "outbound")
            .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0];
          return c && c.state === "bridged";
        },
        { timeoutMs: 20000, intervalMs: 80, label: "outgoing call connected" },
      );
      const outState = await ctx.appState(maya);
      const outCall = (outState.snapshot?.calls || [])
        .filter((c) => c.direction === "outbound")
        .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0];
      outgoing = { callId: outCall?.id || null, ccid: null };
      if (ctx.local && outgoing.callId) {
        const fake = await ctx.fakeCalls();
        const fakeOut = (fake?.calls || []).find(
          (c) => c.direction === "outbound" && (c.createdAt || 0) >= ctx.startedAt - 2000,
        );
        if (fakeOut) outgoing.ccid = fakeOut.callControlId;
      }
      placedCalls.push({ ccid: outgoing.ccid, callId: outgoing.callId, direction: "outbound" });
      const hang2 = await pressAndWait(page, {
        action: () => page.getByRole("button", { name: /^Hang up$/ }).first().click(),
        condition: "statusMatches",
        arg: { re: "Wrap-up" },
        timeoutMs: 20000,
      });
      ctx.check(hang2.ok, "Outgoing Hang up shows Wrap-up on screen", hang2.ok ? `${hang2.ms} ms` : "timeout");
      const finish2 = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
      await finish2.waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("radio", { name: /^Resolved$/i }).first().check({ force: true });
      await ctx.waitFor(async () => finish2.isEnabled().catch(() => false), {
        timeoutMs: 8000,
        intervalMs: 60,
        label: "Finish wrap-up enabled for outgoing",
      });
      await finish2.click();
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(maya);
          const c = (st.snapshot?.calls || [])
            .filter((x) => x.direction === "outbound")
            .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0];
          const a = (st.snapshot?.agents || []).find((x) => x.id === "agt_maya");
          return c && c.disposition === "Resolved" && a && a.status === "Available" && !a.pending_status;
        },
        { timeoutMs: 15000, intervalMs: 120, label: "outgoing wrap-up saved and Maya Available" },
      );
      ctx.check(true, "Outgoing wrap-up saved with disposition Resolved and Maya Available");

      // 10b. TIMES_CALLS extra short incoming + outgoing pairs for more samples.
      const finishWrapUpAndWait = async (callIdForWrap, label) => {
        const finishBtn = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
        await finishBtn.waitFor({ state: "visible", timeout: 20000 });
        await page.getByRole("radio", { name: /^Resolved$/i }).first().check({ force: true });
        await ctx.waitFor(async () => finishBtn.isEnabled().catch(() => false), {
          timeoutMs: 8000,
          intervalMs: 60,
          label: `${label}: Finish wrap-up enabled after Resolved`,
        });
        await finishBtn.click();
        await ctx.waitFor(
          async () => {
            const st = await ctx.appState(maya);
            const c = (st.snapshot?.calls || []).find((x) => x.id === callIdForWrap);
            const a = (st.snapshot?.agents || []).find((x) => x.id === "agt_maya");
            return c && c.disposition === "Resolved" && a && a.status === "Available" && !a.pending_status;
          },
          { timeoutMs: 15000, intervalMs: 120, label: `${label}: wrap-up saved and Maya Available` },
        );
      };
      const runShortIncoming = async (k) => {
        const started = Date.now();
        const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
        const ccid = placed.callControlId;
        let shortCall = null;
        const offered = async () => {
          const st = await ctx.appState(maya);
          shortCall = (st.snapshot?.calls || []).find(
            (c) =>
              c.direction === "inbound" &&
              c.caller_number === config.CALLER_FROM &&
              Date.parse(c.created_at || 0) >= started - 2000 &&
              ["queued", "agent_ringing"].includes(c.state) &&
              (c.offered_agent_id === "agt_maya" || c.agent_id === "agt_maya"),
          );
          return Boolean(shortCall);
        };
        try {
          await ctx.waitFor(offered, {
            timeoutMs: ctx.local ? 15000 : 20000,
            intervalMs: 100,
            label: `extra incoming ${k}: offered to Maya`,
          });
        } catch (firstError) {
          if (ctx.local) throw firstError;
          await ctx.sendCallerDtmf(ccid, "1");
          await ctx.waitFor(offered, {
            timeoutMs: 45000,
            intervalMs: 120,
            label: `extra incoming ${k}: offered to Maya after DTMF 1`,
          });
        }
        const shortCallId = shortCall.id;
        placedCalls.push({ ccid, callId: shortCallId, direction: "inbound" });
        await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
        ctx.check(await maya.offerVisible(), `Extra incoming ${k}: call rings in Maya's browser`);
        const ringShownAt = Date.now();
        if (answerAfterMs > 0) await config.sleep(answerAfterMs);
        const preSt = await ctx.appState(maya);
        const preCall = (preSt.snapshot?.calls || []).find((c) => c.id === shortCallId) || shortCall;
        ringStreamReports.push({
          callId: shortCallId,
          direction: "inbound",
          extra: k,
          answerAfterMs,
          waitedMs: Date.now() - ringShownAt,
          ...ringStreamAtPress(preCall),
        });
        await maya.drain();
        maya.chunks.length = 0;
        const answerPress = await pressAndWait(page, {
          action: () => page.getByRole("button", { name: /^Answer$/ }).first().click(),
          condition: "statusMatches",
          arg: { re: "Connected" },
          timeoutMs: 20000,
        });
        ctx.check(
          answerPress.ok && answerPress.ms != null,
          `Extra incoming ${k}: Answer${ringWaitSuffix(answerAfterMs)} shows Connected on screen`,
          answerPress.ok ? `${answerPress.ms} ms` : "timeout",
        );
        if (answerPress.ok) {
          record(actionNames.connected, answerPress.ms, `call bar status Connected (extra call ${k})`);
        }
        if (answerPress.pressEpoch != null) {
          try {
            const soundAt = await waitAudible(ctx, maya, answerPress.pressEpoch - 20, {
              timeoutMs: 15000,
              label: `extra incoming ${k}: first caller sound after Answer`,
            });
            const soundMs = Math.max(0, soundAt - answerPress.pressEpoch);
            const soundSplit = await captureSoundSplit(maya, answerPress.pressEpoch, soundAt, {
              afterMs: answerPress.pressEpoch - 20,
            });
            record(
              actionNames.sound,
              soundMs,
              `speaker tap first audible chunk (extra call ${k}); ${formatSoundSplit(soundSplit)}`,
              { soundSplit },
            );
            ctx.check(
              true,
              `Extra incoming ${k}: first caller sound plays after Answer`,
              `${soundMs.toFixed(1)} ms (${formatSoundSplit(soundSplit)})`,
            );
          } catch (error) {
            ctx.check(false, `Extra incoming ${k}: first caller sound plays after Answer`, String(error.message || error).slice(0, 160));
          }
        }
        await ctx.waitFor(
          async () => {
            const st = await ctx.appState(maya);
            const c = (st.snapshot?.calls || []).find((x) => x.id === shortCallId);
            return c && c.state === "bridged" && Boolean(c.connected_at);
          },
          { timeoutMs: 15000, intervalMs: 100, label: `extra incoming ${k}: bridged after Answer` },
        );
        await waitChip(ctx, page, "connected", 15000);
        await pressAndWait(page, {
          action: () => page.getByRole("button", { name: /^Hang up$/ }).first().click(),
          condition: "statusMatches",
          arg: { re: "Wrap-up" },
          timeoutMs: 20000,
        });
        await finishWrapUpAndWait(shortCallId, `extra incoming ${k}`);
        ctx.check(true, `Extra incoming ${k}: hung up, wrapped up and Maya Available`);
      };
      const runShortOutgoing = async (k) => {
        const dial = page.getByLabel(/Phone number or contact|Contact or phone number/i).first();
        await dial.waitFor({ state: "visible", timeout: 10000 });
        await dial.fill(config.CALLER_FROM);
        await ctx.waitFor(
          async () => {
            const btn = page.getByRole("button", { name: CALL_BUTTON_NAME }).first();
            return (await btn.count()) > 0 && (await btn.isEnabled().catch(() => false));
          },
          { timeoutMs: 10000, intervalMs: 60, label: `extra outgoing ${k}: Call button enabled` },
        );
        const started = Date.now();
        const ringPress = await pressAndWait(page, {
          action: () => page.getByRole("button", { name: CALL_BUTTON_NAME }).first().click(),
          condition: "statusMatches",
          arg: { re: "Calling|Ringing|Dialing" },
          timeoutMs: 20000,
        });
        ctx.check(
          ringPress.ok && ringPress.ms != null,
          `Extra outgoing ${k}: Call press shows Calling/Ringing on screen`,
          ringPress.ok ? `${ringPress.ms} ms (${ringPress.text})` : "timeout",
        );
        if (ringPress.ok) {
          record("outgoing: Call→ringing on screen", ringPress.ms, `label "${ringPress.text}" (extra call ${k})`);
        }
        await ctx.waitFor(
          async () => {
            const st = await ctx.appState(maya);
            const c = (st.snapshot?.calls || [])
              .filter((x) => x.direction === "outbound" && Date.parse(x.created_at || 0) >= started - 2000)
              .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0];
            return c && c.state === "bridged";
          },
          { timeoutMs: 20000, intervalMs: 80, label: `extra outgoing ${k}: connected` },
        );
        const outSt = await ctx.appState(maya);
        const extraOut = (outSt.snapshot?.calls || [])
          .filter((c) => c.direction === "outbound" && Date.parse(c.created_at || 0) >= started - 2000)
          .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0];
        let extraCcid = null;
        if (ctx.local && extraOut) {
          const fake = await ctx.fakeCalls();
          const fakeOut = (fake?.calls || []).find(
            (c) => c.direction === "outbound" && (c.createdAt || 0) >= started - 2000,
          );
          if (fakeOut) extraCcid = fakeOut.callControlId;
        }
        placedCalls.push({ ccid: extraCcid, callId: extraOut?.id || null, direction: "outbound" });
        await pressAndWait(page, {
          action: () => page.getByRole("button", { name: /^Hang up$/ }).first().click(),
          condition: "statusMatches",
          arg: { re: "Wrap-up" },
          timeoutMs: 20000,
        });
        await finishWrapUpAndWait(extraOut?.id, `extra outgoing ${k}`);
        ctx.check(true, `Extra outgoing ${k}: hung up, wrapped up and Maya Available`);
      };
      for (let k = 1; k <= extraCalls; k += 1) {
        await runShortIncoming(k);
        await runShortOutgoing(k);
      }

      // 11. Number and call-count checks, secrets, clean end.
      const finalState = await ctx.appState(maya);
      const newCalls = (finalState.snapshot?.calls || []).filter(
        (c) => Date.parse(c.created_at || 0) >= ctx.startedAt - 5000,
      );
      const plannedCalls = config.timesPlannedCalls();
      ctx.check(
        newCalls.length <= config.HARD_CAPS.maxCalls,
        `At most ${config.HARD_CAPS.maxCalls} calls placed in this run`,
        `calls=${newCalls.length}`,
      );
      ctx.check(
        newCalls.length === plannedCalls,
        `Exactly ${plannedCalls} calls placed (one incoming+outgoing plus ${extraCalls} extra pair${extraCalls === 1 ? "" : "s"})`,
        `calls=${newCalls.length}`,
      );
      if (ctx.local) {
        const fake = await ctx.fakeCalls();
        const ours = (fake?.calls || []).filter((c) => (c.createdAt || 0) >= ctx.startedAt - 5000);
        const badOut = ours.filter((c) => c.direction === "outbound" && (c.to !== config.CALLER_FROM || c.from !== config.SERVICE_TO));
        const badIn = ours.filter((c) => c.direction === "inbound" && (c.from !== config.CALLER_FROM || c.to !== config.SERVICE_TO));
        ctx.check(
          badOut.length === 0 && badIn.length === 0,
          "Only our own numbers were dialed (fake Telnyx call list)",
          `outbound=${ours.filter((c) => c.direction === "outbound").length} inbound=${ours.filter((c) => c.direction === "inbound").length}`,
        );
        const blocked = ctx.copy ? [config.PROTECTED_NUMBER] : [config.PROTECTED_NUMBER, config.STAFF_TEST_TO];
        ctx.check(
          !ours.some((c) => blocked.includes(c.to) || blocked.includes(c.from)),
          "Protected and staff test numbers were not dialed",
        );
      }
      const secrets = await ctx.browserSecrets(maya);
      ctx.details.browserTokens = secrets;
      ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));
      const clean = await ctx.noOpenLines({ staffs: [maya] });
      ctx.details.cleanEnd = clean;
      ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
      if (ctx.local) {
        for (const c of placedCalls) {
          if (!c.callId) continue;
          const room = await ctx.relayRoom(c.callId);
          ctx.check(room?.ended === true, `Relay room ended (${c.callId.slice(0, 12)})`);
          ctx.check((room?.browsers || []).every((b) => !b.open), `Browser audio socket closed (${c.callId.slice(0, 12)})`);
        }
      }
      completed = true;
    } catch (error) {
      ctx.check(false, "Times flow completed", String(error?.message || error).slice(0, 300));
    } finally {
      if (!completed) {
        try {
          if (maya && maya.page && !maya.page.isClosed()) {
            for (const c of placedCalls) {
              if (!c) continue;
              if (c.ccid && ctx.local) await ctx.callerHangup(c.ccid).catch(() => {});
            }
            await maya.page.getByRole("button", { name: /^Hang up$/ }).first().click({ timeout: 1500 }).catch(() => {});
            await maya.clearLeftoverWrapUp().catch(() => {});
            await maya.setAvailability("Available").catch(() => {});
          }
        } catch {}
      }
      if (draftListener && maya?.page) {
        try {
          maya.page.off("response", draftListener);
        } catch {}
      }
      for (const t of refusalTrackers) t.detach();
      const refusedPresses = summarizeRefusals(refusalTrackers);
      const caveats = [];
      if (answerAfterMs > 0) {
        caveats.push(`Answer pressed after ${answerAfterMs} ms of visible ringing (TIMES_ANSWER_AFTER_MS).`);
      }
      if (extraCalls > 0) {
        caveats.push(`${extraCalls} extra short incoming+outgoing call pair(s) placed (TIMES_CALLS).`);
      }
      saveTimesEvidence(ctx, recorder, {
        caveats,
        extra: {
          answerAfterMs,
          extraCalls,
          plannedCalls: config.timesPlannedCalls(),
          refusedPresses,
          ringStreamAtPress: ringStreamReports,
        },
      });
    }
  },
});
}

if (require.main === module) {
  main();
}

module.exports = {
  summarizeSamples,
  runSummary,
  runCompare,
  fmtMs,
  installHelpers,
  armPress,
  armWait,
  pressAndWait,
  firstAudiblePlaybackMs,
  waitAudible,
  firstAudibleSocketMs,
  firstFrameSocketMs,
  longestNoFrameBetween,
  captureSoundSplit,
  formatSoundSplit,
  toneInfo,
  isHoldTone,
  waitChip,
  defaultOutPath,
  createTimingRecorder,
  ringWaitSuffix,
  answerActionNames,
  ringStreamAtPress,
  attachPressRefusalTracker,
  summarizeRefusals,
  installNoteInputTimer,
  attachDraftResponseListener,
  typeNoteAndWaitSaved,
  saveTimesEvidence,
  printTable,
};
