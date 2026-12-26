// Marks helper for the delay test (TEST ONLY, no app/relay release needed).
//
// During one delay call it:
//   - switches proofMarks on through the relay's signed control endpoint
//     (same x-cc-ts/x-cc-sig HMAC as the app), without changing talk/consult/
//     listen/hold: the body copies the current room state and bumps v by
//     0.001, so the app's next control (>= its last version + 1) stays valid;
//   - reads signed room stats every 2 s and saves markRttsMs samples,
//     counters (dropped*, purged*) and routing state with timestamps;
//   - if a Playwright page is supplied, also saves the page's own relay ping
//     RTT (window.__spPing) and the Call sound DOM numbers (Delay=ping RTT,
//     Buffer=jitter buffer, Lost). Jitter targetMs and AudioContext
//     baseLatency/outputLatency are not exposed by the page today -> null.
//
// The relay secret is read from the file at runtime and is never printed,
// logged, or written to the output. No app or relay code is required.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const DEFAULT_SECRET_FILE = "~/.config/contact-center/softphone-relay-secret";
const DEFAULT_RELAY_URL = "https://audio-relay.example.com";
const V_EPSILON = 0.001;
const MAX_PENDING_BROWSER_PINGS = 1;

function hmacHex(secret, text) {
  return crypto.createHmac("sha256", secret).update(String(text)).digest("hex");
}

function readSecret(file = DEFAULT_SECRET_FILE) {
  const secret = String(fs.readFileSync(file, "utf8") || "").trim();
  if (!secret) throw new Error("relay secret file is empty");
  return secret;
}

function httpBase(relayUrl) {
  const raw = String(relayUrl || "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error("relay URL is required");
  const u = new URL(raw);
  if (u.protocol === "ws:") u.protocol = "http:";
  else if (u.protocol === "wss:") u.protocol = "https:";
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("relay URL must be http(s) or ws(s)");
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

function signedHeaders(secret, rawBody, nowMs = Date.now()) {
  const ts = String(Math.floor(nowMs / 1000));
  return { "x-cc-ts": ts, "x-cc-sig": hmacHex(secret, `${ts}.${rawBody}`) };
}

function pickCounters(s) {
  const st = s.stats || {};
  return {
    rxMediaFrames: st.rxMediaFrames ?? null,
    rxMediaBytes: st.rxMediaBytes ?? null,
    txMediaFrames: st.txMediaFrames ?? null,
    txFramesToBrowsers: st.txFramesToBrowsers ?? null,
    droppedOldest: st.droppedOldest ?? null,
    droppedMuted: st.droppedMuted ?? null,
    droppedNotTalk: st.droppedNotTalk ?? null,
    droppedHeld: st.droppedHeld ?? null,
    droppedNoTelnyx: st.droppedNoTelnyx ?? null,
    purgedOnClear: st.purgedOnClear ?? null,
    purgedOnRoute: st.purgedOnRoute ?? null,
    rxWrongLen: st.rxWrongLen ?? null,
    marksSent: st.marksSent ?? null,
    markEvents: st.telnyxEvents?.mark ?? null,
    controls: st.controlCount ?? null,
    controlIgnored: st.controlIgnored ?? null,
    holdsSent: st.holdFramesSent ?? null,
    clearsSent: st.clearSent ?? null,
    pings: st.pings ?? null,
  };
}

function roomView(s) {
  const st = s.stats || {};
  const markRttsMs = Array.isArray(st.markRttsMs) ? st.markRttsMs.slice() : [];
  return {
    at: Date.now(),
    iso: new Date().toISOString(),
    v: s.v ?? null,
    ended: Boolean(s.ended),
    hold: Boolean(s.hold),
    fallbackHold: Boolean(s.fallbackHold),
    talk: Array.isArray(s.talk) ? s.talk.slice() : [],
    consult: Array.isArray(s.consult) ? s.consult.slice() : [],
    listen: Array.isArray(s.listen) ? s.listen.slice() : [],
    browsers: Array.isArray(s.browsers) ? s.browsers.map((b) => b.user) : [],
    telnyxConnected: Boolean(s.telnyxConnected),
    telnyxReady: Boolean(s.telnyxReady),
    markRtt: st.markRtt ?? null,
    markRttsMs,
    counters: pickCounters(s),
    queuesExposed: false,
  };
}

function activeRoom(s) {
  return Boolean(
    s &&
      !s.ended &&
      (Number(s.v) > 0 ||
        (Array.isArray(s.browsers) && s.browsers.length > 0) ||
        s.telnyxConnected ||
        Number(s.stats?.txMediaFrames || 0) > 0 ||
        Number(s.stats?.rxMediaFrames || 0) > 0),
  );
}

async function getStats({ secret, relayUrl, room, fetchImpl = fetch, timeoutMs = 4000 }) {
  const url = `${httpBase(relayUrl)}/v1/rooms/${encodeURIComponent(room)}/stats`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: signedHeaders(secret, ""),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw Object.assign(new Error(`relay stats failed (${res.status})`), { status: res.status });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : {};
  return parsed && typeof parsed === "object" ? parsed : {};
}

async function postControl({ secret, relayUrl, room, body, fetchImpl = fetch, timeoutMs = 6000 }) {
  const url = `${httpBase(relayUrl)}/v1/rooms/${encodeURIComponent(room)}/control`;
  const raw = JSON.stringify(body);
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...signedHeaders(secret, raw) },
    body: raw,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => "");
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) throw Object.assign(new Error(`relay control failed (${res.status})`), { status: res.status });
  return json || {};
}

