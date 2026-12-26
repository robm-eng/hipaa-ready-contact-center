import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { QUESTIONS } from "../lib/center/questions.mjs";
import {
  SMALL_QUESTIONS,
  SMALL_ANSWER_BYTES,
  answerBytes,
  assertSmallAnswer,
  assertSmallQuestion,
  isSmallQuestion,
} from "../lib/center/small-questions.mjs";

process.env.CC_PERSON_LOGIN = "0";

class FakeActorStorage {
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
  }
  async get(key) {
    return this.map.get(key);
  }
  async put(key, value) {
    this.map.set(key, value);
  }
  async delete(key) {
    return this.map.delete(key);
  }
  async list({ prefix = "", startAfter, limit = 1000 } = {}) {
    const keys = [...this.map.keys()]
      .filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
      .sort()
      .slice(0, limit);
    return new Map(keys.map((key) => [key, this.map.get(key)]));
  }
  async transaction(fn) {
    return fn({
      get: async (key) => this.map.get(key),
      put: async (key, value) => this.map.set(key, value),
      delete: async (key) => this.map.delete(key),
      list: async (options) => this.list(options),
    });
  }
}

function historyRow(id) {
  return {
    id,
    finishedAt: 90_000,
    call: {
      id,
      direction: "inbound",
      state: "ended",
      queue_id: "q_intake",
      agent_id: "agt_maya",
      caller_number: "+14155550181",
      caller_label: "Jordan Alvarez",
      contact_id: "con_jordan",
      created_at: "2026-01-01T00:00:00.000Z",
      ended_at: "2026-01-01T00:01:00.000Z",
      disposition: "Resolved",
    },
    legs: [
      {
        id: `leg_${id}`,
        work_item_id: id,
        call_control_id: "cc_hist_restart",
        leg_role: "customer",
        state: "ended",
      },
    ],
  };
}

function smallRecords(historyCount = 1) {
  const records = {
    settings: { mode: "demo", autoRing: false },
    "call:c1": {
      id: "c1",
      state: "connecting",
      recording: { id: "rec1", status: "completed", callLegId: "leg1" },
    },
    "leg:leg1": {
      id: "leg1",
      work_item_id: "c1",
      leg_role: "agent",
      state: "active",
    },
  };
  for (let i = 1; i <= historyCount; i += 1) {
    const id = `call_hist_${String(i).padStart(3, "0")}`;
    records[`history:${id}`] = historyRow(id);
  }
  return records;
}

async function openCore(records) {
  const storage = new FakeActorStorage();
  const core = createCenterCore({ storage, clock: () => 100_000 });
  await core.submit({ type: "app.bootstrap", records });
  return core;
}

test("step 3: allowed small questions are exactly the actor asks under 20 KB", () => {
  assert.deepEqual([...SMALL_QUESTIONS], [
    "sendDeps",
    "pendingHistory",
    "recordingPendingRows",
    "supervisionSweep",
  ]);
  assert.equal(SMALL_ANSWER_BYTES, 20 * 1024);
  assert.equal(isSmallQuestion("sendDeps"), true);
  assert.equal(isSmallQuestion("pendingHistory"), true);
  assert.equal(isSmallQuestion("recordingPendingRows"), true);
  assert.equal(isSmallQuestion("supervisionSweep"), true);
  assert.equal(isSmallQuestion("state"), false);
  assert.throws(
    () => assertSmallQuestion("engineSnapshot"),
    (error) => error.code === "CENTER_QUESTION_FORBIDDEN" && error.status === 403,
  );
  assert.throws(
    () => assertSmallAnswer("pendingHistory", { text: "x".repeat(SMALL_ANSWER_BYTES) }),
    (error) =>
      error.code === "CENTER_ANSWER_TOO_LARGE" &&
      error.status === 413 &&
      error.bytes > SMALL_ANSWER_BYTES &&
      error.limit === SMALL_ANSWER_BYTES,
  );
});

