import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listenLocalCenter } from "../lib/center/edge/local.mjs";
import { createRemoteApp } from "../lib/center/edge/remote.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { signControlHeaders } from "../relay/src/contract.mjs";

// These tests drive the Center door, actor sender and record transfer with
// internal events and direct seeds, not person sessions; pin sign-in off so
// their promise holds in both suites.
process.env.CC_PERSON_LOGIN = "0";

const SECRET = "test-center-secret";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, { timeoutMs = 2000, gapMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await sleep(gapMs);
  }
}

async function startCenter(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-center-remote-"));
  const file = path.join(dir, "center.json");
  let local = await listenLocalCenter({
    file,
    secret: SECRET,
    ...options,
  });
  t.after(async () => {
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const makeRemote = (overrides = {}) =>
    createRemoteApp({
      url: local.url,
      secret: SECRET,
      ...overrides,
    });
  return {
    dir,
    file,
    get local() {
      return local;
    },
    get url() {
      return local.url;
    },
    makeRemote,
    async restart() {
      await local.stop();
      local = await listenLocalCenter({
        file,
        secret: SECRET,
        ...options,
      });
      return local;
    },
  };
}

function seedRecords(overrides = {}) {
  const base = seedCallRecords();
  return {
    ...base,
    ...overrides,
    settings: {
      ...base.settings,
      mode: "demo",
      softphone: false,
      autoRing: false,
      ...(overrides.settings ?? {}),
    },
  };
}

async function seed(remote, records = seedRecords(), id = "evt-seed") {
  return remote.submit({ id, type: "app.bootstrap", records });
}

function callFromState(state) {
  const calls = state?.snapshot?.calls ?? [];
  return calls.length === 1 ? calls[0] : null;
}

test("local center checks signatures and answers submit, ask, changes and clear errors", async (t) => {
  const env = await startCenter(t);
  const remote = env.makeRemote();

  const health = await fetch(`${env.url}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, name: "cc-center-local" });

  const unsigned = await fetch(`${env.url}/ask`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "state", args: { light: true } }),
  });
  assert.equal(unsigned.status, 401);
  assert.equal((await unsigned.json()).error, "bad_ts");

  const raw = JSON.stringify({ name: "state", args: { light: true } });
  const wrong = await fetch(`${env.url}/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", ...signControlHeaders("wrong", raw) },
    body: raw,
  });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error, "bad_sig");

  const staleTs = Math.floor(Date.now() / 1000) - 120;
  const stale = await fetch(`${env.url}/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", ...signControlHeaders(SECRET, raw, staleTs) },
    body: raw,
  });
  assert.equal(stale.status, 401);
  assert.equal((await stale.json()).error, "stale_ts");

  const badSecret = env.makeRemote({ secret: "wrong" });
  await assert.rejects(badSecret.ask("state", { light: true }), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, "CENTER_HTTP_401");
    return true;
  });

  const records = seedRecords();
  const seeded = await seed(remote, records);
  assert.equal(seeded.duplicate, false);
  assert.equal(seeded.result.imported, true);
  assert.equal((await remote.ask("agent", { agentId: "agt_maya" })).display_name, "Maya Chen");
  assert.equal((await remote.ask("call", { callId: "missing" })), null);
  const changes = await remote.changes(0);
  assert.equal(changes.changed, true);
  assert.equal(changes.type, "app.bootstrap");

  const again = await seed(remote, seedRecords(), "evt-seed-2");
  assert.equal(again.duplicate, false);
  assert.equal(again.result.imported, false);
  assert.equal(again.version, seeded.version, "a no-op bootstrap writes nothing");

  await assert.rejects(remote.ask("nope"), (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.code, "CENTER_UNKNOWN_QUESTION");
    return true;
  });
  await assert.rejects(
    remote.submit({ id: "evt-unknown", type: "not.a.real.event" }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, "CENTER_UNKNOWN_EVENT");
      return true;
    },
  );
  await assert.rejects(remote.submit(null), TypeError);

  const badReply = env.makeRemote({
    fetchImpl: async () => new Response("not json", { status: 200 }),
  });
  await assert.rejects(badReply.ask("state"), (error) => {
    assert.equal(error.code, "CENTER_BAD_RESPONSE");
    return true;
  });
});

test("remote submit retries once with the same event id and Center dedupes the repeat", async (t) => {
  const env = await startCenter(t);
  const bootstrap = env.makeRemote();
  const seeded = await seed(bootstrap, seedRecords());

  const seen = [];
  let firstAttemptDone = false;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/submit")) seen.push(body);
    if (url.endsWith("/submit") && !firstAttemptDone) {
      firstAttemptDone = true;
      const forwarded = await fetch(url, init);
      await forwarded.text();
      return new Response(JSON.stringify({ ok: false, error: "try_again", code: "CENTER_BUSY" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return fetch(url, init);
  };
  const remote = env.makeRemote({ fetchImpl });
  const saved = await remote.submit({
    id: "evt-retry-1",
    type: "call.setAgentStatus",
    agentId: "agt_maya",
    status: "Away",
  });
  assert.equal(seen.length, 2, "one repeat after the 503");
  assert.equal(seen[0].event.id, "evt-retry-1");
  assert.equal(seen[1].event.id, "evt-retry-1");
  assert.deepEqual(seen[0].event, seen[1].event);
  assert.equal(saved.duplicate, true, "the repeat hit Center's event dedupe");
  assert.equal(saved.version, seeded.version + 1);
  assert.equal((await bootstrap.ask("agent", { agentId: "agt_maya" })).status, "Away");
  assert.equal((await bootstrap.changes(0)).version, saved.version);

  const explicit = await bootstrap.submit({
    id: "evt-retry-1",
    type: "call.setAgentStatus",
    agentId: "agt_maya",
    status: "Available",
  });
  assert.equal(explicit.duplicate, true);
  assert.equal(explicit.version, saved.version);
  assert.equal(
    (await bootstrap.ask("agent", { agentId: "agt_maya" })).status,
    "Away",
    "a duplicate id never applies the event again",
  );

  const timedOutIds = [];
  const slowOnce = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/submit")) timedOutIds.push(body.event.id);
    if (timedOutIds.length === 1) {
      return new Promise((_, reject) => {
        const abort = () =>
          reject(init.signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init.signal.aborted) abort();
        else init.signal.addEventListener("abort", abort, { once: true });
      });
    }
    return fetch(url, init);
  };
  const shortTimeout = env.makeRemote({ fetchImpl: slowOnce, timeoutMs: 25 });
  const afterTimeout = await shortTimeout.submit({
    id: "evt-timeout-retry",
    type: "call.setAgentStatus",
    agentId: "agt_maya",
    status: "Available",
  });
  assert.deepEqual(timedOutIds, ["evt-timeout-retry", "evt-timeout-retry"]);
  assert.equal(afterTimeout.version, saved.version + 1);
  assert.equal((await bootstrap.ask("agent", { agentId: "agt_maya" })).status, "Available");

  let askAttempts = 0;
  const neverAnswers = env.makeRemote({
    timeoutMs: 25,
    fetchImpl: async (url, init) => {
      askAttempts += 1;
      return new Promise((_, reject) => {
        const abort = () =>
          reject(init.signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init.signal.aborted) abort();
        else init.signal.addEventListener("abort", abort, { once: true });
      });
    },
  });
  await assert.rejects(neverAnswers.ask("state"), (error) => {
    assert.equal(error.code, "CENTER_TIMEOUT");
    assert.equal(error.status, 504);
    return true;
  });
  assert.equal(askAttempts, 1, "reads never repeat on timeout");

  let unreachableAttempts = 0;
  const unreachable = env.makeRemote({
    fetchImpl: async () => {
      unreachableAttempts += 1;
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    unreachable.submit({ id: "evt-unreachable", type: "call.setAgentStatus", agentId: "agt_maya", status: "Away" }),
    (error) => {
      assert.equal(error.code, "CENTER_UNAVAILABLE");
      assert.equal(error.status, 503);
      return true;
    },
  );
  assert.equal(unreachableAttempts, 2, "writes repeat once after a transport failure");
});

test("two site copies pressing Answer at once: one wins and the other gets a clear refusal", async (t) => {
  const env = await startCenter(t);
  const siteA = env.makeRemote();
  const siteB = env.makeRemote();
  await seed(siteA, seedRecords());
  await siteA.submit({
    id: "evt-inbound-1",
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12025550111",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const state = await siteA.ask("state", { viewer: { role: "admin" }, light: true });
  const queued = callFromState(state);
  assert.ok(queued);
  const callId = queued.id;
  assert.equal(queued.state, "queued");

  const results = await Promise.allSettled([
    siteA.submit({
      id: "evt-answer-a",
      type: "call.answerQueued",
      agentId: "agt_maya",
      callId,
    }),
    siteB.submit({
      id: "evt-answer-b",
      type: "call.answerQueued",
      agentId: "agt_maya",
      callId,
    }),
  ]);
  const won = results.filter((item) => item.status === "fulfilled");
  const lost = results.filter((item) => item.status === "rejected");
  assert.equal(won.length, 1, "exactly one press takes the call");
  assert.equal(lost.length, 1, "the other press is refused");
  assert.equal(lost[0].reason.status, 409);
  assert.match(lost[0].reason.message, /not queued/i);
  const call = await siteA.ask("call", { callId });
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.ok((await siteA.changes(0)).version >= won[0].value.version);
});

test("a Center restart from the same file keeps the call and finishes the journey", async (t) => {
  const env = await startCenter(t);
  let remote = env.makeRemote();
  await seed(remote, seedRecords());
  await remote.submit({
    id: "evt-inbound-1",
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12025550112",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const queued = callFromState(
    await remote.ask("state", { viewer: { role: "admin" }, light: true }),
  );
  const callId = queued.id;
  await remote.submit({
    id: "evt-answer",
    type: "call.answerQueued",
    agentId: "agt_maya",
    callId,
  });
  assert.equal((await remote.ask("call", { callId })).state, "agent_ringing");

  // Let any deferred sender wake finish before measuring the stored version.
  await env.local.senderIdle();
  const versionBeforeRestart = (await remote.changes(0)).version;
  await env.restart();
  remote = env.makeRemote();
  assert.equal((await remote.changes(0)).version, versionBeforeRestart);
  let call = await remote.ask("call", { callId });
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(
    (await remote.submit({ id: "evt-bootstrap-again", type: "app.bootstrap", records: seedRecords() }))
      .result.imported,
    false,
  );

  await remote.submit({
    id: "evt-agent-answered",
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "agent-cc-1",
    options: { machine: false, requireAcceptance: false },
  });
  await remote.submit({
    id: "evt-bridged",
    type: "call.onBridged",
    sessionId: callId,
  });
  call = await remote.ask("call", { callId });
  assert.equal(call.state, "bridged");
  assert.ok(call.connected_at);

  await remote.submit({ id: "evt-hold", type: "call.hold", callId });
  assert.ok(["pending", "confirmed"].includes((await remote.ask("call", { callId })).control_state.hold));
  await remote.submit({
    id: "evt-hold-ok",
    type: "call.confirmControl",
    callId,
    control: "hold",
    ok: true,
  });
  await env.restart();
  remote = env.makeRemote();
  assert.equal((await remote.ask("call", { callId })).state, "held");
  await remote.submit({ id: "evt-unhold", type: "call.unhold", callId });
  await remote.submit({
    id: "evt-unhold-ok",
    type: "call.confirmControl",
    callId,
    control: "unhold",
    ok: true,
  });
  assert.equal((await remote.ask("call", { callId })).state, "bridged");

  await remote.submit({
    id: "evt-hangup",
    type: "call.hangup",
    callId,
    options: { actor: "staff" },
  });
  assert.equal((await remote.ask("call", { callId })).state, "ended");
  assert.equal((await remote.ask("agent", { agentId: "agt_maya" })).status, "Busy");
  await remote.submit({
    id: "evt-dispose",
    type: "call.dispose",
    callId,
    disposition: "Resolved",
    notes: "synthetic journey",
  });
  const disposed = await remote.ask("call", { callId });
  assert.equal(disposed.state, "ended");
  assert.equal(disposed.disposition, "Resolved");
  assert.equal(
    (await remote.ask("state", { viewer: { role: "admin" }, light: true })).snapshot.calls.length,
    0,
    "a disposed call leaves live state and moves to history",
  );
  const history = await remote.ask("snapshotWithHistory");
  assert.equal(history.calls.length, 1);
  assert.equal(history.calls[0].id, callId);
  assert.equal(history.calls[0].disposition, "Resolved");
  assert.equal((await remote.ask("agent", { agentId: "agt_maya" })).status, "Available");
});

test("function /changes carries its switches and version; site refuses pressing when they differ", async (t) => {
  const centerSwitches = { personLogin: false, transfers: true, busyLines: false, supervision: false, callbacks: false };
  const siteSwitches = { personLogin: false, transfers: false, busyLines: false, supervision: false, callbacks: false };
  const env = await startCenter(t, { switches: centerSwitches });
  const site = env.makeRemote({ switches: siteSwitches });
  await seed(site, seedRecords());
  const away = await site.submit({
    id: "evt-status-break",
    type: "call.setAgentStatus",
    agentId: "agt_maya",
    status: "Break",
  });
  const changes = await site.changes(0);
  assert.equal(changes.version, away.version);
  assert.equal(changes.changed, true);
  assert.deepEqual(changes.switches, centerSwitches);

  const state = await site.ask("state", { viewer: { role: "admin" }, light: true });
  assert.deepEqual(state.switches, centerSwitches);
  assert.ok(state.switchMismatch, "a state answer carries the site/function mismatch");
  assert.match(state.switchMismatch.message, /transfers is off on this page and on in the call service/);

  let pressCalls = 0;
  const guarded = env.makeRemote({
    switches: siteSwitches,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/press")) pressCalls += 1;
      return fetch(url, init);
    },
  });
  await assert.rejects(
    guarded.press({
      viewer: { role: "admin", agentId: "agt_maya" },
      action: "call:own",
      agentId: "agt_maya",
      event: {
        id: "evt-press-blocked",
        type: "agent.status",
        agentId: "agt_maya",
        status: "Away",
      },
    }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "CENTER_SWITCH_MISMATCH");
      assert.match(error.message, /set up differently/);
      assert.match(error.message, /transfers/);
      return true;
    },
  );
  assert.equal(pressCalls, 0, "no press request reaches the Center while switches differ");
  assert.equal((await site.ask("agent", { agentId: "agt_maya" })).status, "Break");
  assert.equal((await site.changes(0)).version, away.version, "a refused press changes nothing");

  const matching = env.makeRemote({ switches: centerSwitches });
  const matchingState = await matching.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(matchingState.switchMismatch, null);
  const pressed = await matching.press({
    viewer: { role: "admin", agentId: "agt_maya" },
    action: "call:own",
    agentId: "agt_maya",
    event: {
      id: "evt-press-allowed",
      type: "agent.status",
      agentId: "agt_maya",
      status: "Away",
    },
  });
  assert.equal(pressed.ok, true, JSON.stringify(pressed));
  assert.equal((await matching.ask("agent", { agentId: "agt_maya" })).status, "Away");
});

test("remote subscribe watches changes and stops when unsubscribed", async (t) => {
  const env = await startCenter(t);
  const remote = env.makeRemote({ pollMs: 10 });
  const seeded = await seed(remote, seedRecords());
  const versions = [];
  const stop = remote.subscribe((change) => versions.push(change));
  await sleep(60);
  versions.length = 0;
  const saved = await remote.submit({
    id: "evt-status",
    type: "call.setAgentStatus",
    agentId: "agt_maya",
    status: "Break",
  });
  assert.equal(saved.version, seeded.version + 1);
  await waitFor(() => versions.some((item) => item.version === saved.version));
  assert.equal(versions.at(-1).type, "call.setAgentStatus");
  stop();
  const count = versions.length;
  await remote.submit({
    id: "evt-status-2",
    type: "call.setAgentStatus",
    agentId: "agt_maya",
    status: "Available",
  });
  await sleep(60);
  assert.equal(versions.length, count, "no polling after unsubscribe");
});
