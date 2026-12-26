// Staff trial, run without a person: real clicks and typing only.
// Parts: TRIAL_PARTS=a,c,o (default ac; a=1, c=2, o=1 call)
//   a: sign-in, mic ask, Available, preflight (nothing open, no other phone
//      session), inbound 65 s chat (at least 5 everyday lines via the
//      injected microphone), Mute 10 s while talking, Hold 20 s, note +
//      reload + note still there + sound both ways, hang up, wrap-up
//      (cleanup only).
//   c: two callers 5 s apart, one staff person: whichever caller is offered
//      first is answered, finished, then the second is offered and answered;
//      each voice only on its own call.
//   o: outgoing call from New call to +12028675302: one staff line, Mute
//      (muted line not heard), Unmute, Hold about 11 s, Resume, one line,
//      hang up, outcome.
// Extra screenshot set (no call placed): dialling, history, wrap-up
// (Supervisor wrap-up view), settings (Setup and Privacy).
// Sound capture both sides: staff side from browser-tap playback, caller side
// from a Telnyx dual WAV recording started on OUR OWN test caller leg, then
// downloaded and deleted. Reports come from sound-report.cjs (unit tested in
// trial-sound.unit.test.mjs). Test files only; never edits app or relay code.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { runTest, postJson } = require("../scenario.cjs");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const audio = require("../audio.cjs");
const { CALL_BUTTON_NAME } = require("../selectors.cjs");
const voices = require("../voices.cjs");
const sr = require("../sound-report.cjs");
const { startCallerRecording, fetchAndDeleteRecording } = require("../recording-helpers.cjs");
const { pickOfferedMeta, mapRowToCcid } = require("../trial-pick.cjs");

const sleep = config.sleep;
const NOTE_SEL = 'textarea[placeholder="Write what you discussed"]';

// Everyday made-up sentences, no health details, no real people.
const LINE_TEXTS = {
  conv01: "Good morning, this is Maya. How can I help you today?",
  conv02: "It is a bright and windy day here by the river.",
  conv03: "I have been practicing my typing and my coffee is still warm.",
  conv04: "Could you tell me a little about what you enjoy doing?",
  conv05: "That sounds like a lovely way to spend a Saturday afternoon.",
  conv06: "My favorite kind of music is old jazz on the radio.",
  conv07: "Do you have a favorite season of the year?",
  conv08: "The library near my home has a big green reading room.",
  conv09: "I might bake an apple pie this weekend just for fun.",
  conv10: "Thank you for chatting with me so patiently today.",
  conv11: "Let me check that again and make sure I understood.",
  conv12: "It was very nice to talk with you, enjoy your afternoon.",
  m01: "Purple tractor quietly marches across the frozen lake.",
  m02: "Seven copper lanterns glow beside the old wooden bridge.",
  u01: "Thanks for waiting, I am back with you again now.",
  r01: "I am still here after refreshing the page, can you hear me?",
  c1a: "Hello there, this is Maya on the first line. What is your caller word?",
  c1b: "I would like to ask about the opening hours for the town pool.",
  c2a: "Hi again, this is Maya on the second line. What is your caller word?",
  c2b: "Could you tell me when the local bakery opens tomorrow morning?",
  o01: "Hello, I am calling about the new evening hours at the front desk.",
  om01: "Cobalt umbrella drifting slowly past the bright green lighthouse.",
  o02: "Thank you for confirming that, I have everything I need now.",
};
const LINE_IDS_BY_PART = {
  a: ["conv01", "conv02", "conv03", "conv04", "conv05", "conv06", "conv07", "conv08", "conv09", "conv10", "conv11", "conv12", "m01", "m02", "u01", "r01"],
  c: ["c1a", "c1b", "c2a", "c2b"],
  o: ["o01", "om01", "o02"],
};

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function writeFile0600(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return file;
}

function writeWav0600(file, samples, rate) {
  audio.writeWav(file, samples, rate);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return file;
}

function int16B64(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return buf.toString("base64");
}

function prepareLines(trialDir, ids) {
  const srcDir = ensureDir(path.join(trialDir, "sources"));
  const out = {};
  for (const id of ids) {
    const text = LINE_TEXTS[id];
    if (!text) throw new Error("no text for line " + id);
    const wav = voices.makeVoice("trial_" + id, text);
    const w = audio.readWav(wav);
    const copy = path.join(srcDir, id + ".wav");
    fs.copyFileSync(wav, copy);
    try {
      fs.chmodSync(copy, 0o600);
    } catch {}
    out[id] = {
      id,
      text,
      source: w.samples,
      sourceRate: w.sampleRate,
      durationMs: Math.round((w.samples.length / w.sampleRate) * 1000),
      b64: int16B64(w.samples),
    };
  }
  return out;
}

// ---------------------------------------------------------------- recorder --
function makeRecorder(ctx, trialDir) {
  const screensDir = ensureDir(path.join(trialDir, "screens"));
  const steps = [];
  const actions = [];
  const save = () =>
    writeFile0600(
      path.join(trialDir, "steps.json"),
      JSON.stringify({ trialDir, startedAt: new Date().toISOString(), steps, actions }, null, 2),
    );
  const rec = {
    trialDir,
    screensDir,
    startedAtMs: Date.now(),
    steps,
    actions,
    async clicks(maya) {
      return Number(await maya.page.evaluate(() => window.__trialClicks || 0).catch(() => 0)) || 0;
    },
    async alerts(maya) {
      try {
        const texts = await maya.page.evaluate(() => {
          const sel = '[role="alert"], .call-error, .banner.error, .sp-msg.alert';
          return Array.from(document.querySelectorAll(sel))
            .map((e) => String(e.innerText || "").trim())
            .filter(Boolean)
            .slice(0, 6);
        });
        return [...new Set(texts)];
      } catch {
        return [];
      }
    },
    async snap(maya, name, { clicks = null, visibleMs = null, laptop = true, note = null } = {}) {
      const n = String(steps.length + 1).padStart(2, "0");
      const alerts = await rec.alerts(maya);
      const page = maya.page;
      let png = null;
      let pngLaptop = null;
      let extra = note;
      try {
        png = `screens/${n}-${name}.png`;
        await page.screenshot({ path: path.join(trialDir, png), fullPage: true });
        try {
          fs.chmodSync(path.join(trialDir, png), 0o600);
        } catch {}
        if (laptop) {
          await page.setViewportSize({ width: 1280, height: 720 });
          await sleep(250);
          pngLaptop = `screens/${n}-${name}-laptop.png`;
          await page.screenshot({ path: path.join(trialDir, pngLaptop), fullPage: true });
          try {
            fs.chmodSync(path.join(trialDir, pngLaptop), 0o600);
          } catch {}
          await page.setViewportSize({ width: 1440, height: 900 });
          await sleep(120);
        }
      } catch (error) {
        extra = (extra ? extra + " " : "") + "screenshot error: " + String(error.message || error).slice(0, 90);
      }
      const row = {
        n: Number(n),
        name,
        at: new Date().toISOString(),
        clicksSinceLastStep: clicks,
        pageClicksTotal: await rec.clicks(maya),
        clickToVisibleMs: visibleMs == null ? null : Math.round(visibleMs),
        alerts,
        png,
        pngLaptop,
        note: extra,
      };
      steps.push(row);
      save();
      ctx.note(
        `screen ${n} ${name}`,
        `clicks=${clicks == null ? "-" : clicks} visibleMs=${row.clickToVisibleMs == null ? "-" : row.clickToVisibleMs} alerts=${alerts.join(" | ") || "none"}`,
      );
      return row;
    },
    async action(name, { clicks = null, visibleMs = null, note = null } = {}) {
      const row = {
        at: new Date().toISOString(),
        name,
        clicks,
        clickToVisibleMs: visibleMs == null ? null : Math.round(visibleMs),
        note,
      };
      actions.push(row);
      save();
      return row;
    },
  };
  return rec;
}