test("step 3: core.ask refuses every view question and answers small ones under budget", async () => {
  const core = await openCore(smallRecords(2));
  const allowed = new Set(SMALL_QUESTIONS);
  const viewNames = Object.keys(QUESTIONS).filter((name) => !allowed.has(name));
  assert.ok(viewNames.includes("state"), "state is a view question");
  assert.ok(viewNames.includes("snapshotWithHistory"), "snapshotWithHistory is a view question");
  assert.ok(viewNames.includes("engineSnapshot"), "engineSnapshot is a view question");
  for (const name of [...viewNames, "notAQuestion"]) {
    await assert.rejects(
      core.ask(name, {}),
      (error) => error.code === "CENTER_QUESTION_FORBIDDEN" && error.status === 403,
      `core.ask must refuse view question ${name}`,
    );
  }

  const deps = await core.ask("sendDeps", { callId: "c1" });
  assert.equal(deps.call.id, "c1");
  assert.equal(deps.legs.length, 1);
  const pending = await core.ask("pendingHistory", {});
  assert.equal(pending.length, 2);
  const recording = await core.ask("recordingPendingRows", {});
  assert.ok(Array.isArray(recording));
  assert.ok(recording.some((row) => row.id === "rec1"));
  const sweep = await core.ask("supervisionSweep", {});
  assert.deepEqual(sweep, { calls: [], pending: [] });
  for (const [name, value] of [
    ["sendDeps", deps],
    ["pendingHistory", pending],
    ["recordingPendingRows", recording],
    ["supervisionSweep", sweep],
  ]) {
    assert.ok(answerBytes(value) <= SMALL_ANSWER_BYTES, `${name} answer is under 20 KB`);
  }

  const timings = [];
  for (const name of SMALL_QUESTIONS) {
    const args = name === "sendDeps" ? { callId: "c1" } : {};
    await core.ask(name, args);
    const samples = [];
    for (let i = 0; i < 12; i += 1) {
      const started = performance.now();
      await core.ask(name, args);
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    timings.push([name, median]);
    assert.ok(median < 10, `${name} median ask ${median.toFixed(2)} ms is under 10 ms`);
  }
  assert.equal(timings.length, SMALL_QUESTIONS.length);
});

test("step 3: an oversized pendingHistory answer is rejected with 413", async () => {
  const core = await openCore(smallRecords(120));
  await assert.rejects(
    core.ask("pendingHistory", {}),
    (error) =>
      error.code === "CENTER_ANSWER_TOO_LARGE" &&
      error.status === 413 &&
      error.limit === SMALL_ANSWER_BYTES &&
      error.bytes > SMALL_ANSWER_BYTES,
  );
});

test("step 3 static guard: CenterActor asks only allowed small questions and core checks limits", () => {
  const actor = readFileSync(new URL("../lib/center/edge/center-actor.ts", import.meta.url), "utf8");
  const literalAsks = [...actor.matchAll(/\bask\(\s*["'`]([^"'`]+)["'`]/g)].map((match) => match[1]);
  assert.ok(literalAsks.length >= 2, "actor literal asks found");
  for (const name of literalAsks) {
    assert.ok(isSmallQuestion(name), `CenterActor asks ${name}, which is not a small question`);
  }
  const forbidden = Object.keys(QUESTIONS).filter((name) => !isSmallQuestion(name));
  for (const name of forbidden) {
    assert.doesNotMatch(
      actor,
      new RegExp(`\\bask\\(\\s*["'\`]${name}["'\`]`),
      `CenterActor must not ask view question ${name}`,
    );
  }
  assert.doesNotMatch(
    actor,
    /\b(?:answerQuestion|snapshotWithHistory|stateForViewer|finishedStateForViewer|engineFromCallRecords|snapshot)\s*\(/,
    "CenterActor must not build view answers in the actor",
  );

  const coreSource = readFileSync(new URL("../lib/center/edge/core.mjs", import.meta.url), "utf8");
  const askStart = coreSource.indexOf("async ask(name, args)");
  const pressStart = coreSource.indexOf("async press(args", askStart);
  assert.ok(askStart >= 0 && pressStart > askStart, "core ask method found");
  const askBody = coreSource.slice(askStart, pressStart);
  assert.match(askBody, /assertSmallQuestion\(name\)/);
  assert.match(askBody, /assertSmallAnswer\(question, answer\)/);
});

test("2a supervisionSweep small answer carries only sweep fields and stays under 20 KB", async () => {
  const records = smallRecords(1);
  records["call:c_big"] = {
    id: "c_big",
    state: "bridged",
    notes: "x".repeat(60_000),
    parts: [{ id: "p1", name: "y".repeat(10_000) }],
    supervision: [
      {
        id: "sv_1",
        supervisor_id: "agt_luis",
        name: "Luis Ortega",
        mode: "listen",
        state: "starting",
        started_at: "2026-01-01T00:00:00.000Z",
        socket: 9,
        extra: "z".repeat(10_000),
      },
    ],
  };
  records["history:audit:sv1"] = {
    id: "audit:sv1",
    kind: "audit",
    finishedAt: 50_000,
    audit: {
      userId: "agt_luis",
      role: "supervisor",
      action: "supervision.started",
      resource: "c_big",
      detail: "session=sv_1; mode=listen",
      at: new Date(50_000).toISOString(),
    },
  };
  const core = await openCore(records);
  const answer = await core.ask("supervisionSweep", {});
  assert.equal(answer.calls.length, 1);
  assert.equal(answer.calls[0].id, "c_big");
  assert.deepEqual(answer.calls[0].supervision, [
    {
      id: "sv_1",
      state: "starting",
      started_at: "2026-01-01T00:00:00.000Z",
    },
  ]);
  assert.equal(answer.calls[0].notes, undefined);
  assert.equal(answer.calls[0].parts, undefined);
  assert.equal(answer.pending.length, 1);
  assert.equal(answer.pending[0].audit.action, "supervision.started");
  assert.ok(answerBytes(answer) < 2 * 1024, "compact sweep answer stays tiny");
});
