import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listenLocalCenter } from "../lib/center/edge/local.mjs";
import { createRemoteApp } from "../lib/center/edge/remote.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { productionPlans } from "../lib/center/plans.mjs";
import { draftsPlans } from "../lib/center/drafts.mjs";
import { answerQuestion } from "../lib/center/questions.mjs";
import { createClient } from "../lib/center/client.mjs";
import { decidePress, applyPressState } from "../lib/center/press.mjs";
import { tick } from "../lib/center/tick.mjs";

process.env.CC_PERSON_LOGIN = "1";

const SECRET = "test-review9-secret";

async function startCenter(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-review9-"));
  const file = path.join(dir, "center.json");
  const local = await listenLocalCenter({ file, secret: SECRET, ...options });
  t.after(async () => {
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const makeRemote = (remoteOptions = {}) =>
    createRemoteApp({ url: local.url, secret: SECRET, ...remoteOptions });
  return { local, makeRemote };
}

function controlledFetch() {
  const held = [];
  let armed = null;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    const hold = armed && armed({ path, body }) ? armed : null;
    if (hold) armed = null;
    const response = await fetch(url, init);
    const text = await response.text();
    if (!hold) return new Response(text, { status: response.status, headers: response.headers });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const entry = { path, body, status: response.status, text, release };
    held.push(entry);
    await gate;
    return new Response(text, { status: response.status, headers: response.headers });
  };
  return {
    fetchImpl,
    held,
    holdNext(match) {
      armed = match;
    },
  };
}

async function waitForHeld(control, count = 1) {
  const deadline = Date.now() + 3000;
  while (control.held.length < count) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a held reply");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function seedPeople(site) {
  const records = seedCallRecords({ mode: "demo", softphone: false, autoRing: false });
  await site.submit({ id: "evt-seed", type: "app.bootstrap", internal: true, records });
  const first = await site.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    staff_id: "agt_maya",
    password_hash: "hash-avery",
    password_salt: "salt-avery",
  });
  assert.equal(first.result?.ok, true, JSON.stringify(first.result));
  const adminSession = first.result.session_id;
  const added = await site.submit({
    type: "access.addPerson",
    session_id: adminSession,
    username: "bob.admin",
    display_name: "Bob Admin",
    role: "admin",
    staff_id: "agt_luis",
    password_hash: "hash-bob",
    password_salt: "salt-bob",
  });
  assert.equal(added.result?.ok, true, JSON.stringify(added.result));
  const bob = added.result.people.find((person) => person.username === "bob.admin");
  const signedIn = await site.submit({
    type: "access.signIn",
    username: "bob.admin",
    ip: "203.0.113.20",
    verified: true,
    version: 1,
  });
  assert.equal(signedIn.result?.ok, true, JSON.stringify(signedIn.result));
  const bobSession = signedIn.result.session_id;
  const changed = await site.submit({
    type: "access.changePassword",
    session_id: bobSession,
    version: 1,
    password_hash: "hash-bob-2",
    password_salt: "salt-bob-2",
  });
  assert.equal(changed.result?.ok, true, JSON.stringify(changed.result));
  return { adminSession, bobId: bob.id, bobSession };
}

