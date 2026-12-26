import test from "node:test";
import assert from "node:assert/strict";
import {
  ensureRuntime,
  getEngine,
  getFinishedStateForViewer,
  getPublicState,
  getPublicStateForViewer,
  liveSnapshot,
  resetRuntimeForTests,
  seedCenterRecords,
  seedHistory,
} from "./helpers/center-harness.mjs";
import { signedInCookie } from "./helpers/person.mjs";
import {
  fetchFinishedScope,
  finished,
  liveCall,
  mergeSnapshotWithFinished,
  needsWrap,
} from "../lib/ui-state.mjs";
import { GET as finishedGET } from "../app/api/calls/finished/route.js";
import { GET as callbacksGET } from "../app/api/callbacks/route.js";

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const DAY = 86400 * 1000;

function makeCall(id, overrides = {}) {
  return {
    id,
    caller_number: "+14155550181",
    caller_label: "Jordan Alvarez",
    contact_id: "con_jordan",
    state: "ended",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    skill: "intake",
    created_at: iso(2 * DAY),
    connected_at: iso(2 * DAY - 1000),
    ended_at: iso(2 * DAY - 5000),
    disposition: "Resolved",
    ...overrides,
  };
}

function makeLeg(id, callId, overrides = {}) {
  return {
    id,
    work_item_id: callId,
    call_control_id: "cc-" + id,
    leg_role: "customer",
    state: "ended",
    ...overrides,
  };
}

async function seedMany() {
  await resetRuntimeForTests();
  await ensureRuntime();
  const calls = [];
  const legs = [];
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  for (let i = 0; i < 340; i += 1) {
    const id = `call_fin_${String(i).padStart(3, "0")}`;
    const isToday = i < 3;
    const createdAt = isToday
      ? new Date(Math.max(todayStart.getTime() + 1000, Date.now() - (i + 1) * 60000)).toISOString()
      : iso((i + 1) * DAY);
    calls.push(
      makeCall(id, {
        created_at: createdAt,
        connected_at: createdAt,
        ended_at: createdAt,
        agent_id: i % 4 === 0 ? "agt_luis" : "agt_maya",
        contact_id: i % 5 === 0 ? "con_other" : "con_jordan",
      }),
    );
    legs.push(makeLeg(`leg_fin_${i}`, id));
  }
  const open = makeCall("call_open", {
    state: "bridged",
    disposition: null,
    created_at: iso(60000),
    connected_at: iso(30000),
    ended_at: null,
  });
  const wrap = makeCall("call_wrap", {
    state: "ended",
    disposition: null,
    created_at: iso(120000),
    connected_at: iso(110000),
    ended_at: iso(90000),
  });
  const transferredWrap = makeCall("call_transferred_wrap", {
    state: "transferred",
    disposition: null,
    created_at: iso(130000),
    connected_at: iso(120000),
    ended_at: iso(100000),
  });
  const unansweredEnded = makeCall("call_unanswered", {
    state: "ended",
    disposition: null,
    // Keep this fixture inside today even when the test runs just after midnight.
    created_at: new Date(Math.max(todayStart.getTime(), Date.now() - 140000)).toISOString(),
    connected_at: null,
    ended_at: iso(135000),
  });
  calls.push(open, wrap, transferredWrap, unansweredEnded);
  legs.push(
    makeLeg("leg_open", open.id, { state: "connected" }),
    makeLeg("leg_wrap", wrap.id),
    makeLeg("leg_transferred_wrap", transferredWrap.id),
    makeLeg("leg_unanswered", unansweredEnded.id),
  );
  const callbacks = [
    { id: "cb_pending", phone: "+14155550182", name: "Pat", status: "pending", created_at: iso(50000), agent_id: "agt_maya" },
    { id: "cb_calling", phone: "+14155550183", name: "Sam", status: "calling", created_at: iso(40000), agent_id: "agt_maya" },
    { id: "cb_completed", phone: "+14155550184", name: "Lee", status: "completed", created_at: iso(30000), agent_id: "agt_maya" },
    { id: "cb_cancelled", phone: "+14155550185", name: "Kim", status: "cancelled", created_at: iso(20000), agent_id: "agt_maya" },
    { id: "cb_failed", phone: "+14155550186", name: "Ash", status: "failed", created_at: iso(10000), agent_id: "agt_maya" },
  ];
  const liveIds = new Set([open.id, wrap.id, transferredWrap.id]);
  const liveCalls = calls.filter((call) => liveIds.has(call.id));
  const liveLegs = legs.filter((leg) => liveIds.has(leg.work_item_id));
  const finishedCalls = calls.filter((call) => !liveIds.has(call.id));
  const finishedLegs = legs.filter((leg) => !liveIds.has(leg.work_item_id));
  const records = {};
  for (const call of liveCalls) records[`call:${call.id}`] = call;
  for (const leg of liveLegs) records[`leg:${leg.id}`] = leg;
  for (const callback of callbacks) records[`callback:${callback.id}`] = callback;
  await seedCenterRecords(records);
  await seedHistory(
    finishedCalls.map((call) => ({
      id: call.id,
      call,
      legs: finishedLegs.filter((leg) => leg.work_item_id === call.id),
      finishedAt: Date.parse(call.ended_at || call.created_at),
    })),
  );
  return { calls, legs, callbacks, todayStart };
}