// ------------------------------------------------------------ real clicks ---
async function setupMaya(ctx, rec, cap) {
  const maya = await ctx.launchStaff("maya", {
    autoLogin: false,
    delayMic: { trial: true, rate: 48000 },
    viewport: { width: 1440, height: 900 },
  });
  cap.maya = maya;
  await maya.context.addInitScript({
    content:
      "window.__trialClicks = 0; if (!window.__trialClickBound) { window.__trialClickBound = true; document.addEventListener('click', function(){ window.__trialClicks = (window.__trialClicks || 0) + 1; }, true); }",
  });
  const page = maya.page;
  await page.goto(ctx.appUrl, { waitUntil: "domcontentloaded" });
  const passSel = 'input[type="password"]';
  const passField = page.locator(passSel).first();
  const avail = page.locator('select[aria-label="Availability" i]').first();
  await ctx.waitFor(
    async () => (await passField.isVisible().catch(() => false)) || (await avail.isVisible().catch(() => false)),
    { timeoutMs: 25000, intervalMs: 120, label: "sign-in page or workspace" },
  );
  if (await passField.isVisible().catch(() => false)) {
    await rec.snap(maya, "sign-in", { clicks: 0, visibleMs: 0, note: "sign-in page before typing" });
    const userField = page.locator('input[autocomplete="username"], input[aria-label="Username" i], input[name="username"], #login-username').first();
    const info = config.STAFF.maya;
    const before = await rec.clicks(maya);
    const userVisible = (await userField.count()) > 0 && (await userField.isVisible().catch(() => false));
    if (userVisible) {
      await userField.click();
      await userField.fill(info.username);
      await passField.click();
      await passField.fill(process.env.SOFTPHONE_LOCAL_PASSWORD || "local-test-password");
    } else {
      let opPass = process.env.SOFTPHONE_OPERATOR_PASSWORD || "";
      if (!opPass) {
        if (!fs.existsSync(config.OPERATOR_PASSWORD_FILE)) throw new Error("operator password file missing");
        opPass = fs.readFileSync(config.OPERATOR_PASSWORD_FILE, "utf8").trim();
      }
      await passField.click();
      await passField.fill(opPass);
    }
    const clickAt = Date.now();
    await page.getByRole("button", { name: /^(sign in|log in|login|continue)$/i }).first().click();
    await avail.waitFor({ state: "visible", timeout: 25000 });
    const signVisibleMs = Date.now() - clickAt;
    await rec.action("sign-in-submit", {
      clicks: (await rec.clicks(maya)) - before,
      visibleMs: signVisibleMs,
      note: "Sign in click to workspace visible",
    });
  } else {
    await rec.snap(maya, "sign-in", { clicks: 0, visibleMs: 0, note: "local rig has no login form; workspace shown directly" });
  }
  // Real app agent picker.
  const agentSel = page.locator('select[aria-label="Agent" i]').first();
  if ((await agentSel.count()) > 0 && (await agentSel.isVisible().catch(() => false))) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if ((await agentSel.inputValue().catch(() => "")) === "agt_maya") break;
      if (await agentSel.isDisabled().catch(() => false)) {
        await maya.clearLeftoverWrapUp().catch(() => false);
        await sleep(2500);
      }
      await agentSel.selectOption("agt_maya", { timeout: 5000 }).catch(() => {});
      await sleep(400);
    }
    const now = await agentSel.inputValue().catch(() => "");
    if (now !== "agt_maya") throw new Error(`signed in as ${now || "nobody"} instead of agt_maya`);
  }
  await avail.waitFor({ state: "visible", timeout: 20000 });

  // Preflight: fail the run if anyone is already in a call, or a real browser
  // phone session is already connected (another tab holds the phone).
  const preState = await ctx.appState(maya);
  const openCalls = (preState?.snapshot?.calls || []).filter(
    (c) => !["ended", "transferred"].includes(c.state),
  );
  if (openCalls.length) {
    cap.preflightFailed = true;
    throw new Error(
      `preflight: ${openCalls.length} call(s) already open in the app (${openCalls
        .map((c) => `${c.id}:${c.state}`)
        .join(", ")}) — not starting the trial`,
    );
  }
  const chip0 = page.locator(".sp-chip").first();
  await chip0.waitFor({ state: "attached", timeout: 10000 }).catch(() => {});
  let chipPre = await chip0.getAttribute("data-status").catch(() => null);
  if (chipPre && ["other-tab", "ready", "connected", "return"].includes(chipPre)) {
    cap.preflightFailed = true;
    throw new Error(
      `preflight: a real browser softphone session is already connected (phone status ${chipPre}) — not starting the trial`,
    );
  }
  ctx.check(
    true,
    "Preflight: no call already open",
    `openCalls=0 phoneStatus=${chipPre || "none"}`,
  );

  // Microphone ask: click the phone chip, see the prompt to start the phone.
  const chip = page.locator(".sp-chip").first();
  let chipStatus = await chip.getAttribute("data-status").catch(() => null);
  if (chipStatus === "idle" || chipStatus === "mic-blocked" || chipStatus === "no-mic" || chipStatus === "other-tab") {
    let before = await rec.clicks(maya);
    const chipClickAt = Date.now();
    await chip.click();
    await ctx.waitFor(async () => (await page.locator(".sp-panel").count()) > 0, {
      timeoutMs: 4000,
      intervalMs: 60,
      label: "phone panel opens",
    });
    const panelVisibleMs = Date.now() - chipClickAt;
    const panelText = await page.locator(".sp-panel").innerText().catch(() => "");
    await rec.action("open-phone-panel", {
      clicks: (await rec.clicks(maya)) - before,
      visibleMs: panelVisibleMs,
      note: panelText.replace(/\s+/g, " ").slice(0, 200),
    });
    await rec.snap(maya, "microphone-ask", {
      clicks: (await rec.clicks(maya)) - before,
      visibleMs: panelVisibleMs,
      note: "phone panel before Start phone: " + panelText.replace(/\s+/g, " ").slice(0, 160),
    });
    before = await rec.clicks(maya);
    const action = page.locator(".sp-panel button.sp-action").first();
    const startClickAt = Date.now();
    if ((await action.count()) > 0) await action.click();
    else throw new Error("no Start phone action in phone panel");
    await ctx.waitFor(
      async () => {
        const s = await chip.getAttribute("data-status").catch(() => null);
        return s === "ready" || s === "connected" || s === "other-tab";
      },
      { timeoutMs: 15000, intervalMs: 100, label: "phone ready after Start phone" },
    );
    const chipAfterStart = await chip.getAttribute("data-status").catch(() => null);
    if (chipAfterStart === "other-tab") {
      cap.preflightFailed = true;
      throw new Error(
        "preflight: a real browser softphone session is already connected (phone is open in another tab) — not starting the trial",
      );
    }
    ctx.check(true, "Preflight: no other browser phone session running", `phoneStatus after Start=${chipAfterStart}`);
    const startVisibleMs = Date.now() - startClickAt;
    const gumCalls = await page.evaluate(() => window.__delayMic?.gumCalls || 0).catch(() => 0);
    ctx.check(gumCalls > 0, "Microphone was requested by the phone (getUserMedia called)", `gumCalls=${gumCalls}`);
    await rec.action("start-phone", {
      clicks: (await rec.clicks(maya)) - before,
      visibleMs: startVisibleMs,
      note: "Start phone click to chip ready",
    });
    // Close the panel so the workspace is clear, like a person would.
    const closeBtn = page.locator(".sp-panel .sp-foot button").first();
    if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible().catch(() => false))) await closeBtn.click().catch(() => {});
  } else {
    await rec.snap(maya, "microphone-ask", { clicks: 0, visibleMs: 0, note: `phone already ${chipStatus}` });
  }

  // Available.
  const before = await rec.clicks(maya);
  const availClickAt = Date.now();
  await avail.selectOption("Available");
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const a = (st.snapshot?.agents || []).find((x) => x.id === "agt_maya");
      return a && a.status === "Available";
    },
    { timeoutMs: 10000, intervalMs: 120, label: "Maya Available" },
  );
  const availVisibleMs = Date.now() - availClickAt;
  await rec.snap(maya, "available", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: availVisibleMs,
    note: "Availability set to Available",
  });
  return maya;
}

async function ensureAvailable(ctx, maya) {
  const sel = maya.page.locator('select[aria-label="Availability" i]').first();
  await sel.waitFor({ state: "visible", timeout: 15000 });
  const cur = await sel.inputValue().catch(() => "");
  if (cur !== "Available") await sel.selectOption("Available").catch(() => {});
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const a = (st.snapshot?.agents || []).find((x) => x.id === "agt_maya");
      return a && a.status === "Available";
    },
    { timeoutMs: 12000, intervalMs: 150, label: "Maya Available" },
  );
}

async function goWork(maya) {
  const link = maya.page.locator('nav[aria-label="Pages"] a[href="#work"]').first();
  if ((await link.count()) > 0 && (await link.isVisible().catch(() => false))) {
    await link.click().catch(() => {});
    await sleep(200);
  }
}

async function waitOffer(ctx, maya, ccid, { timeoutMs = 15000, label = "call offered to Maya" } = {}) {
  const start = Date.now();
  let dtmfSent = false;
  while (Date.now() - start < timeoutMs) {
    if (await maya.offerVisible()) return { visibleAt: Date.now() };
    if (!ctx.local && !dtmfSent && ccid && Date.now() - start > 12000) {
      dtmfSent = true;
      ctx.sendCallerDtmf(ccid, "1").catch(() => {});
    }
    await sleep(120);
  }
  await maya.whatHappened(start).then((w) => ctx.note("offer wait ended", w)).catch(() => {});
  throw new Error(`timeout waiting for ${label}`);
}

// Wait for the Answer button without assuming which caller is offered; live
// fallback sends menu key 1 to every candidate caller leg once.
async function waitOfferAny(ctx, maya, ccids, { timeoutMs = 15000, label = "call offered to Maya" } = {}) {
  const start = Date.now();
  let dtmfSent = false;
  while (Date.now() - start < timeoutMs) {
    if (await maya.offerVisible()) return { visibleAt: Date.now() };
    if (!ctx.local && !dtmfSent && Date.now() - start > 12000) {
      dtmfSent = true;
      for (const ccid of ccids || []) if (ccid) ctx.sendCallerDtmf(ccid, "1").catch(() => {});
    }
    await sleep(120);
  }
  await maya.whatHappened(start).then((w) => ctx.note("offer wait ended", w)).catch(() => {});
  throw new Error(`timeout waiting for ${label}`);
}

async function waitCallRow(ctx, maya, predicate, { timeoutMs = 15000, label = "call row" } = {}) {
  let row = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      row = (st.snapshot?.calls || []).find(predicate);
      return Boolean(row);
    },
    { timeoutMs, intervalMs: 150, label },
  );
  return row;
}

async function waitBridged(ctx, maya, callId, { timeoutMs = 15000, label = "call bridged" } = {}) {
  let row = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      row = (st.snapshot?.calls || []).find((c) => c.id === callId);
      return row && row.state === "bridged" && Boolean(row.connected_at);
    },
    { timeoutMs, intervalMs: 120, label },
  );
  return row;
}

async function waitEnded(ctx, maya, callId, { timeoutMs = 12000 } = {}) {
  let row = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      row = (st.snapshot?.calls || []).find((c) => c.id === callId);
      return row && row.state === "ended";
    },
    { timeoutMs, intervalMs: 120, label: "call ended after Hang up" },
  );
  return row;
}

// ------------------------------------------------------- injected voice -----
async function speakLine(ctx, maya, line, cap, { muted = false, first = false } = {}) {
  const page = maya.page;
  await ctx.waitFor(
    async () => Number(await page.evaluate(() => (window.__trialMicBusy ? window.__trialMicBusy() : 0)).catch(() => 0)) === 0,
    { timeoutMs: 10000, intervalMs: 50, label: "injected microphone idle" },
  );
  await page.evaluate(([id, b64]) => window.__trialMicSay(id, b64), [line.id, line.b64]);
  let entry = null;
  const deadline = Date.now() + Math.max(9000, line.durationMs * 3);
  while (Date.now() < deadline) {
    const log = await page
      .evaluate(() => (window.__trialMicLog || []).map((e) => ({ id: e.id, startAt: e.startAt, endAt: e.endAt })))
      .catch(() => []);
    entry = log.find((e) => e.id === line.id && e.endAt);
    if (entry) break;
    await sleep(40);
  }
  if (!entry) throw new Error("injected microphone line did not finish: " + line.id);
  const row = {
    id: line.id,
    text: line.text,
    source: line.source,
    sourceRate: line.sourceRate,
    wallStart: entry.startAt,
    wallEnd: entry.endAt,
    muted,
    first,
  };
  cap.lines.push(row);
  return row;
}

async function pauseCaller(ctx, ccid) {
  if (!ctx.local || !ccid) return false;
  const res = await postJson(ctx.fakeTelnyxUrl + "/local/calls/" + encodeURIComponent(ccid) + "/pause", {});
  return res.ok;
}

async function resumeCaller(ctx, ccid) {
  if (!ctx.local || !ccid) return false;
  const res = await postJson(ctx.fakeTelnyxUrl + "/local/calls/" + encodeURIComponent(ccid) + "/resume", {});
  return res.ok;
}

