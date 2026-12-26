import test from "node:test";
import assert from "node:assert/strict";
import {
  LEASE_MS,
  addCommands,
  beginSend,
  commandKey,
  dueCommands,
  markResult,
  staleAtMostOnce,
  unsentCommands,
} from "../lib/center/outbox.mjs";

function stateWith(records = {}) {
  return { meta: { outboxSeq: 0 }, ...records };
}

test("outbox: command ids are stable cmd_<seq> and equal the Telnyx command id", () => {
  const state = stateWith();
  const first = addCommands(
    state,
    [
      { kind: "relay_control", callId: "call_1", body: { talk: [], hold: true } },
      { command: "dial", callId: "call_1", params: { to: "+14155550181" } },
    ],
    1000,
  );
  assert.equal(first.nextSeq, 2);
  assert.equal(first.commands[0].id, "cmd_1");
  assert.equal(first.commands[0].commandId, "cmd_1");
  assert.equal(first.commands[0].seq, 1);
  assert.equal(first.commands[1].id, "cmd_2");
  assert.equal(first.commands[1].commandId, "cmd_2");
  assert.equal(first.commands[1].atMostOnce, true);
  assert.equal(first.commands[0].atMostOnce, false);
  assert.equal(first.changes[commandKey("cmd_1")].phase, "due");
  // Inputs are not mutated.
  assert.deepEqual(state, { meta: { outboxSeq: 0 } });

  const nextState = { ...state, meta: { outboxSeq: first.nextSeq }, ...first.changes };
  const second = addCommands(
    nextState,
    [{ kind: "relay_control", callId: "call_2", body: { talk: ["agt_1"], hold: false } }],
    1001,
  );
  assert.equal(second.commands[0].id, "cmd_3");
  assert.equal(second.nextSeq, 3);
});

test("outbox: unsent commands survive serialization and keep their order", () => {
  const state = stateWith();
  const added = addCommands(
    state,
    [
      { kind: "relay_control", callId: "call_1", body: { talk: [] } },
      { command: "speak", callId: "call_1", params: { text: "hello" } },
    ],
    2000,
  );
  const saved = { ...state, meta: { outboxSeq: added.nextSeq }, ...added.changes };
  const round = JSON.parse(JSON.stringify(saved));
  const unsent = unsentCommands(round);
  assert.deepEqual(
    unsent.map((row) => row.id),
    ["cmd_1", "cmd_2"],
  );
  assert.deepEqual(unsent, [added.commands[0], added.commands[1]]);
  assert.equal(LEASE_MS, 4000);
});

test("outbox: a normal command retries after its lease and succeeds once", () => {
  const state = stateWith();
  const added = addCommands(
    state,
    [{ kind: "relay_control", callId: "call_1", body: { talk: [] }, expiresAt: 10000 }],
    1000,
  );
  const saved = { ...state, meta: { outboxSeq: added.nextSeq }, ...added.changes };
  const row = added.commands[0];

  const claimed = beginSend(row, 1000);
  assert.equal(claimed.phase, "sending");
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.leaseUntil, 1000 + LEASE_MS);

  // While the lease is active the sender must not pick it up.
  assert.deepEqual(dueCommands({ ...saved, [commandKey(row.id)]: claimed }, 2000), []);
  assert.equal(beginSend(claimed, 2000), null);

  // After the lease the same command is due again; older body is replaced below.
  const due = dueCommands({ ...saved, [commandKey(row.id)]: claimed }, 1000 + LEASE_MS);
  assert.deepEqual(
    due.map((item) => item.id),
    [row.id],
  );
  const retried = beginSend(claimed, 1000 + LEASE_MS);
  assert.equal(retried.attempts, 2);

  const failed = markResult(retried, { ok: false, error: "timeout" }, 2000);
  assert.equal(failed.phase, "due");
  assert.equal(failed.error, "timeout");

  const sent = markResult(retried, { ok: true, result: { relay: true } }, 2500);
  assert.equal(sent.phase, "sent");
  assert.equal(sent.result?.relay, true);
  assert.deepEqual(unsentCommands({ ...saved, [commandKey(row.id)]: sent }), []);
  assert.deepEqual(dueCommands({ ...saved, [commandKey(row.id)]: sent }, 3000), []);
});

