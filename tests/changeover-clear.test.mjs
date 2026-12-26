import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { createSqliteBinding } from "../scripts/changeover-db.mjs";
import { hashPassword, verifyPasswordHash } from "../lib/auth.mjs";
import {
  canonicalJson,
  createRecordDoor,
  importedRecordSet,
  summarizeRecordSet,
} from "../lib/center/edge/transfer-records.mjs";
import { centerFetch } from "../lib/center/edge/http.mjs";
import { signControlHeaders } from "../relay/src/contract.mjs";
import { createLocalCenter } from "../lib/center/edge/local.mjs";
import { liveCenterRecords } from "../lib/center/changeover-requests.mjs";

const START = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const RELEASE = { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" };

const ALL_MIGRATIONS = [
  "001_init.sql",
  "002_telnyx_settings.sql",
  "002b_fax_outbound.sql",
  "003_messages.sql",
  "004_patient_messages.sql",
  "005_numbers.sql",
  "007_platform.sql",
  "008_product_features.sql",
  "009_call_drafts.sql",
  "010_test_runs.sql",
  "011_test_run_cleanup.sql",
  "012_softphone.sql",
  "013_center_store.sql",
  "014_call_history.sql",
  "015_audit_history.sql",
  "016_recording.sql",
  "031_changeover_requests.sql",
  "032_changeover_clear.sql",
];

const SHARED_OLD_TABLES = [
  "runtime_calls",
  "runtime_legs",
  "runtime_callbacks",
  "call_drafts",
  "runtime_config",
  "telnyx_settings",
  "agent_endpoints",
  "number_routes",
  "call_recordings",
  "recording_settings",
];

function createFullDb(t) {
  const db = new DatabaseSync(":memory:");
  db.function("now", () => new Date(Date.now()).toISOString());
  for (const file of ALL_MIGRATIONS) {
    db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  // Seed shared old-site tables like a live old-site deployment
  const stamp = iso(START);
  db.prepare(
    "insert into runtime_config (id, data, updated_at) values ('main', ?, ?)",
  ).run(JSON.stringify({ mode: "live", fromNumber: "+12055550100" }), stamp);
  db.prepare(
    "insert into runtime_calls (id, state, agent_id, queue_id, data, updated_at) values ('old_live_call_1', 'bridged', 'agt_maya', 'q_intake', ?, ?)",
  ).run(JSON.stringify({ id: "old_live_call_1", state: "bridged", from: "+14155550199" }), stamp);
  db.prepare(
    "insert into runtime_legs (id, work_item_id, data, updated_at) values ('old_leg_1', 'old_live_call_1', ?, ?)",
  ).run(JSON.stringify({ id: "old_leg_1", state: "active" }), stamp);
  db.prepare(
    "insert into runtime_callbacks (id, data, updated_at) values ('old_cb_1', ?, ?)",
  ).run(JSON.stringify({ id: "old_cb_1", state: "pending" }), stamp);
  db.prepare(
    "insert or replace into recording_settings (id, record_calls, notice_enabled, notice_text, updated_at) values ('main', 1, 0, '', ?)",
  ).run(stamp);
  t.after(() => db.close());
  return { db, binding: createSqliteBinding(db) };
}

function snapshotSharedTables(db) {
  const out = {};
  for (const table of SHARED_OLD_TABLES) {
    const exists = db
      .prepare("select name from sqlite_master where type='table' and name = ?")
      .get(table);
    if (!exists) continue;
    out[table] = db.prepare(`select * from ${table}`).all();
  }
  return JSON.stringify(out);
}

function insertOpenRequest(db, id, kind, at = START) {
  db.prepare(
    "insert into changeover_requests (id, kind, created_at, state) values (?, ?, ?, 'open')",
  ).run(id, kind, iso(at));
}

function selectRequest(db, id) {
  return db
    .prepare("select id, kind, state, count, removed, hash, error, finished_at from changeover_requests where id = ?")
    .get(id);
}

function seedSqlCenterRecords(db, records) {
  db.exec("delete from center_records");
  const insert = db.prepare(
    "insert into center_records (key, value, updated_at) values (?, ?, ?)",
  );
  const stamp = iso(START);
  for (const key of Object.keys(records).sort()) {
    insert.run(key, JSON.stringify(records[key]), stamp);
  }
  db.prepare("update center_version set version = version + 1 where id = 'main'").run();
}

function readSqlCenterRecords(db) {
  const rows = db.prepare("select key, value from center_records order by key").all();
  const records = {};
  for (const row of rows) records[row.key] = JSON.parse(row.value);
  return records;
}

async function advanceUntil(world, predicate, limitMs = 60_000, stepMs = 250) {
  let waited = 0;
  while (!predicate() && waited < limitMs) {
    await world.platform.runFor(stepMs, { maxEvents: 1_000_000 });
    waited += stepMs;
  }
  return predicate();
}

function createPerson({ id, username, name, role, staff_id = null, password_hash, password_salt }, now) {
  const stamp = iso(now);
  return {
    id,
    username,
    name,
    role,
    staff_id,
    active: true,
    must_change_password: false,
    version: 1,
    password_hash,
    password_salt,
    created_at: stamp,
    updated_at: stamp,
  };
}

function buildPopulatedRecords(now = START) {
  const mayaPw = hashPassword("MayaSecret!2026");
  const luisPw = hashPassword("LuisSecret!2026");
  const mayaPerson = createPerson(
    {
      id: "usr_maya",
      username: "maya",
      name: "Maya Chen",
      role: "admin",
      staff_id: "agt_maya",
      password_hash: mayaPw.hash,
      password_salt: mayaPw.salt,
    },
    now,
  );
  const luisPerson = createPerson(
    {
      id: "usr_luis",
      username: "luis",
      name: "Luis Vega",
      role: "agent",
      staff_id: "agt_removed_later",
      password_hash: luisPw.hash,
      password_salt: luisPw.salt,
    },
    now,
  );
  return {
    meta: { schema: 1, outboxSeq: 0, relay: {} },
    settings: { mode: "live", softphone: true, fromNumber: "+12055550100" },
    "queue:q_intake": { id: "q_intake", name: "Intake", skill: "intake", max_wait_seconds: 600 },
    "route:+12055550100": { number: "+12055550100", queue_id: "q_intake" },
    "agent:agt_maya": { id: "agt_maya", name: "Maya Chen", status: "Ready", created_at: iso(now), updated_at: iso(now) },
    "agent:agt_removed_later": { id: "agt_removed_later", name: "Luis Vega", status: "Offline", created_at: iso(now), updated_at: iso(now) },
    "contact:ctc_1": { id: "ctc_1", name: "Fictional Patient 1" },
    "person:usr_maya": mayaPerson,
    "person:usr_luis": luisPerson,
    "session:sess_old_maya": {
      id: "sess_old_maya",
      user_id: "usr_maya",
      role: "admin",
      version: mayaPerson.version,
      created_at: iso(now),
      last_seen_at: iso(now),
      expires_at: iso(now + 8 * 3600_000),
      revoked_at: null,
    },
    "access:seq": { next: 3 },
    "access:audit:000001": { id: "000001", action: "auth.login", user_id: "usr_maya", at: iso(now) },
    "access:fail:1": { username: "other", ip: "198.51.100.1", at: iso(now) },
    "access:staff:agt_maya": { staff_id: "agt_maya", available: true },
    "history:audit:000001": { id: "000001", action: "history.view", user_id: "usr_maya", at: iso(now) },
    "recording:settings": { recordCalls: true, noticeText: "", version: 1 },
  };
}

function createFakeTelnyxHoldingUnknownCalls() {
  const unknownCalls = new Map([
    ["v3:old-site-live-1", { state: "bridged", from: "+14155550101", to: "+12055550100" }],
    ["v3:old-site-live-2", { state: "ringing", from: "+14155550102", to: "+12055550100" }],
  ]);
  const callsMade = [];
  const telnyxFetch = async (url, init = {}) => {
    callsMade.push({ url: String(url), method: init.method ?? "GET", body: init.body ?? null });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      async text() {
        return JSON.stringify({ data: { result: "ok" } });
      },
    };
  };
  return { unknownCalls, callsMade, telnyxFetch };
}

test("clear exports to SQL, keeps only new-version access records, drops sessions, and sends zero Telnyx commands or shared-table writes for 30 simulated minutes", async (t) => {
  const { db, binding } = createFullDb(t);
  const telnyx = createFakeTelnyxHoldingUnknownCalls();
  const initial = buildPopulatedRecords(START);
  const expectedExport = summarizeRecordSet(liveCenterRecords(initial));

  const world = await createRealActors({
    start: START,
    centerRecords: initial,
    switches: RELEASE,
    extraEnv: { DB: binding, TELNYX_API_KEY: "fake-key-for-test" },
    telnyxFetch: telnyx.telnyxFetch,
  });
  try {
    const sharedBefore = snapshotSharedTables(db);
    const id = "chg_clear_main";
    insertOpenRequest(db, id, "clear", START);

    assert.ok(
      await advanceUntil(world, () => selectRequest(db, id).state !== "open", 60_000),
      "clear request finished",
    );
    const row = selectRequest(db, id);
    assert.equal(row.state, "done", JSON.stringify(row));
    assert.equal(row.error, null);
    assert.equal(row.hash, expectedExport.hash);
    assert.equal(row.count, 8, "kept: 2 people + seq + audit + fail + staff + history:audit + recording:settings");
    assert.equal(row.removed, 8, "removed: meta, settings, queue, route, 2 agents, contact, old session");

    // Exported records match full pre-clear snapshot
    const exported = readSqlCenterRecords(db);
    assert.equal(canonicalJson(exported), canonicalJson(liveCenterRecords(initial)));

    // Center has kept records only, and old session is gone
    const afterClear = liveCenterRecords(world.centerActor.core.read());
    assert.ok(afterClear["person:usr_maya"]);
    assert.ok(afterClear["person:usr_luis"]);
    assert.ok(afterClear["access:seq"]);
    assert.ok(afterClear["access:audit:000001"]);
    assert.ok(afterClear["access:fail:1"]);
    assert.ok(afterClear["access:staff:agt_maya"]);
    assert.ok(afterClear["history:audit:000001"]);
    assert.ok(afterClear["recording:settings"]);
    assert.equal(afterClear["session:sess_old_maya"], undefined);
    assert.equal(afterClear["queue:q_intake"], undefined);
    assert.equal(afterClear["agent:agt_maya"], undefined);
    assert.equal(afterClear["settings"], undefined);

    // Run 30 simulated minutes with real alarms while fake Telnyx holds unknown calls
    await world.platform.runFor(30 * 60_000, { maxEvents: 5_000_000 });
    assert.equal(telnyx.callsMade.length, 0, "cleared Center/Sender sent zero Telnyx commands in 30 minutes");
    assert.equal(snapshotSharedTables(db), sharedBefore, "zero writes to shared old-site tables in 30 minutes");
    assert.equal(telnyx.unknownCalls.size, 2);
  } finally {
    world.close();
  }
});

test("always-empty Center (relay shipped first, before any import) sends zero Telnyx commands and zero shared-table writes for 30 simulated minutes", async (t) => {
  const { db, binding } = createFullDb(t);
  const telnyx = createFakeTelnyxHoldingUnknownCalls();
  const sharedBefore = snapshotSharedTables(db);

  const world = await createRealActors({
    start: START,
    centerRecords: {},
    switches: RELEASE,
    extraEnv: { DB: binding, TELNYX_API_KEY: "fake-key-for-test" },
    telnyxFetch: telnyx.telnyxFetch,
  });
  try {
    await world.platform.runFor(30 * 60_000, { maxEvents: 5_000_000 });
    assert.equal(telnyx.callsMade.length, 0, "empty Center/Sender sent zero Telnyx commands in 30 minutes");
    assert.equal(snapshotSharedTables(db), sharedBefore, "zero writes to shared old-site tables in 30 minutes");
    assert.equal(telnyx.unknownCalls.size, 2);
  } finally {
    world.close();
  }
});

test("clear refuses unfinished calls, unsent command rows, and mid-flight Center changes", async (t) => {
  // 1. Unfinished call
  {
    const { db, binding } = createFullDb(t);
    const records = buildPopulatedRecords(START);
    records["call:call_open_1"] = {
      id: "call_open_1",
      state: "bridged",
      agent_id: "agt_maya",
      queue_id: "q_intake",
      created_at: iso(START),
    };
    const world = await createRealActors({
      start: START,
      centerRecords: records,
      switches: RELEASE,
      extraEnv: { DB: binding },
    });
    try {
      insertOpenRequest(db, "chg_clear_live", "clear", START);
      assert.ok(await advanceUntil(world, () => selectRequest(db, "chg_clear_live").state !== "open"));
      const row = selectRequest(db, "chg_clear_live");
      assert.equal(row.state, "failed");
      assert.match(row.error, /LIVE_CALLS_PRESENT/);
      assert.ok(world.centerActor.core.read()["call:call_open_1"], "records untouched on refusal");
    } finally {
      world.close();
    }
  }

  // 2. Unsent command row
  {
    const { db, binding } = createFullDb(t);
    const records = buildPopulatedRecords(START);
    records["cmd:cmd_unsent_1"] = {
      id: "cmd_unsent_1",
      kind: "telnyx.hangup",
      phase: "due",
      attempts: 0,
      created_at: iso(START),
      dueAt: START + 60_000,
    };
    const world = await createRealActors({
      start: START,
      centerRecords: records,
      switches: RELEASE,
      extraEnv: { DB: binding },
    });
    try {
      insertOpenRequest(db, "chg_clear_unsent", "clear", START);
      assert.ok(await advanceUntil(world, () => selectRequest(db, "chg_clear_unsent").state !== "open"));
      const row = selectRequest(db, "chg_clear_unsent");
      assert.equal(row.state, "failed");
      assert.match(row.error, /UNSENT_COMMANDS_PRESENT/);
      assert.ok(world.centerActor.core.read()["agent:agt_maya"], "records untouched on refusal");
    } finally {
      world.close();
    }
  }

  // 3. Center changed between export hash and records.clear
  {
    const { binding } = createFullDb(t);
    const world = await createRealActors({
      start: START,
      centerRecords: buildPopulatedRecords(START),
      switches: RELEASE,
      extraEnv: { DB: binding },
    });
    try {
      const staleHash = "0".repeat(64);
      await assert.rejects(
        () =>
          world.centerActor.core.submit({
            type: "records.clear",
            hash: staleHash,
            internal: true,
          }),
        (err) => err?.code === "CENTER_CHANGED",
      );
      assert.ok(world.centerActor.core.read()["agent:agt_maya"], "records untouched on hash mismatch");
    } finally {
      world.close();
    }
  }
});

test("clear twice in a row, two requests at once, and restart right after clear", async (t) => {
  const { db, binding } = createFullDb(t);
  const initial = buildPopulatedRecords(START);
  const world = await createRealActors({
    start: START,
    centerRecords: initial,
    switches: RELEASE,
    extraEnv: { DB: binding },
  });
  let persistedStorage;
  try {
    // Two clear requests open at once
    insertOpenRequest(db, "chg_clear_a", "clear", START);
    insertOpenRequest(db, "chg_clear_b", "clear", START + 1000);
    assert.ok(
      await advanceUntil(
        world,
        () => selectRequest(db, "chg_clear_a").state !== "open" && selectRequest(db, "chg_clear_b").state !== "open",
        90_000,
      ),
    );
    const a = selectRequest(db, "chg_clear_a");
    const b = selectRequest(db, "chg_clear_b");
    assert.equal(a.state, "done", JSON.stringify(a));
    assert.equal(a.removed, 8);
    assert.equal(b.state, "done", JSON.stringify(b));
    assert.equal(b.removed, 0, "second clear sees already-cleared Center");
    assert.equal(b.count, a.count);

    // Clear a third time explicitly (twice in a row after clear)
    insertOpenRequest(db, "chg_clear_c", "clear", world.platform.now);
    assert.ok(await advanceUntil(world, () => selectRequest(db, "chg_clear_c").state !== "open", 60_000));
    const c = selectRequest(db, "chg_clear_c");
    assert.equal(c.state, "done");
    assert.equal(c.removed, 0);
    assert.equal(c.count, a.count);

    persistedStorage = world.centerActor.core.read();
  } finally {
    world.close();
  }

  // Restart right after clear with persisted storage
  const restarted = await createRealActors({
    start: START + 120_000,
    centerRecords: persistedStorage,
    switches: RELEASE,
    extraEnv: { DB: binding },
  });
  try {
    const live = liveCenterRecords(restarted.centerActor.core.read());
    assert.ok(live["person:usr_maya"]);
    assert.ok(live["person:usr_luis"]);
    assert.equal(live["session:sess_old_maya"], undefined);
    assert.equal(live["agent:agt_maya"], undefined);
  } finally {
    restarted.close();
  }
});

test("records.clear is unreachable from external doors (HTTP, record door, local actor border)", async (t) => {
  const hash = "a".repeat(64);
  // 1. createRecordDoor
  const door = createRecordDoor({
    url: "http://127.0.0.1:1",
    secret: "s".repeat(48),
    fetchImpl: async () => {
      throw new Error("should not reach network");
    },
  });
  await assert.rejects(
    async () => door.submitRaw({ type: "records.clear", hash, internal: true }),
    (err) => err?.code === "RECORDS_CLEAR_INTERNAL_ONLY",
  );

  // 2. centerFetch /submit and /press
  const prevSecret = process.env.CENTER_SECRET;
  const prevUrl = process.env.APP_PUBLIC_URL;
  const prevTelnyx = process.env.TELNYX_API_KEY;
  process.env.CENTER_SECRET = "s".repeat(48);
  process.env.APP_PUBLIC_URL = "https://example.invalid";
  process.env.TELNYX_API_KEY = "fake-key-for-door-test";
  const env = { CENTER: { getByName: () => ({}) } };
  try {
    for (const [pathname, body] of [
      ["/submit", { event: { type: "records.clear", hash, internal: true } }],
      ["/press", { event: { type: "records.clear", hash, internal: true } }],
    ]) {
      const raw = JSON.stringify(body);
      const signed = signControlHeaders("s".repeat(48), raw);
      const req = new Request(`https://example.invalid${pathname}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signed,
        },
        body: raw,
      });
      const res = await centerFetch(req, env);
      assert.equal(res.status, 403);
      const data = await res.json();
      assert.equal(data.code, "RECORDS_CLEAR_INTERNAL_ONLY");
    }
  } finally {
    if (prevSecret === undefined) delete process.env.CENTER_SECRET;
    else process.env.CENTER_SECRET = prevSecret;
    if (prevUrl === undefined) delete process.env.APP_PUBLIC_URL;
    else process.env.APP_PUBLIC_URL = prevUrl;
    if (prevTelnyx === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = prevTelnyx;
  }

  // 3. createLocalCenter actor border
  const dir = mkdtempSync(path.join(tmpdir(), "aie-clear-door-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = createLocalCenter({ file: path.join(dir, "center.sqlite"), secret: "s".repeat(48), now: () => START });
  t.after(() => local.close?.());
  for (const [pathname, body] of [
    ["/submit", { event: { type: "records.clear", hash, internal: true } }],
    ["/press", { event: { type: "records.clear", hash, internal: true } }],
  ]) {
    const raw = JSON.stringify(body);
    const signed = signControlHeaders("s".repeat(48), raw);
    const res = await local.server.fetch(
      new Request(`http://127.0.0.1${pathname}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...signed },
        body: raw,
      }),
    );
    assert.equal(res.status, 403);
    const data = await res.json();
    assert.equal(data.code, "RECORDS_CLEAR_INTERNAL_ONLY");
  }
});