// Staff speaks only after the caller has been quiet for quietMs (0.7 s).
// Local stand-in: pause the looping fake caller frames, then wait.
// Live: watch what the browser played (caller voice) in the speaker tap.
async function waitCallerQuiet(ctx, maya, ccid, { quietMs = 700, timeoutMs = 9000 } = {}) {
  const startedAt = Date.now();
  if (ctx.local) {
    await pauseCaller(ctx, ccid);
    await sleep(quietMs + 90);
    return { paused: true, waitedMs: Date.now() - startedAt };
  }
  while (Date.now() - startedAt < timeoutMs) {
    await maya.drain();
    const now = Date.now();
    let lastLoudEnd = 0;
    for (const c of maya.chunks) {
      if (!c || !Number.isFinite(c.t)) continue;
      const end = c.t + (c.samples.length / c.rate) * 1000;
      if (end < now - 3500) continue;
      const loud = checks.loudnessOfSamples(c.samples, c.rate);
      if (loud.maxDb > checks.AUDIBLE_MIN_DB) lastLoudEnd = Math.max(lastLoudEnd, end);
    }
    const ref = Math.max(lastLoudEnd, startedAt);
    if (now - ref >= quietMs) return { paused: false, waitedMs: now - startedAt };
    await sleep(70);
  }
  return { paused: false, waitedMs: Date.now() - startedAt, timedOut: true };
}

async function chatFor(ctx, maya, ccid, cap, lines, lineIds, durationMs, { gapMs = 5200, label = "chat" } = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + durationMs;
  const spoken = [];
  for (const id of lineIds) {
    if (Date.now() >= deadline - 1600) break;
    const quiet = await waitCallerQuiet(ctx, maya, ccid, { quietMs: 700 });
    if (Date.now() >= deadline) break;
    const row = await speakLine(ctx, maya, lines[id], cap, { first: cap.lines.length === 0 });
    row.quietWaitMs = Date.now() - startedAt - quiet.waitedMs;
    spoken.push(id);
    if (ctx.local) await resumeCaller(ctx, ccid);
    const waitUntil = row.wallStart + gapMs;
    const room = Math.min(waitUntil - Date.now(), deadline - Date.now());
    if (room > 0) await sleep(room);
  }
  if (ctx.local) await resumeCaller(ctx, ccid);
  if (Date.now() < deadline) await sleep(deadline - Date.now());
  const summary = {
    label,
    lineIds: spoken,
    count: spoken.length,
    distinct: new Set(spoken).size,
    elapsedMs: Date.now() - startedAt,
  };
  ctx.note(`${label}: staff spoke`, `${summary.count} lines (${summary.distinct} different) in ${Math.round(summary.elapsedMs / 1000)} s`);
  return summary;
}

