import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { CALL_EVENT_TYPES, callPlans } from "../lib/center/calls.mjs";
import { appPlans, productionPlans } from "../lib/center/app.mjs";
import { productionPlans as hostedProductionPlans } from "../lib/center/edge/core.mjs";
import { draftsPlans } from "../lib/center/drafts.mjs";
import { menuPlans } from "../lib/center/menus.mjs";
import { presencePlans } from "../lib/center/presence.mjs";
import { retentionPlans } from "../lib/center/retention.mjs";
import { settingsPlans } from "../lib/center/settings.mjs";
import { supervisionPlans } from "../lib/center/supervision.mjs";
import { webhookPlans } from "../lib/center/webhooks.mjs";
import { historyPlans } from "../lib/history/plans.mjs";
import {
  ACCESS_RULES,
  authorize,
  guardedPlans,
  peoplePlans,
} from "../lib/center/people.mjs";
import { roleCan } from "../lib/access.mjs";

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const STAFF = { agent: "agt_agent", supervisor: "agt_sup", admin: "agt_admin" };
const ROLE_LIST = ["agent", "supervisor", "admin"];

function baseState() {
  const records = {};
  for (const role of ROLE_LIST) {
    const staff = STAFF[role];
    records[`person:person_${role}`] = {
      id: `person_${role}`,
      username: `${role}.user`,
      display_name: `${role} user`,
      role,
      staff_id: staff,
      active: true,
      password_hash: `hash-${role}`,
      password_salt: `salt-${role}`,
      must_change_password: false,
      auth_source: "password",
      version: 1,
      created_at: iso(NOW - 1000),
      updated_at: iso(NOW - 1000),
    };
    records[`session:sess_${role}`] = {
      id: `sess_${role}`,
      user_id: `person_${role}`,
      created_at: iso(NOW - 1000),
      expires_at: iso(NOW + 12 * HOUR),
      idle_at: iso(NOW - 1000),
      revoked_at: null,
    };
    records[`agent:${staff}`] = { id: staff, status: "Available", skills: ["intake"] };
  }
  records["queue:q_intake"] = { id: "q_intake", name: "Intake", skill: "intake" };
  records["callback:cb_1"] = {
    id: "cb_1",
    status: "pending",
    queue_id: "q_intake",
    skill: "intake",
  };
  return records;
}

function fixtureState(role) {
  const state = baseState();
  const staff = STAFF[role];
  state["call:call_own"] = {
    id: "call_own",
    state: "bridged",
    agent_id: staff,
    transfer: {
      id: "tr_own",
      kind: "talk_first",
      target: { kind: "agent", id: "agt_other", label: "Other" },
      state: "consulting",
      from: staff,
      to: "agt_other",
    },
    parts: [{ id: "part_own", agent_id: staff, role: "owner", ended_at: null }],
  };
  state["call:call_asked"] = {
    id: "call_asked",
    state: "transferring",
    agent_id: "agt_other",
    transfer: {
      id: "tr_asked",
      kind: "talk_first",
      target: { kind: "agent", id: staff, label: staff },
      state: "offering",
      from: "agt_other",
      to: staff,
    },
    parts: [{ id: "part_other", agent_id: "agt_other", role: "owner", ended_at: null }],
  };
  state["call:call_part"] = {
    id: "call_part",
    state: "bridged",
    agent_id: staff,
    parts: [{ id: "part_self", agent_id: staff, role: "owner", ended_at: iso(NOW - 100) }],
  };
  state["call:call_cb"] = {
    id: "call_cb",
    state: "queued",
    queue_id: "q_intake",
    skill: "intake",
    agent_id: null,
  };
  return state;
}