test("second import after clear succeeds with different world, keeps people/passwords, detaches missing agent, kills old sessions, and refuses import into a non-cleared Center", async (t) => {
  const { db, binding } = createFullDb(t);
  const initial = buildPopulatedRecords(START);

  // First: prove import into a NOT cleared Center is still refused
  {
    const worldNotCleared = await createRealActors({
      start: START,
      centerRecords: initial,
      switches: RELEASE,
      extraEnv: { DB: binding },
    });
    try {
      const differentWorld = {
        meta: { schema: 1, outboxSeq: 0, relay: {} },
        settings: { mode: "live", softphone: true, fromNumber: "+12055550999" },
        "agent:agt_maya": { id: "agt_maya", name: "Maya Chen", status: "Ready", created_at: iso(START), updated_at: iso(START) },
      };
      seedSqlCenterRecords(db, differentWorld);
      insertOpenRequest(db, "chg_imp_refused", "import", START);
      assert.ok(await advanceUntil(worldNotCleared, () => selectRequest(db, "chg_imp_refused").state !== "open"));
      const refused = selectRequest(db, "chg_imp_refused");
      assert.equal(refused.state, "failed");
      assert.match(refused.error, /TARGET_DIFFERS|TARGET_NOT_EMPTY/);
    } finally {
      worldNotCleared.close();
    }
  }

  // Now clear, then run a second import with a different world (different contact, no agt_removed_later, colliding person:usr_maya)
  const world = await createRealActors({
    start: START,
    centerRecords: initial,
    switches: RELEASE,
    extraEnv: { DB: binding },
  });
  try {
    insertOpenRequest(db, "chg_clear_for_reimport", "clear", START);
    assert.ok(await advanceUntil(world, () => selectRequest(db, "chg_clear_for_reimport").state !== "open"));
    assert.equal(selectRequest(db, "chg_clear_for_reimport").state, "done");

    const collidingPw = hashPassword("WrongImportedPassword!");
    const secondWorld = {
      meta: { schema: 1, outboxSeq: 0, relay: {} },
      settings: { mode: "live", softphone: true, fromNumber: "+12055550222" },
      "queue:q_new": { id: "q_new", name: "New Intake", skill: "intake", max_wait_seconds: 300 },
      "agent:agt_maya": { id: "agt_maya", name: "Maya Chen", status: "Ready", created_at: iso(START), updated_at: iso(START) },
      "contact:ctc_new": { id: "ctc_new", name: "Fictional Second World Contact" },
      // Colliding kept key: existing Center person:usr_maya MUST win over this one
      "person:usr_maya": createPerson(
        {
          id: "usr_maya",
          username: "maya",
          name: "SHOULD NOT OVERWRITE",
          role: "agent",
          staff_id: "agt_maya",
          password_hash: collidingPw.hash,
          password_salt: collidingPw.salt,
        },
        START,
      ),
    };
    seedSqlCenterRecords(db, secondWorld);
    insertOpenRequest(db, "chg_imp_second", "import", world.platform.now);
    assert.ok(await advanceUntil(world, () => selectRequest(db, "chg_imp_second").state !== "open", 90_000));
    const impRow = selectRequest(db, "chg_imp_second");
    assert.equal(impRow.state, "done", JSON.stringify(impRow));

    const live = liveCenterRecords(world.centerActor.core.read());
    // Imported records match secondWorld's non-kept records
    assert.equal(
      canonicalJson(importedRecordSet(live)),
      canonicalJson(importedRecordSet(liveCenterRecords(secondWorld))),
    );
    assert.ok(live["contact:ctc_new"]);
    assert.equal(live["contact:ctc_1"], undefined);

    // Kept person:usr_maya won over colliding imported record and still verifies old password
    const maya = live["person:usr_maya"];
    assert.equal(maya.name, "Maya Chen");
    assert.equal(maya.role, "admin");
    assert.equal(verifyPasswordHash("MayaSecret!2026", maya.password_salt, maya.password_hash), true);
    assert.equal(verifyPasswordHash("WrongImportedPassword!", maya.password_salt, maya.password_hash), false);

    // Old session is dead
    assert.equal(live["session:sess_old_maya"], undefined);
    const oldSessionTry = await world.centerActor.core.submit({
      type: "access.touchSession",
      session_id: "sess_old_maya",
    });
    assert.equal(oldSessionTry.result?.ok ?? false, false);

    // Maya signs in with her old password
    const mayaLogin = await world.centerActor.core.submit({
      type: "access.signIn",
      username: "maya",
      verified: true,
      version: maya.version,
      ip: "198.51.100.10",
    });
    assert.equal(mayaLogin.result.ok, true, JSON.stringify(mayaLogin.result));
    assert.equal(mayaLogin.result.person.staff_id, "agt_maya");

    // Kept person:usr_luis had staff_id "agt_removed_later" which is NOT in secondWorld:
    // staff_id was detached to null, and Luis keeps signing in with his old password!
    const luis = live["person:usr_luis"];
    assert.equal(luis.staff_id, null);
    assert.equal(verifyPasswordHash("LuisSecret!2026", luis.password_salt, luis.password_hash), true);
    const luisLogin = await world.centerActor.core.submit({
      type: "access.signIn",
      username: "luis",
      verified: true,
      version: luis.version,
      ip: "198.51.100.11",
    });
    assert.equal(luisLogin.result.ok, true, JSON.stringify(luisLogin.result));
    assert.equal(luisLogin.result.person.staff_id, null);
  } finally {
    world.close();
  }
});