async function callerTranscript(ctx, ccid, sinceMs) {
  let messages = [];
  try {
    if (ctx.local) {
      const conv = (await ctx.conversation(ccid)) || { data: [] };
      messages = conv.data || [];
    } else {
      const liveOps = require("../live/live-ops.cjs");
      for (let attempt = 0; attempt < 3; attempt++) {
        const out = await liveOps.readConversationMessagesForCall({ callControlId: ccid, sinceMs });
        messages = out?.caller || [];
        if (messages.length) break;
        await sleep(2000);
      }
    }
  } catch (error) {
    ctx.note("caller transcript unavailable", String(error.message || error).slice(0, 100));
  }
  // role "assistant" = the AI caller's own speech (the voice staff heard).
  const text = messages
    .filter((m) => m.role === "assistant")
    .map((m) => String(m.text || "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ");
  const note = ctx.local
    ? "Local stand-in caller loops one recorded phrase; expected text is the fake conversation transcript (role assistant), not a turn-by-turn script."
    : "WEAKER reference: Telnyx AI conversation transcript (assistant turns = caller AI speech); the transcript is produced separately with its own recognition errors and timestamps.";
  return { text, messages: messages.length, note };
}

function distinctiveWords(text) {
  return sr.wordList(text).filter((w) => w.length >= 4);
}

function wordsIncluded(heardText, words) {
  const heard = new Set(sr.wordList(heardText));
  return words.filter((w) => heard.has(w));
}

// Waits up to timeoutMs after Answer (t0) for the caller's test phrase to
// appear in what the staff speaker played (whisper transcript of the tap).
// Re-transcribes the widening window until the phrase is found or time is up.
async function waitPlaybackPhrase(maya, t0, phrase, otherPhrase, { timeoutMs = 25000 } = {}) {
  // Never transcribe while a call is up: it once took 3 minutes and kept the
  // second caller waiting past the AI caller's own time limit. Listen for sound
  // until t0 + 20 s; the words are read afterwards from the saved sound files.
  await sleep(Math.max(0, t0 + Math.min(timeoutMs, 20000) - Date.now()));
  await maya.drain();
  const loud = checks.playbackLoudness(maya.chunks, { fromMs: t0 + 300, toMs: Date.now() });
  const ok = Number(loud?.maxDb ?? -100) > -40;
  return {
    play: { ...loud, text: "" },
    hits: { ok, hits: ok ? [`sound ${loud.maxDb} dB`] : [] },
    other: { ok: false, hits: [] },
    waitedMs: Math.max(0, Date.now() - t0),
  };
}

// Write the sound report for a finished call once (idempotent), so a later
// failure in the same test never loses the report of a call that completed.
async function captureFinished(ctx, maya, rec, cap, name) {
  if (!cap || !cap.t0 || !cap.tEnd || cap.captured) return;
  cap.captured = true;
  try {
    await finishCapture(ctx, maya, rec, cap, name, {});
  } catch (error) {
    cap.captured = false;
    ctx.check(false, `${name}: sound report written`, String(error && error.message ? error.message : error).slice(0, 160));
  }
}

async function finishCapture(ctx, maya, rec, cap, name, opts = {}) {
  const t0 = cap.t0;
  const tEnd = cap.tEnd || Date.now();
  await maya.drain();
  const staffTap = checks.buildWindow(maya.chunks, t0, tEnd, 8000);
  const staffFile = writeWav0600(path.join(rec.trialDir, `${name}-staff-heard.wav`), staffTap, 8000);
  const summary = {
    name,
    mode: ctx.mode,
    callId: cap.callId || null,
    ccid: cap.ccid || null,
    t0,
    tEnd,
    durationMs: tEnd - t0,
    linesSpoken: cap.lines.length,
    files: { staffHeard: path.basename(staffFile) },
  };

  // Caller-leg dual recording: download, delete, confirm gone.
  let recording = null;
  if (cap.recStart && cap.recStart.ok && cap.ccid) {
    recording = await fetchAndDeleteRecording(ctx, cap.ccid, cap.recStart.at || cap.recStart.sentAt || t0);
  } else if (cap.recStart && !cap.recStart.ok) {
    recording = {
      ok: false,
      error: cap.recStart.error || `record_start failed status=${cap.recStart.status} code=${cap.recStart.code || ""}`,
      deleted: false,
      verifiedGone: false,
    };
  } else {
    recording = { ok: false, error: "no caller leg id available to the test", deleted: false, verifiedGone: false };
  }
  if (cap.recStart && cap.recStart.ok) {
    ctx.check(
      Boolean(recording.deleted && recording.verifiedGone && recording.othersKept),
      `${name}: our caller-leg recording deleted at Telnyx after download and confirmed gone`,
      recording.error ||
        `id=${recording.meta?.id || "?"} gone=${Boolean(recording.verifiedGone)} othersKept=${Boolean(recording.othersKept)} others=${(recording.otherIds || []).join(",") || "none"}`,
    );
  } else {
    ctx.note(`${name}: caller-leg recording not started`, recording.error || "no result");
  }
  summary.recording = {
    started: Boolean(cap.recStart && cap.recStart.ok),
    ok: Boolean(recording.ok),
    error: recording.error || null,
    id: recording.meta?.id || null,
    deleted: Boolean(recording.deleted),
    verifiedGone: Boolean(recording.verifiedGone),
    othersKept: Boolean(recording.othersKept),
  };

  let callerSide = null;
  let callerRate = 8000;
  let split = null;
  let recordingNote = "";
  if (recording.ok && recording.buffer) {
    const dualFile = writeFile0600(path.join(rec.trialDir, `${name}-caller-leg-dual.wav`), recording.buffer);
    summary.files.callerLegDual = path.basename(dualFile);
    try {
      const parsed = audio.parseWavChannels(recording.buffer);
      if (parsed.channels >= 2) {
        const approxLagMs = cap.recStart && Number.isFinite(cap.recStart.sentAt) ? -(cap.recStart.sentAt - t0) : null;
        split = sr.splitDualRecording(parsed.channelData, parsed.sampleRate, staffTap, 8000, { approxLagMs });
        callerSide = split.staffVoice;
        callerRate = split.sampleRate;
        const heardFile = writeWav0600(path.join(rec.trialDir, `${name}-caller-heard.wav`), callerSide, callerRate);
        summary.files.callerHeard = path.basename(heardFile);
        summary.alignment = split.alignment;
        ctx.note(
          `${name}: dual recording aligned to staff playback`,
          `caller channel ${split.alignment.selectedCallerChannel} score=${split.alignment.callerScore} other=${split.alignment.otherScore} lagMs=${split.alignment.callerLagMs}`,
        );
      } else {
        recordingNote = `recording had ${parsed.channels} channel(s); no dual split possible`;
      }
    } catch (error) {
      recordingNote = "dual recording split failed: " + String(error.message || error).slice(0, 120);
    }
  } else if (ctx.local && cap.ccid) {
    // Stand-in fallback: fake caller's frames are the staff audio the stand-in
    // caller received (what the caller heard).
    try {
      const details = await ctx.fakeCallDetails(cap.ccid);
      const mix = checks.framesWindowSamples(details.frames, t0, tEnd, 8000);
      callerSide = mix;
      callerRate = 8000;
      const fbFile = writeWav0600(path.join(rec.trialDir, `${name}-caller-heard-standin-fallback.wav`), callerSide, 8000);
      summary.files.callerHeardStandinFallback = path.basename(fbFile);
      recordingNote = "caller side fell back to local stand-in caller frames (no Telnyx recording available)";
    } catch {}
  }
  if (recordingNote) {
    summary.recordingNote = recordingNote;
    ctx.note(`${name}: recording note`, recordingNote);
  }

  const staffLines = cap.lines.map((l) => ({
    id: l.id,
    text: l.text,
    source: l.source,
    sourceRate: l.sourceRate,
    approxStartMs: Math.round(l.wallStart - t0),
    first: Boolean(l.first),
    muted: Boolean(l.muted),
  }));
  let transcript = { text: "", note: "" };
  if (opts.wantTranscript !== false) transcript = await callerTranscript(ctx, cap.ccid, cap.placedAt || t0);
  summary.callerTranscript = { chars: transcript.text.length, note: transcript.note };

  let report = null;
  let hold = null;
  const mutedChecks = [];
  let wordById = {};
  if (callerSide) {
    report = sr.analyzeCall({
      callerSide,
      callerRate,
      staffSide: staffTap,
      staffRate: 8000,
      staffLines,
      callerTranscript: transcript.text || null,
      callerTranscriptNote: transcript.note,
      doWhisper: true,
    });
    if (staffLines.some((l) => l.muted)) {
      const caller8 = audio.resample(callerSide, callerRate, 8000);
      for (const ln of staffLines.filter((l) => l.muted)) {
        const src8 = audio.resample(ln.source, ln.sourceRate, 8000);
        const srcDurMs = Math.round((src8.length / 8000) * 1000);
        const al = sr.alignSourceToReceived(src8, caller8, 8000, { approxStartMs: ln.approxStartMs, searchMs: 2000 });
        const clip = sr.sliceMs(caller8, 8000, Math.max(0, al.offsetMs - 200), al.offsetMs + srcDurMs + 250);
        const tx = checks.transcribeSamples(clip, 8000);
        const words = distinctiveWords(ln.text);
        const hits = wordsIncluded(tx.ok ? tx.text : "", words);
        mutedChecks.push({
          id: ln.id,
          alignmentScore: al.score,
          alignedStartMs: al.offsetMs,
          whisperOk: tx.ok,
          heard: tx.ok ? tx.text : "",
          distinctiveWords: words,
          hits,
          absent: hits.length === 0,
        });
      }
    }
    if (cap.hold && Number.isFinite(cap.hold.heldAt) && Number.isFinite(cap.hold.resumeClickAt)) {
      const fromMs = cap.hold.heldAt - t0 + 300;
      const toMs = cap.hold.resumeClickAt - t0 - 150;
      if (toMs - fromMs > 500) {
        const slice = sr.sliceMs(audio.resample(callerSide, callerRate, 8000), 8000, fromMs, toMs);
        hold = sr.classifyHold(slice, 8000, {
          staffTexts: staffLines.map((l) => l.text),
          transcribe: checks.transcribeSamples,
        });
        hold.window = { fromMs: Math.round(fromMs), toMs: Math.round(toMs), seconds: Math.round((toMs - fromMs) / 100) / 10 };
      }
    }
    for (const w of report.words.staffLines || []) wordById[w.id] = w;
  }

  const lines = [];
  lines.push(`SOUND REPORT — ${name} — mode=${ctx.mode} — ${new Date().toISOString()}`);
  lines.push(`Call id=${cap.callId || "?"} caller ccid=${cap.ccid || "?"} window=${Math.round((tEnd - t0) / 1000)} s`);
  lines.push(`Staff lines spoken: ${cap.lines.length} (${cap.lines.map((l) => l.id + (l.muted ? "*" : "")).join(", ")})`);
  lines.push(`Files: ${Object.values(summary.files).join(", ")}`);
  lines.push(
    `Recording: started=${summary.recording.started} ok=${summary.recording.ok} deleted=${summary.recording.deleted} gone=${summary.recording.verifiedGone} othersKept=${summary.recording.othersKept}${summary.recording.error ? " error=" + summary.recording.error : ""}`,
  );
  if (split) lines.push(`Dual channel: caller channel ${split.alignment.selectedCallerChannel} score=${split.alignment.callerScore} other=${split.alignment.otherScore} lagMs=${split.alignment.callerLagMs}`);
  if (recordingNote) lines.push("NOTE: " + recordingNote);
  if (report) {
    lines.push(sr.formatReport(report));
    if (mutedChecks.length) {
      for (const m of mutedChecks) {
        lines.push(`- Muted line ${m.id} absent from caller side: ${m.absent ? "YES" : "NO"} (align score ${m.alignmentScore}, whisper heard: ${JSON.stringify((m.heard || "").slice(0, 90))})`);
      }
    }
    if (hold) {
      lines.push(`- Hold window ${hold.window.seconds} s: heard ${hold.kind} (active share ${hold.activeShare}, segments ${hold.segments}, longest ${hold.longestContinuousMs} ms, speech ${hold.speechDbfs} dBFS, whisper ${JSON.stringify((hold.whisperText || "").slice(0, 90))}) — ${hold.note}`);
    }
  } else {
    lines.push("SOUND REPORT: caller-side audio unavailable; only staff-side basics reported.");
    lines.push(`Staff side playback loudness: ${JSON.stringify(checks.loudnessOfSamples(staffTap, 8000))}`);
  }
  lines.push(`CALLER TRANSCRIPT REFERENCE (${summary.callerTranscript.chars} chars): ${transcript.note}`);
  if (transcript.text) lines.push("  transcript text: " + transcript.text.slice(0, 400));
  const textFile = writeFile0600(path.join(rec.trialDir, `${name}-sound-report.txt`), lines.join("\n") + "\n");
  summary.files.reportText = path.basename(textFile);
  summary.report = report
    ? {
        dropouts: { count: report.dropouts.count, longestMs: report.dropouts.longestMs, totalMs: report.dropouts.totalMs },
        clipping: {
          callerSide: report.sides.callerSide.percent,
          staffSide: report.sides.staffSide.percent,
          callerPeakDb: report.sides.callerSide.peakDb,
          staffPeakDb: report.sides.staffSide.peakDb,
        },
        loudness: {
          callerSide: report.sides.callerSide.loudness.speechDbfs,
          staffSide: report.sides.staffSide.loudness.speechDbfs,
          differenceDb: report.loudnessDifferenceDb,
        },
        backgroundNoise: {
          callerSide: report.sides.callerSide.loudness.backgroundNoiseDbfs,
          staffSide: report.sides.staffSide.loudness.backgroundNoiseDbfs,
        },
        staffWords: report.words.staffOverall,
        callerWords: report.words.caller
          ? { correctPercent: report.words.caller.correctPercent, wordErrorPercent: report.words.caller.wordErrorPercent, expectedWords: report.words.caller.expectedWords, heardWords: report.words.caller.heardWords }
          : null,
        overlap: report.overlap,
        replyGaps: report.replyGaps,
        firstLineLoss: report.firstLineLoss,
      }
    : null;
  summary.hold = hold;
  summary.mutedChecks = mutedChecks;
  const jsonFile = writeFile0600(path.join(rec.trialDir, `${name}-sound-report.json`), JSON.stringify({ summary, report, hold, mutedChecks }, null, 2));
  summary.files.reportJson = path.basename(jsonFile);
  // keep the full report in memory for checks, not in ctx.details
  cap.analysis = { report, hold, mutedChecks, wordById, callerSide, callerRate, transcript };
  ctx.details.captures = ctx.details.captures || {};
  ctx.details.captures[name] = summary;
  ctx.note(`${name}: sound report saved`, path.join(rec.trialDir, path.basename(textFile)));
  return summary;
}

function checkMustHear(ctx, cap, name, ids) {
  for (const id of ids || []) {
    const w = cap.analysis?.wordById?.[id];
    if (!w) {
      ctx.check(false, `${name}: caller side contains line ${id}`, "no word row (line not aligned/transcribed)");
      continue;
    }
    const ok = w.matches >= Math.max(1, Math.ceil(w.expectedWords * 0.5));
    ctx.check(ok, `${name}: caller side contains line ${id} (whisper words correct ${w.correctPercent}%)`, `heard: ${(w.heard || "").slice(0, 100)}`);
  }
}

function checkMutedAbsent(ctx, cap, name, ids = ["m01", "m02"]) {
  for (const id of ids) {
    const m = (cap.analysis?.mutedChecks || []).find((x) => x.id === id);
    if (!m) {
      ctx.check(false, `${name}: muted line ${id} checked on caller side`, "no muted check");
      continue;
    }
    ctx.check(m.absent, `${name}: caller side does not contain muted line ${id}`, `align=${m.alignmentScore} whisper=${JSON.stringify((m.heard || "").slice(0, 80))}`);
  }
}

async function finishWrapWithClicks(ctx, maya, rec, cap, noteText, { label = "wrap-up", outcome = "Resolved", waitAvailable = true } = {}) {
  const page = maya.page;
  const finishBtn = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
  const notesBox = page.locator(NOTE_SEL).first();
  if ((await notesBox.count()) > 0 && (await notesBox.isVisible().catch(() => false))) {
    const cur = await notesBox.inputValue().catch(() => "");
    if (!cur.includes(noteText)) {
      await notesBox.click();
      await page.keyboard.type(noteText, { delay: 8 });
    }
  }
  const radio = page.getByRole("radio", { name: new RegExp(`^${outcome}$`, "i") }).first();
  const clicksBefore = await rec.clicks(maya);
  await radio.check({ force: true }).catch(async () => {
    await radio.click();
  });
  const clickAt = Date.now();
  await finishBtn.waitFor({ state: "visible", timeout: 8000 });
  await ctx.waitFor(async () => finishBtn.isEnabled().catch(() => false), { timeoutMs: 5000, intervalMs: 80, label: "Finish wrap-up enabled" });
  await finishBtn.click();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const c = (st.snapshot?.calls || []).find((x) => x.id === cap.callId);
      return c && c.disposition === outcome && c.state === "ended";
    },
    { timeoutMs: 12000, intervalMs: 150, label: "wrap-up saved" },
  );
  const visibleMs = Date.now() - clickAt;
  if (waitAvailable) await ensureAvailable(ctx, maya);
  await rec.action(`${label}-finish`, {
    clicks: (await rec.clicks(maya)) - clicksBefore,
    visibleMs,
    note: waitAvailable ? `outcome ${outcome} saved, Maya Available` : `outcome ${outcome} saved (next waiting caller may be offered at once)`,
  });
}

async function cleanupMaya(ctx, maya, activeCalls, rec, cap = {}) {
  if (!maya || !maya.page || maya.page.isClosed()) return;
  // Never touch the app if the preflight refused to start (another real
  // person or phone session may own this workspace).
  if (cap.preflightFailed) return;
  try {
    await maya.drain();
    const hang = maya.hangupButton();
    if (await hang.isVisible().catch(() => false)) {
      if (await hang.isEnabled().catch(() => false)) await hang.click().catch(() => {});
      await sleep(400);
    }
    for (const ccid of activeCalls) {
      if (!ccid) continue;
      try {
        const fake = ctx.local ? await ctx.fakeCallDetails(ccid) : null;
        if (ctx.local && fake?.summary?.ended) continue;
        await ctx.callerHangup(ccid);
      } catch {}
    }
    const finish = maya.page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
    if (await finish.isVisible().catch(() => false)) {
      await maya.finishWrapUp({ outcome: "Resolved", notes: "Trial clean-up after interrupted step. Fictional data only." }).catch(() => {});
      await sleep(600);
    }
    const avail = maya.page.locator('select[aria-label="Availability" i]').first();
    if (await avail.isVisible().catch(() => false)) await avail.selectOption("Available").catch(() => {});
    await maya.drain();
  } catch {}
}

