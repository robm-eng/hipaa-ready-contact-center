#!/usr/bin/env node
// Answer timing: one press of Answer from the click to the first staff sound
// frame the relay sends to the caller's leg, with the parts between (request,
// save, room, first frame). Runs here against the fake Telnyx server and the
// real relay (tests/helpers/full-world.mjs) and later on the copy. It also
// reads times the program already logs (softphone_connect_timing: controlMs,
// streamMs, telnyxMs, same fields and meaning as live lib/runtime.mjs) and
// t-times JSON files from real Chrome runs. Numbers only; no phone numbers,
// names or call ids are written.
//
// Usage:
//   node golive/answer-time.mjs [--calls 10] [--out file.json] [--label new]
//   node golive/answer-time.mjs --compare a.json,b.json c.json [--labels live,new]
//       [--logs a.log,b.log] [--json]
//   node golive/answer-time.mjs --times a.json [--softphone-log file.log]
//   node golive/answer-time.mjs --softphone-log file.log
import fs from "node:fs";
import path from "node:path";
import { redactText } from "../lib/redact.mjs";

export const ACTIONS = {
  connected: "incoming: Answer→Connected on screen",
  firstSound: "incoming: Answer→first caller sound (relay to caller leg)",
  request: "incoming: Answer→request received",
  save: "incoming: Answer→press saved",
  room: "incoming: Answer→room control done",
  firstFrame: "incoming: Answer→first frame after room",
  softControl: "softphone_connect_timing: controlMs",
  softStream: "softphone_connect_timing: streamMs",
  softTelnyx: "softphone_connect_timing: telnyxMs",
};

export const MIN_PRESSES = 10;
const SOFT_FIELDS = ["controlMs", "streamMs", "telnyxMs"];

const round = (value, places = 1) => {
  if (!Number.isFinite(value)) return null;
  const f = 10 ** places;
  return Math.round(value * f) / f;
};

function perfNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseSoftphoneTimingLine(line) {
  if (typeof line !== "string" || !line.includes('"msg":"softphone_connect_timing"')) {
    return null;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(line);
  } catch {
    const start = line.indexOf("{");
    const end = line.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(line.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || parsed.msg !== "softphone_connect_timing") return null;
  for (const field of SOFT_FIELDS) {
    if (typeof parsed[field] !== "number" || !Number.isFinite(parsed[field]) || parsed[field] < 0) {
      return null;
    }
  }
  return {
    sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
    controlMs: parsed.controlMs,
    streamMs: parsed.streamMs,
    telnyxMs: parsed.telnyxMs,
    stopSkipped: parsed.stopSkipped === true,
  };
}

export function parseSoftphoneLog(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const parsed = parseSoftphoneTimingLine(line);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function statsFor(samples) {
  const values = samples.map((s) => s.ms).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const n = values.length;
  if (!n) return { n: 0, median: null, slowest: null, min: null, p95: null };
  const median = n % 2 === 1 ? values[(n - 1) / 2] : (values[n / 2 - 1] + values[n / 2]) / 2;
  const p95 = values[Math.min(n - 1, Math.max(0, Math.ceil(n * 0.95) - 1))];
  return {
    n,
    median: round(median),
    slowest: round(values[n - 1]),
    min: round(values[0]),
    p95: round(p95),
  };
}

export function summarizeSamples(samples) {
  const byName = new Map();
  for (const sample of samples) {
    if (!sample || typeof sample.name !== "string" || !Number.isFinite(sample.ms)) continue;
    if (!byName.has(sample.name)) byName.set(sample.name, []);
    byName.get(sample.name).push(sample);
  }
  const rows = [];
  for (const [name, list] of byName) {
    const stats = statsFor(list);
    rows.push({ name, ...stats, note: list[0]?.detail ?? "" });
  }
  return rows;
}

// Order for the summary table, then any other name in its first-seen order.
const SUMMARY_ORDER = [
  ACTIONS.connected,
  ACTIONS.firstSound,
  ACTIONS.request,
  ACTIONS.save,
  ACTIONS.room,
  ACTIONS.firstFrame,
];
function ordered(rows) {
  const byName = new Map(rows.map((row) => [row.name, row]));
  const out = [];
  for (const name of SUMMARY_ORDER) {
    if (byName.has(name)) {
      out.push(byName.get(name));
      byName.delete(name);
    }
  }
  for (const row of byName.values()) out.push(row);
  return out;
}

function fmt(value, width = 9) {
  if (value === null || value === undefined) return "-".padStart(width);
  return Number(value).toFixed(1).padStart(width);
}

function labelWidth(rows, min = 44) {
  return Math.min(72, Math.max(min, ...rows.map((row) => String(row.name ?? row.label ?? "").length + 2)));
}

function printSummaryTable(result, out) {
  const rows = ordered(result.summary ?? []);
  const width = labelWidth(rows, 48);
  out.push(`Answer timing — ${result.label ?? result.source ?? "local"} — all values in milliseconds (count, median, slowest)`);
  out.push("Timing".padEnd(width) + "n".padStart(4) + "median".padStart(10) + "slowest".padStart(10));
  for (const row of rows) {
    out.push(
      String(row.name).padEnd(width) +
        String(row.n).padStart(4) +
        fmt(row.median) +
        fmt(row.slowest),
    );
  }
  if (!rows.length) out.push("  (no timings recorded)");
  const firstRows = ordered(result.firstAfterIdle ?? []);
  if (firstRows.length) {
    out.push("");
    out.push("First call after idle, shown apart (warm = the calls after it):");
    const warmRows = ordered(result.summaryWarm ?? []);
    const warmByName = new Map(warmRows.map((row) => [row.name, row]));
    for (const row of firstRows) {
      const warm = warmByName.get(row.name);
      out.push(
        `  ${String(row.name).padEnd(width)}first: ${fmt(row.ms, 8)}` +
          (warm && warm.n
            ? `  warm(n=${warm.n}): median ${fmt(warm.median, 7)} slowest ${fmt(warm.slowest, 7)}`
            : ""),
      );
    }
  }
  const soft = result.softphoneSummary ?? null;
  if (soft) {
    out.push("");
    out.push("softphone_connect_timing — starts at the ring-time stream (stream_attempt_started_at), NOT at Answer; context only");
    out.push("Field".padEnd(width) + "n".padStart(4) + "median".padStart(10) + "slowest".padStart(10));
    for (const field of SOFT_FIELDS) {
      const row = soft[field];
      if (!row) continue;
      out.push(
        field.padEnd(width) +
          String(row.n).padStart(4) +
          fmt(row.median) +
          fmt(row.slowest),
      );
    }
    if (soft.stopSkippedTrue != null) {
      out.push(`stopSkipped=true in ${soft.stopSkippedTrue} of ${soft.n} lines`);
    }
    out.push("These numbers are not Answer time: the clock started while the call was still ringing.");
  }
  if (result.problems?.length) {
    out.push("");
    for (const problem of result.problems) out.push(`problem: ${problem}`);
  }
}

// ---------------------------------------------------------------------------
// Local run: fake Telnyx + real relay (full-world)

function softphoneSummaryOf(entries) {
  if (!entries?.length) return null;
  const summary = { n: entries.length, stopSkippedTrue: 0 };
  for (const field of SOFT_FIELDS) {
    summary[field] = statsFor(entries.map((entry) => ({ ms: entry[field] })));
  }
  summary.stopSkippedTrue = entries.filter((entry) => entry.stopSkipped === true).length;
  return summary;
}

export async function runLocal({ calls = 10, label = "local full-world" } = {}) {
  if (!Number.isInteger(calls) || calls < 1) throw new Error("calls must be a positive integer");
  const { openWorld } = await import("../tests/helpers/full-world.mjs");
  const captured = [];
  const originalLog = console.log;
  console.log = (...args) => {
    captured.push(args.map((value) => String(value)).join(" "));
  };
  const startedAt = new Date().toISOString();
  const startedPerf = Date.now();
  const problems = [];
  const times = [];
  const callRows = [];
  const softEntries = [];
  let world = null;
  try {
    world = await openWorld();
    await world.connect("agt_maya", { join: false });
    const maya = world.clients.agt_maya;
    let feedSeq = 0;
    const center = world.app.center;

    for (let n = 1; n <= calls; n += 1) {
      const afterIdle = n === 1;
      const logStart = captured.length;
      const callId = await world.callIn();
      await world.join("agt_maya");
      await world.pump();
      const ringCall = center.read()[`call:${callId}`];
      if (!ringCall || ringCall.state !== "agent_ringing") {
        problems.push(`call ${n}: expected agent_ringing after callIn, saw ${ringCall?.state ?? "missing"}`);
      }
      // Wait for the ring-time stream attempt to have started, like a live
      // call whose ring-time stream is running when Answer is pressed.
      let ringStream = center.read()[`call:${callId}`]?.stream_state ?? null;
      for (let i = 0; i < 100 && !["started", "starting"].includes(ringStream); i += 1) {
        await sleep(2);
        await world.pump();
        ringStream = center.read()[`call:${callId}`]?.stream_state ?? null;
      }

      const ws = world.telnyx;
      const marks = {
        t0: null,
        submitEnter: null,
        submitExit: null,
        room: null,
        routeReturn: null,
        firstFrame: null,
      };
      let frameCount = 0;
      const origWsSend = ws.send.bind(ws);
      ws.send = (data, options) => {
        if (
          marks.t0 != null &&
          typeof data === "string" &&
          data.includes('"event":"media"')
        ) {
          const room = world.core.rooms.get(callId);
          if (room && room.talk?.has?.("agt_maya")) {
            frameCount += 1;
            if (marks.firstFrame == null) marks.firstFrame = perfNow();
          }
        }
        return origWsSend(data, options);
      };
      const origSubmit = center.submit.bind(center);
      const origApplyControl = world.core.applyControl.bind(world.core);
      center.submit = async (event) => {
        if (event?.type === "call.answerQueued" && marks.submitEnter == null) {
          marks.submitEnter = perfNow();
        }
        const result = await origSubmit(event);
        if (event?.type === "call.answerQueued" && marks.submitExit == null) {
          marks.submitExit = perfNow();
        }
        return result;
      };
      world.core.applyControl = (roomId, body) => {
        const result = origApplyControl(roomId, body);
        if (
          marks.t0 != null &&
          marks.room == null &&
          roomId === callId &&
          result?.status === 200 &&
          result?.body?.ignored !== true
        ) {
          const room = world.core.rooms.get(callId);
          if (room && room.hold === false && room.talk?.has?.("agt_maya")) {
            marks.room = perfNow();
          }
        }
        return result;
      };

      let feeding = true;
      const feed = () => {
        if (!feeding) return;
        try {
          maya.engine.onMedia(Buffer.alloc(160, 0x55), feedSeq, Date.now() >>> 0);
          feedSeq += 1;
        } catch {}
        setTimeout(feed, 4);
      };
      let answered = null;
      try {
        // Let the ring settle and staff microphone frames flow while ringing
        // (the relay drops them until the room opens talk for Maya).
        await sleep(20);
        feed();
        await sleep(8);
        marks.t0 = perfNow();
        const res = await world.route("agt_maya", "POST", "/api/calls", {
          action: "answer",
          callId,
        });
        marks.routeReturn = perfNow();
        answered = res.status;
        if (res.status !== 200) {
          problems.push(`call ${n}: Answer answered HTTP ${res.status}`);
        }
        await res.text().catch(() => "");
        await world.pump();
        for (let i = 0; i < 400 && marks.firstFrame == null; i += 1) {
          await sleep(2);
        }
        if (marks.firstFrame == null) {
          await world.pump();
          for (let i = 0; i < 100 && marks.firstFrame == null; i += 1) await sleep(2);
        }
      } finally {
        feeding = false;
        ws.send = origWsSend;
        center.submit = origSubmit;
        world.core.applyControl = origApplyControl;
      }

      const connectedCall = center.read()[`call:${callId}`];
      if (connectedCall?.state !== "bridged") {
        problems.push(`call ${n}: call state after Answer+settle is ${connectedCall?.state ?? "missing"}, expected bridged`);
      }
      if (ringStream !== "started") {
        problems.push(`call ${n}: ring-time stream state at Answer was ${ringStream ?? "missing"}`);
      }
      if (marks.submitEnter == null || marks.submitExit == null) {
        problems.push(`call ${n}: Answer press never reached the saved Center turn`);
      }
      if (marks.room == null) problems.push(`call ${n}: relay room never opened talk for Maya`);
      if (marks.firstFrame == null) problems.push(`call ${n}: no staff sound frame reached the caller leg`);
      if (frameCount > 0 && marks.room != null && marks.firstFrame != null && marks.firstFrame < marks.room) {
        problems.push(`call ${n}: first frame recorded before room control finished`);
      }

      // Clean up this call before the next one: caller hangs up, Maya
      // disposes the finished call, and the next call must ring her again.
      await world.hangUpCaller();
      await world.pump();
      const dispose = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
        action: "dispose",
        disposition: "Resolved",
        notes: "",
      });
      if (dispose.status !== 200) problems.push(`call ${n}: dispose answered HTTP ${dispose.status}`);
      await world.pump();
      const after = center.read();
      if (after[`call:${callId}`]) problems.push(`call ${n}: call still in live state after dispose`);
      if (after["agent:agt_maya"]?.status !== "Available") {
        problems.push(`call ${n}: Maya is ${after["agent:agt_maya"]?.status ?? "missing"} after dispose, expected Available`);
      }

      // softphone_connect_timing line logged by the program for this call
      // (same fields and ring-time meaning as live lib/runtime.mjs).
      const callLines = captured.slice(logStart);
      const softLines = callLines
        .map(parseSoftphoneTimingLine)
        .filter(Boolean);
      const wanted = redactText(callId);
      let soft = softLines.find((line) => line.sessionId === wanted) ?? null;
      if (!soft && softLines.length === 1) soft = softLines[0];
      if (!soft) problems.push(`call ${n}: no softphone_connect_timing line for this call`);
      else {
        softEntries.push({
          controlMs: soft.controlMs,
          streamMs: soft.streamMs,
          telnyxMs: soft.telnyxMs,
          stopSkipped: soft.stopSkipped === true,
        });
      }

      if (marks.t0 != null && marks.routeReturn != null && marks.firstFrame != null) {
        const requestMs = (marks.submitEnter ?? marks.t0) - marks.t0;
        const saveMs = (marks.submitExit ?? marks.submitEnter ?? marks.t0) - (marks.submitEnter ?? marks.t0);
        const roomMs = (marks.room ?? marks.submitExit ?? marks.t0) - (marks.submitExit ?? marks.submitEnter ?? marks.t0);
        const firstFrameMs = marks.firstFrame - (marks.room ?? marks.submitExit ?? marks.t0);
        const connectedMs = marks.routeReturn - marks.t0;
        const totalMs = marks.firstFrame - marks.t0;
        const stateBuildMs = marks.routeReturn - (marks.submitExit ?? marks.routeReturn);
        const base = { afterIdle, call: n };
        times.push({ ...base, name: ACTIONS.connected, ms: round(connectedMs), detail: "Answer response returned with the call connected (full-world stand-in for the call bar; browser render not included)" });
        times.push({ ...base, name: ACTIONS.firstSound, ms: round(totalMs), detail: "click to first staff sound frame the relay sent to the caller's leg" });
        times.push({ ...base, name: ACTIONS.request, ms: round(requestMs), detail: "click to the Answer press entering the saved turn" });
        times.push({ ...base, name: ACTIONS.save, ms: round(saveMs), detail: "Center turn saved (call + outbox command row)" });
        times.push({ ...base, name: ACTIONS.room, ms: round(roomMs), detail: "save done to relay room opening talk for the staff member" });
        times.push({ ...base, name: ACTIONS.firstFrame, ms: round(firstFrameMs), detail: "room open to first staff media frame sent on the caller leg" });
        callRows.push({
          n,
          afterIdle,
          connectedOnScreenMs: round(connectedMs),
          connectedOnScreenRawMs: round(connectedMs, 3),
          firstCallerSoundMs: round(totalMs),
          firstCallerSoundRawMs: round(totalMs, 3),
          stateBuildMs: round(stateBuildMs),
          parts: {
            requestMs: round(requestMs),
            saveMs: round(saveMs),
            roomMs: round(roomMs),
            firstFrameMs: round(firstFrameMs),
          },
          partsRawMs: { requestMs, saveMs, roomMs, firstFrameMs },
          framesSentInTalk: frameCount,
          softphoneTiming: soft
            ? {
                controlMs: soft.controlMs,
                streamMs: soft.streamMs,
                telnyxMs: soft.telnyxMs,
                stopSkipped: soft.stopSkipped === true,
              }
            : null,
          answerStatus: answered,
        });
      }
    }
  } finally {
    console.log = originalLog;
    if (world) await world.close().catch(() => {});
  }

  // Raw parts must add up to the click-to-first-sound total.
  let partsSumOk = true;
  for (const row of callRows) {
    const raw = row.partsRawMs;
    const sum = raw.requestMs + raw.saveMs + raw.roomMs + raw.firstFrameMs;
    if (Math.abs(sum - row.firstCallerSoundRawMs) > 0.05) partsSumOk = false;
  }
  const result = {
    id: "times",
    version: 1,
    tool: "golive/answer-time.mjs",
    label,
    mode: "local",
    local: true,
    source: "full-world",
    startedAt,
    durationMs: Date.now() - startedPerf,
    plannedCalls: calls,
    calls: callRows,
    times,
    softphoneTiming: softEntries,
    summary: summarizeSamples(times),
    summaryWarm: summarizeSamples(times.filter((sample) => sample.afterIdle !== true)),
    firstAfterIdle: ordered(
      summarizeSamples(times.filter((sample) => sample.afterIdle === true)).map((row) => ({
        name: row.name,
        ms: row.median,
        n: row.n,
      })),
    ),
    softphoneSummary: softphoneSummaryOf(softEntries),
    checks: {
      answerPresses: callRows.length,
      atLeastTenPresses: callRows.length >= MIN_PRESSES,
      softphoneTimingLines: softEntries.length,
      softphoneFieldsSameAsLive: softEntries.every((entry) =>
        SOFT_FIELDS.every((field) => typeof entry[field] === "number" && entry[field] >= 0),
      ),
      partsSumMatchesFirstSound: partsSumOk,
    },
    problems,
  };
  // No personal data: no call ids, phone numbers, names or labels.
  const text = JSON.stringify(result);
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text) || /\+\d{8,15}\b/.test(text)) {
    result.checks.noPersonalData = false;
    result.problems.push("output contains an email or phone-like string");
  } else {
    result.checks.noPersonalData = true;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Loading saved timings and comparing versions

function canonicalAction(name) {
  if (typeof name !== "string") return { key: null, label: null };
  if (/^incoming: Answer.*→Connected on screen$/.test(name)) {
    return { key: "connected", label: "incoming: Answer→Connected on screen" };
  }
  if (/^incoming: Answer.*→first caller sound/.test(name)) {
    return { key: "firstSound", label: "incoming: Answer→first caller sound" };
  }
  for (const key of ["request", "save", "room", "firstFrame"]) {
    if (name === ACTIONS[key]) return { key, label: name };
  }
  if (name === ACTIONS.softControl) return { key: "softControl", label: ACTIONS.softControl };
  if (name === ACTIONS.softStream) return { key: "softStream", label: ACTIONS.softStream };
  if (name === ACTIONS.softTelnyx) return { key: "softTelnyx", label: ACTIONS.softTelnyx };
  return null;
}

export function loadSide(label, specs) {
  const files = [];
  for (const spec of specs) {
    for (const part of String(spec).split(",")) {
      const trimmed = part.trim();
      if (trimmed) files.push(trimmed);
    }
  }
  const times = [];
  const softEntries = [];
  const loaded = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const trimmed = text.trim();
    let json = null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        json = JSON.parse(trimmed);
      } catch {
        json = null;
      }
    }
    loaded.push(file);
    if (!json) {
      for (const entry of parseSoftphoneLog(text)) softEntries.push(entry);
      continue;
    }
    const docs = Array.isArray(json) ? json : [json];
    for (const doc of docs) {
      if (!doc || typeof doc !== "object") continue;
      const afterIdleByCall = new Map();
      if (Array.isArray(doc.calls)) {
        for (const call of doc.calls) {
          if (call && call.afterIdle === true && Number.isInteger(call.n)) {
            afterIdleByCall.set(call.n, true);
          }
        }
      }
      if (Array.isArray(doc.times)) {
        for (const item of doc.times) {
          if (!item || typeof item.name !== "string" || !Number.isFinite(item.ms)) continue;
          if (item.name.startsWith("softphone_connect_timing:")) continue;
          const canon = canonicalAction(item.name);
          if (!canon) continue;
          let afterIdle = item.afterIdle === true;
          if (!afterIdle && Number.isInteger(item.call) && afterIdleByCall.get(item.call)) {
            afterIdle = true;
          }
          times.push({
            name: item.name,
            key: canon.key,
            label: canon.label,
            ms: item.ms,
            detail: item.detail ?? "",
            afterIdle,
            call: Number.isInteger(item.call) ? item.call : null,
            source: file,
          });
        }
      }
      const softList = [];
      if (Array.isArray(doc.softphoneTiming)) {
        for (const entry of doc.softphoneTiming) if (entry) softList.push(entry);
      }
      if (!softList.length && Array.isArray(doc.calls)) {
        for (const call of doc.calls) {
          if (call?.softphoneTiming) softList.push(call.softphoneTiming);
        }
      }
      for (const entry of softList) {
        if (
          entry &&
          SOFT_FIELDS.every((field) => typeof entry[field] === "number" && Number.isFinite(entry[field]))
        ) {
          softEntries.push({
            controlMs: entry.controlMs,
            streamMs: entry.streamMs,
            telnyxMs: entry.telnyxMs,
            stopSkipped: entry.stopSkipped === true,
          });
        }
      }
      // Times entries that carry softphone rows directly (older saved files).
      if (Array.isArray(doc.times)) {
        for (const item of doc.times) {
          if (!item || typeof item.name !== "string") continue;
          const match = /softphone_connect_timing:\s*(controlMs|streamMs|telnyxMs)$/.exec(item.name);
          if (match && Number.isFinite(item.ms)) {
            // Only use when no softphoneTiming list was saved, to avoid doubles.
            if (!softList.length) {
              const base = { controlMs: null, streamMs: null, telnyxMs: null, stopSkipped: false };
              base[match[1]] = item.ms;
              softEntries.push(base);
            }
          }
        }
      }
    }
  }
  const answerSamples = times;
  return {
    label,
    files: loaded,
    times: answerSamples,
    softEntries,
    counts: {
      connected: answerSamples.filter((s) => s.key === "connected").length,
      firstSound: answerSamples.filter((s) => s.key === "firstSound").length,
      presses: answerSamples.filter((s) => s.key === "connected").length,
    },
  };
}