// Build the control body that only turns proofMarks on. Copies current route.
function proofMarksBody(stats) {
  return {
    v: Number(stats.v || 0) + V_EPSILON,
    talk: Array.isArray(stats.talk) ? stats.talk.slice() : [],
    consult: Array.isArray(stats.consult) ? stats.consult.slice() : [],
    listen: Array.isArray(stats.listen) ? stats.listen.slice() : [],
    hold: Boolean(stats.hold),
    end: false,
    proofMarks: true,
  };
}

// Enable proofMarks once. Returns {armed, ignored, v, roomBefore}. If the room
// changed between our stats read and the control POST, the relay ignores the
// lower/equal v and we simply retry on the next sample with fresh state.
async function enableProofMarks({ secret, relayUrl, room, fetchImpl = fetch, now = Date.now }) {
  const before = await getStats({ secret, relayUrl, room, fetchImpl });
  if (!activeRoom(before)) return { armed: false, skipped: "room_not_active", stats: before };
  const body = proofMarksBody(before);
  const out = await postControl({ secret, relayUrl, room, body, fetchImpl });
  if (out && out.ignored) return { armed: false, ignored: true, v: body.v, stats: before };
  if (!out || out.ok !== true) return { armed: false, error: "control_not_ok", v: body.v, stats: before };
  return { armed: true, ignored: false, v: body.v, stats: before, roomBefore: roomView(before) };
}

// Reads only what the page already exposes: Call sound DOM (Delay rttMs,
// Buffer bufferMs, Lost), status chip, and browser-tap window.__spPing.
async function readBrowserPage(page, timeoutMs = 2000) {
  if (!page || typeof page.evaluate !== "function" || page.isClosed?.()) return null;
  try {
    return await page.evaluate(async (pingTimeout) => {
      const out = {
        at: Date.now(),
        iso: new Date().toISOString(),
        status: document.querySelector(".sp-chip")?.getAttribute("data-status") || null,
        pingRttMs: null,
        rttMs: null,
        bufferMs: null,
        lost: null,
        delayText: null,
        bufferText: null,
        lostText: null,
        jitterTargetMs: null,
        baseLatency: null,
        outputLatency: null,
        notExposed: ["jitterTargetMs", "baseLatency", "outputLatency"],
      };
      const dl = document.querySelector(".sp-stats");
      if (dl) {
        for (const row of dl.querySelectorAll("div")) {
          const k = (row.querySelector("dt")?.textContent || "").trim();
          const v = (row.querySelector("dd")?.textContent || "").trim();
          if (k === "Delay") out.delayText = v;
          else if (k === "Buffer") out.bufferText = v;
          else if (k === "Lost") out.lostText = v;
        }
      }
      const num = (t) => {
        const m = String(t == null ? "" : t).match(/-?\d+(?:\.\d+)?/);
        return m ? Number(m[0]) : null;
      };
      out.rttMs = num(out.delayText);
      out.bufferMs = num(out.bufferText);
      out.lost = num(out.lostText);
      if (typeof window.__spPing === "function") {
        try {
          out.pingRttMs = await window.__spPing(pingTimeout);
        } catch {}
      }
      // The page does not expose the softphone object or AudioContext. If a
      // future test build puts them on window, pick them up when present.
      const dbg = window.__spDebug || window.__softphoneDebug || null;
      if (dbg && typeof dbg === "object") {
        if (Number.isFinite(dbg.jitterTargetMs)) out.jitterTargetMs = dbg.jitterTargetMs;
        if (Number.isFinite(dbg.baseLatency)) out.baseLatency = dbg.baseLatency;
        if (Number.isFinite(dbg.outputLatency)) out.outputLatency = dbg.outputLatency;
        if (Number.isFinite(dbg.pingRttMs)) out.pingRttMs = dbg.pingRttMs;
      }
      return out;
    }, timeoutMs);
  } catch {
    return null;
  }
}