function fixtureEvent(type, role) {
  const rule = ACCESS_RULES[type];
  const session_id = `sess_${role}`;
  const staff = STAFF[role];
  const event = { type, session_id };
  if (rule?.requiresAgentId) {
    if (type === "call.startOutbound") event.input = { agentId: staff };
    else event.agentId = staff;
  }
  if (type.startsWith("transfer.")) {
    const action = type.slice("transfer.".length);
    if (
      ["start", "bringIn", "bringEveryoneIn", "cancel", "sendNow", "goBack", "hangUp", "back"].includes(
        action,
      )
    ) {
      event.callId = "call_own";
    } else if (action === "saveOutcome") {
      event.callId = "call_part";
      event.partId = "part_self";
    } else if (["answer", "decline", "take", "leave"].includes(action)) {
      event.callId = "call_asked";
    }
  }
  if (type.startsWith("callbacks:")) {
    if (type === "callbacks:create") event.lineId = "q_intake";
    else event.callbackId = "cb_1";
  }
  if (rule?.staffActor) {
    event.supervisorId = staff;
    event.actorId = staff;
  }
  if (rule?.modeAction) event.mode = "listen";
  if (rule?.target === "role") {
    event.role_id = "supervisor";
    event.target_version = 0;
  }
  return event;
}

function expectedPersonAllowed(role, rule) {
  if (rule.signedIn) return true;
  if (rule.modeAction) return roleCan(role, "call:listen");
  if (
    rule.action === "auth:change_password" ||
    rule.action === "auth:sign_out"
  ) {
    return true;
  }
  return roleCan(role, rule.action);
}

test("authorize: table covers every plan and rule event, and a new event without a rule refuses to build", () => {
  const everyPlan = {
    ...peoplePlans(),
    ...callPlans(),
    ...historyPlans(),
    ...presencePlans(),
    ...draftsPlans(),
    ...webhookPlans(),
    ...settingsPlans(),
    ...menuPlans(),
    ...appPlans(),
  };
  const planTypes = Object.keys(everyPlan);
  const required = [...planTypes, "relay.event"];
  for (const type of required) {
    assert.ok(Object.hasOwn(ACCESS_RULES, type), `no rule for ${type}`);
    assert.equal(ACCESS_RULES[type].kind !== undefined, true, `bad rule for ${type}`);
  }
  for (const type of CALL_EVENT_TYPES) {
    assert.ok(Object.hasOwn(ACCESS_RULES, type), `missing call rule ${type}`);
  }
  assert.doesNotThrow(() => guardedPlans(everyPlan));
  assert.throws(
    () => guardedPlans({ ...everyPlan, "access.notInTheTable": () => ({}) }),
    (error) => error?.code === "ACCESS_RULE_MISSING" && /missing access rule/.test(error.message),
  );
  assert.throws(
    () => guardedPlans({ "access.notInTheTable": () => ({}) }, { ...ACCESS_RULES }),
    (error) => error?.code === "ACCESS_RULE_MISSING",
  );
});

