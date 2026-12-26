import test from "node:test";
import assert from "node:assert/strict";
import {
  OPEN_CALL_STATES,
  callOwnerName,
  callStateLabel,
  createDeskSync,
  finishDeskCommand,
  initials,
} from "../lib/ui-state.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("History names the staff member on a call handed to someone else", () => {
  const staff = [{ id: "agt_maya", display_name: "Maya Chen" }];
  const handed = {
    id: "call_1",
    agent_id: "agt_luis",
    parts: [
      { agent_id: "agt_maya", name: "Maya Chen", role: "owner" },
      { agent_id: "agt_luis", name: "Luis Ortega", role: "owner" },
    ],
  };
  assert.equal(callOwnerName(staff, handed), "Luis Ortega");
  assert.equal(
    callOwnerName(staff, { id: "call_2", agent_id: "agt_maya" }),
    "Maya Chen",
  );
  assert.equal(callOwnerName(staff, { id: "call_3", agent_id: null }), "Unassigned");
  // A corrected name shows on older calls too, finished or still open.
  const renamed = [{ id: "agt_maya", display_name: "Maya Reed" }];
  assert.equal(
    callOwnerName(renamed, {
      id: "call_4",
      state: "ended",
      agent_id: "agt_maya",
      parts: [{ agent_id: "agt_maya", name: "Maya Chen", role: "owner" }],
    }),
    "Maya Reed",
  );
  assert.equal(
    callOwnerName(renamed, {
      id: "call_5",
      state: "bridged",
      agent_id: "agt_maya",
      parts: [{ agent_id: "agt_maya", name: "Maya Chen", role: "owner" }],
    }),
    "Maya Reed",
  );
});

test("call state helpers label every call stage used by the workspace", () => {
  assert.equal(callStateLabel(null), "Ready");
  assert.equal(callStateLabel({ state: "queued" }), "Waiting in line");
  assert.equal(callStateLabel({ state: "initiating" }), "Ringing staff phone");
  assert.equal(callStateLabel({ state: "agent_ringing" }), "Ringing staff phone");
  assert.equal(callStateLabel({ state: "agent_answered" }), "Staff answered");
  assert.equal(callStateLabel({ state: "customer_dialing" }), "Dialing caller");
  assert.equal(callStateLabel({ state: "bridged" }), "Connected");
  assert.equal(callStateLabel({ state: "held" }), "On hold");
  assert.equal(callStateLabel({ state: "transferring" }), "Transferring");
  assert.equal(OPEN_CALL_STATES.includes("transferring"), true);
  assert.equal(callStateLabel({ state: "ended" }), "Wrap-up");
  assert.equal(callStateLabel({ state: "transferred" }), "Wrap-up");
  assert.equal(OPEN_CALL_STATES.includes("bridged"), true);
  assert.equal(OPEN_CALL_STATES.includes("transferred"), false);
});

test("initials render short avatar labels", () => {
  assert.equal(initials("Maya Chen"), "MC");
  assert.equal(initials("Priya"), "PR");
  assert.equal(initials("  "), "?");
  assert.equal(initials(null), "?");
});

test("desk sync allows a confirmed refresh during pending and discards stale reads", () => {
  const sync = createDeskSync();
  // No command can start until a read has succeeded.
  assert.equal(sync.beginCommand(), false);
  const initial = sync.beginRead();
  assert.notEqual(initial, null);
  assert.equal(sync.isCurrent(initial), true);
  sync.clearBlocked();
  assert.equal(sync.endRead(), false);

  // A command starts and bumps the token; a refresh during pending is allowed
  // so a confirmed publish from the server can reach the screen early.
  assert.equal(sync.beginCommand(), true);
  assert.equal(sync.beginCommand(), false);
  const during = sync.beginRead();
  assert.notEqual(during, null);
  assert.equal(sync.isCurrent(during), true);

  // A second refresh while reading is coalesced into one dirty re-read.
  assert.equal(sync.beginRead(), null);
  // The command result arrives before that read finishes: it is stale.
  sync.commandApplied();
  assert.equal(sync.isCurrent(during), false);
  assert.equal(sync.endRead(), true);

  // A read in flight when the command ends is also discarded.
  const late = sync.beginRead();
  assert.notEqual(late, null);
  sync.endCommand();
  assert.equal(sync.isCurrent(late), false);
  assert.equal(sync.endRead(), false);
  assert.equal(sync.beginCommand(), false);

  // The next successful read is current and unblocks the next command.
  const fresh = sync.beginRead();
  assert.equal(sync.isCurrent(fresh), true);
  sync.clearBlocked();
  assert.equal(sync.endRead(), false);
  assert.equal(sync.beginCommand(), true);
});