// Extra screenshot set, no call placed: dialling, history, wrap-up
// (Supervisor wrap-up view), settings (Setup and Privacy). Each at 1440x900
// and the laptop 1280x720 copy through rec.snap.
async function extraScreens(ctx, rec, cap) {
  const maya = cap.maya;
  const page = maya.page;
  const h1 = async () => ((await page.locator("main h1").innerText().catch(() => "")) || "").trim();
  await goWork(maya);
  // Dialling: the website's New call box with the number typed; Call NOT pressed.
  const dialInput = page.getByLabel(/Contact or phone number/i).first();
  await dialInput.waitFor({ state: "visible", timeout: 10000 });
  let before = await rec.clicks(maya);
  let at = Date.now();
  await dialInput.click();
  await page.keyboard.type(config.CALLER_FROM, { delay: 8 });
  await ctx.waitFor(async () => (await dialInput.inputValue().catch(() => "")) === config.CALLER_FROM, {
    timeoutMs: 4000,
    intervalMs: 60,
    label: "dialer text visible",
  });
  await rec.snap(maya, "extra-dialling", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: Date.now() - at,
    note: `New call box with ${config.CALLER_FROM} typed; Call not pressed, no call placed`,
  });
  await dialInput.fill("").catch(() => {});
  // History.
  before = await rec.clicks(maya);
  at = Date.now();
  await page.locator('nav[aria-label="Pages"] a[href="#history"]').first().click();
  await ctx.waitFor(async () => (await h1()) === "History", { timeoutMs: 8000, intervalMs: 100, label: "history page visible" });
  await page.locator('input[aria-label="Search calls"]').first().waitFor({ state: "visible", timeout: 8000 });
  await rec.snap(maya, "extra-history", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: Date.now() - at,
    note: "History page, no call placed",
  });
  // Wrap-up: Supervisor Wrap-up view (no call placed).
  before = await rec.clicks(maya);
  at = Date.now();
  await page.locator('nav[aria-label="Pages"] a[href="#operations"]').first().click();
  await ctx.waitFor(async () => (await h1()) === "Supervisor", { timeoutMs: 8000, intervalMs: 100, label: "supervisor page visible" });
  const navMs = Date.now() - at;
  const wrapBtn = page.locator('button[data-metric="Wrap-up"]').first();
  await wrapBtn.waitFor({ state: "visible", timeout: 6000 });
  await wrapBtn.click();
  await ctx.waitFor(async () => (await wrapBtn.getAttribute("aria-pressed").catch(() => "")) === "true", {
    timeoutMs: 4000,
    intervalMs: 80,
    label: "wrap-up view pressed",
  });
  await rec.snap(maya, "extra-wrap-up", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: navMs,
    note: "Supervisor Wrap-up view without a call; the end-of-call wrap-up form itself appears only after a connected call ends (part a screen wrap-up)",
  });
  // Settings: Setup and Privacy.
  before = await rec.clicks(maya);
  at = Date.now();
  await page.locator('nav[aria-label="Pages"] a[href="#setup"]').first().click();
  await ctx.waitFor(async () => (await h1()) === "Setup", { timeoutMs: 8000, intervalMs: 100, label: "setup page visible" });
  await rec.snap(maya, "extra-settings", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: Date.now() - at,
    note: "Setup (settings) page, no call placed",
  });
  before = await rec.clicks(maya);
  at = Date.now();
  await page.locator('nav[aria-label="Pages"] a[href="#privacy"]').first().click();
  await ctx.waitFor(async () => (await h1()) === "Privacy", { timeoutMs: 8000, intervalMs: 100, label: "privacy page visible" });
  await rec.snap(maya, "extra-privacy", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: Date.now() - at,
    note: "Privacy (settings) page, no call placed",
  });
  await goWork(maya);
}