function writeJsonFile(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, file);
}

async function startMarksWatch({
  room,
  relayUrl = process.env.SOFTPHONE_RELAY_URL || DEFAULT_RELAY_URL,
  secretFile = DEFAULT_SECRET_FILE,
  outPath,
  page = null,
  intervalMs = 2000,
  durationMs = 180000,
  fetchImpl = fetch,
  now = Date.now,
  log = () => {},
} = {}) {
  if (!room) throw new Error("room is required");
  const base = httpBase(relayUrl);
  const doc = {
    version: 1,
    kind: "marks-helper",
    room,
    relayHost: new URL(base).host,
    startedAt: new Date(now()).toISOString(),
    intervalMs,
    durationMs,
    control: { armed: false, armedAt: null, armedV: null, arms: 0, ignored: 0, errors: 0 },
    browserExposed: {
      saved: ["pingRttMs", "bufferMs", "lost"],
      notExposedByPage: ["jitterTargetMs", "baseLatency", "outputLatency"],
    },
    samples: [],
    notes: [],
  };
  let stopped = false;
  let timer = null;
  let secret = null;
  let prevMarkReturned = null;
  let prevTxMedia = null;
  let prevMarksSent = null;
  let stallPolls = 0;
  let busy = false;

  function save() {
    if (outPath) writeJsonFile(outPath, doc);
  }

  async function sampleOnce() {
    if (!secret) secret = readSecret(secretFile);
    const stats = await getStats({ secret, relayUrl: base, room, fetchImpl });
    const view = roomView(stats);
    const markEvents = view.counters.markEvents || 0;
    const markRtts = view.markRttsMs;
    let newMarkRttsMs = [];
    if (prevMarkReturned != null && markEvents > prevMarkReturned) {
      const delta = markEvents - prevMarkReturned;
      newMarkRttsMs = markRtts.slice(-Math.min(delta, markRtts.length));
    } else if (prevMarkReturned == null && markRtts.length) {
      newMarkRttsMs = markRtts.slice();
    }
    prevMarkReturned = markEvents;

    // Arm proofMarks once the room is active. Re-arm if the room was
    // recreated (v went backwards / ended) or marks stop while audio flows
    // (proofMarks reset by an actor restart while the room kept the same id).
    if (activeRoom(stats)) {
      const lost = doc.control.armed && Number(stats.v) < Number(doc.control.armedV);
      if (!doc.control.armed || lost) {
        if (lost) doc.control.armed = false;
        const res = await enableProofMarks({ secret, relayUrl: base, room, fetchImpl });
        if (res.armed) {
          doc.control.armed = true;
          doc.control.armedAt = new Date(now()).toISOString();
          doc.control.armedV = res.v;
          doc.control.arms += 1;
          doc.notes.push({ at: doc.control.armedAt, note: "proofMarks on", v: res.v });
          log(`proofMarks on room=${room} v=${res.v} (talk=${view.talk.join(",")} hold=${view.hold})`);
        } else if (res.ignored) {
          doc.control.ignored += 1;
        } else if (res.skipped) {
          // room not active yet
        } else {
          doc.control.errors += 1;
        }
      } else if (doc.control.armed) {
        const tx = Number(view.counters.txMediaFrames || 0);
        const marks = Number(view.counters.marksSent || 0);
        if (prevTxMedia != null && prevMarksSent != null && tx > prevTxMedia && marks <= prevMarksSent) {
          stallPolls += 1;
          if (stallPolls >= 2) {
            const res = await enableProofMarks({ secret, relayUrl: base, room, fetchImpl });
            if (res.armed) {
              doc.control.armedV = res.v;
              doc.control.arms += 1;
              doc.notes.push({ at: new Date(now()).toISOString(), note: "proofMarks re-sent after stall", v: res.v });
            } else if (res.ignored) doc.control.ignored += 1;
            stallPolls = 0;
          }
        } else {
          stallPolls = 0;
        }
        prevTxMedia = tx;
        prevMarksSent = marks;
      }
    }

    let browser = null;
    if (page) {
      const snaps = [];
      for (let i = 0; i < MAX_PENDING_BROWSER_PINGS; i++) {
        const b = await readBrowserPage(page);
        if (b) snaps.push(b);
        break;
      }
      browser = snaps[0] || null;
    }
    const sample = { ...view, newMarkRttsMs, browser };
    doc.samples.push(sample);
    save();
    return sample;
  }

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      await sampleOnce();
    } catch (error) {
      doc.notes.push({ at: new Date(now()).toISOString(), error: String(error && error.message ? error.message : error).slice(0, 120) });
      save();
    } finally {
      busy = false;
    }
  }

  // First sample immediately, then every intervalMs, stop after durationMs.
  await tick();
  if (!stopped && durationMs > 0) {
    timer = setInterval(() => {
      if (now() - Date.parse(doc.startedAt) >= durationMs) {
        stop();
        return;
      }
      tick();
    }, intervalMs);
    timer.unref?.();
  }
  function stop() {
    if (stopped) return doc;
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    doc.endedAt = new Date(now()).toISOString();
    if (page) doc.browserExposed.pageSampled = true;
    save();
    return doc;
  }
  return { stop, sampleOnce, doc, outPath };
}