test("live snapshot keeps only calls still on the desk, their legs, and open callbacks", () => {
  const snap = {
    agents: [],
    queues: [],
    contacts: [],
    routes: [],
    dispositions: [],
    calls: [
      { id: "open", state: "bridged" },
      { id: "queued", state: "queued" },
      { id: "wrap", state: "ended", connected_at: iso(1000), disposition: null },
      { id: "done", state: "ended", connected_at: iso(2000), disposition: "Resolved" },
      { id: "unanswered", state: "ended", connected_at: null, disposition: null },
      { id: "xfer-wrap", state: "transferred", disposition: null },
    ],
    legs: [
      { id: "l1", work_item_id: "open" },
      { id: "l2", work_item_id: "done" },
      { id: "l3", work_item_id: "wrap" },
    ],
    callbacks: [
      { id: "c1", status: "pending" },
      { id: "c2", status: "calling" },
      { id: "c3", status: "completed" },
      { id: "c4", status: "cancelled" },
      { id: "c5", status: "failed" },
    ],
  };
  assert.equal(finished(snap.calls[3]), true);
  assert.equal(needsWrap(snap.calls[2]), true);
  assert.equal(liveCall(snap.calls[3]), false);
  assert.equal(liveCall(snap.calls[2]), true);
  const live = liveSnapshot(snap);
  assert.deepEqual(live.calls.map((call) => call.id), ["open", "queued", "wrap", "xfer-wrap"]);
  assert.deepEqual(live.legs.map((leg) => leg.id), ["l1", "l3"]);
  assert.deepEqual(live.callbacks.map((cb) => cb.id), ["c1", "c2", "c5"]);
});