function sideRowStats(side, key) {
  let samples = side.times.filter((s) => s.key === key);
  if (!samples.length && key.startsWith("soft")) {
    const field = key === "softControl" ? "controlMs" : key === "softStream" ? "streamMs" : "telnyxMs";
    const valid = side.softEntries.filter((e) => typeof e[field] === "number" && Number.isFinite(e[field]));
    samples = valid.map((e) => ({ ms: e[field], afterIdle: false }));
  }
  const all = statsFor(samples);
  const marked = samples.some((s) => s.afterIdle === true);
  const first = marked ? samples.filter((s) => s.afterIdle === true) : [];
  const warm = marked ? samples.filter((s) => s.afterIdle !== true) : [];
  return {
    n: all.n,
    median: all.median,
    slowest: all.slowest,
    firstAfterIdleMs: first.length ? round(first[0].ms) : null,
    firstAfterIdleN: first.length,
    warm: warm.length ? statsFor(warm) : null,
  };
}

const COMPARE_ROWS = [
  { key: "connected", label: "incoming: Answer→Connected on screen" },
  { key: "firstSound", label: "incoming: Answer→first caller sound" },
  { key: "request", label: ACTIONS.request },
  { key: "save", label: ACTIONS.save },
  { key: "room", label: ACTIONS.room },
  { key: "firstFrame", label: ACTIONS.firstFrame },
  { key: "softControl", label: ACTIONS.softControl },
  { key: "softStream", label: ACTIONS.softStream },
  { key: "softTelnyx", label: ACTIONS.softTelnyx },
];

