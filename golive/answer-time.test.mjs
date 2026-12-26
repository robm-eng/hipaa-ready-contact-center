import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ACTIONS,
  MIN_PRESSES,
  parseSoftphoneTimingLine,
  parseSoftphoneLog,
  statsFor,
  summarizeSamples,
  loadSide,
  compareSides,
  runLocal,
  main,
} from "./answer-time.mjs";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "answer-time-test-"));
}

function timesDoc(namePrefix, presses, { afterIdle = false, soft = true, withParts = true } = {}) {
  const times = [];
  for (let i = 1; i <= presses; i += 1) {
    const base = { name: ACTIONS.connected, ms: 100 + i, call: i, ...(afterIdle && i === 1 ? { afterIdle: true } : {}) };
    times.push(base);
    times.push({ name: "incoming: Answer→first caller sound (browser playback)", ms: 200 + i, call: i, ...(afterIdle && i === 1 ? { afterIdle: true } : {}) });
    if (withParts) {
      for (const key of ["request", "save", "room", "firstFrame"]) {
        times.push({ name: ACTIONS[key], ms: 10 + i, call: i, ...(afterIdle && i === 1 ? { afterIdle: true } : {}) });
      }
    }
  }
  const calls = afterIdle
    ? Array.from({ length: presses }, (_, i) => ({ n: i + 1, afterIdle: i === 0 }))
    : undefined;
  return {
    id: "times",
    version: 1,
    label: namePrefix,
    times,
    ...(calls ? { calls } : {}),
    ...(soft
      ? {
          softphoneTiming: Array.from({ length: presses }, (_, i) => ({
            controlMs: 20 + i,
            streamMs: 5 + i,
            telnyxMs: 10 + i,
            stopSkipped: i % 2 === 0,
          })),
        }
      : {}),
  };
}

test("softphone_connect_timing parser keeps the live fields and rejects incomplete lines", () => {
  const liveLine = JSON.stringify({
    ts: "2026-12-25T07:15:40.000Z",
    level: "info",
    msg: "softphone_connect_timing",
    sessionId: "call_2[redacted-phone]-439a",
    controlMs: 21,
    streamMs: 7,
    telnyxMs: 12,
    stopSkipped: true,
  });
  const parsed = parseSoftphoneTimingLine(`prefix noise ${liveLine}`);
  assert.deepEqual(parsed, {
    sessionId: "call_2[redacted-phone]-439a",
    controlMs: 21,
    streamMs: 7,
    telnyxMs: 12,
    stopSkipped: true,
  });
  assert.equal(parseSoftphoneTimingLine(JSON.stringify({ msg: "softphone_connect_timing", controlMs: 1, streamMs: 2 })), null);
  assert.equal(parseSoftphoneTimingLine(JSON.stringify({ msg: "softphone_connect_timing", controlMs: -1, streamMs: 2, telnyxMs: 3, stopSkipped: false })), null);
  assert.equal(parseSoftphoneTimingLine("other log line"), null);
  const many = parseSoftphoneLog(`${liveLine}\nnot json\n${liveLine}`);
  assert.equal(many.length, 2);
});

test("stats and summary give count, median and slowest", () => {
  const stats = statsFor([{ ms: 1 }, { ms: 5 }, { ms: 3 }, { ms: 9 }]);
  assert.equal(stats.n, 4);
  assert.equal(stats.median, 4);
  assert.equal(stats.slowest, 9);
  const rows = summarizeSamples([
    { name: ACTIONS.connected, ms: 1, detail: "a" },
    { name: ACTIONS.connected, ms: 5, detail: "a" },
    { name: ACTIONS.connected, ms: 3, detail: "a" },
  ]);
  assert.deepEqual(rows, [{ name: ACTIONS.connected, n: 3, median: 3, slowest: 5, min: 1, p95: 5, note: "a" }]);
});

