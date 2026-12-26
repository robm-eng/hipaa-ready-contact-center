import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "CC_FEATURE_AI_ASSISTANTS",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { GET: menusGET, POST: menusPOST } = await import("../app/api/menus/route.js");
const { POST: routingPOST } = await import("../app/api/routing/route.js");
const { GET: stateGET } = await import("../app/api/state/route.js");
const { GET: eventsGET } = await import("../app/api/events/route.js");
const { publish } = await import("../lib/events.mjs");
const { PAGE_VERSION_HEADER, pageVersion } = await import("../lib/page-version.mjs");

const NUMBER = "+12028675300";
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();

const CLEAN = {
  greeting: "Thank you for calling Northline Clinic.",
  keys: [
    {
      digit: "1",
      words: "to speak with someone",
      when: "first",
      ending: { kind: "line", lineId: "q_intake" },
    },
    {
      digit: "2",
      words: "for referral coordination",
      when: "later",
      ending: { kind: "line", lineId: "q_referral" },
    },
    {
      digit: "4",
      words: "to request a callback",
      when: "later",
      ending: { kind: "callback", lineId: "q_intake" },
    },
  ],
  silence: { lineId: "q_intake" },
};

const WOMBAT = {
  greeting: "Thank you for calling Wombat Clinic.",
  keys: [
    {
      digit: "1",
      words: "for wombat intake",
      when: "first",
      ending: { kind: "line", lineId: "q_intake" },
    },
    {
      digit: "5",
      words: "for our wombat address",
      when: "later",
      ending: { kind: "message", text: "We are at 12 Wombat Street. Goodbye." },
    },
  ],
  silence: { lineId: "q_intake" },
};

function cleanWith(overrides = {}) {
  return { ...JSON.parse(JSON.stringify(CLEAN)), ...overrides };
}