test("review9 a: two site copies refuse the next request after sign-out and role lowering", async (t) => {
  const center = await startCenter(t);
  const siteA = center.makeRemote();
  const siteB = center.makeRemote();
  const { adminSession, bobId, bobSession } = await seedPeople(siteA);

  // Both copies have their own current view while Bob is an admin.
  const aState = await siteA.ask("state", { sessionId: bobSession, light: true });
  const bState = await siteB.ask("state", { sessionId: bobSession, light: true });
  assert.equal(aState.viewer.role, "admin");
  assert.equal(bState.viewer.role, "admin");
  const peopleBefore = await siteB.ask("people", { sessionId: bobSession, questionAction: "users:manage" });
  assert.equal(peopleBefore.length, 2);

  // Site A lowers Bob's role to agent. Site B's next request must refuse the admin read.
  const lowered = await siteA.submit({
    type: "access.setRole",
    session_id: adminSession,
    person_id: bobId,
    role: "agent",
    staff_id: "agt_luis",
  });
  assert.equal(lowered.result?.ok, true, JSON.stringify(lowered.result));
  await assert.rejects(
    siteB.ask("people", { sessionId: bobSession, questionAction: "users:manage" }),
    (error) => error.status === 403 && error.code === "FORBIDDEN",
  );
  const afterLower = await siteB.ask("state", { sessionId: bobSession, light: true });
  assert.equal(afterLower.viewer.role, "agent");
  const refusedLoweredPress = await siteB.press({
    sessionId: bobSession,
    action: "settings:write",
    event: { type: "call.updateSettings", patch: { autoRing: false } },
  });
  assert.equal(refusedLoweredPress.ok, false);
  assert.equal(refusedLoweredPress.status, 403);
  assert.equal(refusedLoweredPress.code, "FORBIDDEN");

  // Site A signs Bob out. Site B's next request must refuse as signed out.
  const signedOut = await siteA.submit({ type: "access.signOut", session_id: bobSession });
  assert.equal(signedOut.result?.ok, true, JSON.stringify(signedOut.result));
  await assert.rejects(
    siteB.ask("state", { sessionId: bobSession, light: true }),
    (error) => error.status === 401 && error.code === "SESSION_REVOKED",
  );
  const refusedPress = await siteB.press({
    sessionId: bobSession,
    action: "settings:write",
    event: { type: "call.updateSettings", patch: { autoRing: false } },
  });
  assert.equal(refusedPress.ok, false);
  assert.equal(refusedPress.status, 401);
  assert.equal(refusedPress.code, "SESSION_REVOKED");
});

test("review9 b: a late old-epoch reply cannot wipe or poison the site copy", async (t) => {
  const center = await startCenter(t);
  const seed = center.makeRemote();
  await seed.submit({
    id: "evt-seed-late",
    type: "app.bootstrap",
    internal: true,
    records: seedCallRecords({ mode: "demo", softphone: false, autoRing: false }),
  });
  const control = controlledFetch();
  const site = center.makeRemote({ fetchImpl: control.fetchImpl, timeoutMs: 30000 });
  const initial = await site.ask("state", { viewer: { role: "admin" }, light: true });
  const agentCount = initial.snapshot.agents.length;
  assert.ok(agentCount > 0);
  assert.equal(initial.version, 1);
  assert.equal(initial.snapshot.settings.autoRing, false);

  control.holdNext(({ path }) => path === "/submit");
  const pending = site.submit({
    id: "evt-late-old",
    type: "call.updateSettings",
    internal: true,
    patch: { autoRing: true },
  });
  await waitForHeld(control, 1);
  const committed = await center.local.centerActor.call("changes", 0, null);
  assert.equal(committed.version, 2);
  assert.equal(committed.records.settings.autoRing, true);
  // Relay restarts with a new epoch while the old submit reply is in flight.
  await center.local.centerActor.call("resync");
  const newer = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(newer.version, 2);
  assert.equal(newer.snapshot.agents.length, agentCount);
  assert.equal(newer.snapshot.settings.autoRing, true);

  control.held[0].release();
  await pending;
  const after = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(after.version, 2);
  assert.equal(after.snapshot.agents.length, agentCount);
  assert.equal(after.snapshot.settings.autoRing, true);

  // A later saved change still reaches the site and the copy stays whole.
  await seed.submit({
    id: "evt-late-next",
    type: "call.updateSettings",
    internal: true,
    patch: { autoRing: false },
  });
  const changed = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(changed.version, 3);
  assert.equal(changed.snapshot.settings.autoRing, false);
  assert.equal(changed.snapshot.agents.length, agentCount);
});