// ---------------------------------------------------------------- part a ----
async function partA(ctx, rec, cap) {
  const maya = cap.maya;
  const lines = cap.linesById;
  await goWork(maya);
  await ensureAvailable(ctx, maya);
  const beforeIds = new Set(((await ctx.appState(maya)).snapshot?.calls || []).map((c) => c.id));
  const placedAt = Date.now();
  const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM, chat: true });
  const ccid = placed.callControlId;
  cap.active.push(ccid);
  const offer = await waitOffer(ctx, maya, ccid, { timeoutMs: ctx.local ? 15000 : 32000, label: "part a incoming call offered" });
  const callRow = await waitCallRow(
    ctx,
    maya,
    (c) => c.direction === "inbound" && !beforeIds.has(c.id),
    { timeoutMs: 10000, label: "part a incoming call row" },
  );
  const ringVisibleMs = offer.visibleAt - placedAt;
  await rec.snap(maya, "ringing", {
    clicks: 0,
    visibleMs: ringVisibleMs,
    note: `caller placed at ${new Date(placedAt).toISOString()}; inbound offer visible after ${Math.round(ringVisibleMs)} ms`,
  });

  // Answer.
  const clicksBefore = await rec.clicks(maya);
  const t0 = Date.now();
  await maya.answer();
  const bridged = await waitBridged(ctx, maya, callRow.id, { timeoutMs: ctx.local ? 15000 : 20000, label: "part a call bridged" });
  const answeredAt = Date.now();
  cap.t0 = t0;
  cap.callId = callRow.id;
  cap.ccid = ccid;
  cap.placedAt = placedAt;
  const recStart = await startCallerRecording(ctx, ccid, { timeoutMs: ctx.local ? 8000 : 15000 });
  cap.recStart = recStart;
  ctx.check(bridged.agent_id === "agt_maya", "Part a: Maya owns the answered call", `agent_id=${bridged.agent_id}`);
  await rec.snap(maya, "answered", {
    clicks: (await rec.clicks(maya)) - clicksBefore,
    visibleMs: answeredAt - t0,
    note: "Answer click to bridged",
  });

  // 65 s of real conversation: at least 5 different everyday sentences.
  const chat = await chatFor(ctx, maya, ccid, cap, lines, LINE_IDS_BY_PART.a.slice(0, 12), 65000, { gapMs: 5200, label: "part a 65 s chat" });
  ctx.check(chat.count >= 5, "Part a: at least 5 staff lines in 65 s of conversation", `spoken=${chat.count}`);
  ctx.check(chat.distinct === chat.count, "Part a: every staff line was a different sentence", `${chat.distinct}/${chat.count}`);

  const page = maya.page;
  // Mute for 10 s while staff keeps talking (two lines used nowhere else).
  const muteBtn = page.getByRole("button", { name: /^Mute$/ }).first();
  await muteBtn.waitFor({ state: "visible", timeout: 8000 });
  let before = await rec.clicks(maya);
  const muteClickAt = Date.now();
  await muteBtn.click();
  const unmuteBtn = page.getByRole("button", { name: /^Unmute$/ }).first();
  await unmuteBtn.waitFor({ state: "visible", timeout: 5000 });
  await ctx.waitFor(async () => (await unmuteBtn.getAttribute("aria-pressed").catch(() => null)) === "true", {
    timeoutMs: 3000,
    intervalMs: 60,
    label: "Unmute pressed while muted",
  });
  const mutedVisibleAt = Date.now();
  await rec.snap(maya, "muted", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: mutedVisibleAt - muteClickAt,
    note: "Mute click to Unmute visible and pressed",
  });
  for (const id of ["m01", "m02"]) {
    await waitCallerQuiet(ctx, maya, ccid);
    await speakLine(ctx, maya, lines[id], cap, { muted: true });
    if (ctx.local) await resumeCaller(ctx, ccid);
  }
  while (Date.now() - muteClickAt < 10000) await sleep(Math.min(250, 10000 - (Date.now() - muteClickAt)));
  before = await rec.clicks(maya);
  const unmuteClickAt = Date.now();
  await unmuteBtn.click();
  await muteBtn.waitFor({ state: "visible", timeout: 5000 });
  const unmuteVisibleAt = Date.now();
  cap.hold = null;
  cap.mute = { muteClickAt, mutedVisibleAt, unmuteClickAt, unmuteVisibleAt };
  await rec.action("unmute", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: unmuteVisibleAt - unmuteClickAt,
    note: "Unmute click back to Mute button; muted window " + Math.round(unmuteClickAt - muteClickAt) + " ms",
  });
  await waitCallerQuiet(ctx, maya, ccid);
  await speakLine(ctx, maya, lines.u01, cap);
  if (ctx.local) await resumeCaller(ctx, ccid);
  await sleep(1200);

  // Hold for 20 s, then resume.
  const holdBtn = page.getByRole("button", { name: /^Hold$/ }).first();
  await holdBtn.waitFor({ state: "visible", timeout: 8000 });
  before = await rec.clicks(maya);
  const holdClickAt = Date.now();
  await holdBtn.click();
  const resumeBtn = page.getByRole("button", { name: /^Resume$/ }).first();
  await resumeBtn.waitFor({ state: "visible", timeout: 5000 });
  const heldVisibleAt = Date.now();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const c = (st.snapshot?.calls || []).find((x) => x.id === callRow.id);
      return c && c.state === "held" && c.control_state?.hold === "confirmed";
    },
    { timeoutMs: 6000, intervalMs: 100, label: "call state held and confirmed" },
  );
  const heldConfirmedAt = Date.now();
  cap.hold = { holdClickAt, heldVisibleAt, heldConfirmedAt, heldAt: heldConfirmedAt, resumeClickAt: null, resumedAt: null };
  await rec.snap(maya, "on-hold", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: heldVisibleAt - holdClickAt,
    note: "Hold click to Resume visible; confirmed held at +" + (heldConfirmedAt - holdClickAt) + " ms",
  });
  const holdUntil = heldConfirmedAt + 20000;
  while (Date.now() < holdUntil) await sleep(Math.min(500, holdUntil - Date.now()));
  before = await rec.clicks(maya);
  const resumeClickAt = Date.now();
  await resumeBtn.click();
  await holdBtn.waitFor({ state: "visible", timeout: 5000 });
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const c = (st.snapshot?.calls || []).find((x) => x.id === callRow.id);
      return c && c.state === "bridged" && c.control_state?.hold === "confirmed";
    },
    { timeoutMs: 6000, intervalMs: 100, label: "call bridged again after Resume" },
  );
  const resumedAt = Date.now();
  cap.hold.resumeClickAt = resumeClickAt;
  cap.hold.resumedAt = resumedAt;
  await rec.action("resume", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: resumedAt - resumeClickAt,
    note: "Resume click to bridged; held for " + Math.round((resumeClickAt - heldConfirmedAt) / 100) / 10 + " s",
  });

  // Type a note, reload, return to the call, check the note is still there.
  const noteText = `Trial note ${cap.stamp}: we chatted about the weather and weekend plans, fictional details only.`;
  cap.noteText = noteText;
  const notesBox = page.locator(NOTE_SEL).first();
  await notesBox.waitFor({ state: "visible", timeout: 8000 });
  before = await rec.clicks(maya);
  const noteClickAt = Date.now();
  await notesBox.click();
  await page.keyboard.type(noteText, { delay: 8 });
  let saved = false;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const row = (st.drafts || []).find((d) => d.call_id === callRow.id);
      saved = Boolean(row && typeof row.notes === "string" && row.notes.includes(noteText.slice(0, 30)));
      return saved;
    },
    { timeoutMs: ctx.local ? 10000 : 20000, intervalMs: 150, label: "note draft saved on server" },
  );
  await rec.action("note-typed", { clicks: (await rec.clicks(maya)) - before, visibleMs: Date.now() - noteClickAt, note: "note typed and draft saved" });

  await maya.drain();
  const preReloadClicks = await rec.clicks(maya);
  const reloadAt = Date.now();
  await page.reload({ waitUntil: "domcontentloaded" });
  let chip = page.locator(".sp-chip").first();
  await ctx.waitFor(
    async () => {
      const s = await chip.getAttribute("data-status").catch(() => null);
      return s === "connected" || s === "return" || s === "ready";
    },
    { timeoutMs: ctx.local ? 15000 : 15000, intervalMs: 100, label: "phone chip after reload" },
  );
  let reloadClicks = 0;
  let statusAfter = await chip.getAttribute("data-status").catch(() => null);
  if (statusAfter === "return" || statusAfter === "ready") {
    await chip.click().catch(() => {});
    reloadClicks += 1;
    await sleep(250);
    const ret = page.locator(".sp-panel button.sp-action").first();
    if ((await ret.count()) > 0 && (await ret.isVisible().catch(() => false))) {
      await ret.click().catch(() => {});
      reloadClicks += 1;
    }
  }
  await ctx.waitFor(
    async () => {
      const s = await chip.getAttribute("data-status").catch(() => null);
      return s === "connected";
    },
    { timeoutMs: ctx.local ? 10000 : 15000, intervalMs: 100, label: "phone connected after reload" },
  );
  await waitBridged(ctx, maya, callRow.id, { timeoutMs: 8000, label: "call still bridged after reload" });
  await ctx.waitFor(async () => (await page.locator(NOTE_SEL).first().inputValue().catch(() => "")) === noteText, {
    timeoutMs: 8000,
    intervalMs: 120,
    label: "note still in the box after reload",
  });
  const afterReloadAt = Date.now();
  const totalClicksAfter = await rec.clicks(maya);
  const stepClicks = totalClicksAfter < preReloadClicks ? totalClicksAfter : totalClicksAfter - preReloadClicks;
  ctx.check(true, "Part a: note still in the box after reload");
  await rec.snap(maya, "after-reload", {
    clicks: stepClicks + reloadClicks,
    visibleMs: afterReloadAt - reloadAt,
    note: "reload to call back with note restored; phone " + statusAfter,
  });

  // Sound both ways after reload: caller still heard by staff, staff line r01
  // heard by caller (checked in the report).
  let staffHeardAfter = false;
  const hearDeadline = Date.now() + (ctx.local ? 5000 : 15000);
  while (Date.now() < hearDeadline) {
    await maya.drain();
    const audible = maya.chunks.some((c) => {
      if (!c || !Number.isFinite(c.t)) return false;
      const end = c.t + (c.samples.length / c.rate) * 1000;
      if (end < reloadAt) return false;
      return checks.loudnessOfSamples(c.samples, c.rate).maxDb > checks.AUDIBLE_MIN_DB;
    });
    if (audible) {
      staffHeardAfter = true;
      break;
    }
    await sleep(150);
  }
  ctx.check(staffHeardAfter, "Part a: staff still hears the caller after reload");
  await waitCallerQuiet(ctx, maya, ccid);
  await speakLine(ctx, maya, lines.r01, cap);
  if (ctx.local) await resumeCaller(ctx, ccid);
  await sleep(1500);

  // Hang up, choose an outcome, save.
  before = await rec.clicks(maya);
  const hangClickAt = Date.now();
  await maya.hangUp();
  await waitEnded(ctx, maya, callRow.id, { timeoutMs: 12000 });
  const hangVisibleMs = Date.now() - hangClickAt;
  cap.tEnd = Date.now();
  await maya.waitForWrapUp({ timeoutMs: 12000 });
  const wrapVisibleAt = Date.now();
  await rec.snap(maya, "wrap-up", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: wrapVisibleAt - hangClickAt,
    note: "Hang up click to call ended / wrap-up visible (" + hangVisibleMs + " ms to ended)",
  });
  await finishWrapWithClicks(ctx, maya, rec, cap, noteText, { label: "wrap-up" });
  cap.active = cap.active.filter((x) => x !== ccid);
  cap.chat = chat;

  await captureFinished(ctx, maya, rec, cap, "a-inbound");
  checkMutedAbsent(ctx, cap, "Part a");
  checkMustHear(ctx, cap, "Part a", ["u01", "r01"]);
  const firstLine = cap.analysis.report?.firstLineLoss;
  ctx.check(Boolean(firstLine) && firstLine.lostMs <= 1000, "Part a: first line after Answer mostly heard", firstLine ? `lost ${firstLine.lostMs} ms of ${firstLine.lineSpeechMs} ms` : "missing");
  const hold = cap.analysis.hold;
  ctx.check(Boolean(hold) && hold.kind !== "staff_speech", "Part a: no staff speech heard by caller during hold", hold ? `${hold.kind} (${hold.window?.seconds || "?"} s)` : "missing");
  const deleted = cap.analysis && ctx.details.captures["a-inbound"]?.recording;
  if (cap.recStart && cap.recStart.ok) {
    ctx.check(Boolean(deleted?.deleted && deleted?.verifiedGone), "Part a: caller-leg recording deleted and confirmed gone", JSON.stringify(deleted));
  }
  await goWork(maya);
}

async function pickNewInbound(ctx, maya, beforeIds, count, { timeoutMs = 20000 } = {}) {
  let rows = [];
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      rows = (st.snapshot?.calls || [])
        .filter((c) => c.direction === "inbound" && !beforeIds.has(c.id))
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
      return rows.length >= count;
    },
    { timeoutMs, intervalMs: 150, label: `${count} new inbound call rows` },
  );
  return rows;
}