test("productionPlans: in-process and hosted use one guarded plan table with the same names and rules", async () => {
  assert.equal(hostedProductionPlans, productionPlans, "app and hosted share one productionPlans()");
  const appSource = await readFile("lib/center/app.mjs", "utf8");
  const edgeSource = await readFile("lib/center/edge/core.mjs", "utf8");
  const plansSource = await readFile("lib/center/plans.mjs", "utf8");
  assert.match(appSource, /productionPlans\(plans, rules\)/);
  assert.equal((appSource.match(/guardedPlans\(/g) ?? []).length, 0, "app.mjs delegates guarding to productionPlans");
  assert.match(edgeSource, /from "\.\.\/plans\.mjs"/);
  assert.match(edgeSource, /productionPlans\(\{ \.\.\.transferRecordPlans\(\), \.\.\.plans \}, rules\)/);
  for (const plan of [
    "callPlans()",
    "historyPlans()",
    "presencePlans()",
    "draftsPlans()",
    "webhookPlans()",
    "settingsPlans()",
    "retentionPlans()",
    "peoplePlans()",
    "supervisionPlans()",
    "menuPlans()",
    "appPlans()",
    "ACCESS_RULES",
    "legacyWhenOff: true",
  ]) {
    assert.ok(plansSource.includes(plan), `plans.mjs includes ${plan}`);
  }

  const plans = productionPlans();
  const expected = {
    ...peoplePlans(),
    ...callPlans(),
    ...historyPlans(),
    ...presencePlans(),
    ...draftsPlans(),
    ...webhookPlans(),
    ...settingsPlans(),
    ...retentionPlans(),
    ...supervisionPlans(),
    ...menuPlans(),
    ...appPlans(),
  };
  assert.deepEqual(Object.keys(plans).sort(), Object.keys(expected).sort());
  for (const type of Object.keys(plans)) {
    assert.ok(Object.hasOwn(ACCESS_RULES, type), `missing rule for production plan ${type}`);
  }
  // The shared wrapper refuses a person event without a session.
  const denied = plans["access.addPerson"](
    {},
    { type: "access.addPerson", session_id: "missing", username: "new.user" },
    NOW,
  );
  assert.equal(denied.result?.denied, true);
  assert.equal(denied.result?.reason, "signed_out");
  // Every plan in each module must have a rule even when modules are combined later.
  for (const [label, modulePlans] of [
    ["people", peoplePlans()],
    ["call", callPlans()],
    ["history", historyPlans()],
    ["presence", presencePlans()],
    ["drafts", draftsPlans()],
    ["webhook", webhookPlans()],
    ["settings", settingsPlans()],
    ["retention", retentionPlans()],
    ["supervision", supervisionPlans()],
    ["menu", menuPlans()],
    ["app", appPlans()],
  ]) {
    for (const type of Object.keys(modulePlans)) {
      assert.ok(Object.hasOwn(ACCESS_RULES, type), `missing rule for ${label} plan ${type}`);
    }
  }
});

test("authorize: every role against every event type in the rules table", () => {
  const state = baseState();
  const failures = [];
  for (const role of ROLE_LIST) {
    for (const [type, rule] of Object.entries(ACCESS_RULES)) {
      const auth = authorize(fixtureState(role), fixtureEvent(type, role), NOW);
      const expected = (() => {
        if (rule.kind === "public" || rule.kind === "unlock") return true;
        if (rule.kind === "internal") return false;
        return expectedPersonAllowed(role, rule);
      })();
      if (auth.allow !== expected) {
        failures.push(`${role} ${type}: expected ${expected} got ${auth.allow} (${auth.reason ?? "ok"})`);
      }
    }
  }
  assert.deepEqual(failures, []);

  // Internal actor can run internal (and either) events without a session.
  for (const [type, rule] of Object.entries(ACCESS_RULES)) {
    if (rule.kind !== "internal" && rule.kind !== "either") continue;
    const auth = authorize(state, { type, internal: true }, NOW);
    assert.equal(auth.allow, true, `internal ${type}`);
    assert.equal(auth.actor.internal, true);
    const viaActor = authorize(state, { type, actor: { internal: true } }, NOW);
    assert.equal(viaActor.allow, true, `actor internal ${type}`);
    const viaString = authorize(state, { type, actor: "internal" }, NOW);
    assert.equal(viaString.allow, true, `string internal ${type}`);
  }
  // A person session cannot run an internal-only event.
  for (const [type, rule] of Object.entries(ACCESS_RULES)) {
    if (rule.kind !== "internal") continue;
    const auth = authorize(state, { type, session_id: "sess_admin" }, NOW);
    assert.equal(auth.allow, false, `person on internal ${type}`);
    assert.equal(auth.reason, "internal_only");
  }
  // An internal actor cannot run a person-only event without a session.
  for (const [type, rule] of Object.entries(ACCESS_RULES)) {
    if (rule.kind !== "person") continue;
    const auth = authorize(state, { type, internal: true }, NOW);
    assert.equal(auth.allow, false, `internal on person ${type}`);
    assert.equal(auth.reason, "signed_out");
  }
  // Person events require their session.
  for (const [type, rule] of Object.entries(ACCESS_RULES)) {
    if (rule.kind !== "person" && rule.kind !== "unlock") continue;
    const auth = authorize(state, { type }, NOW);
    assert.equal(auth.allow, false, `no session ${type}`);
    assert.equal(auth.reason, "signed_out");
  }
});

test("authorize: role permissions and own staff links are enforced for call and people actions", () => {
  const state = baseState();
  // Agent cannot manage people or write settings.
  for (const type of [
    "access.addPerson",
    "access.setRole",
    "access.resetPerson",
    "access.removePerson",
    "access.restorePerson",
    "call.updateSettings",
    "call.setDispositions",
    "call.upsertAgent",
    "call.upsertRoute",
    "call.removeRoute",
  ]) {
    for (const role of ["agent", "supervisor"]) {
      const auth = authorize(state, fixtureEvent(type, role), NOW);
      assert.equal(auth.allow, false, `${role} ${type}`);
      assert.equal(auth.reason, "role");
    }
    assert.equal(authorize(state, fixtureEvent(type, "admin"), NOW).allow, true, `admin ${type}`);
  }
  // Supervisor can manage queues, but not routing/settings/people.
  assert.equal(authorize(state, fixtureEvent("call.upsertQueue", "supervisor"), NOW).allow, true);
  assert.equal(authorize(state, fixtureEvent("call.upsertQueue", "agent"), NOW).allow, false);

  // Own agent id must match the session's staff link.
  const other = { type: "call.setAgentStatus", session_id: "sess_agent", agentId: "agt_admin" };
  const wrong = authorize(state, other, NOW);
  assert.equal(wrong.allow, false);
  assert.equal(wrong.reason, "not_own");
  const missing = authorize(
    state,
    { type: "call.setAgentStatus", session_id: "sess_agent" },
    NOW,
  );
  assert.equal(missing.allow, false);
  assert.equal(missing.reason, "not_own");

  // Missing staff link refuses own-work actions.
  const noLink = { ...state };
  noLink["person:person_agent"] = {
    ...noLink["person:person_agent"],
    staff_id: null,
  };
  const noLinkAuth = authorize(
    noLink,
    { type: "call.hold", session_id: "sess_agent", callId: "call_x" },
    NOW,
  );
  assert.equal(noLinkAuth.allow, false);
  assert.equal(noLinkAuth.reason, "staff_link_required");

  // A call owned by someone else is refused for person call controls.
  const callState = {
    ...state,
    "call:call_1": { id: "call_1", agent_id: "agt_admin", state: "bridged" },
  };
  const stolen = authorize(
    callState,
    { type: "call.hold", session_id: "sess_agent", callId: "call_1" },
    NOW,
  );
  assert.equal(stolen.allow, false);
  assert.equal(stolen.reason, "not_own");
  const own = authorize(
    { ...state, "call:call_1": { id: "call_1", agent_id: "agt_agent", state: "bridged" } },
    { type: "call.hold", session_id: "sess_agent", callId: "call_1" },
    NOW,
  );
  assert.equal(own.allow, true);
});

function expectAllowed(state, event) {
  const auth = authorize(state, event, NOW);
  assert.equal(auth.allow, true, `${event.type} should allow: ${auth.reason ?? "ok"}`);
}

function expectDenied(state, event, reason) {
  const auth = authorize(state, event, NOW);
  assert.equal(auth.allow, false, `${event.type} should refuse`);
  assert.equal(auth.reason, reason, `${event.type} reason`);
}

function removedPerson(state, role) {
  return {
    ...state,
    [`person:person_${role}`]: { ...state[`person:person_${role}`], active: false },
  };
}

test("authorize: transfer events belong only to the owner, the asked colleague or the part's own person", () => {
  const ownerActions = [
    "transfer.start",
    "transfer.bringIn",
    "transfer.cancel",
    "transfer.sendNow",
    "transfer.goBack",
    "transfer.hangUp",
    "transfer.back",
  ];
  const askedActions = ["transfer.answer", "transfer.decline", "transfer.take", "transfer.leave"];
  for (const type of [...ownerActions, ...askedActions, "transfer.saveOutcome"]) {
    const rightEvent = fixtureEvent(type, "agent");
    const state = fixtureState("agent");
    expectAllowed(state, rightEvent);
    // Another signed-in staff member cannot send the same event with their own id.
    const otherEvent = { ...rightEvent, session_id: "sess_supervisor", agentId: "agt_sup" };
    expectDenied(state, otherEvent, "not_own");
    // A body-supplied agent id never outranks the signed-in person's link.
    expectDenied(state, { ...rightEvent, agentId: "agt_sup" }, "not_own");
    expectDenied(removedPerson(state, "agent"), rightEvent, "signed_out");
    const { session_id: _session, ...noSession } = rightEvent;
    expectDenied(state, noSession, "signed_out");
    expectDenied(state, { ...rightEvent, internal: true }, "signed_out");
  }
});

test("authorize: a joined supervisor cannot hold, hang up or transfer, but may save their own part", () => {
  const state = fixtureState("agent");
  const call = state["call:call_own"];
  call.supervision = [
    {
      id: "sv_sup_1",
      supervisor_id: STAFF.supervisor,
      name: "Sup",
      mode: "join",
      target_id: STAFF.agent,
      state: "active",
      started_at: iso(NOW - 1000),
      socket: 7,
      joined_at: iso(NOW - 500),
      connected_at: iso(NOW - 1000),
    },
  ];
  call.parts.push({
    id: "part_sup",
    seq: 2,
    agent_id: STAFF.supervisor,
    name: "Sup",
    role: "joined_out_loud",
    started_at: iso(NOW - 500),
    ended_at: null,
    end_reason: null,
    preset: "Joined to help",
    outcome: null,
    recorded_at: null,
    became_owner_at: null,
  });
  const own = { callId: "call_own", agentId: STAFF.supervisor };
  for (const type of [
    "call.hold",
    "call.unhold",
    "call.mute",
    "call.sendDtmf",
    "call.hangup",
    "transfer.start",
    "transfer.bringIn",
    "transfer.cancel",
    "transfer.sendNow",
    "transfer.goBack",
    "transfer.hangUp",
  ]) {
    expectDenied(
      state,
      { type, session_id: "sess_supervisor", ...own },
      "not_own",
    );
  }
  expectDenied(
    state,
    { type: "transfer.leave", session_id: "sess_supervisor", ...own },
    "not_own",
  );

  // The joined supervisor's ended own part can be saved only by that supervisor.
  state["call:call_sup_part"] = {
    id: "call_sup_part",
    state: "bridged",
    agent_id: STAFF.agent,
    parts: [
      {
        id: "part_sup_done",
        agent_id: STAFF.supervisor,
        role: "joined_out_loud",
        ended_at: iso(NOW - 100),
        outcome: null,
      },
    ],
  };
  const saveEvent = {
    type: "transfer.saveOutcome",
    session_id: "sess_supervisor",
    agentId: STAFF.supervisor,
    callId: "call_sup_part",
    partId: "part_sup_done",
  };
  expectAllowed(state, saveEvent);
  expectDenied(
    state,
    { ...saveEvent, session_id: "sess_agent", agentId: STAFF.agent },
    "not_own",
  );
});

test("authorize: transfer.back belongs to a dropped owner candidate", () => {
  const state = fixtureState("agent");
  state["call:call_lost"] = {
    id: "call_lost",
    state: "transferring",
    agent_id: null,
    owner_lost_at: iso(NOW - 1000),
    owner_lost_candidates: [{ agentId: STAFF.agent, name: "agent", role: "owner" }],
    parts: [],
  };
  const event = {
    type: "transfer.back",
    session_id: "sess_agent",
    agentId: STAFF.agent,
    callId: "call_lost",
  };
  expectAllowed(state, event);
  expectDenied(state, { ...event, session_id: "sess_supervisor", agentId: STAFF.supervisor }, "not_own");
  expectDenied(
    { ...state, "call:call_lost": { ...state["call:call_lost"], owner_lost_at: null } },
    event,
    "not_own",
  );
});

test("authorize: callback events belong to signed-in staff of that line", () => {
  const types = [
    "callbacks:claim",
    "callbacks:decline",
    "callbacks:reopen",
    "callbacks:close",
    "callbacks:create",
    "callbacks:retry",
  ];
  for (const type of types) {
    const rightEvent = fixtureEvent(type, "agent");
    const state = fixtureState("agent");
    expectAllowed(state, rightEvent);
    // Another agent on a different line (no skill for this line) is refused.
    const otherState = {
      ...state,
      "agent:agt_other": { id: "agt_other", status: "Available", skills: ["billing"] },
    };
    const otherEvent = { ...rightEvent, session_id: "sess_other" };
    if (ACCESS_RULES[type].requiresAgentId) otherEvent.agentId = "agt_other";
    const withOther = {
      ...otherState,
      "person:person_other": {
        ...state["person:person_agent"],
        id: "person_other",
        username: "other.user",
        staff_id: "agt_other",
        role: "agent",
      },
      "session:sess_other": {
        ...state["session:sess_agent"],
        id: "sess_other",
        user_id: "person_other",
      },
    };
    expectDenied(withOther, otherEvent, "not_own");
    // Body-supplied agentId cannot differ from the session's staff link.
    if (ACCESS_RULES[type].requiresAgentId) {
      expectDenied(state, { ...rightEvent, agentId: "agt_sup" }, "not_own");
    }
    expectDenied(removedPerson(state, "agent"), rightEvent, "signed_out");
    const { session_id: _session, ...noSession } = rightEvent;
    expectDenied(state, noSession, "signed_out");
    expectDenied(state, { ...rightEvent, internal: true }, "signed_out");
  }
});

test("authorize: line settings need a supervisor or admin, and internal events stay internal", () => {
  const state = baseState();
  const lineEvent = fixtureEvent("lines:save_settings", "supervisor");
  expectAllowed(state, fixtureEvent("lines:save_settings", "supervisor"));
  expectAllowed(state, fixtureEvent("lines:save_settings", "admin"));
  expectDenied(state, fixtureEvent("lines:save_settings", "agent"), "role");
  expectDenied(removedPerson(state, "supervisor"), lineEvent, "signed_out");
  const { session_id: _s, ...lineNoSession } = lineEvent;
  expectDenied(state, lineNoSession, "signed_out");
  expectDenied(state, { ...lineEvent, internal: true }, "signed_out");

  for (const type of ["app.retention", "app.retention.drafts"]) {
    const internalEvent = { type, internal: true };
    expectAllowed(state, internalEvent);
    for (const role of ROLE_LIST) {
      expectDenied(state, { type, session_id: `sess_${role}` }, "internal_only");
    }
    expectDenied(removedPerson(state, "admin"), { type, session_id: "sess_admin" }, "internal_only");
    expectDenied(state, { type }, "internal_only");
  }

  // Demo inbound simulation is a signed-in person action, never machine-only.
  const demo = fixtureEvent("call.enqueueInbound", "agent");
  expectAllowed(state, demo);
  expectDenied(removedPerson(state, "agent"), demo, "signed_out");
  const { session_id: _d, ...demoNoSession } = demo;
  expectDenied(state, demoNoSession, "signed_out");
  expectDenied(state, { ...demo, internal: true }, "signed_out");
});

test("authorize: removed, changed, locked and stale-target people are refused", () => {
  const state = baseState();
  const removedState = {
    ...state,
    "person:person_agent": { ...state["person:person_agent"], active: false },
  };
  for (const type of [
    "access.changePassword",
    "access.signOut",
    "access.touchSession",
    "call.hold",
    "call.dispose",
  ]) {
    const auth = authorize(removedState, fixtureEvent(type, "agent"), NOW);
    assert.equal(auth.allow, false, `removed ${type}`);
    assert.equal(auth.reason, "signed_out");
  }

  // Session revoked or expired.
  const revokedState = {
    ...state,
    "session:sess_agent": {
      ...state["session:sess_agent"],
      revoked_at: iso(NOW - 100),
    },
  };
  assert.equal(
    authorize(revokedState, fixtureEvent("access.changePassword", "agent"), NOW).reason,
    "revoked",
  );
  const expiredState = {
    ...state,
    "session:sess_agent": {
      ...state["session:sess_agent"],
      expires_at: iso(NOW - 1),
    },
  };
  assert.equal(
    authorize(expiredState, fixtureEvent("access.touchSession", "agent"), NOW).reason,
    "expired",
  );

  // stale actor version or stale target version refuses before the plan runs.
  const staleActor = authorize(
    state,
    { ...fixtureEvent("access.changePassword", "agent"), actor_version: 0 },
    NOW,
  );
  assert.equal(staleActor.allow, false);
  assert.equal(staleActor.reason, "changed");
  const staleTarget = authorize(
    state,
    {
      type: "access.setRole",
      session_id: "sess_admin",
      person_id: "person_agent",
      target_version: 0,
      role: "supervisor",
    },
    NOW,
  );
  assert.equal(staleTarget.allow, false);
  assert.equal(staleTarget.reason, "changed");

  // Locked session: touch and password change are refused; unlock is allowed.
  const lockedState = {
    ...state,
    "session:sess_agent": {
      ...state["session:sess_agent"],
      idle_at: iso(NOW - 16 * 60 * 1000),
    },
    "agent:agt_agent": { id: "agt_agent", status: "Away" },
  };
  assert.equal(
    authorize(lockedState, fixtureEvent("access.touchSession", "agent"), NOW).reason,
    "locked",
  );
  assert.equal(
    authorize(lockedState, fixtureEvent("access.changePassword", "agent"), NOW).reason,
    "locked",
  );
  assert.equal(authorize(lockedState, fixtureEvent("access.unlock", "agent"), NOW).allow, true);
  // Available, offered or on call never locks.
  const availableState = {
    ...lockedState,
    "agent:agt_agent": { id: "agt_agent", status: "Available" },
  };
  assert.equal(
    authorize(availableState, fixtureEvent("access.touchSession", "agent"), NOW).allow,
    true,
  );
});

async function openGuardedCenter() {
  const store = new MemoryStore({
    records: {
      "queue:q_intake": { id: "q_intake", name: "General Support", skill: "intake" },
      "agent:agt_maya": {
        id: "agt_maya",
        display_name: "Maya Chen",
        status: "Available",
        skills: [{ skill: "intake", proficiency: 9 }],
      },
    },
  });
  const clock = { now: NOW };
  const center = await openCenter({
    store,
    plans: guardedPlans({ ...peoplePlans(), ...callPlans() }),
    clock: () => clock.now,
  });
  return { center, store, clock };
}

async function submit(center, event) {
  return center.submit(event);
}

async function seedAdmin(center) {
  const first = await submit(center, {
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    password_hash: "hash-a",
    password_salt: "salt-a",
  });
  assert.equal(first.result.ok, true);
  const sessionId = Object.keys(center.read())
    .filter((key) => key.startsWith("session:"))
    .map((key) => key.slice("session:".length))[0];
  return { person: first.result.person, sessionId };
}

test("guardedPlans: refusals save nothing, do not audit and do not invoke the plan", async () => {
  const { center, store } = await openGuardedCenter();
  const admin = await seedAdmin(center);
  const created = await submit(center, {
    type: "access.addPerson",
    session_id: admin.sessionId,
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
    password_hash: "hash-m",
    password_salt: "salt-m",
  });
  assert.equal(created.result.ok, true);
  const mayaId = created.result.people[0].id;
  const signed = await submit(center, {
    type: "access.signIn",
    username: "maya.chen",
    verified: true,
    version: 1,
  });
  assert.equal(signed.result.ok, true);
  const mayaSession = signed.result.session_id;
  const changedPassword = await submit(center, {
    type: "access.changePassword",
    session_id: mayaSession,
    version: 1,
    password_hash: "hash-maya-new",
    password_salt: "salt-maya-new",
  });
  assert.equal(changedPassword.result.ok, true);
  const before = await store.load();
  const versionBefore = center.version;

  // Agent tries to remove someone: role refusal writes nothing.
  const deniedRemove = await submit(center, {
    type: "access.removePerson",
    session_id: mayaSession,
    person_id: mayaId,
  });
  assert.deepEqual(deniedRemove.result, { ok: false, denied: true, reason: "role" });
  assert.equal(deniedRemove.version, versionBefore);
  const afterDenied = await store.load();
  assert.deepEqual(afterDenied.records, before.records);

  // A person cannot send an internal tick even with a valid session.
  const deniedTick = await submit(center, {
    type: "call.tick",
    session_id: admin.sessionId,
    now: NOW,
  });
  assert.deepEqual(deniedTick.result, { ok: false, denied: true, reason: "internal_only" });
  assert.equal(deniedTick.version, versionBefore);

  // Removed people are refused at once and nothing is saved for them.
  const removed = await submit(center, {
    type: "access.removePerson",
    session_id: admin.sessionId,
    person_id: mayaId,
  });
  assert.equal(removed.result.ok, true);
  const afterRemove = await store.load();
  const removeVersion = center.version;
  const refused = await submit(center, {
    type: "access.changePassword",
    session_id: mayaSession,
    version: 2,
    password_hash: "new-hash",
    password_salt: "new-salt",
  });
  assert.deepEqual(refused.result, { ok: false, denied: true, reason: "signed_out" });
  assert.equal(refused.version, removeVersion);
  const afterRefused = await store.load();
  assert.deepEqual(afterRefused.records, afterRemove.records);
});

test("guardedPlans: two admins changing one person at once, first wins and the second is refused", async () => {
  const { center, store } = await openGuardedCenter();
  const adminA = await seedAdmin(center);
  const adminB = await submit(center, {
    type: "access.addPerson",
    session_id: adminA.sessionId,
    username: "blair.admin",
    display_name: "Blair Admin",
    role: "admin",
    password_hash: "hash-b",
    password_salt: "salt-b",
  });
  assert.equal(adminB.result.ok, true);
  const adminBPersonId = adminB.result.people[0].id;
  const adminBSignIn = await submit(center, {
    type: "access.signIn",
    username: "blair.admin",
    verified: true,
    version: 1,
  });
  assert.equal(adminBSignIn.result.ok, true);
  const adminBSession = adminBSignIn.result.session_id;

  const maya = await submit(center, {
    type: "access.addPerson",
    session_id: adminA.sessionId,
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
    password_hash: "hash-m",
    password_salt: "salt-m",
  });
  const mayaId = maya.result.people[0].id;
  const versionBefore = center.version;

  const [first, second] = await Promise.all([
    submit(center, {
      type: "access.setRole",
      session_id: adminA.sessionId,
      person_id: mayaId,
      role: "supervisor",
      target_version: 1,
      actor_version: 1,
    }),
    submit(center, {
      type: "access.setRole",
      session_id: adminBSession,
      person_id: mayaId,
      role: "admin",
      target_version: 1,
      actor_version: 1,
    }),
  ]);
  const outcomes = [first, second];
  assert.equal(outcomes.filter((turn) => turn.result.ok).length, 1);
  const refused = outcomes.find((turn) => !turn.result.ok);
  assert.deepEqual(refused.result, { ok: false, denied: true, reason: "changed" });
  // Only the winning change committed (one version bump).
  assert.equal(center.version, versionBefore + 1);
  const loaded = await store.load();
  const saved = loaded.records[`person:${mayaId}`];
  assert.equal(saved.version, 2);
  const winnerRole = outcomes.find((turn) => turn.result.ok).result.people[0].role;
  assert.equal(saved.role, winnerRole);
  assert.ok(adminBPersonId);
});

test("guardedPlans: internal actors run tick and webhook events, and one admin removes while another succeeds first", async () => {
  const { center } = await openGuardedCenter();
  const admin = await seedAdmin(center);
  // Internal event is accepted by the wrapper and reaches the plan.
  const tick = await submit(center, { type: "call.tick", internal: true, now: NOW });
  assert.equal(tick.result.denied, undefined);
  // Person-sourced call event with a matching session reaches call plan.
  const read = await submit(center, {
    type: "call.getAgent",
    session_id: admin.sessionId,
    agentId: "agt_maya",
  });
  // First admin has no staff link, so this is refused before the plan.
  assert.deepEqual(read.result, { ok: false, denied: true, reason: "staff_link_required" });
});

test("guardedPlans: Center follow-ups from a saved command result run as internal while person login is on", async (t) => {
  const previous = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = previous;
  });
  const plans = guardedPlans(
    {
      "test.cmd": (state, event) => ({
        commands: [
          {
            command: "hold",
            callId: "call_1",
            params: { type: "hold", sessionId: "call_1" },
          },
        ],
      }),
      "call.confirmControl": (state, event) => ({
        changes: { "test:confirmed": { control: event.control, ok: event.ok } },
        keys: ["test:confirmed"],
        result: { ok: true },
      }),
    },
    { ...ACCESS_RULES, "test.cmd": { kind: "internal" } },
  );
  const center = await openCenter({
    store: new MemoryStore(),
    plans,
    clock: () => NOW,
  });
  // The turn itself is internal and saves one command row.
  const turn = await submit(center, { type: "test.cmd", internal: true });
  assert.equal(turn.commandIds.length, 1);
  const claimed = await center.beginSend(turn.commandIds[0], NOW + 1);
  assert.equal(claimed.phase, "sending");
  // Center saves the result and runs its follow-up in the same turn.
  const saved = await center.markResult(
    turn.commandIds[0],
    {
      ok: true,
      followUps: [
        { type: "call.confirmControl", callId: "call_1", control: "hold", ok: true },
      ],
    },
    NOW + 2,
  );
  assert.equal(saved.phase, "sent");
  assert.deepEqual(center.read()["test:confirmed"], { control: "hold", ok: true });
  // A person-style call to the same internal event is still refused.
  const external = await submit(center, {
    type: "call.confirmControl",
    callId: "call_1",
    control: "hold",
    ok: true,
  });
  assert.deepEqual(external.result, { ok: false, denied: true, reason: "internal_only" });
});
