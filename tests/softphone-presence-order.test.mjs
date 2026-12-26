import test from "node:test";
import assert from "node:assert/strict";
import {
  resetRuntimeForTests,
  ensureRuntime,
  getEngine,
  readCenterRecords,
  seedCenterRecords,
  setSoftphonePresence,
} from "./helpers/center-harness.mjs";
import { Presence } from "../lib/softphone-client/presence.mjs";

test("late presence update from the same page cannot replace a newer one (reorder repro)", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const engine = getEngine();
  // Same page: seq 2 (takeover, ready:true) is handled first, then seq 1
  // (ready:false mic:granted) arrives late from the Return-to-call click.
  const taken = await setSoftphonePresence("agt_maya", {
    tab: "tab-test",
    ready: true,
    mic: "granted",
    takeover: true,
    epoch: "page-1",
    seq: 2,
  });
  assert.equal(taken.active, true);
  assert.equal(engine.browserPresenceEligible("agt_maya"), true);

  const late = await setSoftphonePresence("agt_maya", {
    tab: "tab-test",
    ready: false,
    mic: "granted",
    epoch: "page-1",
    seq: 1,
  });
  assert.equal(late.active, true);
  assert.equal(engine.browserPresenceEligible("agt_maya"), true);
  assert.equal(engine.getBrowserPresence("agt_maya").ready, true);
  // The real call guard passes: Call is not refused with SOFTPHONE_NOT_READY.
  const outbound = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550182",
  });
  assert.ok(outbound.call?.id);
  await resetRuntimeForTests();
});

test("presence order rules: newer same-page updates apply, new page/takeover/old-format accepted", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const engine = getEngine();

  await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: true,
    mic: "granted",
    epoch: "page-a",
    seq: 5,
  });
  assert.equal(engine.getBrowserPresence("agt_maya").ready, true);

  // A newer update from the same page applies (for example a real disconnect).
  await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: false,
    mic: "granted",
    epoch: "page-a",
    seq: 6,
  });
  assert.equal(engine.getBrowserPresence("agt_maya").ready, false);

  // An old-format update (no epoch/seq) still works.
  await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: true,
    mic: "granted",
  });
  assert.equal(engine.getBrowserPresence("agt_maya").ready, true);

  // A new page (new epoch, even seq 1) is accepted and can take over.
  await setSoftphonePresence("agt_maya", {
    tab: "tab-b",
    ready: true,
    mic: "granted",
    takeover: true,
    epoch: "page-b",
    seq: 1,
  });
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-b");
  assert.equal(engine.getBrowserPresence("agt_maya").ready, true);

  // A takeover from another page is always accepted.
  await setSoftphonePresence("agt_maya", {
    tab: "tab-c",
    ready: true,
    mic: "granted",
    takeover: true,
    epoch: "page-c",
    seq: 1,
  });
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-c");

  // A stale release from the same page (seq 1) after a newer update (seq 2)
  // must not clear presence.
  await setSoftphonePresence("agt_maya", {
    tab: "tab-c",
    ready: true,
    mic: "granted",
    epoch: "page-c",
    seq: 2,
  });
  await setSoftphonePresence("agt_maya", {
    tab: "tab-c",
    ready: false,
    mic: "granted",
    release: true,
    epoch: "page-c",
    seq: 1,
  });
  assert.equal(engine.getBrowserPresence("agt_maya").ready, true);
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-c");
  await resetRuntimeForTests();
});