export function compareSides(sideA, sideB) {
  const rows = [];
  for (const def of COMPARE_ROWS) {
    const a = sideRowStats(sideA, def.key);
    const b = sideRowStats(sideB, def.key);
    const delta =
      a.median != null && b.median != null ? round(b.median - a.median) : null;
    rows.push({ label: def.label, key: def.key, a, b, deltaMedian: delta });
  }
  const enough = {
    a: sideA.counts.presses >= MIN_PRESSES,
    b: sideB.counts.presses >= MIN_PRESSES,
  };
  return {
    kind: "answer-time-compare",
    minPresses: MIN_PRESSES,
    sides: [
      { label: sideA.label, files: sideA.files, presses: sideA.counts.presses, enough: enough.a },
      { label: sideB.label, files: sideB.files, presses: sideB.counts.presses, enough: enough.b },
    ],
    rows,
    enough,
    ok: enough.a && enough.b,
  };
}

function printCompare(comparison, out) {
  const aLabel = comparison.sides[0].label;
  const bLabel = comparison.sides[1].label;
  out.push(`Answer timing comparison — ${aLabel} vs ${bLabel} — all values in milliseconds`);
  out.push(
    `Presses: ${aLabel} ${comparison.sides[0].presses}, ${bLabel} ${comparison.sides[1].presses} ` +
      `(need at least ${comparison.minPresses} per version)`,
  );
  const width = Math.min(50, Math.max(42, ...comparison.rows.map((r) => r.label.length + 2)));
  const col = 10;
  out.push(
    "Timing".padEnd(width) +
      "n(a)".padStart(5) +
      "n(b)".padStart(5) +
      `med ${aLabel}`.padStart(col + 2) +
      `med ${bLabel}`.padStart(col + 2) +
      "delta".padStart(8),
  );
  for (const row of comparison.rows) {
    const a = row.a;
    const b = row.b;
    out.push(
      row.label.padEnd(width) +
        String(a.n).padStart(5) +
        String(b.n).padStart(5) +
        fmt(a.median, col) +
        fmt(b.median, col) +
        fmt(row.deltaMedian, 8),
    );
    out.push("  slowest".padEnd(width) + "".padStart(10) + fmt(a.slowest, col) + fmt(b.slowest, col));
    if (a.firstAfterIdleN || b.firstAfterIdleN) {
      out.push(
        "  first after idle".padEnd(width) +
          "".padStart(10) +
          (a.firstAfterIdleMs != null ? fmt(a.firstAfterIdleMs, col) : "-".padStart(col)) +
          (b.firstAfterIdleMs != null ? fmt(b.firstAfterIdleMs, col) : "-".padStart(col)),
      );
      if ((a.warm && a.warm.n) || (b.warm && b.warm.n)) {
        out.push(
          "  warm median".padEnd(width) +
            "".padStart(10) +
            (a.warm && a.warm.n ? fmt(a.warm.median, col) : "-".padStart(col)) +
            (b.warm && b.warm.n ? fmt(b.warm.median, col) : "-".padStart(col)),
        );
      }
    }
  }
  out.push("");
  out.push('"first caller sound" pairs t-times "(browser playback)" with local "(relay to caller leg)".');
  out.push("Live browser playback includes the browser hop; local stops at the relay frame sent to the caller leg.");
  out.push("softphone_connect_timing starts at the ring-time stream (stream_attempt_started_at), NOT at Answer; context only.");
  if (!comparison.ok) {
    out.push("");
    if (!comparison.sides[0].enough) {
      out.push(`NOT ENOUGH PRESSES: ${aLabel} has ${comparison.sides[0].presses}; need at least ${comparison.minPresses}.`);
    }
    if (!comparison.sides[1].enough) {
      out.push(`NOT ENOUGH PRESSES: ${bLabel} has ${comparison.sides[1].presses}; need at least ${comparison.minPresses}.`);
    }
  }
}

