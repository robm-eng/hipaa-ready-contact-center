import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sql } from "../lib/db.mjs";
import {
  ACTIVITY_TABLE,
  ACTIVITY_TYPES,
  activityFor,
  describeSupervision,
  personNamesFor,
  shapeAuditEntry,
} from "../lib/activity.mjs";
import { GET as auditGET } from "../app/api/audit/route.js";
import { ensureApp } from "../lib/center/app.mjs";
import { seedCenterRecords, signedInUser } from "./helpers/person.mjs";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function sourceKeys() {
  const text = fs.readFileSync("lib/activity.mjs", "utf8");
  const first = text.indexOf("export const ACTIVITY_TABLE");
  const last = text.indexOf("export function", first);
  const body = text.slice(first, last > 0 ? last : undefined);
  return [...body.matchAll(/^\s*"([a-z0-9_.]+)":\s*\{/gm)].map((m) => m[1]);
}

test("activity table has one row per action, no duplicate keys, and covers every type", () => {
  const keys = sourceKeys();
  assert.equal(new Set(keys).size, keys.length, "duplicate action row in activity table");
  assert.deepEqual([...new Set(Object.values(ACTIVITY_TABLE).map((r) => r.type))].filter((t) => t && t !== "Other").sort(), [...ACTIVITY_TYPES].filter((t) => t !== "Other").sort());
  for (const [action, row] of Object.entries(ACTIVITY_TABLE)) {
    assert.ok(ACTIVITY_TYPES.includes(row.type), `${action} has a known type`);
    assert.ok(typeof row.sentence === "string" || typeof row.sentence === "function", `${action} has a sentence`);
    if (typeof row.sentence === "string") assert.ok(row.sentence.trim().length > 0, `${action} sentence is not empty`);
    const outcome = activityFor(action);
    assert.equal(outcome.type, row.type);
    assert.ok(outcome.sentence.trim().length > 0);
  }
});

test("activity table covers every required action exactly once with a sentence", () => {
  const required = {
    "sign-in": ["auth.login"],
    "failed sign-in": ["auth.login_failed"],
    "sign-out": ["auth.logout"],
    "lock-out": ["auth.locked"],
    "person added": ["user.created"],
    "person reset": ["user.reset"],
    "role changed": ["user.role_changed"],
    "person removed": ["user.removed"],
    "person let back in": ["user.restored"],
    "password changed": ["user.password_changed"],
    "settings changed": ["settings.saved"],
    "lines changed": ["lines.save_settings"],
    "routing changed": ["routing.updated"],
    "menu saved": ["ivr.draft_saved"],
    "menu published": ["ivr.published"],
    "menu put back": ["ivr.rolled_back"],
    "recording played": ["recording.playback"],
    "recording deleted": ["recording.delete"],
    "transcript read": ["recording.transcript"],
    "role created": ["role.created"],
    "role changed": ["role.changed"],
    "role deleted": ["role.deleted"],
    "role put back": ["role.put_back"],
    "listening started": ["supervision.started"],
    "coaching changed": ["supervision.mode_changed"],
    "listening ended": ["supervision.ended"],
    "report viewed": ["reports.viewed"],
    "report exported": ["reports.exported"],
  };
  for (const [label, actions] of Object.entries(required)) {
    assert.equal(actions.length, 1, label);
    const row = ACTIVITY_TABLE[actions[0]];
    assert.ok(row, `${label} action ${actions[0]} is missing from the activity table`);
    assert.ok(row.sentence, `${label} action has a sentence`);
  }
  assert.equal(ACTIVITY_TABLE["auth.login"].type, "Sign-in");
  assert.equal(ACTIVITY_TABLE["auth.login_failed"].type, "Sign-in");
  assert.equal(ACTIVITY_TABLE["auth.logout"].type, "Sign-in");
  assert.equal(ACTIVITY_TABLE["auth.locked"].type, "Sign-in");
  assert.equal(ACTIVITY_TABLE["user.created"].type, "People");
  assert.equal(ACTIVITY_TABLE["settings.saved"].type, "Settings");
  assert.equal(ACTIVITY_TABLE["lines.save_settings"].type, "Settings");
  assert.equal(ACTIVITY_TABLE["routing.updated"].type, "Settings");
  assert.equal(ACTIVITY_TABLE["ivr.draft_saved"].type, "Phone menu");
  assert.equal(ACTIVITY_TABLE["ivr.published"].type, "Phone menu");
  assert.equal(ACTIVITY_TABLE["ivr.rolled_back"].type, "Phone menu");
  assert.equal(ACTIVITY_TABLE["recording.playback"].type, "Recordings");
  assert.equal(ACTIVITY_TABLE["recording.delete"].type, "Recordings");
  assert.equal(ACTIVITY_TABLE["recording.transcript"].type, "Recordings");
  assert.equal(ACTIVITY_TABLE["recording.transcript_opened"], undefined);
  assert.equal(ACTIVITY_TABLE["transcript.opened"], undefined);
  assert.equal(ACTIVITY_TABLE["role.created"].type, "People");
  assert.equal(ACTIVITY_TABLE["role.changed"].type, "People");
  assert.equal(ACTIVITY_TABLE["role.deleted"].type, "People");
  assert.equal(ACTIVITY_TABLE["role.put_back"].type, "People");
  assert.equal(ACTIVITY_TABLE["supervision.started"].type, "Listening");
  assert.equal(ACTIVITY_TABLE["supervision.mode_changed"].type, "Listening");
  assert.equal(ACTIVITY_TABLE["supervision.ended"].type, "Listening");
  assert.equal(ACTIVITY_TABLE["reports.viewed"].type, "Reports");
  assert.equal(ACTIVITY_TABLE["reports.exported"].type, "Reports");
});

test("every action string the code writes has a row in the activity table", () => {
  // Values that look like actions but are event types, permissions or files.
  const notActions = new Set([
    "access.unlock",
    "agent.status",
    "app.bootstrap",
    "app.presence",
    "app.retention",
    "app.retention.drafts",
    "call.recording",
    "call.recording.error",
    "call.recording.saved",
    "call.recording.transcription",
    "call.recording.transcription.saved",
    "call.tick",
    "call.unknown",
    "calls.csv",
    "draft.delete",
    "draft.save",
    "history.written",
    "records.clear",
    "relay.event",
    "settings.branding",
    "settings.routing",
    "settings.telnyx",
    "supervision.mode",
    "supervision.reap",
    "supervision.reconcile",
    "supervision.start",
    "supervision.stop",
    "transfer.answer",
    "transfer.back",
    "transfer.bringIn",
    "transfer.cancel",
    "transfer.decline",
    "transfer.goBack",
    "transfer.hangUp",
    "transfer.leave",
    "transfer.reap",
    "transfer.saveOutcome",
    "transfer.sendNow",
    "transfer.start",
    "transfer.take",
    "transfer.tick",
    "webhook.voice",
  ]);
  const files = [...walk("app"), ...walk("lib")].filter((file) =>
    /writeAudit|auditRequest|auditStatement|actorEvent|appendAudit/.test(fs.readFileSync(file, "utf8")),
  );
  const found = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/["`]([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)["`]/g)) {
      const action = match[1];
      if (!notActions.has(action)) found.add(action);
    }
  }
  // Dynamic action names built by the code. The old supervisor-actions file
  // was retired with that feature; check it only if a branch brings it back.
  if (fs.existsSync("lib/supervisor-actions.mjs")) {
    const supervisor = fs.readFileSync("lib/supervisor-actions.mjs", "utf8");
    const modes = [...supervisor.match(/SUPERVISOR_MODES = \[([^\]]+)\]/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    for (const mode of modes) found.add(`supervisor.${mode}`);
  }
  if (fs.existsSync("lib/recording-engine.mjs")) {
    const recording = fs.readFileSync("lib/recording-engine.mjs", "utf8");
    for (const match of recording.matchAll(/transition\(id, "([a-z]+)"/g)) found.add(`recording.${match[1]}`);
  }
  const callRoute = fs.readFileSync("app/api/calls/[id]/route.js", "utf8");
  const callKeys = [...callRoute.match(/const CALL_ACTIONS = \{([\s\S]*?)\n\};/)[1].matchAll(/^  ([a-zA-Z]+):/gm)].map((m) => m[1]);
  const transferKeys = [...callRoute.match(/const TRANSFER_ACTIONS = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  for (const name of [...callKeys, ...transferKeys, "control"]) {
    found.add(`call.${name}`);
    found.add(`call.${name}_refused`);
    found.add(`call.${name}_failed`);
  }
  const callbacks = fs.readFileSync("app/api/callbacks/route.js", "utf8");
  const callbackBlock = callbacks.match(/const CALLBACK_ACTIONS = new Set\(\[([\s\S]*?)\]\)/)[1];
  for (const match of callbackBlock.matchAll(/"([^"]+)"/g)) {
    found.add(`callback.${match[1]}`);
  }
  found.add("callback.create");
  for (const press of ["outbound", "answer"]) {
    found.add(`call.${press}_refused`);
    found.add(`call.${press}_failed`);
  }
  for (const action of ["answer", "reject", "decline"]) found.add(`call.${action}`);
  const missing = [...found].filter((action) => !Object.hasOwn(ACTIVITY_TABLE, action)).sort();
  assert.deepEqual(missing, [], `actions without an activity row: ${missing.join(", ")}`);
});

test("an action without a row shows its plain name", () => {
  const outcome = activityFor("call.something_new", { detail: "+15551234567" });
  assert.equal(outcome.type, null);
  assert.equal(outcome.sentence, "call.something_new");
});

test("person rows name the person they are about and use role labels, never raw text", () => {
  const names = new Map([["person_maya", "Maya Chen"]]);
  const about = (action, detail) =>
    activityFor(action, { resource: "person_maya", detail }, { names }).sentence;
  assert.equal(
    about("user.role_changed", "Changed role from agent to supervisor for maya.chen"),
    "Changed Maya Chen's role from Agent to Supervisor",
  );
  assert.equal(
    about("user.created", "Created supervisor user maya.chen"),
    "Added Maya Chen as a Supervisor",
  );
  assert.equal(
    about("user.created", "Created first admin user root"),
    "Added Maya Chen as an Admin",
  );
  assert.equal(
    about("user.reset", "Reset password and revoked sessions for maya.chen"),
    "Reset Maya Chen's password",
  );
  assert.equal(about("user.removed", "Removed maya.chen; sessions revoked"), "Removed Maya Chen");
  assert.equal(
    about("user.restored", "Restored maya.chen as admin"),
    "Let Maya Chen back in as an Admin",
  );
  assert.equal(
    about("user.role_changed", "Changed role from spy to +15551234567 for maya"),
    "Changed Maya Chen's role",
  );
  assert.equal(
    about("user.role_changed", "Changed role from agent to +15551234567 for maya"),
    "Changed Maya Chen's role from Agent",
  );
  assert.equal(
    activityFor("user.removed", { resource: "person_missing", detail: "Removed x" }, { names })
      .sentence,
    "Removed Unknown person",
  );
});

test("supervision sentences cover modes, reasons, durations and unknown values without session ids", () => {
  const started = describeSupervision("supervision.started", { detail: "session=sess_abc; mode=listen" });
  assert.equal(started.type, "Listening");
  assert.match(started.sentence, /listen/i);
  assert.equal(started.sentence.includes("sess_abc"), false);

  const coach = describeSupervision("supervision.mode_changed", {
    detail: "session=sess_abc; from=listen; to=coach",
  });
  assert.match(coach.sentence, /listen/i);
  assert.match(coach.sentence, /coach/i);
  assert.equal(coach.sentence.includes("sess_abc"), false);

  const ended = describeSupervision("supervision.ended", {
    detail: "session=sess_abc; mode=listen; reason=left; seconds=130",
  });
  assert.equal(ended.sentence, "Listened for 2 min 10 s (left)");
  assert.equal(ended.sentence.includes("sess_abc"), false);

  const unknownTime = describeSupervision("supervision.ended", {
    detail: "session=sess_abc; mode=coach; reason=call_ended; seconds=unknown",
  });
  assert.match(unknownTime.sentence, /coach/i);
  assert.match(unknownTime.sentence, /time unknown/i);
  assert.match(unknownTime.sentence, /call ended/i);

  const join = describeSupervision("supervision.mode_changed", {
    detail: "session=sess_abc; from=coach; to=join",
  });
  assert.match(join.sentence, /join/i);

  const weird = describeSupervision("supervision.mode_changed", {
    detail: "session=sess_secret; from=spy; to=agent +15551234567",
  });
  assert.ok(weird.sentence.length > 0);
  assert.equal(weird.sentence.includes("sess_secret"), false);
  assert.equal(weird.sentence.includes("+15551234567"), false);

  const weirdEnd = describeSupervision("supervision.ended", {
    detail: "session=sess_secret; mode=spy; reason=weird_reason; seconds=oops",
  });
  assert.ok(weirdEnd.sentence.length > 0);
  assert.equal(weirdEnd.sentence.includes("sess_secret"), false);
  assert.equal(weirdEnd.sentence.includes("oops"), false);
});

test("activity code never reads Center storage directly", () => {
  const source = fs.readFileSync("lib/activity.mjs", "utf8");
  assert.equal(source.includes("center_records"), false);
});

test("personNamesFor asks the Center question once and does not hide errors", async () => {
  const calls = [];
  const names = await personNamesFor(["p1", "p2", "p1"], {
    ask: async (name, args) => {
      calls.push({ name, args });
      return [{ id: "p1", name: "Maya Chen" }];
    },
    access: { sessionId: "sess_1" },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "personNames");
  assert.deepEqual(calls[0].args, { sessionId: "sess_1", ids: ["p1", "p2"] });
  assert.equal(names.get("p1"), "Maya Chen");
  assert.equal(names.has("p2"), false);
  await assert.rejects(
    personNamesFor(["p1"], {
      ask: async () => {
        throw new Error("Center is unavailable");
      },
    }),
    /Center is unavailable/,
  );
});

test("GET /api/audit still lists entries as Unknown person when names cannot be read", async () => {
  const admin = await signedInUser({ username: "activity.names.down", role: "admin" });
  await sql("delete from audit_log");
  await sql(
    "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
    ["person_no_record", "agent", "auth.login", null, null, null, "2026-04-02T08:00:00.000Z"],
  );
  await ensureApp();
  const app = globalThis[Symbol.for("cc.center.app.resolved")];
  const originalAsk = app.ask;
  let askedNames = false;
  app.ask = async (name, args) => {
    if (name === "personNames") {
      askedNames = true;
      throw Object.assign(new Error("Center is unavailable"), {
        code: "CENTER_DOWN",
        status: 503,
      });
    }
    return originalAsk.call(app, name, args);
  };
  try {
    const response = await auditGET(
      new Request("http://127.0.0.1:3100/api/audit", {
        headers: {
          host: "127.0.0.1:3100",
          cookie: admin.cookie,
          [PAGE_VERSION_HEADER]: pageVersion(),
        },
      }),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(askedNames, true);
    assert.equal(body.entries.length, 1);
    assert.equal(body.entries[0].personName, "Unknown person");
    assert.deepEqual(body.people, [{ id: "person_no_record", name: "Unknown person" }]);
  } finally {
    app.ask = originalAsk;
  }
});

test("GET /api/audit turns rows into sentences and reads person names from person records", async () => {
  const admin = await signedInUser({ username: "activity.admin", role: "admin" });
  await sql("delete from audit_log");
  const personKey = "person:person_actlog_removed";
  const removed = {
    id: "person_actlog_removed",
    username: "maya.removed",
    display_name: "Maya Removed",
    role: "agent",
    active: false,
  };
  await seedCenterRecords({ [personKey]: removed });
  try {
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      ["person_actlog_removed", "agent", "auth.login", "person_actlog_removed", "secret note +15551234567", null, "2026-04-01T08:00:00.000Z"],
    );
    const response = await auditGET(
      new Request("http://127.0.0.1:3100/api/audit", {
        headers: {
          host: "127.0.0.1:3100",
          cookie: admin.cookie,
          [PAGE_VERSION_HEADER]: pageVersion(),
        },
      }),
    );
    assert.equal(response.status, 200);
    const { entries } = await response.json();
    const entry = entries.find((item) => item.action === "auth.login");
    assert.equal(entry.type, "Sign-in");
    assert.equal(entry.sentence, "Signed in");
    assert.equal(entry.personName, "Maya Removed");
    assert.equal(entry.personId, "person_actlog_removed");
    assert.equal(entry.at, "2026-04-01T08:00:00.000Z");
    assert.equal("detail" in entry, false);
    assert.equal("resource" in entry, false);
    assert.equal("ip" in entry, false);
  } finally {
    await seedCenterRecords({ [personKey]: null });
  }
});

test("GET /api/audit names the person a people row is about from the resource id", async () => {
  const admin = await signedInUser({ username: "activity.target", role: "admin" });
  await sql("delete from audit_log");
  const personKey = "person:person_actlog_target";
  await seedCenterRecords({
    [personKey]: {
      id: "person_actlog_target",
      username: "maya.target",
      display_name: "Maya Target",
      role: "supervisor",
      active: false,
    },
  });
  try {
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      [
        admin.id,
        "admin",
        "user.role_changed",
        "person_actlog_target",
        "Changed role from agent to supervisor for maya.target",
        null,
        "2026-04-03T08:00:00.000Z",
      ],
    );
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      [
        admin.id,
        "admin",
        "user.created",
        "person_actlog_target",
        "Created supervisor user maya.target",
        null,
        "2026-04-03T08:01:00.000Z",
      ],
    );
    const response = await auditGET(
      new Request("http://127.0.0.1:3100/api/audit", {
        headers: {
          host: "127.0.0.1:3100",
          cookie: admin.cookie,
          [PAGE_VERSION_HEADER]: pageVersion(),
        },
      }),
    );
    assert.equal(response.status, 200);
    const { entries } = await response.json();
    const roleRow = entries.find((entry) => entry.action === "user.role_changed");
    assert.equal(roleRow.sentence, "Changed Maya Target's role from Agent to Supervisor");
    const createdRow = entries.find((entry) => entry.action === "user.created");
    assert.equal(createdRow.sentence, "Added Maya Target as a Supervisor");
  } finally {
    await seedCenterRecords({ [personKey]: null });
  }
});

test("call rows carry callId for listened, played and read entries, never caller details", () => {
  const names = new Map([["p1", "Maya Chen"]]);
  const listened = shapeAuditEntry(
    {
      id: 5,
      user_id: "p1",
      action: "supervision.ended",
      resource: "call_abc123",
      detail:
        "session=sess_secret; mode=listen; reason=left; seconds=42; caller=Jane Caller +15551234567",
      created_at: "2026-05-01T10:00:00.000Z",
    },
    names,
  );
  assert.equal(listened.callId, "call_abc123");
  assert.equal(listened.sentence, "Listened for 42 s (left)");
  assert.equal(JSON.stringify(listened).includes("15551234567"), false);
  assert.equal(JSON.stringify(listened).includes("sess_secret"), false);
  const played = shapeAuditEntry(
    {
      id: 6,
      user_id: "p1",
      action: "recording.playback",
      resource: "https://cdn.test/rec?token=abc",
      detail: null,
      created_at: "2026-05-01T10:01:00.000Z",
    },
    names,
    new Map(),
  );
  assert.equal(played.callId, null);
  const playedReal = shapeAuditEntry(
    {
      id: 7,
      user_id: "p1",
      action: "recording.playback",
      resource: "rec_playback_1",
      detail: null,
      created_at: "2026-05-01T10:02:00.000Z",
    },
    names,
    new Map([["rec_playback_1", "call_played_2"]]),
  );
  assert.equal(playedReal.callId, "call_played_2");
  const read = shapeAuditEntry(
    {
      id: 8,
      user_id: "p1",
      action: "recording.transcript",
      resource: "rec_playback_1",
      detail: null,
      created_at: "2026-05-01T10:03:00.000Z",
    },
    names,
    new Map([["rec_playback_1", "call_read_3"]]),
  );
  assert.equal(read.callId, "call_read_3");
  const other = shapeAuditEntry(
    {
      id: 9,
      user_id: "p1",
      action: "settings.saved",
      resource: "call_not_a_call_row",
      detail: null,
      created_at: "2026-05-01T10:04:00.000Z",
    },
    names,
  );
  assert.equal(other.callId, null);
});

test("GET /api/audit resolves recording rows to their call id from the call_recordings table", async () => {
  const admin = await signedInUser({ username: "activity.calls", role: "admin" });
  await sql("delete from audit_log");
  await sql("delete from call_recordings where id = $1", ["rec_actlog_1"]);
  await sql(
    "insert into call_recordings (id, call_id, status, command_id, client_state, created_at, updated_at) values ($1,$2,'completed','cmd_actlog_1','cs_actlog_1','2026-05-01T10:00:00.000Z','2026-05-01T10:00:00.000Z')",
    ["rec_actlog_1", "call_recording_1"],
  );
  try {
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      [admin.id, "admin", "recording.playback", "rec_actlog_1", "caller=+15551234567 Jane Caller", null, "2026-05-01T10:05:00.000Z"],
    );
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      [admin.id, "admin", "supervision.ended", "call_live_9", "session=sess_secret; mode=listen; reason=left; seconds=42", null, "2026-05-01T10:06:00.000Z"],
    );
    const response = await auditGET(
      new Request("http://127.0.0.1:3100/api/audit", {
        headers: {
          host: "127.0.0.1:3100",
          cookie: admin.cookie,
          [PAGE_VERSION_HEADER]: pageVersion(),
        },
      }),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    const played = body.entries.find((entry) => entry.action === "recording.playback");
    assert.equal(played.callId, "call_recording_1");
    const listened = body.entries.find((entry) => entry.action === "supervision.ended");
    assert.equal(listened.callId, "call_live_9");
    assert.equal(JSON.stringify(body).includes("15551234567"), false);
    assert.equal(JSON.stringify(body).includes("Jane Caller"), false);
  } finally {
    await sql("delete from call_recordings where id = $1", ["rec_actlog_1"]);
  }
});

test("transcript and role rows use real action names, plain words and no permission codes", () => {
  const transcript = activityFor("recording.transcript", { detail: null, resource: "rec_x" });
  assert.equal(transcript.type, "Recordings");
  assert.equal(transcript.sentence, "Read a recording transcript");

  const created = activityFor("role.created", {
    detail: "Created role Front Desk with 3 permissions",
    resource: "role_front",
  });
  assert.equal(created.type, "People");
  assert.equal(created.sentence, "Created role Front Desk with 3 permissions");

  const createdOne = activityFor("role.created", {
    detail: "Created role Float with 1 permission",
  });
  assert.equal(createdOne.sentence, "Created role Float with 1 permission");

  const changed = activityFor("role.changed", {
    detail: "Changed role Front Desk: added: call:coach, recording:listen; removed: call:join",
    resource: "role_front",
  });
  assert.equal(changed.type, "People");
  assert.equal(
    changed.sentence,
    "Changed role Front Desk: added Coach staff during a call, Play recordings and read transcripts; removed Join a live call",
  );
  assert.equal(changed.sentence.includes("call:"), false);
  assert.equal(changed.sentence.includes("recording:"), false);

  const renamed = activityFor("role.changed", {
    detail:
      "Changed role Front Desk Lead: renamed from Front Desk to Front Desk Lead; added: none; removed: none",
  });
  assert.equal(
    renamed.sentence,
    "Changed role Front Desk Lead (renamed from Front Desk)",
  );

  const deleted = activityFor("role.deleted", { detail: "Deleted role Front Desk" });
  assert.equal(deleted.type, "People");
  assert.equal(deleted.sentence, "Deleted role Front Desk");

  const putBack = activityFor("role.put_back", {
    detail: "Put back role Agent to the starting set: added: call:coach; removed: none",
  });
  assert.equal(putBack.type, "People");
  assert.equal(
    putBack.sentence,
    "Put back role Agent to the starting set: added Coach staff during a call",
  );

  const poison = "hunter2-password https://evil.test +15551234567 Jane Caller call:coach";
  for (const action of ["role.created", "role.changed", "role.deleted", "role.put_back"]) {
    const outcome = activityFor(action, { detail: poison, resource: "+15551234567" });
    assert.equal(outcome.type, "People");
    assert.equal(outcome.sentence.includes("hunter2"), false, action);
    assert.equal(outcome.sentence.includes("+1555"), false, action);
    assert.equal(outcome.sentence.includes("call:"), false, action);
    assert.ok(outcome.sentence.length > 0, action);
  }
  const weirdName = activityFor("role.deleted", { detail: "Deleted role +15551234567" });
  assert.equal(weirdName.sentence, "Deleted a role");
  const unknownCode = activityFor("role.changed", {
    detail: "Changed role Floor: added: secret:token; removed: none",
  });
  assert.equal(
    unknownCode.sentence,
    "Changed role Floor: added another permission",
  );
});

test("role rows read new quoted names fully, including colons, 'to', accents and 60 characters", () => {
  const names = new Map([["person_ana", "Ana Billing"]]);
  const about = (action, detail) =>
    activityFor(action, { resource: "person_ana", detail }, { names }).sentence;
  assert.equal(
    about("user.created", 'Created "Floor Lead" user ana.billing'),
    "Added Ana Billing as a Floor Lead",
  );
  assert.equal(
    about("user.role_changed", 'Changed role from "Floor Lead" to "Billing Team" for ana.billing'),
    "Changed Ana Billing's role from Floor Lead to Billing Team",
  );
  assert.equal(
    about("user.restored", 'Restored ana.billing as "Billing Team"'),
    "Let Ana Billing back in as a Billing Team",
  );
  assert.equal(
    about("user.role_changed", 'Changed role from "Agent" to "Claims: Desk" for ana.billing'),
    "Changed Ana Billing's role from Agent to Claims: Desk",
  );
  assert.equal(
    about("user.created", 'Created "Claims to Billing: Desk" user ana.billing'),
    "Added Ana Billing as a Claims to Billing: Desk",
  );

  const created = activityFor("role.created", {
    detail: 'Created role "Claims: Desk" with 2 permissions',
  });
  assert.equal(created.sentence, "Created role Claims: Desk with 2 permissions");
  const changed = activityFor("role.changed", {
    detail: 'Changed role "Claims to Billing: Desk": added: call:coach; removed: none',
  });
  assert.equal(
    changed.sentence,
    "Changed role Claims to Billing: Desk: added Coach staff during a call",
  );
  const renamed = activityFor("role.changed", {
    detail:
      'Changed role "Billing: Desk": renamed from "Claims: Desk" to "Claims to Billing: Desk"; added: none; removed: none',
  });
  assert.equal(
    renamed.sentence,
    "Changed role Billing: Desk (renamed from Claims: Desk)",
  );
  const renamedTo = activityFor("role.changed", {
    detail:
      'Changed role "Claims to Billing: Desk": renamed from "Claims: Desk" to "Claims to Billing: Desk"; added: none; removed: none',
  });
  assert.equal(
    renamedTo.sentence,
    "Changed role Claims to Billing: Desk (renamed from Claims: Desk)",
  );
  const deleted = activityFor("role.deleted", { detail: 'Deleted role "A to B"' });
  assert.equal(deleted.sentence, "Deleted role A to B");
  const putBack = activityFor("role.put_back", {
    detail:
      'Put back role "Agent to Go" to the starting set: added: none; removed: none',
  });
  assert.equal(
    putBack.sentence,
    "Put back role Agent to Go to the starting set",
  );

  const sixty = "é".repeat(60);
  assert.equal(
    activityFor("role.deleted", { detail: `Deleted role ${JSON.stringify(sixty)}` }).sentence,
    `Deleted role ${sixty}`,
  );
  const marks = "e\u0301quipe";
  assert.equal(
    activityFor("role.deleted", { detail: `Deleted role ${JSON.stringify(marks)}` }).sentence,
    `Deleted role ${marks}`,
  );
  const long = "A".repeat(61);
  assert.equal(
    activityFor("role.changed", {
      detail: `Changed role ${JSON.stringify(long)}: added: none; removed: none`,
    }).sentence,
    "Changed a role",
  );
  assert.equal(
    activityFor("role.deleted", { detail: `Deleted role ${JSON.stringify("Line\nBreak")}` })
      .sentence,
    "Deleted a role",
  );
  assert.equal(
    activityFor("role.deleted", { detail: `Deleted role ${JSON.stringify("+15551234567")}` })
      .sentence,
    "Deleted a role",
  );
});

test("role permission rows use the shared screen labels and merge duplicates", () => {
  const changed = activityFor("role.changed", {
    detail:
      "Changed role Floor: added: call:own, agent:own, settings:write, call:transfer, call:bring_in; removed: call:coach, secret:token",
  });
  assert.equal(
    changed.sentence,
    "Changed role Floor: added Take and make calls, General settings, Transfer and bring in colleagues; removed Coach staff during a call, another permission",
  );
  assert.equal(changed.sentence.includes("call:"), false);
});