test("a late release from a previous page load cannot clear the reloaded page's presence", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const engine = getEngine();

  // The page before reload holds the phone (same tab id survives reload).
  await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: true,
    mic: "granted",
    epoch: "page-old",
    seq: 4,
  });
  // The reloaded page starts with a new epoch and registers as active.
  const fresh = await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: true,
    mic: "granted",
    epoch: "page-new",
    seq: 1,
  });
  assert.equal(fresh.active, true);
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-a");

  // The old page's pagehide release arrives late.
  const late = await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: false,
    mic: "granted",
    release: true,
    epoch: "page-old",
    seq: 5,
  });
  assert.equal(late.active, true);
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-a");
  assert.equal(engine.getBrowserPresence("agt_maya").ready, true);
  assert.equal(engine.getBrowserPresence("agt_maya").epoch, "page-new");

  // A second tab still sees the phone as held by the first tab.
  const second = await setSoftphonePresence("agt_maya", {
    tab: "tab-b",
    ready: false,
    mic: "prompt",
    epoch: "page-b",
    seq: 1,
  });
  assert.equal(second.active, false);
  assert.equal(second.reason, "other_tab");
  await resetRuntimeForTests();
});

test("a release keeps the tab for a short grace so a second tab does not steal the call during a reload", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const engine = getEngine();

  await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: true,
    mic: "granted",
    epoch: "page-1",
    seq: 3,
  });
  const released = await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: false,
    mic: "granted",
    release: true,
    epoch: "page-1",
    seq: 4,
  });
  assert.equal(released.active, true);
  assert.equal(released.released, true);
  const afterRelease = engine.getBrowserPresence("agt_maya");
  assert.equal(afterRelease.tab, "tab-a");
  assert.equal(afterRelease.ready, false);

  // A second tab opening right after the release sees another tab, so it
  // cannot take over the call while the first tab is reloading.
  const second = await setSoftphonePresence("agt_maya", {
    tab: "tab-b",
    ready: true,
    mic: "granted",
    epoch: "page-2",
    seq: 1,
  });
  assert.equal(second.active, false);
  assert.equal(second.reason, "other_tab");
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-a");

  // The same tab reloading (new page epoch) takes its own place back.
  const reloaded = await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: true,
    mic: "granted",
    epoch: "page-3",
    seq: 1,
  });
  assert.equal(reloaded.active, true);
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-a");
  assert.equal(engine.getBrowserPresence("agt_maya").ready, true);

  // Once the grace window has passed, a different tab can claim the phone
  // without takeover.
  await setSoftphonePresence("agt_maya", {
    tab: "tab-a",
    ready: false,
    mic: "granted",
    release: true,
    epoch: "page-3",
    seq: 2,
  });
  const records = await readCenterRecords();
  const releasedRecord = records["presence:agt_maya"];
  const staleAt = Date.now() - 61000;
  await seedCenterRecords({
    "presence:agt_maya": {
      ...releasedRecord,
      last_seen_ms: staleAt,
      updated_at: new Date(staleAt).toISOString(),
    },
  });
  const later = await setSoftphonePresence("agt_maya", {
    tab: "tab-b",
    ready: true,
    mic: "granted",
    epoch: "page-4",
    seq: 1,
  });
  assert.equal(later.active, true);
  assert.equal(engine.getBrowserPresence("agt_maya").tab, "tab-b");
  await resetRuntimeForTests();
});

test("Presence client stamps each send with one page epoch and increasing seq", async () => {
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push(JSON.parse(init.body));
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ active: true }) });
  };
  const presence = new Presence({
    fetchImpl,
    tabId: "tab-1",
    agentId: "agt_maya",
    setTimer: () => 1,
    clearTimer: () => {},
  });
  const epoch = presence.epoch;
  assert.equal(typeof epoch, "string");
  assert.ok(epoch.length > 0 && epoch.length <= 120);
  await presence.start({ ready: false, mic: "prompt" });
  await presence.update({ ready: true, mic: "granted" });
  await presence.resend();
  await presence.takeOver();
  await presence.release();
  assert.ok(calls.length >= 5);
  for (const body of calls) {
    assert.equal(body.epoch, epoch);
    assert.equal(Number.isInteger(body.seq), true);
  }
  for (let i = 1; i < calls.length; i += 1) {
    assert.ok(calls[i].seq > calls[i - 1].seq, "seq increases on every send");
  }
  assert.equal(calls.at(-1).release, true);
});