function printSoftphoneLogTable(entries, out) {
  const summary = softphoneSummaryOf(entries);
  out.push("softphone_connect_timing — starts at the ring-time stream, NOT at Answer; context only");
  if (!summary) {
    out.push("  (no softphone_connect_timing lines found)");
    return;
  }
  const width = 22;
  out.push("Field".padEnd(width) + "n".padStart(4) + "median".padStart(10) + "slowest".padStart(10));
  for (const field of SOFT_FIELDS) {
    const row = summary[field];
    out.push(field.padEnd(width) + String(row.n).padStart(4) + fmt(row.median) + fmt(row.slowest));
  }
  out.push(`stopSkipped=true in ${summary.stopSkippedTrue} of ${summary.n} lines`);
}

// ---------------------------------------------------------------------------
// CLI

export function parseArgs(argv) {
  const args = { calls: 10, label: null, out: null, compare: null, labels: null, logs: null, times: null, softphoneLog: null, json: false, help: false };
  const rest = [...argv];
  while (rest.length) {
    const token = rest.shift();
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--json") args.json = true;
    else if (token === "--calls") args.calls = Number(rest.shift());
    else if (token === "--out") args.out = rest.shift();
    else if (token === "--label") args.label = rest.shift();
    else if (token === "--compare") {
      const a = rest.shift();
      const b = rest.shift();
      args.compare = [a, b];
    } else if (token === "--labels") args.labels = rest.shift();
    else if (token === "--logs") args.logs = rest.shift();
    else if (token === "--times") args.times = rest.shift();
    else if (token === "--softphone-log") args.softphoneLog = rest.shift();
    else throw new Error(`unknown argument: ${token}`);
  }
  return args;
}