test("review9 b: a late old-epoch full answer cannot overwrite a newer partial copy", async (t) => {
  const center = await startCenter(t);
  const other = center.makeRemote();
  await other.submit({
    id: "evt-seed-late-full",
    type: "app.bootstrap",
    internal: true,
    records: seedCallRecords({ mode: "demo", softphone: false, autoRing: false }),
  });
  const control = controlledFetch();
  const site = center.makeRemote({ fetchImpl: control.fetchImpl, timeoutMs: 30000 });

  // The site's first full read is answered at the old epoch and held in flight.
  control.holdNext(({ path }) => path === "/changes");
  const firstRead = site.ask("state", { viewer: { role: "admin" }, light: true });
  await waitForHeld(control, 1);

  await other.submit({
    id: "evt-other-full",
    type: "call.updateSettings",
    internal: true,
    patch: { autoRing: true },
  });
  await center.local.centerActor.call("resync");

  // The site learns the new epoch and a newer partial while the old full is held.
  const learned = await site.submit({
    id: "evt-site-learn",
    type: "call.updateSettings",
    internal: true,
    patch: { autoRing: false },
  });
  assert.equal(learned.version, 3);
  const partial = await site.submit({
    id: "evt-site-partial",
    type: "call.updateSettings",
    internal: true,
    patch: { retentionDays: 45 },
  });
  assert.equal(partial.version, 4);

  control.held[0].release();
  const stale = await firstRead;
  assert.equal(stale.version, 4);
  assert.equal(stale.snapshot.settings.autoRing, false);
  assert.equal(stale.snapshot.settings.retentionDays, 45);
  assert.notEqual(stale.snapshot.agents.length, 0);
});

test("review9 b: a cut-off change list falls back to the full records", async (t) => {
  const center = await startCenter(t, {
    plans: {
      "test.changes": (state, event) => ({ changes: event.changes, result: { ok: true } }),
    },
  });
  const site = center.makeRemote();
  await site.submit({
    id: "evt-seed-cut",
    type: "app.bootstrap",
    internal: true,
    records: seedCallRecords({ mode: "demo", softphone: false, autoRing: false }),
  });
  const initial = await site.ask("state", { viewer: { role: "admin" }, light: true });
  const agentCount = initial.snapshot.agents.length;
  const goneId = initial.snapshot.agents[agentCount - 1].id;
  assert.equal(initial.version, 1);

  await center.local.centerActor.call("submit", {
    id: "evt-cut-delete",
    type: "test.changes",
    changes: { [`agent:${goneId}`]: null },
  });
  for (let i = 0; i < 500; i += 1) {
    await center.local.centerActor.call("submit", {
      id: `evt-cut-${i}`,
      type: "test.changes",
      changes: { "test:counter": { n: i } },
    });
  }
  const head = await center.local.centerActor.call("changes", 0, null);
  assert.equal(head.version, 1 + 501);
  assert.equal(head.full, true);

  const after = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(after.version, head.version);
  assert.equal(after.snapshot.agents.length, agentCount - 1);
  assert.equal(
    after.snapshot.agents.some((agent) => agent.id === goneId),
    false,
    "the deleted agent must not survive a cut-off change list",
  );
});

test("review9 b: a failed commit (output gate) never shows an unsaved change or misses a saved one", async (t) => {
  const center = await startCenter(t);
  const other = center.makeRemote();
  await other.submit({
    id: "evt-seed-gate",
    type: "app.bootstrap",
    internal: true,
    records: seedCallRecords({ mode: "demo", softphone: false, autoRing: false }),
  });
  const site = center.makeRemote();
  const start = await site.ask("state", { viewer: { role: "admin" }, light: true });
  const agentCount = start.snapshot.agents.length;
  const initialAutoRing = start.snapshot.settings.autoRing;
  assert.equal(start.version, 1);

  // Both the first attempt and its retry hit an output gate failure.
  const cause = Object.assign(new Error("flush disk full"), { code: "EIO" });
  center.local.runtime.failNextFlush("center", cause);
  center.local.runtime.failNextFlush("center", cause);
  await assert.rejects(
    site.submit({
      id: "evt-gate-fail",
      type: "call.updateSettings",
      internal: true,
      patch: { autoRing: !initialAutoRing },
    }),
    (error) => error.status === 500,
  );
  const afterFail = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(afterFail.version, 1);
  assert.equal(afterFail.snapshot.settings.autoRing, initialAutoRing);
  assert.equal(afterFail.snapshot.agents.length, agentCount);
  const durable = await center.local.centerActor.call("changes", 0, null);
  assert.equal(durable.version, 1);
  assert.equal(durable.records.settings.autoRing, initialAutoRing);

  // A real saved change after the failed commit reaches both copies.
  await other.submit({
    id: "evt-gate-after",
    type: "call.updateSettings",
    internal: true,
    patch: { autoRing: !initialAutoRing },
  });
  const recovered = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(recovered.version, 2);
  assert.equal(recovered.snapshot.settings.autoRing, !initialAutoRing);
  assert.equal(recovered.snapshot.agents.length, agentCount);

  // One transient gate failure is retried by the site and saved once.
  center.local.runtime.failNextFlush("center", cause);
  const retried = await site.submit({
    id: "evt-gate-retry",
    type: "call.updateSettings",
    internal: true,
    patch: { autoRing: initialAutoRing },
  });
  assert.equal(retried.version, 3);
  const settled = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(settled.version, 3);
  assert.equal(settled.snapshot.settings.autoRing, initialAutoRing);
  const settledOther = await other.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(settledOther.version, 3);
  assert.equal(settledOther.snapshot.settings.autoRing, initialAutoRing);
});

