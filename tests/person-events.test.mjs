import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { withViewer } from "../lib/viewer.mjs";
import { permissionsForRole } from "../lib/access.mjs";
import { ACCESS_RULES, authorize, guardedPlans } from "../lib/center/people.mjs";

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function personState() {
  return {
    "person:person_agent": {
      id: "person_agent",
      username: "maya.chen",
      display_name: "Maya Chen",
      role: "agent",
      staff_id: "agt_agent",
      active: true,
      password_hash: "hash",
      password_salt: "salt",
      must_change_password: false,
      auth_source: "password",
      version: 1,
      created_at: iso(NOW - 1000),
      updated_at: iso(NOW - 1000),
    },
    "session:sess_agent": {
      id: "sess_agent",
      user_id: "person_agent",
      created_at: iso(NOW - 1000),
      expires_at: iso(NOW + 12 * HOUR),
      idle_at: iso(NOW - 1000),
      revoked_at: null,
    },
    "agent:agt_agent": { id: "agt_agent", status: "Available" },
    "call:call_1": {
      id: "call_1",
      agent_id: "agt_agent",
      offered_agent_id: "agt_agent",
      state: "bridged",
    },
  };
}

const viewer = {
  id: "person_agent",
  name: "Maya Chen",
  kind: "person",
  role: "agent",
  agentId: "agt_agent",
  username: "maya.chen",
  person: { id: "person_agent", role: "agent", staff_id: "agt_agent" },
  session: { id: "sess_agent" },
};

async function withSwitch(value, run) {
  const saved = process.env.CC_PERSON_LOGIN;
  if (value === undefined) delete process.env.CC_PERSON_LOGIN;
  else process.env.CC_PERSON_LOGIN = value;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = saved;
  }
}