test("340 finished calls stay out of live state, while the finished endpoint scopes them", async () => {
  try {
    const { todayStart } = await seedMany();
    const live = await getPublicState();
    const liveIds = live.snapshot.calls.map((call) => call.id);
    assert.deepEqual(liveIds, ["call_open", "call_wrap", "call_transferred_wrap"]);
    assert.equal(liveIds.some((id) => id.startsWith("call_fin_")), false);
    assert.equal(live.snapshot.legs.some((leg) => leg.id.startsWith("leg_fin_")), false);
    assert.deepEqual(live.snapshot.callbacks.map((cb) => cb.id), [
      "cb_failed",
      "cb_calling",
      "cb_pending",
    ]);
    assert.ok(
      JSON.stringify(live.snapshot).length < 40 * 1024,
      `live snapshot is ${JSON.stringify(live.snapshot).length} bytes`,
    );

    const admin = { role: "admin", kind: "operator" };
    const all = await getFinishedStateForViewer(admin);
    assert.equal(all.calls.length, 341);
    assert.equal(all.calls.some((call) => call.id === "call_open"), false);
    assert.equal(all.calls.some((call) => call.id === "call_wrap"), false);
    assert.equal(all.calls.some((call) => call.id === "call_transferred_wrap"), false);
    assert.equal(all.calls.some((call) => call.id === "call_unanswered"), true);
    assert.equal(all.legs.length, 341);
    assert.deepEqual(all.callbacks.map((cb) => cb.id), [
      "cb_cancelled",
      "cb_completed",
    ]);
    assert.equal(all.closedCallbacksCount, 2);

    const main = await getFinishedStateForViewer(admin, {
      since: todayStart.toISOString(),
    });
    assert.equal(main.calls.length, 6, "newest 6 overall");
    assert.equal(
      main.calls.filter((call) => Date.parse(call.created_at) >= todayStart.getTime()).length,
      4,
      "today's calls (3 seeded today plus the unanswered ended call)",
    );
    assert.equal(
      main.calls.filter((call) => Date.parse(call.created_at) < todayStart.getTime()).length,
      2,
      "newest 6 may predate today",
    );
    assert.equal(main.legs.length, 6);
    assert.equal(main.closedCallbacksCount, 2);
    assert.deepEqual(main.callbacks.map((cb) => cb.id), [
      "cb_cancelled",
      "cb_completed",
    ]);

    const byContact = await getFinishedStateForViewer(admin, { contact: "con_other" });
    assert.ok(byContact.calls.length > 0);
    assert.ok(byContact.calls.every((call) => call.contact_id === "con_other"));
    assert.deepEqual(byContact.callbacks, []);
    assert.equal(byContact.closedCallbacksCount, 0);
    assert.ok(byContact.calls.every((call) => all.calls.some((item) => item.id === call.id)));
    assert.equal(byContact.legs.length, byContact.calls.length);

    const maya = await getFinishedStateForViewer({
      role: "agent",
      agentId: "agt_maya",
      id: "u_maya",
      kind: "user",
    });
    assert.ok(maya.calls.length > 0);
    assert.equal(maya.calls.some((call) => call.agent_id === "agt_luis"), false);
    assert.equal(maya.calls.length, all.calls.filter((call) => call.agent_id === "agt_maya").length);
    const mayaContact = await getFinishedStateForViewer(
      { role: "agent", agentId: "agt_maya", id: "u_maya", kind: "user" },
      { contact: "con_other" },
    );
    assert.ok(mayaContact.calls.every((call) => call.agent_id === "agt_maya"));
    const unknown = await getFinishedStateForViewer({ role: "mystery" });
    assert.deepEqual(unknown.calls, []);
    assert.deepEqual(unknown.callbacks, []);
  } finally {
    await resetRuntimeForTests();
  }
});

test("finished endpoint returns only today's calls when more than six are today", async () => {
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const calls = [];
    for (let i = 0; i < 8; i += 1) {
      calls.push(
        makeCall(`call_today_${i}`, {
          created_at: new Date(Math.max(todayStart.getTime() + 500, Date.now() - (i + 1) * 1000)).toISOString(),
        }),
      );
    }
    for (let i = 0; i < 2; i += 1) {
      calls.push(makeCall(`call_old_${i}`, { created_at: iso((i + 2) * DAY) }));
    }
    await seedHistory(
      calls.map((call) => ({
        id: call.id,
        call,
        legs: [makeLeg(`leg_${call.id}`, call.id)],
        finishedAt: Date.parse(call.ended_at || call.created_at),
      })),
    );
    const main = await getFinishedStateForViewer(
      { role: "admin", kind: "operator" },
      { since: todayStart.toISOString() },
    );
    assert.equal(main.calls.length, 8);
    assert.ok(main.calls.every((call) => call.id.startsWith("call_today_")));
  } finally {
    await resetRuntimeForTests();
  }
});