test("review9 b: a relay restart between a press and the next read keeps the saved change", async (t) => {
  const center = await startCenter(t);
  const site = center.makeRemote();
  const other = center.makeRemote();
  const { adminSession } = await seedPeople(site);
  const before = await site.ask("state", { viewer: { role: "admin" }, light: true });
  const agentCount = before.snapshot.agents.length;
  assert.equal(before.snapshot.settings.autoRing, false);

  const control = controlledFetch();
  const pressSite = center.makeRemote({ fetchImpl: control.fetchImpl, timeoutMs: 30000 });
  await pressSite.ask("state", { sessionId: adminSession, light: true });
  control.holdNext(({ path }) => path === "/press");
  const pending = pressSite.press({
    sessionId: adminSession,
    action: "settings:write",
    event: {
      id: "evt-press-restart",
      type: "call.updateSettings",
      patch: { autoRing: true },
    },
  });
  await waitForHeld(control, 1);
  // Relay restarts with a new epoch while the press reply is still in flight.
  await center.local.centerActor.call("resync");
  control.held[0].release();
  const pressed = await pending;
  assert.equal(pressed.ok, true, JSON.stringify(pressed));

  const after = await pressSite.ask("state", { sessionId: adminSession, light: true });
  assert.equal(after.snapshot.agents.length, agentCount);
  assert.equal(after.snapshot.settings.autoRing, true);

  // A later saved change from another site still reaches this site's copy.
  await other.submit({
    id: "evt-press-after",
    type: "call.updateSettings",
    internal: true,
    patch: { retentionDays: 41 },
  });
  const later = await pressSite.ask("state", { sessionId: adminSession, light: true });
  assert.equal(later.snapshot.settings.autoRing, true);
  assert.equal(later.snapshot.settings.retentionDays, 41);
  assert.equal(later.snapshot.agents.length, agentCount);
});

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return value;
}

