// Points 3 and 4 of connect-3: each page GET is one Center question with the
// live session check inside it, an unchanged refresh answers only "nothing
// since version N", removed access gets 401 even with a matching version, and
// finished calls do not grow live state and come by page.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { POST as signOutPOST } from "../app/api/auth/sign-out/route.js";
import { GET as stateGET } from "../app/api/state/route.js";
import { GET as finishedGET } from "../app/api/calls/finished/route.js";
import { GET as callbacksGET } from "../app/api/callbacks/route.js";
import { GET as setupGET } from "../app/api/telnyx/setup/route.js";
import { GET as peopleGET, POST as peoplePOST } from "../app/api/people/route.js";
import { closeApp, ensureApp, openApp, readyApp } from "../lib/center/app.mjs";
import { sql } from "../lib/db.mjs";
import { SqliteHistoryStore } from "../lib/history/store.mjs";
import { resetPeopleForTests } from "../lib/people.mjs";
import { resetRuntimeForTests } from "./helpers/center-harness.mjs";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "page-questions-setup-pass";
const ADMIN_PASSWORD = "page-questions-admin-pass";
const AGENT_PASSWORD = "page-questions-agent-pass";
const saved = {
  personLogin: process.env.CC_PERSON_LOGIN,
  sessionSecret: process.env.CC_SESSION_SECRET,
  operatorPassword: process.env.CC_OPERATOR_PASSWORD,
  centerUrl: process.env.CENTER_URL,
  centerSecret: process.env.CENTER_SECRET,
  apiKey: process.env.TELNYX_API_KEY,
  publicKey: process.env.TELNYX_PUBLIC_KEY,
};

after(async () => {
  resetPeopleForTests();
  await closeApp();
  for (const [key, value] of [
    ["CC_PERSON_LOGIN", saved.personLogin],
    ["CC_SESSION_SECRET", saved.sessionSecret],
    ["CC_OPERATOR_PASSWORD", saved.operatorPassword],
    ["CENTER_URL", saved.centerUrl],
    ["CENTER_SECRET", saved.centerSecret],
    ["TELNYX_API_KEY", saved.apiKey],
    ["TELNYX_PUBLIC_KEY", saved.publicKey],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(async () => {
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "page-questions-session-secret";
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
  delete process.env.CENTER_URL;
  delete process.env.CENTER_SECRET;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  await resetRuntimeForTests();
  resetPeopleForTests();
});

function req(path, { method = "GET", cookie, body, headers: extraHeaders = {} } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    [PAGE_VERSION_HEADER]: pageVersion(),
    ...extraHeaders,
  };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

async function createAdmin(username = "page.questions.admin") {
  const response = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: SETUP_PASSWORD,
        username,
        display_name: "Page Questions Admin",
        password: ADMIN_PASSWORD,
      },
    }),
  );
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  // Let startup housekeeping (retention submit, demo seeding) finish so the
  // state measured by the test is the quiet steady state a page sees.
  await readyApp();
  return { cookie: cookieFrom(response), person: data.person };
}

async function addAndJoin(adminCookie, { username, role, staffId, password }) {
  const created = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: adminCookie,
      body: {
        kind: "create",
        username,
        display_name: username,
        role,
        staff_id: staffId,
      },
    }),
  );
  const createdBody = await created.json();
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const person = createdBody.people.find((row) => row.username === username);
  const signIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username, password: createdBody.temp_password },
    }),
  );
  assert.equal(signIn.status, 200, JSON.stringify(await signIn.clone().json()));
  const cookie = cookieFrom(signIn);
  const changed = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie,
      body: { new_password: password },
    }),
  );
  assert.equal(changed.status, 200, JSON.stringify(await changed.clone().json()));
  return { cookie, person };
}