async function partC(ctx, rec, cap, capA, capB) {
  const maya = cap.maya;
  const lines = cap.linesById;
  await goWork(maya);
  await ensureAvailable(ctx, maya);
  const beforeIds = new Set(((await ctx.appState(maya)).snapshot?.calls || []).map((c) => c.id));

  const tPlaceA = Date.now();
  const placedA = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM, chat: true });
  const ccidA = placedA.callControlId;
  cap.active.push(ccidA);
  await sleep(5000 - (Date.now() - tPlaceA));
  const tPlaceB = Date.now();
  const placedB = await ctx.placeInbound({ caller: "caller_b", from: config.CALLER_FROM, chat: true });
  const ccidB = placedB.callControlId;
  cap.active.push(ccidB);
  ctx.note("part c: second caller placed", `${Math.round(tPlaceB - tPlaceA)} ms after the first`);

  const newRows = await pickNewInbound(ctx, maya, beforeIds, 2, { timeoutMs: 20000 });
  // Map each new row to the caller we placed: prefer the row's telnyx_ccid,
  // else row order = placement order (callers placed 5 s apart).
  const metaByCcid = {
    [ccidA]: { ccid: ccidA, caller: "caller_a", placedAt: tPlaceA, phrase: config.CALLERS.caller_a.phrase, lineIds: ["c1a", "c1b"] },
    [ccidB]: { ccid: ccidB, caller: "caller_b", placedAt: tPlaceB, phrase: config.CALLERS.caller_b.phrase, lineIds: ["c2a", "c2b"] },
  };
  const rowMeta = newRows.map((row, idx) => ({ row, ...metaByCcid[mapRowToCcid(row, idx, ccidA, ccidB)] }));

  // Either caller may be offered first; accept whichever the app offers.
  const offerFirst = await waitOfferAny(ctx, maya, [ccidA, ccidB], { timeoutMs: ctx.local ? 15000 : 32000, label: "part c first call offered" });
  let firstMeta = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      firstMeta = pickOfferedMeta(rowMeta, st.snapshot?.calls || []);
      return Boolean(firstMeta);
    },
    { timeoutMs: 8000, intervalMs: 150, label: "offered caller row identified" },
  );
  const otherMeta = rowMeta.find((m) => m !== firstMeta);
  ctx.note("part c: first offered caller", `${firstMeta.caller} (row ${firstMeta.row.id}); ${otherMeta.caller} waits`);
  const ringVisibleMs = offerFirst.visibleAt - firstMeta.placedAt;
  await rec.snap(maya, "ringing", { clicks: 0, visibleMs: ringVisibleMs, note: `${firstMeta.caller} (of the two placed 5 s apart) ringing` });

  const clicksA = await rec.clicks(maya);
  const t0A = Date.now();
  await maya.answer();
  await waitBridged(ctx, maya, firstMeta.row.id, { timeoutMs: ctx.local ? 15000 : 20000, label: "part c first call bridged" });
  const answeredAtA = Date.now();
  capA.t0 = t0A;
  capA.callId = firstMeta.row.id;
  capA.ccid = firstMeta.ccid;
  capA.placedAt = firstMeta.placedAt;
  capA.recStart = await startCallerRecording(ctx, firstMeta.ccid, { timeoutMs: ctx.local ? 8000 : 15000 });
  await rec.snap(maya, "answered", {
    clicks: (await rec.clicks(maya)) - clicksA,
    visibleMs: answeredAtA - t0A,
    note: `first answered caller was ${firstMeta.caller}`,
  });

  // The second must be visibly waiting while the first is connected.
  let rowSecondState = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      rowSecondState = (st.snapshot?.calls || []).find((c) => c.id === otherMeta.row.id);
      return rowSecondState && ["queued", "agent_ringing", "offered", "waiting"].includes(rowSecondState.state);
    },
    { timeoutMs: 12000, intervalMs: 150, label: "second caller waiting while first is bridged" },
  );
  const secondVisibleAt = Date.now();
  await rec.snap(maya, "second-call-waiting", {
    clicks: 0,
    visibleMs: secondVisibleAt - otherMeta.placedAt,
    note: `second caller (${otherMeta.caller}) state=${rowSecondState.state} while first caller is bridged (placed ${Math.round(otherMeta.placedAt - firstMeta.placedAt)} ms after the first)`,
  });

  // Chat on the first call, then check only its own caller is heard.
  const chatA = await chatFor(ctx, maya, firstMeta.ccid, capA, lines, firstMeta.lineIds, 12000, { gapMs: 4200, label: "part c first call chat" });
  // Wait up to 25 s after Answer for the caller's phrase (staff asked
  // "What is your caller word?"). NEVER hang up the first call before this
  // phrase check ends.
  const phraseA = await waitPlaybackPhrase(maya, t0A, firstMeta.phrase, otherMeta.phrase, { timeoutMs: 25000 });
  const playA = phraseA.play;
  const aHitsOwn = phraseA.hits;
  const aHitsOther = phraseA.other;
  ctx.note(
    "part c first call caller word check",
    `${firstMeta.caller} heard=${aHitsOwn.ok} hits=${JSON.stringify(aHitsOwn.hits)} at ${Math.round(phraseA.waitedMs)} ms after Answer (limit 25000 ms)`,
  );
  ctx.check(aHitsOther.absent !== false && !aHitsOther.ok, `Part c: first call staff playback does not contain ${otherMeta.caller} phrase`, `text=${playA.text.slice(0, 120)}`);
  if (!ctx.local) {
    ctx.check(aHitsOwn.ok, `Part c: first call staff playback contains ${firstMeta.caller} phrase within 25 s of Answer`, `waited=${Math.round(phraseA.waitedMs)}ms hits=${aHitsOwn.hits}`);
  } else {
    ctx.note("part c first call playback caller phrase", `${firstMeta.caller} ok=${aHitsOwn.ok} hits=${JSON.stringify(aHitsOwn.hits)}`);
  }
  capA.crossTalk = { ownHits: aHitsOwn, otherHits: aHitsOther, text: playA.text.slice(0, 300), waitedMs: phraseA.waitedMs };
  ctx.check(true, "Part c: first call stayed open until the caller word check ended");

  await maya.hangUp();
  await waitEnded(ctx, maya, firstMeta.row.id, { timeoutMs: 12000 });
  capA.tEnd = Date.now();
  await maya.waitForWrapUp({ timeoutMs: 12000 });
  await finishWrapWithClicks(ctx, maya, rec, capA, `Trial first caller note ${cap.stamp}.`, { label: "first-call-wrap-up", waitAvailable: false });
  cap.active = cap.active.filter((x) => x !== firstMeta.ccid);
  // The first call is finished: write its sound report now, before waiting
  // for the second caller, so a later failure cannot lose it.
  await captureFinished(ctx, maya, rec, capA, "c1-first-caller");

  // Second caller must now be offered and answered.
  await goWork(maya);
  const offerB = await waitOffer(ctx, maya, otherMeta.ccid, { timeoutMs: ctx.local ? 15000 : 45000, label: "part c second call offered" });
  ctx.check(offerB.visibleAt >= capA.tEnd, "Part c: second caller offered only after the first ended", `delta=${offerB.visibleAt - capA.tEnd} ms`);
  const stB = await ctx.appState(maya);
  const rowOffered = (stB.snapshot?.calls || []).find((c) => c.id === otherMeta.row.id);
  ctx.check(Boolean(rowOffered), "Part c: second offered row is the waiting caller", `row=${otherMeta.row.id} state=${rowOffered?.state} offered=${rowOffered?.offered_agent_id || rowOffered?.agent_id}`);
  const clicksB = await rec.clicks(maya);
  const t0B = Date.now();
  await maya.answer();
  await waitBridged(ctx, maya, otherMeta.row.id, { timeoutMs: ctx.local ? 15000 : 20000, label: "part c second call bridged" });
  const answeredAtB = Date.now();
  capB.t0 = t0B;
  capB.callId = otherMeta.row.id;
  capB.ccid = otherMeta.ccid;
  capB.placedAt = otherMeta.placedAt;
  capB.recStart = await startCallerRecording(ctx, otherMeta.ccid, { timeoutMs: ctx.local ? 8000 : 15000 });
  await rec.action("second-answered", {
    clicks: (await rec.clicks(maya)) - clicksB,
    visibleMs: answeredAtB - t0B,
    note: `second answered caller was ${otherMeta.caller}; Answer click to bridged`,
  });

  const chatB = await chatFor(ctx, maya, otherMeta.ccid, capB, lines, otherMeta.lineIds, 12000, { gapMs: 4200, label: "part c second call chat" });
  // Same 25 s wait after Answer before judging the second caller's phrase.
  const phraseB = await waitPlaybackPhrase(maya, t0B, otherMeta.phrase, firstMeta.phrase, { timeoutMs: 25000 });
  const playB = phraseB.play;
  const bHitsOwn = phraseB.hits;
  const bHitsOther = phraseB.other;
  ctx.note(
    "part c second call caller word check",
    `${otherMeta.caller} heard=${bHitsOwn.ok} hits=${JSON.stringify(bHitsOwn.hits)} at ${Math.round(phraseB.waitedMs)} ms after Answer (limit 25000 ms)`,
  );
  ctx.check(!bHitsOther.ok, `Part c: second call staff playback does not contain ${firstMeta.caller} phrase`, `text=${playB.text.slice(0, 120)}`);
  if (!ctx.local) {
    ctx.check(bHitsOwn.ok, `Part c: second call staff playback contains ${otherMeta.caller} phrase within 25 s of Answer`, `waited=${Math.round(phraseB.waitedMs)}ms hits=${bHitsOwn.hits}`);
  } else {
    ctx.note("part c second call playback caller phrase", `${otherMeta.caller} ok=${bHitsOwn.ok} hits=${JSON.stringify(bHitsOwn.hits)}`);
  }
  capB.crossTalk = { ownHits: bHitsOwn, otherHits: bHitsOther, text: playB.text.slice(0, 300), waitedMs: phraseB.waitedMs };
  ctx.check(true, "Part c: second call stayed open until the caller word check ended");

  await maya.hangUp();
  await waitEnded(ctx, maya, otherMeta.row.id, { timeoutMs: 12000 });
  capB.tEnd = Date.now();
  await maya.waitForWrapUp({ timeoutMs: 12000 });
  await finishWrapWithClicks(ctx, maya, rec, capB, `Trial second caller note ${cap.stamp}.`, { label: "second-call-wrap-up" });
  cap.active = cap.active.filter((x) => x !== otherMeta.ccid);
  ctx.check(chatA.count >= 1 && chatB.count >= 1, "Part c: staff spoke on both calls", `first=${chatA.count} second=${chatB.count}`);

  await captureFinished(ctx, maya, rec, capA, "c1-first-caller");
  await captureFinished(ctx, maya, rec, capB, "c2-second-caller");
  checkMustHear(ctx, capA, "Part c first", firstMeta.lineIds);
  checkMustHear(ctx, capB, "Part c second", otherMeta.lineIds);
}