test("since scope limits closed callbacks to recent rows and sends the total count", async () => {
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const callbacks = [
      {
        id: "cb_old_maya",
        phone: "+14155550191",
        name: "Old",
        status: "cancelled",
        agent_id: "agt_maya",
        created_at: iso(2 * DAY),
        ended_at: iso(2 * DAY - 1000),
        updated_at: iso(2 * DAY - 1000),
      },
      {
        id: "cb_closed_today_old_created",
        phone: "+14155550192",
        name: "Closed today",
        status: "completed",
        agent_id: "agt_maya",
        created_at: iso(2 * DAY),
        // Closed today even when the test runs just after midnight.
        ended_at: new Date(Math.max(todayStart.getTime(), Date.now() - 60000)).toISOString(),
        updated_at: new Date(Math.max(todayStart.getTime(), Date.now() - 60000)).toISOString(),
      },
      {
        id: "cb_created_today",
        phone: "+14155550193",
        name: "Created today",
        status: "failed",
        agent_id: "agt_maya",
        created_at: new Date(todayStart.getTime() + 1000).toISOString(),
        ended_at: new Date(todayStart.getTime() + 2000).toISOString(),
        updated_at: new Date(todayStart.getTime() + 2000).toISOString(),
      },
      {
        id: "cb_old_luis",
        phone: "+14155550194",
        name: "Luis old",
        status: "completed",
        agent_id: "agt_luis",
        created_at: iso(2 * DAY),
        ended_at: iso(2 * DAY - 500),
        updated_at: iso(2 * DAY - 500),
      },
      {
        id: "cb_open",
        phone: "+14155550195",
        name: "Open",
        status: "pending",
        agent_id: "agt_maya",
        created_at: iso(10000),
      },
    ];
    await seedCenterRecords(
      Object.fromEntries(callbacks.map((callback) => [`callback:${callback.id}`, callback])),
    );
    const admin = { role: "admin", kind: "operator" };
    const since = todayStart.toISOString();
    const main = await getFinishedStateForViewer(admin, { since });
    assert.deepEqual(main.callbacks.map((cb) => cb.id).sort(), [
      "cb_closed_today_old_created",
    ]);
    assert.equal(main.closedCallbacksCount, 3, "all closed callbacks visible to admin");
    const maya = await getFinishedStateForViewer(
      { role: "agent", agentId: "agt_maya", id: "u_maya", kind: "user" },
      { since },
    );
    assert.deepEqual(maya.callbacks.map((cb) => cb.id).sort(), [
      "cb_closed_today_old_created",
    ]);
    assert.equal(maya.closedCallbacksCount, 2, "closed callbacks scoped to Maya");
    // A failed callback stays open on the desk (retryable), not in finished.
    const live = await getPublicStateForViewer(admin);
    assert.ok(live.snapshot.callbacks.some((cb) => cb.id === "cb_created_today"));
    const contact = await getFinishedStateForViewer(admin, { contact: "con_jordan" });
    assert.deepEqual(contact.callbacks, []);
    assert.equal(contact.closedCallbacksCount, 0);
  } finally {
    await resetRuntimeForTests();
  }
});