function req(url, { method = "GET", cookie, body } = {}) {
  const headers = {
    host: new URL(url).host,
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function api(path, options = {}) {
  return req(`http://127.0.0.1:3100${path}`, options);
}

function nobody(path, options = {}) {
  return req(`http://app.example.test${path}`, options);
}

async function resetTables() {
  for (const table of [
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

function baseRecords(settings = {}) {
  return captureEngineRecords(
    createCallEngine({
      settings: { autoRing: false, softphone: false, mode: "demo", ...settings },
    }),
  );
}

async function openTestApp(records) {
  return openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
}

async function adminFor(username, displayName) {
  return signedInUser({ username, displayName, role: "admin", staffId: null });
}

function centerSnapshot(app) {
  return {
    version: app.center.version,
    records: JSON.parse(JSON.stringify(app.center.read())),
  };
}

async function auditRows() {
  return sql(
    "select id, user_id, role, action, resource, detail from audit_log order by id asc",
  );
}

async function menuAuditRows() {
  return sql(
    "select id, user_id, role, action, resource, detail from audit_log where action like 'menu.%' order by id asc",
  );
}

function assertIso(value) {
  assert.equal(typeof value, "string");
  assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
}

function collectKeys(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      collectKeys(child, out);
    }
  }
  return out;
}

function menuAction(cookie, body) {
  return menusPOST(api("/api/menus", { method: "POST", cookie, body }));
}

test("menu route permissions: admins change, supervisors read, agents and signed-out get 403/401", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("menu.roles.admin", "Menu Admin");
    const supervisor = await signedInUser({
      username: "menu.roles.supervisor",
      displayName: "Menu Supervisor",
      role: "supervisor",
      staffId: "agt_priya",
    });
    const agent = await signedInUser({
      username: "menu.roles.agent",
      displayName: "Menu Agent",
      role: "agent",
      staffId: "agt_maya",
    });

    assert.equal((await menusGET(nobody("/api/menus"))).status, 401);
    const anonymousPost = await menusPOST(
      nobody("/api/menus", {
        method: "POST",
        body: { action: "saveDraft", number: NUMBER, rev: 0, content: CLEAN },
      }),
    );
    assert.equal(anonymousPost.status, 401);

    const adminGet = await menusGET(api("/api/menus", { cookie: admin.cookie }));
    assert.equal(adminGet.status, 200);
    const adminView = await adminGet.json();
    assert.equal(adminView.canEdit, true);
    assert.equal(adminView.numbers.length, 1);
    assert.equal(adminView.numbers[0].number, NUMBER);
    assert.equal(adminView.numbers[0].live.starting, true);
    assert.equal(adminView.numbers[0].live.version, null);
    assert.equal(adminView.numbers[0].draft, null);
    assert.deepEqual(adminView.numbers[0].versions, []);
    assert.ok(adminView.lines.some((line) => line.id === "q_intake"));

    const beforeAgent = centerSnapshot(app);
    const auditBeforeAgent = await auditRows();
    for (const method of ["GET", "POST"]) {
      const response =
        method === "GET"
          ? await menusGET(api("/api/menus", { cookie: agent.cookie }))
          : await menuAction(agent.cookie, {
              action: "saveDraft",
              number: NUMBER,
              rev: 0,
              content: CLEAN,
            });
      assert.equal(response.status, 403, `agent ${method} is refused`);
      assert.equal((await response.json()).code, "FORBIDDEN");
    }
    assert.deepEqual(centerSnapshot(app), beforeAgent);
    assert.deepEqual(await auditRows(), auditBeforeAgent);

    const supervisorGet = await menusGET(api("/api/menus", { cookie: supervisor.cookie }));
    assert.equal(supervisorGet.status, 200);
    const supervisorView = await supervisorGet.json();
    assert.equal(supervisorView.canEdit, false);
    assert.equal(supervisorView.numbers[0].number, NUMBER);
    assert.ok(supervisorView.lines.length >= 3);

    const beforeSupervisorPost = centerSnapshot(app);
    const auditBeforeSupervisorPost = await auditRows();
    const supervisorPost = await menuAction(supervisor.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: CLEAN,
    });
    assert.equal(supervisorPost.status, 403);
    assert.equal((await supervisorPost.json()).code, "FORBIDDEN");
    assert.deepEqual(centerSnapshot(app), beforeSupervisorPost);
    assert.deepEqual(await auditRows(), auditBeforeSupervisorPost);

    const saved = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: CLEAN,
    });
    assert.equal(saved.status, 200);
    const published = await menuAction(admin.cookie, { action: "publish", number: NUMBER, rev: 1 });
    assert.equal(published.status, 200);

    const supervisorAfter = await menusGET(api("/api/menus", { cookie: supervisor.cookie }));
    assert.equal(supervisorAfter.status, 200);
    const afterView = await supervisorAfter.json();
    assert.equal(afterView.canEdit, false);
    const numberView = afterView.numbers.find((item) => item.number === NUMBER);
    assert.equal(numberView.live.version, 2);
    assert.equal(numberView.versions.length, 2);

    const beforeSecondSupervisorPost = centerSnapshot(app);
    const supervisorPostAfter = await menuAction(supervisor.cookie, {
      action: "discardDraft",
      number: NUMBER,
      rev: 2,
    });
    assert.equal(supervisorPostAfter.status, 403);
    assert.equal((await supervisorPostAfter.json()).code, "FORBIDDEN");
    assert.deepEqual(centerSnapshot(app), beforeSecondSupervisorPost);
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("menu route refusals leave records, version and audit untouched", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("menu.refuse.admin", "Menu Admin");
    const other = await adminFor("menu.refuse.other", "Other Admin");

    async function refusesUnchanged(label, run, check) {
      const before = centerSnapshot(app);
      const auditsBefore = await auditRows();
      const response = await run();
      const body = await response.json();
      check(response.status, body);
      assert.deepEqual(centerSnapshot(app), before, `${label} changed Center records or version`);
      assert.deepEqual(await auditRows(), auditsBefore, `${label} changed the audit log`);
      return body;
    }

    await refusesUnchanged(
      "unknown action",
      () => menuAction(admin.cookie, { action: "deleteMenu", number: NUMBER, rev: 0 }),
      (status, body) => {
        assert.equal(status, 400);
        assert.equal(body.error, "Unknown menu action.");
      },
    );
    await refusesUnchanged(
      "missing action",
      () => menuAction(admin.cookie, { number: NUMBER, rev: 0 }),
      (status, body) => {
        assert.equal(status, 400);
        assert.equal(body.error, "Unknown menu action.");
      },
    );
    await refusesUnchanged(
      "unknown number",
      () =>
        menuAction(admin.cookie, {
          action: "saveDraft",
          number: "+14155550999",
          rev: 0,
          content: CLEAN,
        }),
      (status, body) => {
        assert.equal(status, 404);
        assert.equal(body.error, "That phone number is not set up.");
      },
    );
    await refusesUnchanged(
      "bad shape",
      () =>
        menuAction(admin.cookie, {
          action: "saveDraft",
          number: NUMBER,
          rev: 0,
          content: { greeting: "Hi" },
        }),
      (status, body) => {
        assert.equal(status, 400);
        assert.equal(body.error, "Fix the problems with this menu first.");
        assert.ok(Array.isArray(body.problems));
        assert.ok(body.problems.some((problem) => problem.code === "bad_shape"));
      },
    );
    await refusesUnchanged(
      "discard no draft",
      () => menuAction(admin.cookie, { action: "discardDraft", number: NUMBER, rev: 0 }),
      (status, body) => {
        assert.equal(status, 404);
        assert.equal(body.error, "There is no saved draft to discard.");
      },
    );
    await refusesUnchanged(
      "publish no draft",
      () => menuAction(admin.cookie, { action: "publish", number: NUMBER, rev: 0 }),
      (status, body) => {
        assert.equal(status, 404);
        assert.equal(body.error, "Save a draft before publishing.");
      },
    );
    await refusesUnchanged(
      "putBack missing version",
      () => menuAction(admin.cookie, { action: "putBack", number: NUMBER, rev: 0, version: 99 }),
      (status, body) => {
        assert.equal(status, 404);
        assert.equal(body.error, "That version is not there.");
      },
    );
    await refusesUnchanged(
      "putBack bad version",
      () => menuAction(admin.cookie, { action: "putBack", number: NUMBER, rev: 0, version: "abc" }),
      (status, body) => {
        assert.equal(status, 404);
        assert.equal(body.error, "That version is not there.");
      },
    );
    await refusesUnchanged(
      "stale with no record",
      () =>
        menuAction(admin.cookie, {
          action: "saveDraft",
          number: NUMBER,
          rev: 7,
          content: CLEAN,
        }),
      (status, body) => {
        assert.equal(status, 409);
        assert.equal(body.error, "Someone changed this menu. Reload to see it.");
      },
    );

    const saved = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: CLEAN,
    });
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.number.rev, 1);

    for (const [label, body] of [
      ["stale saveDraft", { action: "saveDraft", rev: 0, content: CLEAN }],
      ["stale publish", { action: "publish", rev: 0 }],
      ["stale discardDraft", { action: "discardDraft", rev: 0 }],
      ["stale putBack", { action: "putBack", rev: 0, version: 1 }],
    ]) {
      await refusesUnchanged(
        label,
        () => menuAction(other.cookie, { ...body, number: NUMBER }),
        (status, responseBody) => {
          assert.equal(status, 409);
          assert.equal(responseBody.error, "Menu Admin changed this menu. Reload to see it.");
        },
      );
    }

    const badLine = cleanWith({
      greeting: "Thank you for calling the missing line.",
      keys: [
        {
          digit: "1",
          words: "to speak with someone",
          when: "first",
          ending: { kind: "line", lineId: "q_missing" },
        },
      ],
    });
    const draftForProblems = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 1,
      content: badLine,
    });
    assert.equal(draftForProblems.status, 200);
    assert.equal((await draftForProblems.json()).number.rev, 2);

    const publishProblems = await refusesUnchanged(
      "publish problems",
      () => menuAction(admin.cookie, { action: "publish", number: NUMBER, rev: 2 }),
      (status, body) => {
        assert.equal(status, 400);
        assert.equal(body.error, "Fix the problems with this menu first.");
        assert.ok(body.problems.some((problem) => problem.code === "line_unknown"));
      },
    );
    assert.ok(Array.isArray(publishProblems.problems));

    await refusesUnchanged(
      "putBack unknown version",
      () => menuAction(admin.cookie, { action: "putBack", number: NUMBER, rev: 2, version: 99 }),
      (status, body) => {
        assert.equal(status, 404);
        assert.equal(body.error, "That version is not there.");
      },
    );
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("menu route save, publish, discard and put back return the number view and audit versions only", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("menu.flow.admin", "Menu Admin");
    const prompt = "Welcome to Northline. Press 1.";
    const route = app.center.read()[`route:${NUMBER}`];
    await app.store.commit(
      { [`route:${NUMBER}`]: { ...route, menu_prompt: prompt } },
      { expectedVersion: app.center.version },
    );
    await app.center.resync();

    const initialRes = await menusGET(api("/api/menus", { cookie: admin.cookie }));
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json();
    assert.equal(initial.canEdit, true);
    assert.equal(initial.numbers.length, 1);
    const startView = initial.numbers[0];
    assert.equal(startView.number, NUMBER);
    assert.equal(startView.label, "Contact center main line");
    assert.equal(startView.rev, 0);
    assert.equal(startView.live.version, null);
    assert.equal(startView.live.starting, true);
    assert.equal(startView.live.fallback, false);
    assert.equal(startView.live.by, null);
    assert.equal(startView.live.at, null);
    assert.equal(startView.live.content.exactWords, prompt);
    assert.deepEqual(startView.live.problems, []);
    assert.equal(startView.draft, null);
    assert.deepEqual(startView.versions, []);
    assert.deepEqual(
      initial.lines.map((line) => line.id).sort(),
      ["q_intake", "q_referral", "q_triage"],
    );

    const savedRes = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: CLEAN,
    });
    assert.equal(savedRes.status, 200);
    const saved = await savedRes.json();
    assert.deepEqual(Object.keys(saved), ["number"]);
    assert.equal(saved.number.rev, 1);
    assert.deepEqual(saved.number.draft.content, CLEAN);
    assert.equal(saved.number.draft.by, "Menu Admin");
    assertIso(saved.number.draft.at);
    assert.equal(saved.number.live.starting, true);
    assert.equal(saved.number.live.version, null);
    assert.deepEqual(saved.number.versions, []);
    assert.deepEqual(saved.number.live.problems, []);

    const publishedRes = await menuAction(admin.cookie, {
      action: "publish",
      number: NUMBER,
      rev: 1,
    });
    assert.equal(publishedRes.status, 200);
    const published = await publishedRes.json();
    assert.deepEqual(Object.keys(published), ["number"]);
    assert.equal(published.number.rev, 2);
    assert.equal(published.number.live.version, 2);
    assert.equal(published.number.live.starting, false);
    assert.equal(published.number.live.fallback, false);
    assert.equal(published.number.live.by, "Menu Admin");
    assertIso(published.number.live.at);
    assert.deepEqual(published.number.live.content, CLEAN);
    assert.equal(published.number.draft, null);
    assert.equal(published.number.versions.length, 2);
    const [newest, first] = published.number.versions;
    assert.equal(newest.version, 2);
    assert.equal(newest.by, "Menu Admin");
    assertIso(newest.at);
    assert.equal(newest.from, null);
    assert.deepEqual(newest.content, CLEAN);
    assert.equal(first.version, 1);
    assert.equal(first.by, null);
    assertIso(first.at);
    assert.equal(first.from, null);
    assert.equal(first.content.exactWords, prompt);

    const secondDraftRes = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 2,
      content: cleanWith({ greeting: "Thank you for calling Northline Second." }),
    });
    assert.equal(secondDraftRes.status, 200);
    const secondDraft = await secondDraftRes.json();
    assert.equal(secondDraft.number.rev, 3);
    assert.equal(secondDraft.number.draft.by, "Menu Admin");
    assert.equal(secondDraft.number.live.version, 2);

    const discardedRes = await menuAction(admin.cookie, {
      action: "discardDraft",
      number: NUMBER,
      rev: 3,
    });
    assert.equal(discardedRes.status, 200);
    const discarded = await discardedRes.json();
    assert.equal(discarded.number.rev, 4);
    assert.equal(discarded.number.draft, null);
    assert.equal(discarded.number.live.version, 2);

    const putBackRes = await menuAction(admin.cookie, {
      action: "putBack",
      number: NUMBER,
      rev: 4,
      version: 1,
    });
    assert.equal(putBackRes.status, 200);
    const putBack = await putBackRes.json();
    assert.equal(putBack.number.rev, 5);
    assert.equal(putBack.number.live.version, 3);
    assert.equal(putBack.number.live.by, "Menu Admin");
    assert.equal(putBack.number.live.content.exactWords, prompt);
    assert.equal(putBack.number.versions.length, 3);
    assert.equal(putBack.number.versions[0].version, 3);
    assert.equal(putBack.number.versions[0].from, 1);
    assert.equal(putBack.number.versions[1].version, 2);
    assert.equal(putBack.number.versions[2].version, 1);

    const audits = await menuAuditRows();
    assert.deepEqual(
      audits.map((row) => row.action),
      [
        "menu.save_draft",
        "menu.publish",
        "menu.save_draft",
        "menu.discard_draft",
        "menu.put_back",
      ],
    );
    assert.deepEqual(
      audits.map((row) => row.detail),
      [
        "version 2 draft saved",
        "version 2 published",
        "version 3 draft saved",
        "version 2 draft discarded",
        "version 3 put back from version 1",
      ],
    );
    for (const row of audits) {
      assert.equal(row.resource, "[redacted-phone]");
      assert.equal(row.role, "admin");
      for (const text of [
        "Northline Clinic",
        "speak with someone",
        "referral coordination",
        "request a callback",
        prompt,
      ]) {
        assert.equal(String(row.detail ?? "").includes(text), false);
        assert.equal(String(row.resource ?? "").includes(text), false);
      }
    }
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("menu route treats a repeated event id as one save and one publish", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("menu.dup.admin", "Duplicate Admin");
    const saved = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: cleanWith({ greeting: "Thank you for calling Duplicate Clinic." }),
    });
    assert.equal(saved.status, 200);

    const publishBody = {
      action: "publish",
      number: NUMBER,
      rev: 1,
      eventId: "menu-route-publish-once",
    };
    const first = await menuAction(admin.cookie, publishBody);
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.number.rev, 2);
    assert.equal(firstBody.number.live.version, 2);
    const afterFirst = centerSnapshot(app);

    const second = await menuAction(admin.cookie, publishBody);
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.number.rev, 2);
    assert.equal(secondBody.number.live.version, 2);
    assert.equal(secondBody.number.versions.length, 2);
    assert.equal(secondBody.number.live.content.greeting, "Thank you for calling Duplicate Clinic.");
    assert.deepEqual(centerSnapshot(app), afterFirst);
    assert.ok(app.center.read()["dedupe:menu-route-publish-once"]);
    let audits = await menuAuditRows();
    assert.deepEqual(
      audits.map((row) => row.action),
      ["menu.save_draft", "menu.publish"],
    );
    assert.equal(audits[1].detail, "version 2 published");

    const saveBody = {
      action: "saveDraft",
      number: NUMBER,
      rev: 2,
      eventId: "menu-route-save-once",
      content: cleanWith({ greeting: "Thank you for calling Saved Once." }),
    };
    const saveFirst = await menuAction(admin.cookie, saveBody);
    assert.equal(saveFirst.status, 200);
    const afterSave = centerSnapshot(app);
    const saveSecond = await menuAction(admin.cookie, saveBody);
    assert.equal(saveSecond.status, 200);
    const saveSecondBody = await saveSecond.json();
    assert.equal(saveSecondBody.number.rev, 3);
    assert.equal(saveSecondBody.number.draft.by, "Duplicate Admin");
    assert.deepEqual(centerSnapshot(app), afterSave);
    audits = await menuAuditRows();
    assert.deepEqual(
      audits.map((row) => row.action),
      ["menu.save_draft", "menu.publish", "menu.save_draft"],
    );
    assert.equal(audits[2].detail, "version 3 draft saved");
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("menu route: two concurrent publishes leave one winner, one stale 409, and the saved draft text", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const saver = await adminFor("menu.race.saver", "Race Saver");
    const bea = await adminFor("menu.race.bea", "Race Bea");
    const cy = await adminFor("menu.race.cy", "Race Cy");
    const draftContent = cleanWith({ greeting: "Thank you for calling Race Clinic." });
    const saved = await menuAction(saver.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: draftContent,
    });
    assert.equal(saved.status, 200);
    const versionBefore = app.center.version;

    const [first, second] = await Promise.all([
      menuAction(bea.cookie, { action: "publish", number: NUMBER, rev: 1 }),
      menuAction(cy.cookie, { action: "publish", number: NUMBER, rev: 1 }),
    ]);
    const results = [
      { response: first, name: "Race Bea" },
      { response: second, name: "Race Cy" },
    ];
    const winner = results.find((item) => item.response.status === 200);
    const loser = results.find((item) => item.response.status === 409);
    assert.ok(winner, "one publish succeeds");
    assert.ok(loser, "the other publish is stale");
    const winnerBody = await winner.response.json();
    const loserBody = await loser.response.json();
    assert.equal(loserBody.error, `${winner.name} changed this menu. Reload to see it.`);
    assert.equal(winnerBody.number.rev, 2);
    assert.equal(winnerBody.number.live.version, 2);
    assert.equal(winnerBody.number.live.by, winner.name);
    assert.deepEqual(winnerBody.number.live.content, draftContent);
    assert.equal(winnerBody.number.versions.length, 2);
    assert.equal(app.center.version, versionBefore + 1);
    const record = app.center.read()[`menu:${NUMBER}`];
    assert.equal(record.rev, 2);
    assert.equal(record.live.version, 2);
    assert.equal(record.draft, null);
    assert.equal(record.live.content.greeting, "Thank you for calling Race Clinic.");

    const audits = await menuAuditRows();
    assert.deepEqual(
      audits.map((row) => row.action),
      ["menu.save_draft", "menu.publish"],
    );
    assert.equal(audits[1].detail, "version 2 published");
    assert.equal(audits[1].resource, "[redacted-phone]");
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("menu route stops a publish when a line was removed and stops putBack with problems", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("menu.line.admin", "Line Admin");
    const originalQueue = app.center.read()["queue:q_referral"];
    assert.ok(originalQueue);

    const saved = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: cleanWith({ greeting: "Thank you for calling Line Clinic." }),
    });
    assert.equal(saved.status, 200);

    await app.store.commit(
      { "queue:q_referral": null },
      { expectedVersion: app.center.version },
    );
    await app.center.resync();
    const beforePublish = centerSnapshot(app);
    const auditsBeforePublish = await menuAuditRows();
    const refused = await menuAction(admin.cookie, {
      action: "publish",
      number: NUMBER,
      rev: 1,
    });
    assert.equal(refused.status, 400);
    const refusedBody = await refused.json();
    assert.equal(refusedBody.error, "Fix the problems with this menu first.");
    assert.ok(refusedBody.problems.some((problem) => problem.code === "line_unknown"));
    assert.deepEqual(centerSnapshot(app), beforePublish);
    assert.deepEqual(await menuAuditRows(), auditsBeforePublish);
    assert.equal(app.center.read()[`menu:${NUMBER}`].rev, 1);
    assert.equal(app.center.read()[`menu:${NUMBER}`].draft.content.greeting, "Thank you for calling Line Clinic.");

    await app.store.commit(
      { "queue:q_referral": originalQueue },
      { expectedVersion: app.center.version },
    );
    await app.center.resync();
    const published = await menuAction(admin.cookie, {
      action: "publish",
      number: NUMBER,
      rev: 1,
    });
    assert.equal(published.status, 200);
    const publishedBody = await published.json();
    assert.equal(publishedBody.number.rev, 2);
    assert.equal(publishedBody.number.live.version, 2);

    await app.store.commit(
      { "queue:q_referral": null },
      { expectedVersion: app.center.version },
    );
    await app.center.resync();
    const viewRes = await menusGET(api("/api/menus", { cookie: admin.cookie }));
    assert.equal(viewRes.status, 200);
    const view = await viewRes.json();
    const numberView = view.numbers.find((item) => item.number === NUMBER);
    assert.equal(numberView.live.version, 2);
    assert.equal(numberView.live.fallback, true);
    assert.ok(numberView.live.problems.some((problem) => problem.code === "line_unknown"));
    assert.equal(numberView.live.content.greeting, "Thank you for calling Line Clinic.");

    const beforePutBack = centerSnapshot(app);
    const auditsBeforePutBack = await menuAuditRows();
    const putBack = await menuAction(admin.cookie, {
      action: "putBack",
      number: NUMBER,
      rev: 2,
      version: 2,
    });
    assert.equal(putBack.status, 400);
    const putBackBody = await putBack.json();
    assert.equal(putBackBody.error, "Fix the problems with this menu first.");
    assert.ok(putBackBody.problems.some((problem) => problem.code === "line_unknown"));
    assert.deepEqual(centerSnapshot(app), beforePutBack);
    assert.deepEqual(await menuAuditRows(), auditsBeforePutBack);
    assert.equal(app.center.read()[`menu:${NUMBER}`].rev, 2);
    assert.equal(app.center.read()[`menu:${NUMBER}`].live.version, 2);
    assert.equal(
      (await menuAuditRows()).filter((row) => row.action === "menu.put_back").length,
      0,
    );
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("routing side door refuses moved menu fields and unknown lines on new numbers", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("menu.side.admin", "Side Door Admin");

    const fields = {
      greeting: "New greeting",
      menu_prompt: "New prompt",
      queue_map: { "1": "q_intake" },
      default_queue: "q_intake",
    };
    for (const [field, value] of Object.entries(fields)) {
      const before = centerSnapshot(app);
      const auditsBefore = await auditRows();
      const response = await routingPOST(
        api("/api/routing", {
          method: "POST",
          cookie: admin.cookie,
          body: {
            route: {
              phone_number: NUMBER,
              label: "Should not change",
              [field]: value,
            },
          },
        }),
      );
      assert.equal(response.status, 400, `routing refused ${field}`);
      const body = await response.json();
      assert.equal(body.error, "Change the menu in Setup, Phone menu.");
      assert.equal(body.code, "MENU_FIELDS_MOVED");
      assert.deepEqual(centerSnapshot(app), before, `${field} changed Center records`);
      assert.deepEqual(await auditRows(), auditsBefore, `${field} wrote an audit row`);
    }

    const newNumber = "+14155550123";
    for (const route of [
      { phone_number: newNumber, queue_map: { "1": "q_missing" } },
      { phone_number: newNumber, default_queue: "q_missing" },
      {
        phone_number: newNumber,
        queue_map: { "1": "q_intake" },
        default_queue: "q_missing",
      },
    ]) {
      const before = centerSnapshot(app);
      const auditsBefore = await auditRows();
      const response = await routingPOST(
        api("/api/routing", {
          method: "POST",
          cookie: admin.cookie,
          body: { route },
        }),
      );
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.error, "Line q_missing does not exist.");
      assert.equal(body.code, "UNKNOWN_LINE");
      assert.equal(app.center.read()[`route:${newNumber}`], undefined);
      assert.deepEqual(centerSnapshot(app), before);
      assert.deepEqual(await auditRows(), auditsBefore);
    }

    const labelRes = await routingPOST(
      api("/api/routing", {
        method: "POST",
        cookie: admin.cookie,
        body: {
          route: { phone_number: NUMBER, label: "Menu side door line", enabled: true },
        },
      }),
    );
    assert.equal(labelRes.status, 200);
    assert.equal(app.center.read()[`route:${NUMBER}`].label, "Menu side door line");
    const labelAudits = await auditRows();
    assert.ok(
      labelAudits.some(
        (row) => row.action === "routing.updated" && row.resource === "[redacted-phone]",
      ),
    );

    const newRouteRes = await routingPOST(
      api("/api/routing", {
        method: "POST",
        cookie: admin.cookie,
        body: {
          route: {
            phone_number: newNumber,
            label: "Second side door line",
            enabled: true,
            queue_map: { "1": "q_intake" },
            default_queue: "q_intake",
          },
        },
      }),
    );
    assert.equal(newRouteRes.status, 200);
    const created = app.center.read()[`route:${newNumber}`];
    assert.ok(created);
    assert.equal(created.label, "Second side door line");
    assert.deepEqual(created.queue_map, { "1": "q_intake" });
    assert.equal(created.default_queue, "q_intake");
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("published menu keys and text never reach /api/state or /api/events", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("menu.leak.admin", "Leak Admin");
    const supervisor = await signedInUser({
      username: "menu.leak.supervisor",
      displayName: "Leak Supervisor",
      role: "supervisor",
      staffId: "agt_priya",
    });
    const agent = await signedInUser({
      username: "menu.leak.agent",
      displayName: "Leak Agent",
      role: "agent",
      staffId: "agt_maya",
    });

    const saved = await menuAction(admin.cookie, {
      action: "saveDraft",
      number: NUMBER,
      rev: 0,
      content: WOMBAT,
    });
    assert.equal(saved.status, 200);
    const published = await menuAction(admin.cookie, {
      action: "publish",
      number: NUMBER,
      rev: 1,
    });
    assert.equal(published.status, 200);
    const records = app.center.read();
    assert.equal(records[`menu:${NUMBER}`].live.content.greeting, WOMBAT.greeting);
    assert.equal(records[`menuversion:${NUMBER}:2`].content.greeting, WOMBAT.greeting);

    const sentinels = [
      "Wombat Clinic",
      "wombat intake",
      "wombat address",
      "12 Wombat Street",
    ];
    for (const signed of [admin, supervisor, agent]) {
      for (const path of ["/api/state", "/api/state?light=1"]) {
        const response = await stateGET(api(path, { cookie: signed.cookie }));
        assert.equal(response.status, 200, `${signed.role} ${path}`);
        const text = await response.text();
        const parsed = JSON.parse(text);
        const keys = collectKeys(parsed);
        assert.equal(
          keys.some((key) => key.startsWith("menu:") || key.startsWith("menuversion:")),
          false,
          `${signed.role} ${path} leaked a menu record key`,
        );
        for (const sentinel of sentinels) {
          assert.equal(
            text.includes(sentinel),
            false,
            `${signed.role} ${path} leaked ${sentinel}`,
          );
        }
      }
    }

    const streamRes = await eventsGET(api("/api/events", { cookie: admin.cookie }));
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get("content-type"), /text\/event-stream/);
    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    const hello = decoder.decode((await reader.read()).value);
    assert.match(hello, /"type":"hello"/);
    publish({
      type: "state",
      reason: "menu",
      menu: `menu:${NUMBER}`,
      greeting: WOMBAT.greeting,
      text: WOMBAT.keys[1].ending.text,
    });
    const chunk = decoder.decode((await reader.read()).value);
    assert.match(chunk, /^data: /);
    const payload = JSON.parse(chunk.trim().slice("data:".length).trim());
    assert.deepEqual(Object.keys(payload).sort(), ["at", "reason", "type"]);
    assert.equal(payload.type, "state");
    assert.equal(payload.reason, "menu");
    for (const sentinel of [NUMBER, ...sentinels, "menu:", "menuversion:"]) {
      assert.equal(chunk.includes(sentinel), false, `events stream leaked ${sentinel}`);
    }
    await reader.cancel();
  } finally {
    await closeApp();
    await resetTables();
  }
});