async function countQuestions(fn) {
  const app = await ensureApp();
  const original = app.ask;
  const asked = [];
  app.ask = async (name, args) => {
    asked.push(name);
    return original(name, args);
  };
  try {
    const result = await fn();
    return { result, asked };
  } finally {
    app.ask = original;
  }
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function sessionIdFromCookie(cookie) {
  const match = /(?:^|;\s*)cc_access_session=([^;]+)/.exec(cookie);
  assert.ok(match, "access cookie is set");
  const token = decodeURIComponent(match[1]);
  const parts = token.split(".");
  assert.equal(parts[0], "u1");
  return parts[1];
}

// Wait for startup housekeeping and the background history drain to finish so
// the version we read is the quiet steady state a page sees after loading.
async function settle() {
  await readyApp();
  const full = await openApp();
  for (let i = 0; i < 5; i += 1) {
    await full.historyWriter.runOnce();
    if ((await full.historyWriter.pendingCount()) === 0) break;
  }
}

test("each page GET is one Center question and an unchanged refresh is tiny", async (t) => {
  const firstAdmin = await createAdmin();
  const admin = await addAndJoin(firstAdmin.cookie, {
    username: "page.questions.admin.actor",
    role: "admin",
    staffId: "agt_maya",
    password: ADMIN_PASSWORD,
  });
  await settle();

  const pages = [
    ["state", "/api/state", stateGET, "state"],
    ["finished", "/api/calls/finished", finishedGET, "finishedState"],
    ["callbacks", "/api/callbacks", callbacksGET, "callbacks"],
    ["setup", "/api/telnyx/setup", setupGET, "state"],
    ["people", "/api/people", peopleGET, "people"],
  ];
  for (const [label, path, handler, expectedQuestion] of pages) {
    const { result, asked } = await countQuestions(() =>
      handler(req(path, { cookie: admin.cookie })),
    );
    assert.equal(result.status, 200, `${label} GET status`);
    assert.deepEqual(
      asked,
      [expectedQuestion],
      `${label} GET is one ${expectedQuestion} question, with the session check inside`,
    );
    const body = await result.json();
    if (label === "state") {
      assert.ok(body.version > 0);
      assert.equal(body.viewer.id, admin.person.id);
      assert.ok(body.snapshot);
      const fullBytes = jsonBytes(body);
      const since = body.version;

      // Refresh with nothing new: one tiny answer, one question.
      const headerRefresh = await countQuestions(() =>
        stateGET(
          req("/api/state", {
            cookie: admin.cookie,
            headers: { "x-cc-since": String(since) },
          }),
        ),
      );
      assert.equal(headerRefresh.result.status, 200);
      assert.deepEqual(headerRefresh.asked, ["state"]);
      const tiny = await headerRefresh.result.json();
      assert.equal(tiny.unchanged, true);
      assert.equal(tiny.version, since);
      assert.equal(tiny.message, `nothing since version ${since}`);
      assert.equal(tiny.snapshot, undefined);
      assert.equal(tiny.viewer.id, admin.person.id);
      const tinyBytes = jsonBytes(tiny);
      t.diagnostic(`state: full ${fullBytes} bytes, unchanged refresh ${tinyBytes} bytes`);
      // The tiny refresh still carries the signed-in viewer, which now includes
      // the role's permission list and role name; it stays far below the full state.
      assert.ok(
        tinyBytes < 768,
        `unchanged refresh is ${tinyBytes} bytes, full state is ${fullBytes} bytes`,
      );
      assert.ok(tinyBytes * 10 < fullBytes);
      assert.match(headerRefresh.result.headers.get("cache-control") ?? "", /no-store/);

      const queryRefresh = await countQuestions(() =>
        stateGET(
          req(`/api/state?since=${encodeURIComponent(since)}`, { cookie: admin.cookie }),
        ),
      );
      assert.equal(queryRefresh.result.status, 200);
      assert.deepEqual(queryRefresh.asked, ["state"]);
      const queryTiny = await queryRefresh.result.json();
      assert.equal(queryTiny.unchanged, true);
      assert.equal(queryTiny.message, `nothing since version ${since}`);
    }
  }

  // A real change makes the next refresh ask since the old version and get
  // the whole state again, still in one question.
  const before = await (
    await stateGET(req("/api/state", { cookie: admin.cookie }))
  ).json();
  const app = await ensureApp();
  const pressed = await app.press({
    sessionId: sessionIdFromCookie(admin.cookie),
    agentId: "agt_maya",
    limits: { bytes: 10 * 1024 * 1024, ms: 60000 },
    event: { type: "agent.status", agentId: "agt_maya", status: "Busy" },
  });
  assert.equal(pressed.ok, true, JSON.stringify(pressed));
  assert.equal(pressed.state.version, before.version + 1);
  const changed = await countQuestions(() =>
    stateGET(
      req("/api/state", {
        cookie: admin.cookie,
        headers: { "x-cc-since": String(before.version) },
      }),
    ),
  );
  assert.equal(changed.result.status, 200);
  assert.deepEqual(changed.asked, ["state"]);
  const changedBody = await changed.result.json();
  assert.equal(changedBody.unchanged, undefined);
  assert.equal(changedBody.version, before.version + 1);
  assert.ok(changedBody.snapshot);
});

test("removed or signed-out people get 401 on a matching-version refresh", async () => {
  const admin = await createAdmin();
  const agent = await addAndJoin(admin.cookie, {
    username: "page.questions.agent",
    role: "agent",
    staffId: "agt_maya",
    password: AGENT_PASSWORD,
  });
  await settle();

  // Works while signed in, and an unchanged refresh is one state question.
  const first = await stateGET(req("/api/state", { cookie: agent.cookie }));
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  const refresh = await stateGET(
    req("/api/state", {
      cookie: agent.cookie,
      headers: { "x-cc-since": String(firstBody.version) },
    }),
  );
  assert.equal(refresh.status, 200);
  assert.equal((await refresh.json()).unchanged, true);

  // A signed-out session is refused inside the question even when the
  // version matches, so no cached copy can answer on its behalf.
  const signOut = await signOutPOST(
    req("/api/auth/sign-out", { method: "POST", cookie: agent.cookie }),
  );
  assert.ok([200, 303].includes(signOut.status), `sign-out status ${signOut.status}`);
  await settle();
  const adminAfterSignOut = await (
    await stateGET(req("/api/state", { cookie: admin.cookie }))
  ).json();
  const revoked = await countQuestions(() =>
    stateGET(
      req("/api/state", {
        cookie: agent.cookie,
        headers: { "x-cc-since": String(adminAfterSignOut.version) },
      }),
    ),
  );
  assert.equal(revoked.result.status, 401);
  assert.equal((await revoked.result.json()).code, "SESSION_REVOKED");
  assert.deepEqual(revoked.asked, ["state"], "the live check happens in the same question");

  // Sign in again with the chosen password, then remove the person as admin.
  const reSignIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "page.questions.agent", password: AGENT_PASSWORD },
    }),
  );
  assert.equal(reSignIn.status, 200, JSON.stringify(await reSignIn.clone().json()));
  const againCookie = cookieFrom(reSignIn);
  const active = await stateGET(req("/api/state", { cookie: againCookie }));
  assert.equal(active.status, 200);

  const removal = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "remove", person_id: agent.person.id },
    }),
  );
  const removalBody = await removal.json();
  assert.equal(removal.status, 200, JSON.stringify(removalBody));
  await settle();

  const adminAfterRemoval = await (
    await stateGET(req("/api/state", { cookie: admin.cookie }))
  ).json();
  const matchingVersion = String(adminAfterRemoval.version);
  const refusedState = await countQuestions(() =>
    stateGET(
      req("/api/state", {
        cookie: againCookie,
        headers: { "x-cc-since": matchingVersion },
      }),
    ),
  );
  assert.equal(refusedState.result.status, 401);
  assert.equal((await refusedState.result.json()).code, "ACCESS_ENDED");
  assert.deepEqual(refusedState.asked, ["state"]);

  for (const [label, path, handler] of [
    ["finished", "/api/calls/finished", finishedGET],
    ["callbacks", "/api/callbacks", callbacksGET],
    ["setup", "/api/telnyx/setup", setupGET],
    ["people", "/api/people", peopleGET],
  ]) {
    const response = await handler(req(path, { cookie: againCookie }));
    assert.equal(response.status, 401, `${label} refuses removed person`);
    assert.equal((await response.json()).code, "ACCESS_ENDED", label);
  }
  // Repeated reads stay refused: nothing is cached in front of the session check.
  const repeated = await stateGET(req("/api/state", { cookie: againCookie }));
  assert.equal(repeated.status, 401);
  assert.equal((await repeated.json()).code, "ACCESS_ENDED");
});