test("outbox: an at-most-once dial is never sent twice and unknown outcome stops", () => {
  const state = stateWith();
  const added = addCommands(
    state,
    [
      { command: "dial", callId: "call_1", params: { to: "+14155550181" }, expiresAt: 30000 },
      { command: "dial", callId: "call_2", params: { to: "+13125550182" }, expiresAt: 30000 },
    ],
    1000,
  );
  assert.equal(added.commands[0].atMostOnce, true);
  assert.equal(added.commands[1].atMostOnce, true);
  const saved = { ...state, meta: { outboxSeq: added.nextSeq }, ...added.changes };
  const dial = added.commands[0];
  const claimed = beginSend(dial, 1000);
  assert.equal(claimed.phase, "sending");

  const claimedState = { ...saved, [commandKey(dial.id)]: claimed };
  // Even after the lease expires, a dial already marked sending is never resent.
  assert.deepEqual(
    dueCommands(claimedState, 1000 + LEASE_MS + 1).map((row) => row.id),
    ["cmd_2"],
  );
  assert.equal(beginSend(claimed, 1000 + LEASE_MS + 1), null);
  assert.deepEqual(
    staleAtMostOnce(claimedState, 1000 + LEASE_MS + 1).map((row) => row.id),
    [dial.id],
  );

  const unknown = markResult(claimed, { ok: false, unknown: true, error: "no reply" }, 6000);
  assert.equal(unknown.phase, "failed_unknown");
  assert.equal(beginSend(unknown, 7000), null);
  // The failed dial is gone from the outbox; the untouched second dial stays due.
  assert.deepEqual(
    dueCommands({ ...saved, [commandKey(dial.id)]: unknown }, 7000).map((row) => row.id),
    ["cmd_2"],
  );
  assert.deepEqual(
    unsentCommands({ ...saved, [commandKey(dial.id)]: unknown }).map((row) => row.id),
    ["cmd_2"],
  );
});

test("outbox: a newer sound body supersedes the older unsent body for that call", () => {
  const state = stateWith();
  const first = addCommands(
    state,
    [{ kind: "relay_control", callId: "call_1", body: { talk: [], hold: true } }],
    1000,
  );
  const afterFirst = { ...state, meta: { outboxSeq: first.nextSeq }, ...first.changes };
  const second = addCommands(
    afterFirst,
    [{ kind: "relay_control", callId: "call_1", body: { talk: ["agt_1"], hold: false } }],
    1001,
  );
  const next = {
    ...afterFirst,
    meta: { outboxSeq: second.nextSeq },
    ...second.changes,
  };
  assert.equal(second.changes[commandKey("cmd_1")].phase, "superseded");
  assert.equal(next[commandKey("cmd_2")].phase, "due");
  assert.deepEqual(
    dueCommands(next, 2000).map((row) => row.id),
    ["cmd_2"],
  );
  assert.deepEqual(
    unsentCommands(next).map((row) => row.id),
    ["cmd_2"],
  );

  // A different call's body is untouched.
  const other = addCommands(
    next,
    [{ kind: "relay_control", callId: "call_2", body: { talk: [], hold: true } }],
    1002,
  );
  assert.equal(other.changes[commandKey("cmd_2")], undefined);
  assert.equal(other.commands[0].id, "cmd_3");
});

test("outbox: a state body supersedes a warm body, but a warm body never supersedes a state body", () => {
  const state = stateWith();
  const warm = addCommands(
    state,
    [{ kind: "relay_warm", callId: "call_1", body: { talk: [], hold: false } }],
    1000,
  );
  const afterWarm = { ...state, meta: { outboxSeq: warm.nextSeq }, ...warm.changes };
  const control = addCommands(
    afterWarm,
    [{ kind: "relay_control", callId: "call_1", body: { talk: ["agt_1"], hold: false } }],
    1001,
  );
  assert.equal(control.changes[commandKey("cmd_1")].phase, "superseded");

  const afterControl = { ...afterWarm, meta: { outboxSeq: control.nextSeq }, ...control.changes };
  const lateWarm = addCommands(
    afterControl,
    [{ kind: "relay_warm", callId: "call_1", body: { talk: [], hold: false } }],
    1002,
  );
  assert.equal(lateWarm.changes[commandKey("cmd_2")], undefined);
  assert.equal(lateWarm.commands[0].id, "cmd_3");
  assert.deepEqual(
    dueCommands({ ...afterControl, meta: { outboxSeq: lateWarm.nextSeq }, ...lateWarm.changes }, 3000).map(
      (row) => row.id,
    ),
    ["cmd_2", "cmd_3"],
  );
});