const USAGE = `Answer timing (golive/answer-time.mjs)

  node golive/answer-time.mjs [--calls 10] [--out file.json] [--label new] [--json]
      Runs 10 incoming calls against the fake Telnyx and the real relay and
      prints the click-to-first-staff-frame numbers, the parts between
      (request, save, room, first frame), the same Answer→Connected on screen
      name as t-times, and softphone_connect_timing context (ring-time base).

  node golive/answer-time.mjs --compare a.json,b.json c.json [--labels live,new] [--logs a.log,b.log]
      Compares two versions (files may be this tool's JSON or t-times JSON).
      Prints median and slowest for both; first call after idle apart. Needs
      at least 10 Answer presses per version (exit 2 otherwise).`

export async function main(argv, env = process.env, io = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr(String(error.message ?? error));
    return 1;
  }
  if (args.help) {
    stdout(USAGE);
    return 0;
  }
  if (args.compare) {
    const [aSpec, bSpec] = args.compare;
    if (!aSpec || !bSpec) {
      stderr("--compare needs two sides (a.json,b.json and c.json)");
      return 1;
    }
    const labels = (args.labels ?? "A,B").split(",").map((s) => s.trim());
    const logs = (args.logs ?? "").split(",").map((s) => s.trim());
    const sideA = loadSide(labels[0] || "A", [aSpec, logs[0] && logs[0] !== "-" ? logs[0] : ""]);
    const sideB = loadSide(labels[1] || "B", [bSpec, logs[1] && logs[1] !== "-" ? logs[1] : ""]);
    const comparison = compareSides(sideA, sideB);
    if (args.json) {
      stdout(JSON.stringify(comparison, null, 2));
    } else {
      const lines = [];
      printCompare(comparison, lines);
      for (const line of lines) stdout(line);
    }
    if (args.out) fs.writeFileSync(args.out, JSON.stringify(comparison, null, 2) + "\n");
    return comparison.ok ? 0 : 2;
  }
  if (args.times) {
    const side = loadSide(args.label || "times", [args.times, args.softphoneLog || ""]);
    const result = {
      label: side.label,
      times: side.times,
      summary: summarizeSamples(side.times),
      summaryWarm: summarizeSamples(side.times.filter((s) => !s.afterIdle)),
      firstAfterIdle: summarizeSamples(side.times.filter((s) => s.afterIdle)).map((r) => ({ name: r.name, ms: r.median, n: r.n })),
      softphoneTiming: side.softEntries,
      softphoneSummary: softphoneSummaryOf(side.softEntries),
      counts: side.counts,
    };
    if (args.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      const lines = [];
      printSummaryTable(result, lines);
      if (side.counts.presses < MIN_PRESSES) {
        lines.push(`Note: ${side.counts.presses} Answer press(es) loaded; a comparison needs at least ${MIN_PRESSES} per version.`);
      }
      for (const line of lines) stdout(line);
    }
    return 0;
  }
  if (args.softphoneLog && !args.times) {
    const entries = parseSoftphoneLog(fs.readFileSync(args.softphoneLog, "utf8"));
    if (args.json) {
      stdout(JSON.stringify({ softphoneTiming: entries, softphoneSummary: softphoneSummaryOf(entries) }, null, 2));
    } else {
      const lines = [];
      printSoftphoneLogTable(entries, lines);
      for (const line of lines) stdout(line);
    }
    return 0;
  }
  const result = await runLocal({ calls: args.calls, label: args.label || "local full-world" });
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(result, null, 2) + "\n");
  }
  if (args.json) {
    stdout(JSON.stringify(result, null, 2));
  } else {
    const lines = [];
    printSummaryTable(result, lines);
    if (result.plannedCalls < MIN_PRESSES) {
      lines.push(`Note: ${result.plannedCalls} Answer press(es); a comparison needs at least ${MIN_PRESSES} per version.`);
    }
    for (const line of lines) stdout(line);
  }
  return result.problems?.length ? 1 : 0;
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isEntrypoint) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(String(error?.stack ?? error));
      process.exit(1);
    },
  );
}