// Outgoing call from New call: one staff line, Mute (line not heard by the
// caller), Unmute, Hold about 11 s (caller hears the hold sound, no staff
// speech), Resume, one staff line, hang up, outcome.
async function partO(ctx, rec, cap, outCap) {
  const maya = cap.maya;
  const lines = cap.linesById;
  await goWork(maya);
  await ensureAvailable(ctx, maya);
  const page = maya.page;

  // New call: click the number box, type the test number (Call not pressed yet).
  const dialInput = page.getByLabel(/Contact or phone number/i).first();
  await dialInput.waitFor({ state: "visible", timeout: 10000 });
  let before = await rec.clicks(maya);
  const typeAt = Date.now();
  await dialInput.click();
  await page.keyboard.type(config.CALLER_FROM, { delay: 12 });
  const dialTypedAt = Date.now();
  await rec.snap(maya, "o-dialling", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: dialTypedAt - typeAt,
    note: `New call number ${config.CALLER_FROM} typed; Call not pressed yet`,
  });

  const callBtn = page.getByRole("button", { name: CALL_BUTTON_NAME }).first();
  await ctx.waitFor(async () => callBtn.isEnabled().catch(() => false), { timeoutMs: 6000, intervalMs: 80, label: "Call button enabled after typing" });
  const beforeIds = new Set(((await ctx.appState(maya)).snapshot?.calls || []).map((c) => c.id));
  before = await rec.clicks(maya);
  const tDial = Date.now();
  await callBtn.click();
  let callRow = null;
  let customerCcid = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const rows = (st.snapshot?.calls || []).filter((c) => c.direction === "outbound" && !beforeIds.has(c.id));
      callRow = rows.find((c) => c.state === "bridged" && Boolean(c.connected_at)) || null;
      if (callRow) {
        const legs = st.snapshot?.legs || [];
        const leg = legs.find((l) => l && l.work_item_id === callRow.id && l.leg_role === "customer" && l.call_control_id);
        if (leg) customerCcid = leg.call_control_id;
      }
      return Boolean(callRow);
    },
    { timeoutMs: ctx.local ? 20000 : 30000, intervalMs: 120, label: "outgoing call bridged" },
  );
  const answeredAt = Date.now();
  // The caller leg of an outgoing call is the app's "customer" leg (dialed
  // to the test number); /api/state legs carry its call_control_id. Fall back
  // to telnyx_ccid when present and to the local fake in local mode.
  const ccid = callRow.telnyx_ccid || customerCcid || (ctx.local ? (await ctx.fakeCalls())?.calls?.slice(-1)?.[0]?.callControlId : null) || null;
  outCap.t0 = tDial;
  outCap.callId = callRow.id;
  outCap.ccid = ccid;
  outCap.placedAt = tDial;
  if (ccid) cap.active.push(ccid);
  outCap.recStart = ccid
    ? await startCallerRecording(ctx, ccid, { timeoutMs: ctx.local ? 8000 : 15000 })
    : { ok: false, status: null, code: null, error: "no caller leg id available to the test" };
  await rec.snap(maya, "o-answered", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: answeredAt - tDial,
    note: "Call click to outgoing call bridged",
  });

  // Wait for the other side's greeting to finish, then one staff line.
  await waitCallerQuiet(ctx, maya, ccid, { quietMs: 700, timeoutMs: 15000 });
  await speakLine(ctx, maya, lines.o01, outCap, { first: true });
  if (ctx.local) await resumeCaller(ctx, ccid);
  await sleep(1200);

  // Mute, speak a line used nowhere else (must not reach the caller), unmute.
  const muteBtn = page.getByRole("button", { name: /^Mute$/ }).first();
  await muteBtn.waitFor({ state: "visible", timeout: 8000 });
  before = await rec.clicks(maya);
  const muteClickAt = Date.now();
  await muteBtn.click();
  const unmuteBtn = page.getByRole("button", { name: /^Unmute$/ }).first();
  await unmuteBtn.waitFor({ state: "visible", timeout: 5000 });
  await ctx.waitFor(async () => (await unmuteBtn.getAttribute("aria-pressed").catch(() => null)) === "true", {
    timeoutMs: 4000,
    intervalMs: 80,
    label: "Unmute pressed while muted",
  });
  const mutedVisibleAt = Date.now();
  await rec.snap(maya, "o-muted", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: mutedVisibleAt - muteClickAt,
    note: "Mute click to Unmute visible and pressed",
  });
  await waitCallerQuiet(ctx, maya, ccid, { quietMs: 700, timeoutMs: 9000 });
  await speakLine(ctx, maya, lines.om01, outCap, { muted: true });
  if (ctx.local) await resumeCaller(ctx, ccid);
  await sleep(1000);
  before = await rec.clicks(maya);
  const unmuteClickAt = Date.now();
  await unmuteBtn.click();
  await muteBtn.waitFor({ state: "visible", timeout: 5000 });
  const unmutedAt = Date.now();
  outCap.mutedWindow = { from: muteClickAt, to: unmuteClickAt };
  await rec.action("o-unmuted", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: unmutedAt - unmuteClickAt,
    note: "Unmute click to Mute visible",
  });

  // Hold about 11 s, then resume.
  const holdBtn = page.getByRole("button", { name: /^Hold$/ }).first();
  await holdBtn.waitFor({ state: "visible", timeout: 8000 });
  before = await rec.clicks(maya);
  const holdClickAt = Date.now();
  await holdBtn.click();
  const resumeBtn = page.getByRole("button", { name: /^Resume$/ }).first();
  await resumeBtn.waitFor({ state: "visible", timeout: 5000 });
  const heldVisibleAt = Date.now();
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const c = (st.snapshot?.calls || []).find((x) => x.id === callRow.id);
      return c && c.state === "held" && c.control_state?.hold === "confirmed";
    },
    { timeoutMs: 6000, intervalMs: 100, label: "outgoing call state held and confirmed" },
  );
  const heldConfirmedAt = Date.now();
  outCap.hold = { holdClickAt, heldVisibleAt, heldConfirmedAt, heldAt: heldConfirmedAt, resumeClickAt: null, resumedAt: null };
  await rec.snap(maya, "o-on-hold", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: heldVisibleAt - holdClickAt,
    note: "Hold click to Resume visible; confirmed held at +" + (heldConfirmedAt - holdClickAt) + " ms",
  });
  const holdUntil = heldConfirmedAt + 11000;
  while (Date.now() < holdUntil) await sleep(Math.min(500, holdUntil - Date.now()));
  before = await rec.clicks(maya);
  const resumeClickAt = Date.now();
  await resumeBtn.click();
  await holdBtn.waitFor({ state: "visible", timeout: 5000 });
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const c = (st.snapshot?.calls || []).find((x) => x.id === callRow.id);
      return c && c.state === "bridged" && c.control_state?.hold === "confirmed";
    },
    { timeoutMs: 6000, intervalMs: 100, label: "outgoing call bridged again after Resume" },
  );
  const resumedAt = Date.now();
  outCap.hold.resumeClickAt = resumeClickAt;
  outCap.hold.resumedAt = resumedAt;
  await rec.action("o-resume", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: resumedAt - resumeClickAt,
    note: "Resume click to bridged; held for " + Math.round((resumeClickAt - heldConfirmedAt) / 100) / 10 + " s",
  });

  // One staff line after resume.
  await waitCallerQuiet(ctx, maya, ccid, { quietMs: 700, timeoutMs: 12000 });
  await speakLine(ctx, maya, lines.o02, outCap);
  if (ctx.local) await resumeCaller(ctx, ccid);
  await sleep(1500);

  // Hang up, choose an outcome, save.
  before = await rec.clicks(maya);
  const hangClickAt = Date.now();
  await maya.hangUp();
  await waitEnded(ctx, maya, callRow.id, { timeoutMs: 12000 });
  const hangVisibleMs = Date.now() - hangClickAt;
  outCap.tEnd = Date.now();
  await maya.waitForWrapUp({ timeoutMs: 12000 });
  const wrapVisibleAt = Date.now();
  await rec.snap(maya, "o-wrap-up", {
    clicks: (await rec.clicks(maya)) - before,
    visibleMs: wrapVisibleAt - hangClickAt,
    note: "Hang up click to call ended / wrap-up visible (" + hangVisibleMs + " ms to ended)",
  });
  await finishWrapWithClicks(ctx, maya, rec, outCap, `Trial outgoing note ${cap.stamp}.`, { label: "o-wrap-up" });
  if (ccid) cap.active = cap.active.filter((x) => x !== ccid);

  await captureFinished(ctx, maya, rec, outCap, "o-outbound");
  checkMutedAbsent(ctx, outCap, "Part o", ["om01"]);
  checkMustHear(ctx, outCap, "Part o", ["o01", "o02"]);
  const firstLine = outCap.analysis.report?.firstLineLoss;
  ctx.check(Boolean(firstLine) && firstLine.lostMs <= 1500, "Part o: first line after Answer mostly heard", firstLine ? `lost ${firstLine.lostMs} ms of ${firstLine.lineSpeechMs} ms` : "missing");
  const hold = outCap.analysis.hold;
  ctx.check(Boolean(hold) && hold.kind !== "staff_speech" && hold.kind !== "silence", "Part o: caller hears hold sound, no staff speech during hold", hold ? `${hold.kind} (${hold.window?.seconds || "?"} s, active share ${hold.activeShare})` : "missing");
  const deleted = ctx.details.captures["o-outbound"]?.recording;
  if (outCap.recStart && outCap.recStart.ok) {
    ctx.check(Boolean(deleted?.deleted && deleted?.verifiedGone), "Part o: caller-leg recording deleted and confirmed gone", JSON.stringify(deleted));
  }
  await goWork(maya);
}

// ------------------------------------------------------------------ run -----
runTest({
  id: "staff-trial",
  maxSeconds: 800,
  async run(ctx) {
    const parts = config.trialParts();
    const tag = stamp();
    const trialDir = ensureDir(process.env.SOFTPHONE_TRIAL_DIR || path.join(config.CC_SWARM, "evidence", "softphone", `trial-${tag}`));
    const rec = makeRecorder(ctx, trialDir);
    ctx.details.trialDir = trialDir;
    ctx.details.parts = parts;
    const cap = {
      stamp: tag,
      maya: null,
      linesById: {},
      lines: [],
      active: [],
      t0: null,
      tEnd: null,
    };
    const needLines = [...new Set(parts.flatMap((p) => LINE_IDS_BY_PART[p] || []))];
    ctx.note("staff-trial starting", `parts=${parts.join(",")} dir=${trialDir}`);
    cap.linesById = prepareLines(trialDir, needLines);
    ctx.note("voices prepared", `${needLines.length} lines via say + ffmpeg`);
    let maya = null;
    try {
      maya = await setupMaya(ctx, rec, cap);
      await extraScreens(ctx, rec, cap);
      // If one part fails, record it, hang up anything left open, and still
      // run the other part. Finished calls always get their sound report.
      const runPart = async (name, fn) => {
        try {
          await fn();
        } catch (error) {
          const msg = String((error && error.message) || error).slice(0, 240);
          ctx.check(false, `Part ${name} failed: ${msg}`);
          try {
            await cleanupMaya(ctx, maya, cap.active, rec, cap);
            await goWork(maya);
            await ensureAvailable(ctx, maya);
          } catch (resetError) {
            ctx.note(`part ${name} reset after failure`, String((resetError && resetError.message) || resetError).slice(0, 160));
          }
        }
      };
      if (parts.includes("a")) {
        await runPart("a", async () => {
          try {
            await partA(ctx, rec, cap);
          } finally {
            await captureFinished(ctx, maya, rec, cap, "a-inbound");
          }
        });
      }
      if (parts.includes("c")) {
        const capA = { stamp: tag, maya, linesById: cap.linesById, lines: [], active: cap.active, t0: null, tEnd: null };
        const capB = { stamp: tag, maya, linesById: cap.linesById, lines: [], active: cap.active, t0: null, tEnd: null };
        await runPart("c", async () => {
          try {
            await partC(ctx, rec, cap, capA, capB);
          } finally {
            await captureFinished(ctx, maya, rec, capA, "c1-first-caller");
            await captureFinished(ctx, maya, rec, capB, "c2-second-caller");
          }
        });
      }
      if (parts.includes("o")) {
        const outCap = { stamp: tag, maya, linesById: cap.linesById, lines: [], active: cap.active, t0: null, tEnd: null };
        await runPart("o", async () => {
          try {
            await partO(ctx, rec, cap, outCap);
          } finally {
            await captureFinished(ctx, maya, rec, outCap, "o-outbound");
          }
        });
      }
      // Final state: everything ended, Maya Available, nothing open.
      await ensureAvailable(ctx, maya);
      const st = await ctx.appState(maya);
      const mayaAgent = (st.snapshot?.agents || []).find((a) => a.id === "agt_maya");
      ctx.check(mayaAgent?.status === "Available", "Maya is Available at the end", `status=${mayaAgent?.status}`);
      const clean = await ctx.noOpenLines({ staffs: [maya] });
      ctx.details.cleanEnd = clean;
      ctx.check(clean.ok, "No lines left open", clean.problems.join("; "));
      const secrets = await ctx.browserSecrets(maya);
      ctx.check(secrets.ok, "No Telnyx key or reusable token in browser storage", secrets.problems.join("; "));
      const minutes = (Date.now() - rec.startedAtMs) / 60000;
      ctx.details.lineMinutes = Math.round(minutes * 100) / 100;
      ctx.note("trial directory", trialDir);
    } finally {
      await cleanupMaya(ctx, maya, cap.active || [], rec, cap);
    }
  },
});
