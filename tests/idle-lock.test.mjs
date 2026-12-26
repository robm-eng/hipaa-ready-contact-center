import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { IDLE_LOCK_MS, isLocked, isLockProtected } from "../lib/access.mjs";
import {
  MIRROR_MAX_AGE_MS,
  gateIdleAnchor,
  gateLockCheck,
  gateShouldTouch,
} from "../lib/access-gate.mjs";
import { staffStateFor, setStaffStateForTests } from "../lib/people.mjs";
import { mePayload } from "../lib/access-http.mjs";

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const sessionAt = (idleAt, now = NOW) => ({
  id: "sess_1",
  user_id: "person_1",
  created_at: iso(now - 60_000),
  expires_at: iso(now + 12 * 60 * 60 * 1000),
  idle_at: iso(idleAt),
  revoked_at: null,
});

const realRuntime = globalThis.contactRuntime;

after(() => {
  if (realRuntime === undefined) delete globalThis.contactRuntime;
  else globalThis.contactRuntime = realRuntime;
});

function withEngine(snapshot, run) {
  globalThis.contactRuntime = { engine: { snapshot: () => snapshot } };
  try {
    return run();
  } finally {
    if (realRuntime === undefined) delete globalThis.contactRuntime;
    else globalThis.contactRuntime = realRuntime;
  }
}

test("idle lock check is due after 15 quiet minutes and asks Center, especially on a stale mirror", () => {
  const idleAt = NOW - IDLE_LOCK_MS;
  assert.deepEqual(gateLockCheck({ now: NOW, idleAt: idleAt + 1, checkedAt: NOW }), {
    due: false,
    fresh: true,
    askCenter: false,
  });
  const stale = gateLockCheck({
    now: NOW,
    idleAt,
    checkedAt: NOW - MIRROR_MAX_AGE_MS - 1,
  });
  assert.equal(stale.due, true);
  assert.equal(stale.fresh, false);
  assert.equal(stale.askCenter, true);

  // Server is authoritative even with a fresh mirror: no lock without a reply.
  const fresh = gateLockCheck({ now: NOW, idleAt, checkedAt: NOW });
  assert.equal(fresh.due, true);
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.askCenter, true);

  const staleIdle = gateLockCheck({
    now: NOW,
    idleAt: NOW - 1000,
    checkedAt: NOW - MIRROR_MAX_AGE_MS - 1,
  });
  assert.equal(staleIdle.due, false);
  assert.equal(staleIdle.fresh, false);
  assert.equal(staleIdle.askCenter, true);
  assert.equal(
    gateLockCheck({ now: NOW, idleAt: NOW - 1000, checkedAt: NOW }).askCenter,
    false,
  );
  assert.equal(gateLockCheck({ now: NOW, idleAt: null, checkedAt: NOW }).askCenter, false);
  assert.equal(gateIdleAnchor({ idle_at: iso(idleAt) }, NOW), idleAt);
  assert.equal(gateIdleAnchor({}, NOW), NOW);
  assert.equal(gateShouldTouch({ now: NOW, lastTouchAt: NOW - 9_999 }), false);
  assert.equal(gateShouldTouch({ now: NOW, lastTouchAt: NOW - 10_000 }), true);
  assert.equal(gateShouldTouch({ now: NOW, lastTouchAt: 0 }), true);
});