// ---- CLI --------------------------------------------------------------------
async function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "1";
    args[k] = v;
  }
  const room = args.room || "";
  if (!room) {
    console.error("usage: node marks-helper.cjs --room <roomId> --out <file> [--relay <url>] [--secret-file <path>] [--seconds N] [--interval-ms N]");
    process.exit(2);
  }
  const seconds = Number(args.seconds || 180);
  const intervalMs = Number(args["interval-ms"] || 2000);
  const outPath = args.out ? path.resolve(args.out) : "";
  if (!outPath) {
    console.error("--out <file> is required");
    process.exit(2);
  }
  const watcher = await startMarksWatch({
    room,
    relayUrl: args.relay || process.env.SOFTPHONE_RELAY_URL || DEFAULT_RELAY_URL,
    secretFile: args["secret-file"] || DEFAULT_SECRET_FILE,
    outPath,
    page: null,
    intervalMs,
    durationMs: seconds * 1000,
    log: (line) => console.log(line),
  });
  console.log(`marks-helper watching room=${room} interval=${intervalMs}ms out=${outPath}`);
  const finish = () => {
    const doc = watcher.stop();
    printSummary(doc, outPath);
    return doc;
  };
  const onSignal = () => {
    finish();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  finish();
}

function printSummary(doc, outPath) {
  const samples = doc.samples || [];
  const last = samples[samples.length - 1] || null;
  console.log(
    `marks-helper done room=${doc.room} samples=${samples.length} arms=${doc.control.arms} ` +
      `marksSent=${last?.counters?.marksSent ?? 0} markRtt=${JSON.stringify(last?.markRtt || null)} ` +
      `hold=${last?.hold} talk=${(last?.talk || []).join(",")} out=${outPath}`,
  );
}

module.exports = {
  DEFAULT_SECRET_FILE,
  DEFAULT_RELAY_URL,
  V_EPSILON,
  hmacHex,
  readSecret,
  httpBase,
  signedHeaders,
  roomView,
  proofMarksBody,
  enableProofMarks,
  readBrowserPage,
  startMarksWatch,
  writeJsonFile,
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    // Never print secret or headers; only a short error message.
    console.error("marks-helper failed: " + String(error && error.message ? error.message : error).slice(0, 200));
    process.exit(1);
  });
}