test("comparison pairs t-times browser playback with local relay-to-caller-leg names and shows first after idle apart", () => {
  const dir = tempDir();
  try {
    const liveFile = path.join(dir, "live.json");
    const ownFile = path.join(dir, "own.json");
    fs.writeFileSync(liveFile, JSON.stringify(timesDoc("live", MIN_PRESSES, { soft: false })));
    fs.writeFileSync(ownFile, JSON.stringify(timesDoc("own", MIN_PRESSES, { afterIdle: true })));
    const live = loadSide("live", [liveFile]);
    const own = loadSide("own", [ownFile]);
    const comparison = compareSides(live, own);
    assert.equal(comparison.ok, true);
    assert.equal(comparison.sides[0].presses, MIN_PRESSES);
    assert.equal(comparison.sides[1].presses, MIN_PRESSES);
    const connected = comparison.rows.find((row) => row.key === "connected");
    assert.equal(connected.a.n, MIN_PRESSES);
    assert.equal(connected.a.median, 105.5);
    assert.equal(connected.b.median, 105.5);
    const sound = comparison.rows.find((row) => row.key === "firstSound");
    assert.equal(sound.a.n, MIN_PRESSES);
    assert.equal(sound.a.median, 205.5);
    // Own run marks call 1 after idle (101 / 201); warm median is over calls 2..10.
    assert.equal(connected.b.firstAfterIdleMs, 101);
    assert.equal(connected.b.warm.median, 106);
    assert.equal(connected.a.firstAfterIdleMs, null);
    assert.equal(connected.a.warm, null);
    const soft = comparison.rows.find((row) => row.key === "softControl");
    assert.equal(soft.b.n, MIN_PRESSES);
    assert.equal(soft.a.n, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("comparison refuses fewer than 10 presses per version and prints the plain warning", async () => {
  const dir = tempDir();
  try {
    const liveFile = path.join(dir, "live.json");
    const ownFile = path.join(dir, "own.json");
    fs.writeFileSync(liveFile, JSON.stringify(timesDoc("live", 4, { soft: false })));
    fs.writeFileSync(ownFile, JSON.stringify(timesDoc("own", MIN_PRESSES, { afterIdle: true })));
    const out = [];
    const code = await main(
      ["--compare", liveFile, ownFile, "--labels", "live,own"],
      {},
      { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
    );
    assert.equal(code, 2);
    const text = out.join("\n");
    assert.match(text, /NOT ENOUGH PRESSES: live has 4; need at least 10/);
    assert.match(text, /incoming: Answer→Connected on screen/);
    assert.match(text, /first after idle/);
    const jsonOut = [];
    const jsonCode = await main(
      ["--compare", liveFile, ownFile, "--labels", "live,own", "--json"],
      {},
      { stdout: (line) => jsonOut.push(line), stderr: () => {} },
    );
    assert.equal(jsonCode, 2);
    const parsed = JSON.parse(jsonOut.join("\n"));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.sides[0].presses, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local full-world run measures Answer with parts and ring-time softphone_connect_timing, numbers only", async () => {
  const result = await runLocal({ calls: 2, label: "test local" });
  assert.deepEqual(result.problems, []);
  assert.equal(result.calls.length, 2);
  assert.equal(result.checks.answerPresses, 2);
  assert.equal(result.checks.atLeastTenPresses, false);
  assert.equal(result.checks.softphoneTimingLines, 2);
  assert.equal(result.checks.softphoneFieldsSameAsLive, true);
  assert.equal(result.checks.partsSumMatchesFirstSound, true);
  assert.equal(result.checks.noPersonalData, true);
  assert.equal(result.calls[0].afterIdle, true);
  assert.equal(result.calls[1].afterIdle, false);
  for (const call of result.calls) {
    for (const key of ["requestMs", "saveMs", "roomMs", "firstFrameMs"]) {
      assert.ok(call.parts[key] >= 0, `${key} is a non-negative number`);
    }
    assert.ok(call.firstCallerSoundMs >= 0);
    assert.ok(call.connectedOnScreenMs >= 0);
    assert.ok(call.softphoneTiming);
    for (const field of ["controlMs", "streamMs", "telnyxMs"]) {
      assert.equal(typeof call.softphoneTiming[field], "number");
    }
    assert.equal(typeof call.softphoneTiming.stopSkipped, "boolean");
  }
  const names = new Set(result.times.map((row) => row.name));
  for (const name of Object.values(ACTIONS)) {
    if (name.startsWith("softphone_connect_timing")) continue;
    assert.ok(names.has(name), `has timing row ${name}`);
  }
  const text = JSON.stringify(result);
  assert.equal(/\+\d{8,15}\b/.test(text), false, "no phone numbers in output");
  assert.equal(/\bcall_[0-9a-f-]{8,}/i.test(text), false, "no call ids in output");
  assert.equal(result.softphoneSummary[`controlMs`].n, 2);
});
