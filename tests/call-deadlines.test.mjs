import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { deadlinesFor, OWNER_LOST_MS, OUTSIDE_REAP_MS, OUTSIDE_SOUND_MS } from "../lib/transfers.mjs";
import { callDeadlines } from "../lib/center/tick.mjs";
import { transferDeadlines } from "../lib/center/transfers.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SOON = iso(NOW + 20_000);
const LATER = iso(NOW + 45_000);

const CALL_STATE_RE = [
  /c(?:all)?\.state\s*(?:===|!==|=)\s*"([a-z_]+)"/g,
  /setCallState\(call,\s*"([a-z_]+)"/g,
  /Object\.assign\(c(?:all)?,\s*\{[^}]*?state:\s*"([a-z_]+)"/g,
  /createCall\(\{[\s\S]*?state:\s*"([a-z_]+)"/g,
];

// Walk every call state named in the three state-machine homes.
function sourceCallStates() {
  const states = new Set();
  for (const file of ["lib/transfers.mjs", "lib/lines.mjs", "lib/call-engine.mjs"]) {
    const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (const re of CALL_STATE_RE) {
      for (const match of text.matchAll(re)) states.add(match[1]);
    }
  }
  return [...states].sort();
}

function call(extra = {}) {
  return {
    id: "call_1",
    state: "bridged",
    queue_id: "q_intake",
    line_id: "q_intake",
    agent_id: "agt_a",
    offered_agent_id: "agt_a",
    created_at: iso(NOW - 30_000),
    updated_at: iso(NOW - 10_000),
    waiting_since: iso(NOW - 30_000),
    queue_entered_at: iso(NOW - 30_000),
    staff_audio: "browser",
    parts: [],
    transfer: null,
    joining: null,
    ...extra,
  };
}

function agentTransfer(state, extra = {}) {
  return {
    id: "tr_1",
    kind: "talk_first",
    target: { kind: "agent", id: "agt_b", label: "Luis" },
    state,
    from: "agt_a",
    to: "agt_b",
    expires_at: SOON,
    ...extra,
  };
}

// One real record for every state in sourceCallStates().
const FIXTURES = {
  queued: call({ state: "queued", agent_id: null, offered_agent_id: null }),
  ivr: call({ state: "ivr", agent_id: null, offered_agent_id: null, queue_id: null, line_id: null, ivr_stuck_at: SOON }),
  initiating: call({ state: "initiating", offered_agent_id: null }),
  customer_dialing: call({ state: "customer_dialing", offered_agent_id: null }),
  agent_ringing: call({ state: "agent_ringing", offer_expires_at: SOON }),
  agent_answered: call({
    state: "agent_answered",
    acceptance_required: true,
    acceptance_started_at: iso(NOW - 5_000),
  }),
  bridged: call({ state: "bridged" }),
  held: call({ state: "held" }),
  transferring: call({
    state: "transferring",
    transfer: agentTransfer("offering"),
  }),
  transferred: call({ state: "transferred", agent_id: null }),
  ended: call({ state: "ended", agent_id: null }),
};

const TERMINAL = new Set(["ended", "transferred"]);

function hasPersonWhoCanAct(record) {
  const liveParts = (record.parts ?? []).filter((part) => part.ended_at == null);
  if (record.state === "transferring") {
    // An owner alone cannot cancel, resume, or transfer a call with no live
    // transfer and no owner-lost rescue timer. That is the stranded state.
    if (!record.transfer && record.owner_lost_at == null) return false;
    if (record.owner_lost_at != null) return true;
    const tr = record.transfer;
    return Boolean(
      record.agent_id ||
      record.offered_agent_id ||
      record.joining?.agentId ||
      tr?.from ||
      tr?.to ||
      tr?.target?.id ||
      liveParts.length,
    );
  }
  if (record.state === "queued") {
    return Boolean(record.queue_id || record.line_id || record.offered_agent_id);
  }
  return Boolean(
    record.agent_id || record.offered_agent_id || record.joining?.agentId || liveParts.length,
  );
}

function hasExit(record) {
  if (TERMINAL.has(record.state)) return true;
  if (deadlinesFor(record).length > 0) return true;
  const deadlines = callDeadlines({
    [`call:${record.id}`]: record,
    settings: { softphone: true },
  });
  if (deadlines.some((deadline) => deadline.callId === record.id)) return true;
  return hasPersonWhoCanAct(record);
}

test("every call state with a caller has a deadline or a person who can act", () => {
  const states = sourceCallStates();
  assert.deepEqual(states, Object.keys(FIXTURES).sort());
  for (const state of states) {
    const record = FIXTURES[state];
    assert.equal(hasExit(record), true, `${state}: caller has no deadline and nobody who can act`);
  }
  // Stranded owner from the removal finding: state transferring, agent set,
  // no transfer, no owner_lost_at, no deadline.
  const zombie = call({ state: "transferring", transfer: null, owner_lost_at: null });
  assert.equal(hasExit(zombie), false);
  // A held or bridged caller with no agent and no transfer is also stranded.
  assert.equal(hasExit(call({ state: "held", agent_id: null, offered_agent_id: null })), false);
  assert.equal(hasExit(call({ state: "bridged", agent_id: null, offered_agent_id: null })), false);
});

test("deadlinesFor is the one home for transfer and owner-lost deadlines", () => {
  const offer = call({ state: "transferring", transfer: agentTransfer("offering") });
  assert.deepEqual(deadlinesFor(offer), [{ kind: "transfer_offer", at: Date.parse(SOON) }]);

  const handover = call({
    state: "transferring",
    agent_id: "agt_b",
    transfer: agentTransfer("accepting", { kind: "send_straight", handed_off_at: null }),
  });
  assert.deepEqual(deadlinesFor(handover), [{ kind: "transfer_handover", at: Date.parse(SOON) }]);

  const accepting = call({ state: "transferring", transfer: agentTransfer("accepting") });
  assert.deepEqual(deadlinesFor(accepting), [{ kind: "transfer_accepting", at: Date.parse(SOON) }]);

  const outsideSound = call({
    state: "transferring",
    transfer: agentTransfer("dialing", {
      target: { kind: "outside", id: "outside" },
      outside_answered: true,
      answered_at: iso(NOW - 1_000),
      outside_sound_at: null,
    }),
  });
  assert.deepEqual(deadlinesFor(outsideSound), [
    { kind: "transfer_outside_sound", at: NOW - 1_000 + OUTSIDE_SOUND_MS },
  ]);

  const outsideDial = call({
    state: "transferring",
    transfer: agentTransfer("dialing", { target: { kind: "outside", id: "outside" }, outside_answered: false }),
  });
  assert.deepEqual(deadlinesFor(outsideDial), [{ kind: "transfer_outside_dial", at: Date.parse(SOON) }]);

  const line = call({
    state: "transferring",
    transfer: agentTransfer("dialing", { target: { kind: "line", id: "q_intake" } }),
  });
  assert.deepEqual(deadlinesFor(line), [{ kind: "transfer_line", at: Date.parse(SOON) }]);

  const ownerLost = call({
    state: "transferring",
    agent_id: null,
    owner_lost_at: iso(NOW - 5_000),
    transfer: agentTransfer("owner_lost"),
  });
  assert.deepEqual(deadlinesFor(ownerLost), [
    { kind: "transfer_owner_lost", at: NOW - 5_000 + OWNER_LOST_MS },
  ]);

  const outsideLive = call({
    state: "transferring",
    outside_live_at: iso(NOW - 2_000),
    transfer: agentTransfer("outside_live", { target: { kind: "outside", id: "outside" } }),
  });
  assert.deepEqual(deadlinesFor(outsideLive), [
    { kind: "transfer_reap", at: NOW - 2_000 + OUTSIDE_REAP_MS },
  ]);

  for (const record of [offer, handover, accepting, outsideSound, outsideDial, line, ownerLost, outsideLive]) {
    assert.deepEqual(
      transferDeadlines(record).map(({ kind, at }) => ({ kind, at })),
      deadlinesFor(record),
      `Center deadlines must come from deadlinesFor for ${record.transfer.state}`,
    );
  }
  assert.deepEqual(deadlinesFor(call({ state: "ended" })), []);
});
