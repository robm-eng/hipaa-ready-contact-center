// Point 1: with CC_BUSY_LINES off, caller behavior and words must match
// live f3679c9 one command at a time. The live engine is materialized from
// the git object into a temp directory; no network, no live calls.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

delete process.env.CC_TRANSFERS;
delete process.env.CC_BUSY_LINES;
delete process.env.CC_CALLBACKS;

const { createCallEngine: createOurs } = await import("../lib/call-engine.mjs");

const repoRoot = new URL("..", import.meta.url).pathname;
const liveDir = mkdtempSync(join(tmpdir(), "off-vs-live-"));
const TRACE_FIXTURE = join(repoRoot, "tests", "fixtures", "off-vs-live-traces.json");
let createLive = null;
let historicalBaseline = false;
try {
  mkdirSync(join(liveDir, "lib"), { recursive: true });
  try {
    execFileSync("git", ["cat-file", "-e", "f3679c9^{commit}"], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    const archive = execFileSync("git", ["archive", "f3679c9", "lib"], {
      cwd: repoRoot,
      maxBuffer: 32 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", liveDir], { input: archive });
    ({ createCallEngine: createLive } = await import(
      pathToFileURL(join(liveDir, "lib", "call-engine.mjs")).href
    ));
    historicalBaseline = true;
  } catch {
    // Public snapshot has no f3679c9 object. The 26-caller checks then lock
    // against the recorded command and word traces for this release.
    createLive = null;
  }
} finally {
  rmSync(liveDir, { recursive: true, force: true });
}

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms = T0) => new Date(ms).toISOString();
const CLOSED = { days: [], open: "08:00", close: "18:00", timezone: "UTC" };
const PHONE = "+12028675300";
const ROUTE = {
  phone_number: PHONE,
  queue_map: { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
  default_queue: "q_intake",
};
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const STAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;

function normBrand(text) {
  return text
    .replace(/Thank you for calling [^.]+\./g, "Thank you for calling <org>.")
    .replace(/Press 2 for [^,]+, 3 for [^,]+, or 4 to request a callback\./g, "Press 2 for <q2>, 3 for <q3>, or 4 to request a callback.")
    .replace(/Press 2 for [^,]+, or 4 to request a callback\./g, "Press 2 for <q2>, or 4 to request a callback.")
    .replace(/Please hold while we connect you with [^.]+\./g, "Please hold while we connect you with <team>.")
    .replace(/Overflowed from .+ after (\d+s)/g, "Overflowed from <queue> after $1")
    .replace(/@sip\.[^;.\s]+\.invalid/g, "@sip.example.invalid");
}

function norm(value) {
  if (typeof value === "string") {
    const text = normBrand(value.replace(UUID, "<uuid>").replace(STAMP, "<iso>"));
    // Part D plain wording: the live baseline still says the old reason.
    return text === "Inbound call to the Telnyx service number" ? "Inbound call" : text;
  }
  if (Array.isArray(value)) return value.map(norm);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = norm(value[key]);
    return out;
  }
  return value;
}

function pick(value, keys) {
  const out = {};
  for (const key of keys) out[key] = value?.[key] ?? null;
  return out;
}

const CALL_KEYS = [
  "direction", "state", "queue_id", "skill", "priority", "offered_agent_id",
  "agent_id", "caller_label", "caller_number", "destination_number",
  "contact_id", "ivr_choice", "ivr_stage", "ivr_attempt", "ivr_attempts",
  "after_hours", "after_hours_message", "ivr_prompt", "ivr_valid_digits",
  "held", "muted", "connected_at", "ended_at", "disposition", "callback_id",
  "queue_position", "queue_entered_at", "transfer_note", "first_offered_at",
  "last_offered_at", "declined_agent_ids", "avoid_agent_ids",
];
const CALLBACK_KEYS = [
  "phone", "name", "queue_id", "skill", "source", "source_call_id",
  "scheduled_at", "status", "call_id", "agent_id", "disposition", "last_error",
  "started_at", "ended_at", "created_at", "updated_at",
];
const LEG_KEYS = [
  "leg_role", "endpoint_type", "endpoint_value", "state", "call_control_id",
];

function observe(engine) {
  const snap = engine.snapshot({ view: false });
  const byJson = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
  return {
    calls: norm(snap.calls.map((call) => pick(call, CALL_KEYS))).sort(byJson),
    callbacks: norm(snap.callbacks.map((callback) => pick(callback, CALLBACK_KEYS))).sort(byJson),
    agents: norm(
      snap.agents.map((agent) =>
        pick(agent, ["id", "status", "pending_status", "last_assigned_at"]),
      ),
    ),
    legs: norm(
      snap.legs.map((leg) => ({
        work_item_id: leg.work_item_id,
        ...pick(leg, LEG_KEYS),
      })),
    ).sort(byJson),
  };
}

function projectResult(result) {
  if (!result || typeof result !== "object") return result;
  const out = { ...result };
  if (out.call && typeof out.call === "object") out.call = pick(out.call, CALL_KEYS);
  if (Array.isArray(out.calls)) {
    out.calls = out.calls.map((call) => pick(call, CALL_KEYS));
  }
  if (out.callback && typeof out.callback === "object") {
    out.callback = pick(out.callback, CALLBACK_KEYS);
  }
  if (Array.isArray(out.callbacks)) {
    out.callbacks = out.callbacks.map((callback) => pick(callback, CALLBACK_KEYS));
  }
  if (out.agent && typeof out.agent === "object") {
    out.agent = pick(out.agent, ["id", "status", "pending_status", "last_assigned_at"]);
  }
  if (out.queue && typeof out.queue === "object") {
    out.queue = pick(out.queue, ["id", "skill", "priority", "hold_message", "overflow_message"]);
  }
  if (out.contact && typeof out.contact === "object") {
    out.contact = pick(out.contact, ["id", "label", "number", "queue_id"]);
  }
  if (Array.isArray(out.offers)) out.offers = out.offers.length;
  if (out.agents) delete out.agents;
  return out;
}

function wordsOf(commands) {
  const all = [];
  for (const command of commands ?? []) {
    const text = command?.payload ?? command?.text ?? null;
    if (typeof text !== "string" || !text) continue;
    const words = normBrand(text)
      .replace(/<break[^>]*\/>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    for (const word of words) all.push(word);
  }
  return all;
}

function makeSetup(routePatch = {}, extra = null) {
  return (engine) => {
    engine.upsertRoute({ ...ROUTE, ...routePatch });
    if (extra) extra(engine);
  };
}

const cases = [];
function addCase(name, setup, steps) {
  cases.push({ name, setup, steps });
}
const start = (phone, call) => ({
  label: "start",
  run: (engine, ctx) => {
    const started = engine.startInboundIvr({
      caller_number: phone,
      destination_number: PHONE,
      call_control_id: `cust-${call}`,
      now: T0,
    });
    ctx.callId = started.call.id;
    return started;
  },
});
const key = (digits, options = {}) => ({
  label: `key ${JSON.stringify(digits)} ${JSON.stringify(options)}`,
  run: (engine, ctx) => engine.routeIvr(ctx.callId, digits, options),
});

// 1-19: menu words, valid digits, closed-hours, key 4 callback, retries and stale keys.
addCase("closed menu key 4", makeSetup({ business_hours: CLOSED }), [
  start("+14155550201", 1),
  key("4"),
]);
addCase("open menu key 4", makeSetup(), [
  start("+14155550202", 2),
  key("4"),
]);
addCase("closed menu key 1", makeSetup({ business_hours: CLOSED }), [
  start("+14155550203", 3),
  key("1"),
]);
addCase("open menu key 2", makeSetup(), [
  start("+14155550204", 4),
  key("2"),
]);
addCase("open menu key 3", makeSetup(), [
  start("+14155550205", 5),
  key("3"),
]);
addCase("timeout routes default", makeSetup(), [
  start("+14155550206", 6),
  key("", { reason: "timeout" }),
]);
addCase("silent invalid routes default", makeSetup(), [
  start("+14155550207", 7),
  key(""),
]);
addCase("invalid then key 1", makeSetup(), [
  start("+14155550208", 8),
  key("9"),
  key("1", { attempt: 1 }),
]);
addCase("invalid twice falls back", makeSetup(), [
  start("+14155550209", 9),
  key("9"),
  key("8", { attempt: 1 }),
]);
addCase("stale invalid ignored", makeSetup(), [
  start("+14155550210", 10),
  key("9"),
  key("7", { attempt: 0 }),
  key("1", { attempt: 1 }),
]);
addCase("stale timeout ignored", makeSetup(), [
  start("+14155550211", 11),
  key("9"),
  key("", { reason: "timeout", attempt: 0 }),
  key("", { reason: "timeout", attempt: 1 }),
]);
addCase("late valid key 2", makeSetup(), [
  start("+14155550212", 12),
  key("9"),
  key("2", { attempt: 0 }),
]);
addCase("late valid key 4", makeSetup(), [
  start("+14155550213", 13),
  key("9"),
  key("4", { attempt: 0 }),
]);
addCase(
  "custom greeting map key 2",
  makeSetup({ greeting: "Northside Clinic.", default_queue: "q_triage" }, (engine) => {
    engine.upsertRoute({
      phone_number: PHONE,
      greeting: "Northside Clinic.",
      default_queue: "q_triage",
      queue_map: { "1": "q_referral", "2": "q_triage" },
    });
  }),
  [start("+14155550214", 14), key("5"), key("2", { attempt: 1 })],
);
addCase(
  "custom menu prompt key 4",
  makeSetup({ menu_prompt: "Welcome to Northside." }),
  [start("+14155550215", 15), key("4")],
);
addCase(
  "after hours custom message key 1",
  makeSetup({
    business_hours: CLOSED,
    after_hours_message: "We are closed for the holiday.",
  }),
  [start("+14155550216", 16), key("1")],
);
addCase("route default timeout triage", makeSetup({ default_queue: "q_triage" }), [
  start("+14155550217", 17),
  key("", { reason: "timeout" }),
]);
addCase("contact caller key 4 callback", makeSetup(), [
  start("+14155550182", 18),
  key("4"),
]);
addCase("non-contact caller key 4", makeSetup(), [
  start("+14155550999", 19),
  key("4"),
]);

// 20: two callers from the same number each leave a callback.
addCase("two key 4 callbacks", makeSetup(), [
  start("+14155550220", "20a"),
  key("4"),
  {
    label: "second start",
    run: (engine, ctx) => {
      const started = engine.startInboundIvr({
        caller_number: "+14155550220",
        destination_number: PHONE,
        call_control_id: "cust-20b",
        now: T0,
      });
      ctx.callId = started.call.id;
      return started;
    },
  },
  key("4"),
]);

// 21-24: max_wait_seconds overflow line.
const overflowSetup = (overflow = {}) =>
  makeSetup(
    {},
    (engine) => {
      engine.upsertQueue({
        id: "q_intake",
        max_wait_seconds: 5,
        overflow_queue_id: "q_referral",
        ...overflow,
      });
      engine.upsertQueue({ id: "q_referral", max_wait_seconds: null, overflow_queue_id: null });
    },
  );
const enqueueOverflow = (phone, call) => ({
  label: "enqueue",
  run: (engine, ctx) => {
    const result = engine.enqueueInbound({
      caller_number: phone,
      queue_id: "q_intake",
      call_control_id: `cust-${call}`,
      queue_entered_at: iso(T0),
    });
    ctx.callId = result.call.id;
    return result;
  },
});
const tick = (at) => ({
  label: `tick ${at - T0}`,
  run: (engine) => engine.tickQueues(at),
});
addCase("overflow speaks and moves", overflowSetup(), [
  enqueueOverflow("+14155550221", 21),
  tick(T0 + 5000),
]);
addCase(
  "overflow autoRing dials then reject reoffers",
  makeSetup({}, (engine) => {
    engine.updateSettings({ autoRing: true });
    engine.upsertQueue({
      id: "q_intake",
      max_wait_seconds: 5,
      overflow_queue_id: "q_referral",
    });
    engine.upsertQueue({ id: "q_referral", max_wait_seconds: null, overflow_queue_id: null });
  }),
  [
    enqueueOverflow("+14155550222", 22),
    tick(T0 + 5000),
    {
      label: "reject agent",
      run: (engine, ctx) => {
        const call = engine.callById(ctx.callId);
        return engine.rejectQueued(call.agent_id, ctx.callId);
      },
    },
  ],
);
addCase("overflow custom message", overflowSetup({ overflow_message: "Moving you now." }), [
  enqueueOverflow("+14155550223", 23),
  tick(T0 + 5000),
]);
addCase("overflow before max wait stays", overflowSetup(), [
  enqueueOverflow("+14155550224", 24),
  tick(T0 + 2000),
]);

// 25: a queued caller is offered when a staff person becomes Available.
addCase(
  "queued caller offered on agent available",
  makeSetup({}, (engine) => {
    engine.updateSettings({ autoRing: true });
    for (const id of ["agt_maya", "agt_luis", "agt_priya"]) {
      engine.setAgentStatus(id, "Away");
    }
  }),
  [
    start("+14155550225", 25),
    key("1"),
    {
      label: "maya available",
      run: (engine) => engine.setAgentStatus("agt_maya", "Available"),
    },
  ],
);

// 26: decline a ringing offer in release mode offers the next ready person at once.
addCase(
  "decline offered call offers next ready person",
  makeSetup({}, (engine) => {
    engine.updateSettings({ autoRing: true });
  }),
  [
    start("+14155550226", 26),
    key("1"),
    {
      label: "decline offered agent",
      run: (engine, ctx) => {
        const call = engine.callById(ctx.callId);
        return engine.rejectQueued(call.agent_id ?? call.offered_agent_id, ctx.callId);
      },
    },
  ],
);

function withFixedClock(ms, fn) {
  const RealDate = globalThis.Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(ms);
      else super(...args);
    }
    static now() {
      return ms;
    }
  }
  globalThis.Date = FixedDate;
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

function traceCase(item, createEngine) {
  const steps = [];
  let engine;
  withFixedClock(T0 - 1000, () => {
    engine = createEngine();
    item.setup(engine);
  });
  const ctx = {};
  for (let stepIndex = 0; stepIndex < item.steps.length; stepIndex += 1) {
    const step = item.steps[stepIndex];
    withFixedClock(T0 + stepIndex * 1000, () => {
      const result = step.run(engine, ctx);
      if (item.name === "custom greeting map key 2" && result?.call) {
        assert.equal(result.call.ivr_valid_digits, "124");
      }
      const commands = Array.isArray(result?.commands) ? result.commands : [];
      steps.push({
        label: step.label,
        commands: commands.map((command) => norm(command)),
        words: wordsOf(commands),
        result: norm(projectResult(result) ?? null),
        state: observe(engine),
      });
    });
  }
  return { name: item.name, steps };
}

test("off matches live f3679c9 for 26 callers, command and word by word", () => {
  assert.equal(cases.length, 26);
  const oursTraces = cases.map((item) => traceCase(item, createOurs));

  if (historicalBaseline) {
    for (const item of cases) {
      let ours;
      let live;
      // One fixed clock for setup and each step, shared by both engines, so a
      // callback pair created in the same millisecond cannot sort one way in
      // ours and the other way in live depending on wall time.
      withFixedClock(T0 - 1000, () => {
        ours = createOurs();
        live = createLive();
        item.setup(ours);
        item.setup(live);
      });
      const oursCtx = {};
      const liveCtx = {};
      for (let stepIndex = 0; stepIndex < item.steps.length; stepIndex += 1) {
        const step = item.steps[stepIndex];
        withFixedClock(T0 + stepIndex * 1000, () => {
          const a = step.run(ours, oursCtx);
          const b = step.run(live, liveCtx);
          // New menu rule: valid_digits come from the call's menu, so a custom
          // queue_map uses its own digits ("124") instead of live's fixed "1234".
          if (item.name === "custom greeting map key 2" && a?.call) {
            assert.equal(a.call.ivr_valid_digits, "124");
            b.call.ivr_valid_digits = a.call.ivr_valid_digits;
            const liveCall = live.callById(liveCtx.callId);
            if (liveCall) liveCall.ivr_valid_digits = a.call.ivr_valid_digits;
          }
          const aCommands = Array.isArray(a?.commands) ? a.commands : [];
          const bCommands = Array.isArray(b?.commands) ? b.commands : [];
          assert.equal(
            aCommands.length,
            bCommands.length,
            `${item.name} / ${step.label}: command count`,
          );
          for (let index = 0; index < aCommands.length; index += 1) {
            assert.deepEqual(
              norm(aCommands[index]),
              norm(bCommands[index]),
              `${item.name} / ${step.label}: command ${index}`,
            );
          }
          assert.deepEqual(
            wordsOf(aCommands),
            wordsOf(bCommands),
            `${item.name} / ${step.label}: spoken words`,
          );
          const aWords = wordsOf(aCommands);
          const bWords = wordsOf(bCommands);
          for (let index = 0; index < aWords.length; index += 1) {
            assert.equal(
              aWords[index],
              bWords[index],
              `${item.name} / ${step.label}: word ${index}`,
            );
          }
          assert.deepEqual(
            norm(projectResult(a) ?? null),
            norm(projectResult(b) ?? null),
            `${item.name} / ${step.label}: result`,
          );
          assert.deepEqual(
            observe(ours),
            observe(live),
            `${item.name} / ${step.label}: state`,
          );
        });
      }
    }
    return;
  }

  const expected = JSON.parse(readFileSync(TRACE_FIXTURE, "utf8"));
  assert.equal(expected.length, 26);
  for (let caseIndex = 0; caseIndex < oursTraces.length; caseIndex += 1) {
    const actual = oursTraces[caseIndex];
    const baseline = expected[caseIndex];
    assert.equal(actual.name, baseline.name);
    assert.equal(actual.steps.length, baseline.steps.length, `${actual.name}: step count`);
    for (let stepIndex = 0; stepIndex < actual.steps.length; stepIndex += 1) {
      const a = actual.steps[stepIndex];
      const b = baseline.steps[stepIndex];
      assert.equal(a.label, b.label, `${actual.name}: step ${stepIndex} label`);
      assert.equal(a.commands.length, b.commands.length, `${actual.name} / ${a.label}: command count`);
      for (let index = 0; index < a.commands.length; index += 1) {
        assert.deepEqual(a.commands[index], b.commands[index], `${actual.name} / ${a.label}: command ${index}`);
      }
      assert.deepEqual(a.words, b.words, `${actual.name} / ${a.label}: spoken words`);
      for (let index = 0; index < a.words.length; index += 1) {
        assert.equal(a.words[index], b.words[index], `${actual.name} / ${a.label}: word ${index}`);
      }
      assert.deepEqual(a.result, b.result, `${actual.name} / ${a.label}: result`);
      assert.deepEqual(a.state, b.state, `${actual.name} / ${a.label}: state`);
    }
  }
});