test("fetchFinishedScope retries once after a pause and reports failure", async () => {
  const waits = [];
  let calls = 0;
  const ok = await fetchFinishedScope("/api/calls/finished", {
    request: async () => {
      calls += 1;
      if (calls === 1) throw new Error("down");
      return { calls: [], legs: [], callbacks: [], closedCallbacksCount: 2 };
    },
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  assert.deepEqual(waits, [1000]);
  assert.equal(calls, 2);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.closedCallbacksCount, 2);

  const waits2 = [];
  let calls2 = 0;
  const bad = await fetchFinishedScope("/api/calls/finished", {
    request: async () => {
      calls2 += 1;
      throw new Error("down");
    },
    wait: async (ms) => {
      waits2.push(ms);
    },
  });
  assert.deepEqual(waits2, [1000]);
  assert.equal(calls2, 2);
  assert.equal(bad.ok, false);
  assert.equal(bad.data, undefined);
});

test("finished endpoint route: scoped JSON, invalid since 400, signed out 401, callbacks include closed", async () => {
  const previous = process.env.CC_OPERATOR_PASSWORD;
  try {
    await seedMany();
    const cookie = await signedInCookie({
      username: "state.payload.admin",
      role: "admin",
      staffId: "agt_maya",
    });
    const authed = (url) => new Request(url, { headers: { cookie } });
    const ok = await finishedGET(authed("http://localhost/api/calls/finished"));
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(Array.isArray(body.calls), true);
    // Finished calls arrive one page at a time; the default page is 100.
    assert.equal(body.calls.length, 100);
    assert.equal(body.total, 341);
    assert.equal(body.limit, 100);
    assert.equal(body.offset, 0);
    assert.equal(body.hasMore, true);
    assert.equal(body.nextOffset, 100);
    assert.equal(body.closedCallbacksCount, 2);

    const second = await finishedGET(
      authed("http://localhost/api/calls/finished?offset=100&limit=100"),
    );
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.calls.length, 100);
    assert.equal(secondBody.total, 341);
    assert.equal(secondBody.offset, 100);
    assert.equal(secondBody.nextOffset, 200);
    assert.equal(secondBody.legs.length, 100);
    const third = await finishedGET(
      authed("http://localhost/api/calls/finished?offset=200&limit=100"),
    );
    const thirdBody = await third.json();
    assert.equal(thirdBody.calls.length, 100);
    assert.equal(thirdBody.hasMore, true);
    assert.equal(thirdBody.nextOffset, 300);
    const tail = await finishedGET(
      authed("http://localhost/api/calls/finished?offset=300&limit=100"),
    );
    const tailBody = await tail.json();
    assert.equal(tailBody.calls.length, 41);
    assert.equal(tailBody.hasMore, false);
    assert.equal(tailBody.nextOffset, null);
    assert.equal(
      new Set(
        [...body.calls, ...secondBody.calls, ...thirdBody.calls, ...tailBody.calls].map(
          (call) => call.id,
        ),
      ).size,
      341,
    );

    const bad = await finishedGET(
      authed("http://localhost/api/calls/finished?since=not-a-time"),
    );
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, "INVALID_SINCE");

    const listed = await callbacksGET(authed("http://localhost/api/callbacks"));
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.deepEqual(
      listedBody.callbacks.map((cb) => cb.id),
      ["cb_failed", "cb_cancelled", "cb_completed", "cb_calling", "cb_pending"],
    );

    process.env.CC_OPERATOR_PASSWORD = "state-payload-operator-password";
    const denied = await finishedGET(
      new Request("http://localhost/api/calls/finished", {
        headers: { host: "127.0.0.1:3100" },
      }),
    );
    assert.equal(denied.status, 401);
    const deniedCallbacks = await callbacksGET(
      new Request("http://localhost/api/callbacks", {
        headers: { host: "127.0.0.1:3100" },
      }),
    );
    assert.equal(deniedCallbacks.status, 401);
  } finally {
    if (previous === undefined) delete process.env.CC_OPERATOR_PASSWORD;
    else process.env.CC_OPERATOR_PASSWORD = previous;
    await resetRuntimeForTests();
  }
});

test("mergeSnapshotWithFinished keeps live rows first and orders calls/callbacks newest first", () => {
  const live = {
    calls: [{ id: "live1", created_at: iso(1000) }],
    legs: [{ id: "leg_live1", work_item_id: "live1" }],
    callbacks: [{ id: "cb_open", created_at: iso(500) }],
  };
  const finished = {
    calls: [
      { id: "live1", created_at: iso(999), state: "ended" },
      { id: "old1", created_at: iso(5000) },
      { id: "new1", created_at: iso(100) },
    ],
    legs: [
      { id: "leg_live1", work_item_id: "live1" },
      { id: "leg_old1", work_item_id: "old1" },
    ],
    callbacks: [
      { id: "cb_open", created_at: iso(1), status: "completed" },
      { id: "cb_closed", created_at: iso(200) },
    ],
  };
  const merged = mergeSnapshotWithFinished(live, [finished]);
  assert.deepEqual(merged.calls.map((call) => call.id), ["new1", "live1", "old1"]);
  assert.equal(merged.calls.find((call) => call.id === "live1").state, undefined);
  assert.deepEqual(merged.legs.map((leg) => leg.id), ["leg_live1", "leg_old1"]);
  assert.deepEqual(merged.callbacks.map((cb) => cb.id), ["cb_closed", "cb_open"]);
  assert.equal(merged.callbacks.find((cb) => cb.id === "cb_open").status, undefined);
});

test("setAgentStatus no longer returns an unused snapshot", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const result = getEngine().setAgentStatus("agt_maya", "Available");
    assert.ok(result.agent);
    assert.equal(Object.hasOwn(result, "snapshot"), false);
  } finally {
    await resetRuntimeForTests();
  }
});