function historyEntry(size, index) {
  const id = `call_size_${size}_${String(index).padStart(4, "0")}`;
  const createdAt = new Date(
    Date.UTC(2026, 11, 25, 10, 0, 0) - (index + 1) * 60000,
  ).toISOString();
  const call = {
    id,
    state: "ended",
    direction: "inbound",
    queue_id: "q_intake",
    skill: "intake",
    agent_id: index % 2 === 0 ? "agt_maya" : "agt_luis",
    contact_id: `con_size_${index % 10}`,
    caller_label: `Finished Caller ${index}`,
    caller_number: `+1415555${String(1000 + (index % 9000)).padStart(4, "0")}`,
    created_at: createdAt,
    queue_entered_at: createdAt,
    connected_at: createdAt,
    ended_at: createdAt,
    disposition: "Resolved",
  };
  return {
    id,
    call,
    legs: [
      {
        id: `leg_${id}`,
        work_item_id: id,
        call_control_id: `cc_${id}`,
        leg_role: "customer",
        state: "ended",
        endpoint_type: "pstn",
        endpoint_value: call.caller_number,
        created_at: createdAt,
        ended_at: createdAt,
      },
    ],
    finishedAt: Date.parse(createdAt),
  };
}

test("5, 200 and 2,000 finished calls do not grow live state and come by page", async (t) => {
  const admin = await createAdmin("page.questions.sizes");
  const store = new SqliteHistoryStore();
  const liveSizes = {};
  const pageSizes = {};

  for (const size of [5, 200, 2000]) {
    await sql("delete from call_history").catch(() => {});
    await sql("delete from call_history_legs").catch(() => {});
    const entries = [];
    for (let i = 0; i < size; i += 1) entries.push(historyEntry(size, i));
    await store.write(entries);

    const { result, asked } = await countQuestions(() =>
      stateGET(req("/api/state", { cookie: admin.cookie })),
    );
    assert.equal(result.status, 200, `state with ${size} finished calls`);
    assert.deepEqual(asked, ["state"]);
    const state = await result.json();
    liveSizes[size] = jsonBytes(state);
    assert.equal(
      state.snapshot.calls.some((call) => String(call.id).startsWith("call_size_")),
      false,
      `finished calls stay out of live state (${size})`,
    );
    assert.equal(
      state.snapshot.legs.some((leg) => String(leg.id).startsWith("leg_call_size_")),
      false,
    );
    assert.equal(state.snapshot.calls.length, 0, "no live calls were seeded");

    const firstPage = await countQuestions(() =>
      finishedGET(req("/api/calls/finished", { cookie: admin.cookie })),
    );
    assert.equal(firstPage.result.status, 200);
    assert.deepEqual(firstPage.asked, ["finishedState"]);
    const page = await firstPage.result.json();
    pageSizes[size] = jsonBytes(page);
    assert.equal(page.total, size);
    assert.equal(page.offset, 0);
    assert.equal(page.limit, 100);
    assert.equal(page.calls.length, Math.min(size, 100));
    assert.equal(page.legs.length, page.calls.length);
    assert.equal(page.hasMore, size > 100);
    assert.equal(page.nextOffset, size > 100 ? 100 : null);

    if (size === 5) {
      assert.deepEqual(
        page.calls.map((call) => call.id).sort(),
        entries.map((entry) => entry.id).sort(),
      );
    } else if (size === 200) {
      const second = await (
        await finishedGET(
          req("/api/calls/finished?offset=100&limit=100", { cookie: admin.cookie }),
        )
      ).json();
      assert.equal(second.calls.length, 100);
      assert.equal(second.total, 200);
      assert.equal(second.hasMore, false);
      assert.equal(second.nextOffset, null);
      const ids = new Set([...page.calls, ...second.calls].map((call) => call.id));
      assert.equal(ids.size, 200);
    } else {
      assert.equal(page.hasMore, true);
      assert.equal(page.nextOffset, 100);
      const tail = await (
        await finishedGET(
          req("/api/calls/finished?offset=1900&limit=100", { cookie: admin.cookie }),
        )
      ).json();
      assert.equal(tail.calls.length, 100);
      assert.equal(tail.total, 2000);
      assert.equal(tail.offset, 1900);
      assert.equal(tail.hasMore, false);
      assert.equal(tail.nextOffset, null);
      const overlap = tail.calls.some((call) =>
        page.calls.some((first) => first.id === call.id),
      );
      assert.equal(overlap, false);
    }
  }

  t.diagnostic(
    `finished calls: live state 5=${liveSizes[5]} B, 200=${liveSizes[200]} B, 2000=${liveSizes[2000]} B; ` +
      `first page 5=${pageSizes[5]} B, 200=${pageSizes[200]} B, 2000=${pageSizes[2000]} B`,
  );
  assert.equal(
    liveSizes[200],
    liveSizes[5],
    `live state must not grow: 5 -> ${liveSizes[5]} bytes, 200 -> ${liveSizes[200]} bytes`,
  );
  assert.equal(
    liveSizes[2000],
    liveSizes[5],
    `live state must not grow: 5 -> ${liveSizes[5]} bytes, 2000 -> ${liveSizes[2000]} bytes`,
  );
  assert.ok(
    pageSizes[200] >= pageSizes[5],
    "one finished page stays about the same size while the total grows",
  );
  assert.ok(
    pageSizes[2000] <= pageSizes[200] * 1.5,
    `a 100-call page is 5 -> ${pageSizes[5]}, 200 -> ${pageSizes[200]}, 2000 -> ${pageSizes[2000]}`,
  );
});