test("outbox: a clear refusal of a dial is failed; unknown is only no answer", () => {
  const state = stateWith();
  const added = addCommands(
    state,
    [
      { command: "dial", callId: "call_1", params: { to: "+14155550181" } },
      { command: "dial", callId: "call_2", params: { to: "+14155550182" } },
    ],
    1000,
  );
  const saved = { ...state, meta: { outboxSeq: added.nextSeq }, ...added.changes };
  const [first, second] = added.commands;
  const refused = markResult(beginSend(first, 1000), { ok: false, error: "invalid_destination" }, 1500);
  assert.equal(refused.phase, "failed");
  assert.equal(refused.error, "invalid_destination");
  assert.equal(beginSend(refused, 2000), null);
  assert.deepEqual(
    unsentCommands({ ...saved, [commandKey(first.id)]: refused }).map((row) => row.id),
    [second.id],
  );

  const noAnswer = markResult(beginSend(second, 1000), { ok: false, unknown: true, error: "timeout" }, 1500);
  assert.equal(noAnswer.phase, "failed_unknown");
});

test("outbox: every command gets a finite expiry from the design times", () => {
  const state = stateWith();
  const now = 5000;
  const added = addCommands(
    state,
    [
      { command: "hangup", callId: "c", params: {} },
      { command: "stream_start", callId: "c", params: {} },
      { command: "speak", callId: "c", params: {} },
      { command: "dtmf", callId: "c", params: {} },
      { command: "dial", callId: "c", params: {} },
      { command: "answer", callId: "c", params: {} },
      { kind: "relay_control", callId: "c", body: { hold: true } },
    ],
    now,
  );
  const byName = added.commands.map((row) => [
    row.command ?? row.kind,
    row.expiresAt - now,
  ]);
  assert.deepEqual(byName, [
    ["hangup", 30000],
    ["stream_start", 8000],
    ["speak", 3000],
    ["dtmf", 1000],
    ["dial", 30000],
    ["answer", 30000],
    ["relay_control", 8000],
  ]);
  for (const row of added.commands) {
    assert.ok(Number.isFinite(row.expiresAt));
  }
});

test("outbox: retries back off and stop after the limit or the expiry", () => {
  const state = stateWith();
  const added = addCommands(
    state,
    [{ kind: "relay_control", callId: "call_1", body: { hold: true } }],
    1000,
  );
  const saved = { ...state, meta: { outboxSeq: added.nextSeq }, ...added.changes };
  let row = added.commands[0];
  let now = 1000;
  const delays = [];
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const claimed = beginSend(row, now);
    assert.equal(claimed.attempts, attempt);
    row = markResult(claimed, { ok: false, error: "busy" }, now);
    assert.equal(row.phase, "due");
    delays.push(row.nextAttemptAt - now);
    assert.deepEqual(dueCommands({ ...saved, [commandKey(row.id)]: row }, now), []);
    assert.equal(beginSend(row, now), null);
    now = row.nextAttemptAt;
  }
  assert.deepEqual(delays, [250, 500, 1000, 2000, 2000]);
  // Six failed tries and the row is failed, never tried forever.
  const lastClaim = beginSend(row, now);
  assert.equal(lastClaim.attempts, 6);
  const finished = markResult(lastClaim, { ok: false, error: "busy" }, now);
  assert.equal(finished.phase, "failed");
  assert.equal(beginSend(finished, now + 60000), null);

  // Expired rows are never due and become expired on a late result.
  const expiring = addCommands(state, [{ command: "speak", callId: "c", params: {} }], 1000);
  const speak = expiring.commands[0];
  assert.equal(dueCommands({ ...expiring.changes }, 1000 + 3000).length, 0);
  assert.equal(beginSend(speak, 1000 + 3000), null);
  const late = markResult(beginSend(speak, 1000), { ok: false, error: "timeout" }, 5000);
  assert.equal(late.phase, "expired");
});
