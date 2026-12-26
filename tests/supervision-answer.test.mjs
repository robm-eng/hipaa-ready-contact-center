import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { productionPlans } from "../lib/center/plans.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_answer";
const MAYA = "agt_maya";

function seed() {
  const records = seedCallRecords({ settings: { softphone: false, autoRing: false, mode: "demo" } });
  records[`agent:${MAYA}`] = {
    ...(records[`agent:${MAYA}`] ?? { id: MAYA }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550199",
  };
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "queued",
    direction: "inbound",
    queue_id: "q_intake",
    caller_label: "Answer Caller",
    caller_number: "+14155550181",
    created_at: iso(NOW - 1000),
    queue_entered_at: iso(NOW - 1000),
    offered_agent_id: MAYA,
    skill: "intake",
    disposition: null,
  };
  return records;
}

function keyShape(keys) {
  return keys.map((key) => (key.startsWith("leg:") ? "leg:<id>" : key));
}

function stableCommands(commands) {
  return commands.map((row) => {
    const copy = JSON.parse(JSON.stringify(row));
    if (copy.params && typeof copy.params.dialId === "string") {
      copy.params.dialId = "<dialId>";
    }
    return copy;
  });
}

class CaptureStore extends MemoryStore {
  constructor(options) {
    super(options);
    this.changed = [];
  }
  async commit(changed, options) {
    this.changed.push(changed);
    return super.commit(changed, options);
  }
}

async function answerTurn(supervisionOn) {
  const saved = {
    supervision: process.env.CC_SUPERVISION,
    personLogin: process.env.CC_PERSON_LOGIN,
  };
  delete process.env.CC_PERSON_LOGIN;
  if (supervisionOn) process.env.CC_SUPERVISION = "1";
  else delete process.env.CC_SUPERVISION;
  try {
    const store = new CaptureStore({ records: seed(), version: 1 });
    const center = await openCenter({
      store,
      plans: productionPlans(),
      clock: () => NOW,
    });
    const turn = await center.submit({
      id: "answer-turn",
      type: "call.answerQueued",
      agentId: MAYA,
      callId: CALL_ID,
    });
    assert.equal(store.changed.length, 1, "Answer is one saved turn");
    const changed = store.changed[0];
    const keys = Object.keys(changed).sort();
    const commands = Object.entries(changed)
      .filter(([key]) => key.startsWith("cmd:"))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, row]) => row);
    const records = center.read();
    const auditRows = Object.values(records).filter(
      (row) => typeof row?.kind === "string" && row.kind === "audit",
    );
    return { turn, keys, commands, records, auditRows };
  } finally {
    if (saved.supervision === undefined) delete process.env.CC_SUPERVISION;
    else process.env.CC_SUPERVISION = saved.supervision;
    if (saved.personLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = saved.personLogin;
  }
}

test("Answer with supervision on and nobody listening writes the same keys and sends the same commands as off", async () => {
  mock.timers.enable({ apis: ["Date"] });
  mock.timers.setTime(NOW);
  try {
    const off = await answerTurn(false);
    const on = await answerTurn(true);
    assert.equal(off.turn.result?.call?.state, "agent_ringing");
    assert.equal(on.turn.result?.call?.state, "agent_ringing");
    assert.ok(off.turn.commandIds.length > 0, "Answer sends at least one command");
    assert.deepEqual(on.turn.commandIds, off.turn.commandIds);
    const onDial = on.commands[0]?.params?.dialId;
    assert.equal(typeof onDial, "string");
    assert.deepEqual(stableCommands(on.commands), stableCommands(off.commands));
    assert.deepEqual(keyShape(on.keys), keyShape(off.keys));
    assert.equal(
      on.keys.some((key) => key.includes("supervision")),
      false,
    );
    assert.equal(on.auditRows.length, 0);
    assert.deepEqual(on.records[`call:${CALL_ID}`], off.records[`call:${CALL_ID}`]);
    assert.deepEqual(on.records[`agent:${MAYA}`], off.records[`agent:${MAYA}`]);
  } finally {
    mock.timers.reset();
  }
});