test("review9 c: questions, engines and press never write into frozen Center records", async () => {
  // Keep the fixture clock near real time: sessions expire after 12 hours.
  const NOW = Date.now();
  const nowIso = new Date(NOW).toISOString();
  const seeded = seedCallRecords({ mode: "demo", softphone: false, autoRing: false });
  seeded["queue:q_intake"] = {
    ...(seeded["queue:q_intake"] ?? { id: "q_intake", name: "Intake", skill: "intake" }),
    max_wait_seconds: 60,
    overflow_queue_id: null,
    business_hours: null,
  };
  seeded["call:c_live"] = {
    id: "c_live",
    state: "bridged",
    direction: "inbound",
    queue_id: "q_intake",
    caller_number: "+12025550101",
    destination_number: "+12028675300",
    agent_id: "agt_maya",
    offered_agent_id: null,
    created_at: nowIso,
    updated_at: nowIso,
    connected_at: nowIso,
    staff_audio: "pstn",
    caller_speech: { state: "none", id: null, kind: null, seq: 0 },
    recording: {
      id: "rec1",
      status: "recording",
      staff_paused: false,
      hold_paused: false,
      wanted: true,
      attempts: 1,
      started_at: nowIso,
      leg: "lc1",
    },
    parts: [
      { id: "p1", agent_id: "agt_maya", seq: 1, started_at: nowIso, ended_at: null, outcome: null },
    ],
  };
  seeded["leg:l_caller"] = {
    id: "l_caller",
    work_item_id: "c_live",
    leg_role: "customer",
    call_control_id: "lc1",
    state: "answered",
    created_at: nowIso,
  };
  seeded["leg:l_agent"] = {
    id: "l_agent",
    work_item_id: "c_live",
    leg_role: "agent",
    call_control_id: "lc2",
    state: "answered",
    created_at: nowIso,
  };
  seeded["call:c_queue"] = {
    id: "c_queue",
    state: "queued",
    direction: "inbound",
    queue_id: "q_intake",
    caller_number: "+12025550102",
    destination_number: "+12028675300",
    offered_agent_id: null,
    created_at: nowIso,
    updated_at: nowIso,
    queue_entered_at: nowIso,
    caller_speech: { state: "none", id: null, kind: null, seq: 0 },
    parts: [],
    staff_audio: "pstn",
  };
  seeded["history:c_done"] = {
    id: "c_done",
    finishedAt: NOW - 1000,
    call: {
      id: "c_done",
      state: "ended",
      direction: "inbound",
      queue_id: "q_intake",
      caller_number: "+12025550103",
      destination_number: "+12028675300",
      agent_id: "agt_maya",
      created_at: new Date(NOW - 5000).toISOString(),
      connected_at: new Date(NOW - 4500).toISOString(),
      ended_at: new Date(NOW - 1000).toISOString(),
      disposition: "Resolved",
      parts: [],
    },
    legs: [
      {
        id: "l_done",
        work_item_id: "c_done",
        leg_role: "customer",
        call_control_id: "lc9",
        state: "ended",
      },
    ],
  };
  seeded["callback:cb1"] = {
    id: "cb1",
    phone: "+12025550104",
    name: "Pat Caller",
    queue_id: "q_intake",
    status: "pending",
    created_at: nowIso,
    updated_at: nowIso,
  };
  seeded["callback:cb2"] = {
    id: "cb2",
    phone: "+12025550105",
    name: "Sam Caller",
    queue_id: "q_intake",
    status: "completed",
    agent_id: "agt_maya",
    created_at: nowIso,
    updated_at: nowIso,
  };
  seeded["draft:c_live:agt_maya"] = {
    call_id: "c_live",
    agent_id: "agt_maya",
    notes: "fictional note",
    outcome: null,
    updated_at: nowIso,
  };
  seeded["recording:settings"] = { mode: "off", noticeText: "", recordCalls: false };
  seeded["presence:agt_maya"] = {
    tab: "t1",
    ready: true,
    mic: "granted",
    epoch: 1,
    seq: 1,
    last_seen_ms: NOW,
    updated_at: nowIso,
  };
  seeded["route:+12028675300"] = { phone_number: "+12028675300", queue_id: "q_intake", enabled: true };
  seeded.meta = { outboxSeq: 1, stalls: null };
  seeded["cmd:cmd_1"] = {
    id: "cmd_1",
    seq: 1,
    kind: "command",
    callId: "c_live",
    command: { name: "answer" },
    phase: "due",
    attempts: 0,
  };

  const raw = await openCenter({
    store: new MemoryStore({ records: JSON.parse(JSON.stringify(seeded)) }),
    plans: { ...productionPlans(), ...draftsPlans() },
    clock: () => NOW,
  });
  const admin = await raw.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    staff_id: "agt_maya",
    password_hash: "hash-avery",
    password_salt: "salt-avery",
  });
  const sessionId = admin.result.session_id;

  // Hand every reader a deep-frozen records object while the Center's own
  // storage stays writable; any write by a question/engine/page throws.
  let frozenVersion = -1;
  let frozenRecords = {};
  const center = {
    get version() {
      return raw.version;
    },
    read: raw.read.bind(raw),
    submit: raw.submit.bind(raw),
    subscribe: raw.subscribe.bind(raw),
    metaPatch: raw.metaPatch.bind(raw),
    records() {
      if (frozenVersion !== raw.version) {
        frozenVersion = raw.version;
        frozenRecords = deepFreeze(JSON.parse(JSON.stringify(raw.records())));
      }
      return frozenRecords;
    },
  };
  const historyStore = {
    async read() {
      return [];
    },
    async readAll() {
      return [];
    },
    async readFiltered() {
      return [];
    },
    async readWindow() {
      return [];
    },
    async query() {
      return { rows: [] };
    },
  };
  const ctx = { center, historyStore, switches: () => ({}), clock: () => NOW, env: {} };

  const adminViewer = { role: "admin" };
  const state = await answerQuestion(ctx, "state", { viewer: adminViewer });
  assert.equal(state.snapshot.calls.length, 2);
  await answerQuestion(ctx, "state", { viewer: { role: "agent", agentId: "agt_maya" }, light: true });
  const callbacks = await answerQuestion(ctx, "callbacks", { viewer: adminViewer });
  assert.ok(callbacks.length >= 2);
  await answerQuestion(ctx, "call", { callId: "c_live" });
  const withLegs = await answerQuestion(ctx, "callWithLegs", { callId: "c_done" });
  assert.equal(withLegs.legs.length, 1);
  await answerQuestion(ctx, "snapshotWithHistory", { viewer: adminViewer });
  const finished = await answerQuestion(ctx, "finishedState", { viewer: adminViewer });
  assert.ok(finished.calls.some((call) => call.id === "c_done"));
  await answerQuestion(ctx, "engineSnapshot");
  const part = await answerQuestion(ctx, "pressPart", {
    viewer: adminViewer,
    payload: { callId: "c_live" },
    result: null,
  });
  assert.equal(part.partial, true);
  const drafts = await answerQuestion(ctx, "drafts", { viewer: adminViewer });
  assert.equal(drafts.length, 1);
  const people = await answerQuestion(ctx, "people", {
    sessionId,
    questionAction: "users:manage",
    withProfiles: true,
  });
  assert.ok(people.people.length >= 1);
  await answerQuestion(ctx, "closedCallbacks", { viewer: adminViewer });
  const pending = await answerQuestion(ctx, "pendingHistory");
  assert.ok(pending.some((row) => row.id === "c_done"));
  const recordingRows = await answerQuestion(ctx, "recordingPendingRows");
  assert.equal(recordingRows.length, 1);
  const deps = await answerQuestion(ctx, "sendDeps", { callId: "c_live" });
  assert.equal(deps.call.id, "c_live");

  const client = createClient({ center, clock: () => NOW });
  for (const viewer of [adminViewer, { role: "agent", agentId: "agt_maya" }, { role: "supervisor" }, {}]) {
    client.read(viewer);
    client.read(viewer, { light: true });
  }

  const statusDecision = await decidePress(ctx, {
    sessionId,
    action: "agent:own",
    event: { type: "agent.status", agentId: "agt_maya", status: "Away" },
  });
  assert.equal(statusDecision.answer.ok, true, JSON.stringify(statusDecision.answer));
  await applyPressState(ctx, statusDecision, { bytes: 1_000_000, ms: 1000 });
  const settingsDecision = await decidePress(ctx, {
    sessionId,
    action: "settings:write",
    event: { type: "call.updateSettings", patch: { autoRing: true } },
  });
  assert.equal(settingsDecision.answer.ok, true, JSON.stringify(settingsDecision.answer));
  await applyPressState(ctx, settingsDecision, { bytes: 1_000_000, ms: 1000 });
  await tick(center, NOW + 65_000, {
    tickOptions: { skipStreamTimeouts: true, skipStaffReconnect: true, skipRelayRecovery: true },
  });
  const disposeDecision = await decidePress(ctx, {
    sessionId,
    action: "call:own",
    event: { type: "call.hangup", callId: "c_live" },
  });
  assert.equal(disposeDecision.answer.ok, true, JSON.stringify(disposeDecision.answer));
  const after = await answerQuestion(ctx, "state", { viewer: adminViewer });
  assert.equal(after.snapshot.settings.autoRing, true);
});