async function filesUnder(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

test("withViewer stamps by and session from the verified viewer, never from the event body", () => {
  const stamped = withViewer(viewer, {
    type: "call.hold",
    callId: "call_1",
    by: { personId: "person_other", sessionId: "sess_other" },
  });
  assert.equal(stamped.type, "call.hold");
  assert.equal(stamped.session_id, "sess_agent");
  assert.deepEqual(stamped.by, { personId: "person_agent", sessionId: "sess_agent" });

  // A legacy viewer with no person/session carries its id and a null session.
  const legacy = withViewer({ id: "operator", kind: "operator", role: "admin" }, {
    type: "call.hold",
    callId: "call_1",
    by: { personId: "person_agent", sessionId: "sess_agent" },
  });
  assert.equal(legacy.session_id, null);
  assert.deepEqual(legacy.by, { personId: "operator", sessionId: null });

  // An explicit session_id from the route is kept and by still names the viewer's session.
  const explicit = withViewer(viewer, { type: "call.hold", callId: "call_1", session_id: "sess_agent" });
  assert.equal(explicit.session_id, "sess_agent");
  assert.deepEqual(explicit.by, { personId: "person_agent", sessionId: "sess_agent" });

  // A body cannot make a person event look like a machine event.
  const machineBody = withViewer(viewer, { type: "call.hold", callId: "call_1", internal: true });
  assert.equal(Object.hasOwn(machineBody, "internal"), false);

  // A legacy viewer is stamped from the verified viewer, never the body.
  const legacyAgent = withViewer(
    { id: "user_agent", kind: "user", role: "agent", agentId: "agt_agent" },
    {
      type: "call.hold",
      callId: "call_1",
      legacy_viewer: { role: "admin", agentId: null },
    },
  );
  assert.deepEqual(legacyAgent.legacy_viewer, {
    role: "agent",
    agentId: "agt_agent",
    permissions: permissionsForRole([], "agent"),
  });
  const legacyAdmin = withViewer({ id: "operator", kind: "operator", role: "admin" }, {
    type: "call.hold",
    callId: "call_1",
    legacy_viewer: { role: "agent", agentId: "agt_other" },
  });
  assert.deepEqual(legacyAdmin.legacy_viewer, {
    role: "admin",
    agentId: null,
    permissions: permissionsForRole([], "admin"),
  });
});

test("authorize: person events need their own by and machine events need internal:true when the switch is on", async () => {
  const state = personState();
  await withSwitch("1", () => {
    // by.sessionId is enough to identify the session, and a matching by.personId passes.
    const ok = authorize(state, {
      type: "call.hold",
      callId: "call_1",
      by: { personId: "person_agent", sessionId: "sess_agent" },
    }, NOW);
    assert.equal(ok.allow, true);
    assert.equal(ok.actor.person_id, "person_agent");

    // A body that names someone else is refused even with a valid session.
    const spoofed = authorize(state, {
      type: "call.hold",
      callId: "call_1",
      session_id: "sess_agent",
      by: { personId: "person_admin", sessionId: "sess_agent" },
    }, NOW);
    assert.equal(spoofed.allow, false);
    assert.equal(spoofed.reason, "not_own");

    // Sessionless legacy by is refused while the switch is on.
    const legacy = authorize(state, {
      type: "call.hold",
      callId: "call_1",
      by: { personId: null, sessionId: null },
    }, NOW);
    assert.equal(legacy.allow, false);
    assert.equal(legacy.reason, "signed_out");

    // Internal events cannot be sent by a person session.
    for (const type of ["call.tick", "webhook.voice", "relay.event", "history.written", "app.retention"]) {
      const byPerson = authorize(state, {
        type,
        session_id: "sess_agent",
        by: { personId: "person_agent", sessionId: "sess_agent" },
      }, NOW);
      assert.equal(byPerson.allow, false, `person ${type}`);
      assert.equal(byPerson.reason, "internal_only", `person ${type}`);
      const byMachine = authorize(state, { type, internal: true }, NOW);
      assert.equal(byMachine.allow, true, `machine ${type}`);
      assert.equal(byMachine.actor.internal, true);
      const bare = authorize(state, { type }, NOW);
      assert.equal(bare.allow, false, `bare ${type}`);
    }

    // A person-only event cannot be run as a machine event.
    const machineOnPerson = authorize(state, { type: "call.hold", callId: "call_1", internal: true }, NOW);
    assert.equal(machineOnPerson.allow, false);
    assert.equal(machineOnPerson.reason, "signed_out");

    // guardedPlans with legacyWhenOff still refuses sessionless legacy events while on.
    let called = 0;
    const plans = guardedPlans(
      { "call.hold": () => { called += 1; return { changes: {}, commands: [], result: { ok: true } }; } },
      ACCESS_RULES,
      { legacyWhenOff: true },
    );
    const denied = plans["call.hold"](
      state,
      { type: "call.hold", callId: "call_1", by: { personId: null, sessionId: null } },
      NOW,
    );
    assert.equal(denied.result.denied, true);
    assert.equal(called, 0);
  });
});

test("authorize and guardedPlans: switch off keeps sessionless legacy events working and still checks given sessions", async () => {
  const state = personState();
  await withSwitch(undefined, () => {
    // Legacy by with no session is accepted directly when the switch is off.
    const legacy = authorize(state, {
      type: "call.hold",
      callId: "call_1",
      by: { personId: null, sessionId: null },
    }, NOW);
    assert.equal(legacy.allow, true);
    assert.equal(legacy.actor.type, "legacy");

    // A session that is named must still exist; legacy fallback never hides a bad session.
    const stale = authorize(state, {
      type: "call.hold",
      callId: "call_1",
      session_id: "sess_missing",
    }, NOW);
    assert.equal(stale.allow, false);
    assert.equal(stale.reason, "signed_out");

    let called = 0;
    const plans = guardedPlans(
      { "call.hold": () => { called += 1; return { changes: {}, commands: [], result: { ok: true } }; } },
      ACCESS_RULES,
      { legacyWhenOff: true },
    );
    const allowed = plans["call.hold"](
      state,
      { type: "call.hold", callId: "call_1", by: { personId: null, sessionId: null } },
      NOW,
    );
    assert.equal(allowed.result.ok, true);
    assert.equal(called, 1);
    const noBy = plans["call.hold"](state, { type: "call.hold", callId: "call_1" }, NOW);
    assert.equal(noBy.result.ok, true);
    assert.equal(called, 2);

    // Strict guard (no legacy option) still refuses sessionless events when off.
    const strict = guardedPlans(
      { "call.hold": () => ({ changes: {}, commands: [], result: { ok: true } }) },
      ACCESS_RULES,
    );
    const denied = strict["call.hold"](state, { type: "call.hold", callId: "call_1" }, NOW);
    assert.equal(denied.result.denied, true);
    assert.equal(denied.result.reason, "signed_out");
  });
});

test("ownership lives inside the turn: switch off legacy viewers follow the same own rules", async () => {
  const state = {
    ...personState(),
    "call:call_other": {
      id: "call_other",
      agent_id: "agt_other",
      offered_agent_id: "agt_other",
      state: "bridged",
      transfer: {
        id: "tr_1",
        kind: "send_straight",
        state: "offering",
        from: "agt_other",
        to: "agt_target",
        target: { kind: "agent", id: "agt_target", label: "Target" },
      },
    },
  };
  await withSwitch(undefined, () => {
    const own = authorize(
      state,
      {
        type: "call.hold",
        callId: "call_1",
        by: { personId: "user_agent", sessionId: null },
        legacy_viewer: { role: "agent", agentId: "agt_agent" },
      },
      NOW,
    );
    assert.equal(own.allow, true);

    const stolen = authorize(
      state,
      {
        type: "call.hold",
        callId: "call_other",
        by: { personId: "user_agent", sessionId: null },
        legacy_viewer: { role: "agent", agentId: "agt_agent" },
      },
      NOW,
    );
    assert.equal(stolen.allow, false);
    assert.equal(stolen.reason, "not_own");
    assert.equal(stolen.legacy_denied, true);

    const transfer = authorize(
      state,
      {
        type: "transfer.start",
        callId: "call_other",
        agentId: "agt_agent",
        by: { personId: "user_agent", sessionId: null },
        legacy_viewer: { role: "agent", agentId: "agt_agent" },
      },
      NOW,
    );
    assert.equal(transfer.allow, false);
    assert.equal(transfer.reason, "not_own");
    assert.equal(transfer.forbidden, true);
    assert.equal(transfer.legacy_denied, true);

    let called = 0;
    const plans = guardedPlans(
      { "call.hold": () => { called += 1; return { changes: {}, commands: [], result: { ok: true } }; } },
      ACCESS_RULES,
      { legacyWhenOff: true },
    );
    const denied = plans["call.hold"](
      state,
      {
        type: "call.hold",
        callId: "call_other",
        by: { personId: "user_agent", sessionId: null },
        legacy_viewer: { role: "agent", agentId: "agt_agent" },
      },
      NOW,
    );
    assert.equal(denied.result.denied, true);
    assert.equal(denied.result.reason, "not_own");
    assert.equal(called, 0);
  });
});

test("every app/api submit goes through withViewer and nothing in app/api submits directly", async () => {
  const files = await filesUnder("app/api");
  assert.ok(files.length > 0);
  const offenders = [];
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const total = source.match(/\.submit\(/g) ?? [];
    if (total.length === 0) continue;
    const wrapped = source.match(/\.submit\(\s*withViewer\(/g) ?? [];
    if (wrapped.length !== total.length) offenders.push(file);
    if (!/withViewer/.test(source) || !/lib\/viewer\.mjs/.test(source)) offenders.push(`${file} (import)`);
  }
  assert.deepEqual(offenders, []);
});

test("machine modules mark every Center event they submit internal:true", async () => {
  const modules = [
    "lib/center/tick.mjs",
    "lib/center/webhooks.mjs",
    "lib/center/demo.mjs",
    "lib/center/app.mjs",
    "lib/history/writer.mjs",
    "lib/test-runs.mjs",
    "lib/retention.mjs",
    "lib/reconcile.mjs",
  ];
  const missed = [];
  for (const file of modules) {
    const source = await readFile(file, "utf8");
    const total = source.match(/\.submit\(\s*\{/g) ?? [];
    assert.ok(total.length > 0, `${file} should submit`);
    const pattern = /(?:center|app|current)\s*\.submit\(\s*\{([\s\S]*?)\}\s*\)/g;
    let found = 0;
    for (const match of source.matchAll(pattern)) {
      found += 1;
      if (!/\binternal:\s*true\b/.test(match[1])) missed.push(`${file}: ${match[0].slice(0, 120)}`);
    }
    assert.equal(found, total.length, `${file} submits parsed`);
  }
  assert.deepEqual(missed, []);
  // The sender saves command outcomes through center.markResult, which runs
  // their follow-up plans in the same turn; it never submits a person event.
  const sender = await readFile("lib/center/sender.mjs", "utf8");
  assert.match(sender, /center\.markResult\(/);
  assert.equal((sender.match(/\.submit\(/g) ?? []).length, 0);
});