test("live staff state protects Available, offers, calls and wrap-up and locks Away/Break/Offline", () => {
  setStaffStateForTests("agt_maya", null);
  const person = { id: "person_1", staff_id: "agt_maya" };
  const oldIdle = NOW - IDLE_LOCK_MS;

  withEngine({ agents: [{ id: "agt_maya", status: "Available" }], calls: [] }, () => {
    const staff = staffStateFor(person);
    assert.equal(staff.status, "Available");
    assert.equal(isLockProtected(staff), true);
    assert.equal(isLocked(sessionAt(oldIdle), staff, NOW), false);
  });

  for (const status of ["Away", "Break", "Offline"]) {
    withEngine({ agents: [{ id: "agt_maya", status }], calls: [] }, () => {
      const staff = staffStateFor(person);
      assert.equal(staff.status, status);
      assert.equal(isLockProtected(staff), false, status);
      assert.equal(isLocked(sessionAt(oldIdle), staff, NOW), true, status);
      assert.equal(isLocked(sessionAt(NOW - IDLE_LOCK_MS + 1), staff, NOW), false, status);
    });
  }

  withEngine(
    {
      agents: [{ id: "agt_maya", status: "Away" }],
      calls: [{ id: "c1", state: "queued", offered_agent_id: "agt_maya" }],
    },
    () => {
      const staff = staffStateFor(person);
      assert.equal(staff.offered, true);
      assert.equal(isLocked(sessionAt(oldIdle), staff, NOW), false);
    },
  );

  for (const call of [
    { id: "c2", state: "agent_ringing", agent_id: "agt_maya", offered_agent_id: "agt_maya" },
    { id: "c3", state: "bridged", agent_id: "agt_maya" },
    { id: "c4", state: "held", agent_id: "agt_maya" },
  ]) {
    withEngine({ agents: [{ id: "agt_maya", status: "Away" }], calls: [call] }, () => {
      const staff = staffStateFor(person);
      assert.equal(staff.liveCall, true, call.state);
      assert.equal(staff.finishingCall, true, call.state);
      assert.equal(isLocked(sessionAt(oldIdle), staff, NOW), false, call.state);
    });
  }

  withEngine(
    {
      agents: [{ id: "agt_maya", status: "Away" }],
      calls: [
        {
          id: "c5",
          state: "ended",
          agent_id: "agt_maya",
          connected_at: iso(NOW - 20 * 60 * 1000),
          disposition: null,
        },
      ],
    },
    () => {
      const staff = staffStateFor(person);
      assert.equal(staff.wrapUp, true);
      assert.equal(staff.finishingCall, true);
      assert.equal(isLocked(sessionAt(oldIdle), staff, NOW), false);
    },
  );

  withEngine(
    {
      agents: [{ id: "agt_maya", status: "Away" }],
      calls: [
        {
          id: "c6",
          state: "ended",
          agent_id: "agt_maya",
          connected_at: iso(NOW - 20 * 60 * 1000),
          disposition: "Resolved",
        },
      ],
    },
    () => {
      const staff = staffStateFor(person);
      assert.equal(staff.wrapUp, false);
      assert.equal(staff.liveCall, false);
      assert.equal(isLocked(sessionAt(oldIdle), staff, NOW), true);
    },
  );

  // A test override wins over the runtime mirror.
  withEngine({ agents: [{ id: "agt_maya", status: "Away" }], calls: [] }, () => {
    setStaffStateForTests("agt_maya", { status: "Available" });
    assert.equal(isLockProtected(staffStateFor(person)), true);
    setStaffStateForTests("agt_maya", null);
  });

  // Admins have no staff row: they lock like Away after 15 quiet minutes.
  withEngine({ agents: [{ id: "agt_maya", status: "Available" }], calls: [] }, () => {
    const adminStaff = staffStateFor({ id: "person_2", staff_id: null });
    assert.equal(adminStaff.status, "Away");
    assert.equal(isLocked(sessionAt(oldIdle), adminStaff, NOW), true);
  });
});

test("/api/auth/me carries idle_at and hides person data while locked", () => {
  setStaffStateForTests("agt_maya", null);
  const person = { id: "p1", username: "maya.chen", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya", active: true };
  const idleAt = NOW - 60_000;
  withEngine({ agents: [{ id: "agt_maya", status: "Break" }], calls: [] }, () => {
    const unlocked = mePayload(person, sessionAt(idleAt), NOW);
    assert.equal(unlocked.locked, false);
    assert.equal(unlocked.idle_at, iso(idleAt));
    assert.equal(unlocked.person.username, "maya.chen");

    const locked = mePayload(person, sessionAt(NOW - IDLE_LOCK_MS), NOW);
    assert.equal(locked.locked, true);
    assert.equal("person" in locked, false);
    assert.equal("idle_at" in locked, false);
  });
});

test("AccessGate draws screens while the plain gate object owns the clock", () => {
  const gate = readFileSync("components/access/AccessGate.jsx", "utf8");
  assert.match(gate, /createAccessGate/);
  assert.match(gate, /\/api\/auth\/me\?touch=1/);
  assert.match(gate, /pointerdown/);
  assert.match(gate, /keydown/);
  assert.match(gate, /visibilitychange/);
  assert.match(gate, /BroadcastChannel/);
  assert.match(gate, /LockedScreen/);
  assert.ok(
    gate.split("\n").length < 200,
    `AccessGate.jsx is ${gate.split("\n").length} lines; keep it under 200`,
  );
  const locked = readFileSync("components/access/LockedScreen.jsx", "utf8");
  assert.equal(/Workspace|session|person/.test(locked), false);
});