test("desk sync stops refreshes after expiry and never reuses an invalidated token", () => {
  const sync = createDeskSync();
  const first = sync.beginRead();
  assert.notEqual(first, null);
  sync.invalidate();
  assert.equal(sync.isCurrent(first), false);
  sync.endRead();
  sync.expire();
  assert.equal(sync.isExpired(), true);
  assert.equal(sync.beginRead(), null);
});

test("finishing a command during a slow read waits for a fresh read before the next click works", async () => {
  const sync = createDeskSync();
  const initial = sync.beginRead();
  assert.notEqual(initial, null);
  sync.clearBlocked();
  assert.equal(sync.endRead(), false);

  const reads = [];
  const applied = [];
  const refresh = async () => {
    const token = sync.beginRead();
    if (token === null) return;
    const gate = deferred();
    reads.push(gate);
    try {
      const fresh = await gate.promise;
      if (sync.isCurrent(token)) {
        applied.push(fresh);
        sync.clearBlocked();
      }
    } finally {
      if (sync.endRead()) void refresh();
    }
  };

  assert.equal(sync.beginCommand(), true);
  void refresh();
  assert.equal(reads.length, 1);
  sync.commandApplied();
  sync.endCommand();
  let settled = false;
  const done = finishDeskCommand(sync, refresh).then(() => {
    settled = true;
  });
  await flush();
  assert.equal(settled, false, "pending waits for a read started after the command");
  assert.equal(sync.beginCommand(), false, "desk stays blocked while pending");
  reads[0].resolve({ muted: false });
  await flush();
  assert.equal(applied.length, 0, "slow read started before command end is discarded");
  assert.equal(reads.length, 2, "fresh read started after the command");
  assert.equal(settled, false);
  reads[1].resolve({ muted: true });
  await done;
  assert.equal(settled, true);
  assert.deepEqual(applied, [{ muted: true }]);
  assert.equal(sync.isBlocked(), false);
  assert.equal(sync.beginCommand(), true, "next click works straight away");
});

test("quick clicks and out-of-order reads never flip Mute or Hold to an old value", async () => {
  const sync = createDeskSync();
  const reads = [];
  const tokens = [];
  let screen = { muted: false, held: false };
  const seen = [];
  const apply = (next) => {
    screen = next;
    seen.push({ ...next });
  };
  const refresh = async () => {
    const token = sync.beginRead();
    if (token === null) return;
    tokens.push(token);
    const gate = deferred();
    reads.push(gate);
    try {
      const fresh = await gate.promise;
      if (sync.isCurrent(token)) {
        apply(fresh);
        sync.clearBlocked();
      }
    } finally {
      if (sync.endRead()) void refresh();
    }
  };

  void refresh();
  reads.shift().resolve({ muted: false, held: false });
  await flush();
  assert.equal(sync.isBlocked(), false);

  // Click 1 (Mute) contrasts with a refresh already in flight.
  assert.equal(sync.beginCommand(), true);
  void refresh();
  assert.equal(reads.length, 1);
  sync.commandApplied();
  apply({ muted: true, held: false });
  sync.endCommand();
  let firstSettled = false;
  const first = finishDeskCommand(sync, refresh).then(() => {
    firstSettled = true;
  });
  await flush();
  assert.equal(firstSettled, false);
  const beforeStale = seen.length;
  reads.shift().resolve({ muted: false, held: false });
  await flush();
  assert.deepEqual(seen.slice(beforeStale), [], "stale read never flips Mute back");
  assert.equal(firstSettled, false);
  reads.shift().resolve({ muted: true, held: false });
  await first;
  assert.deepEqual(screen, { muted: true, held: false });

  // A poll read starts, then click 2 (Hold) happens before it returns.
  void refresh();
  assert.equal(reads.length, 1);
  const pollToken = tokens.at(-1);
  assert.equal(sync.isCurrent(pollToken), true);
  assert.equal(sync.beginCommand(), true);
  assert.equal(sync.isCurrent(pollToken), false);
  sync.commandApplied();
  apply({ muted: true, held: true });
  const confirmedAt = seen.length;
  sync.endCommand();
  let secondSettled = false;
  const second = finishDeskCommand(sync, refresh).then(() => {
    secondSettled = true;
  });
  await flush();
  assert.equal(secondSettled, false);
  reads.shift().resolve({ muted: true, held: false });
  await flush();
  assert.equal(seen.slice(confirmedAt).some((entry) => entry.held === false), false);
  reads.shift().resolve({ muted: true, held: true });
  await second;
  assert.deepEqual(screen, { muted: true, held: true });
  assert.equal(sync.isBlocked(), false);
});
