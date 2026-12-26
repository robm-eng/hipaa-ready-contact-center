import test from "node:test";
import assert from "node:assert/strict";
import * as auditRoute from "../app/api/audit/route.js";
import { sql } from "../lib/db.mjs";
import { writeAudit } from "../lib/auth.mjs";
import { ACTIVITY_TABLE, activityFor } from "../lib/activity.mjs";
import { seedCenterRecords, signedInUser } from "./helpers/person.mjs";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";

const SECRETS = [
  "hunter2-password",
  "https://evil.test/reset?token=abc123",
  "+15551234567",
  "(555) 123-4567",
  "Jane Caller",
  "Patient has a rash on the left arm",
  "sk-secret-link-token",
];

function request(cookie) {
  return new Request("http://127.0.0.1:3100/api/audit", {
    headers: {
      host: "127.0.0.1:3100",
      cookie,
      [PAGE_VERSION_HEADER]: pageVersion(),
    },
  });
}

function assertClean(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of SECRETS) {
    assert.equal(text.includes(secret), false, `${label} leaked ${secret}`);
  }
  assert.equal(/\+1\d{10}/.test(text), false, `${label} leaked a phone number`);
  assert.equal(/https?:\/\//.test(text), false, `${label} leaked a link`);
}

test("activity entries never expose passwords, links, phone numbers, caller names or note text", async () => {
  const admin = await signedInUser({ username: "privacy.admin", role: "admin" });
  await sql("delete from audit_log");
  const personKey = "person:person_privacy_staff";
  await seedCenterRecords({
    [personKey]: {
      id: "person_privacy_staff",
      username: "maya.staff",
      display_name: "Maya Staff",
      role: "agent",
      active: false,
    },
  });
  const poisoned = `password=${SECRETS[0]} link=${SECRETS[1]} phone=${SECRETS[2]} caller=${SECRETS[4]} note=${SECRETS[5]}`;
  try {
    await writeAudit({
      userId: "person_privacy_staff",
      role: "agent",
      action: "auth.login_failed",
      resource: SECRETS[1],
      detail: poisoned,
      ip: "203.0.113.9",
    });
    await writeAudit({
      userId: "person_privacy_staff",
      role: "agent",
      action: "call.outbound",
      resource: SECRETS[2],
      detail: `destination=${SECRETS[2]} callerName=${SECRETS[4]} note=${SECRETS[5]}`,
    });
    await writeAudit({
      userId: "person_privacy_staff",
      role: "agent",
      action: "recording.playback",
      resource: `https://cdn.test/rec?token=${SECRETS[6]}`,
      detail: poisoned,
    });
    await writeAudit({
      userId: "person_privacy_staff",
      role: "agent",
      action: "supervision.ended",
      resource: "call_secret",
      detail: `session=sess_secret; mode=listen; reason=left; seconds=42; note=${SECRETS[5]}; caller=${SECRETS[4]}`,
    });
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      [
        "person_privacy_staff",
        "admin",
        "call.some_new_action",
        SECRETS[1],
        `${poisoned} ${SECRETS[6]}`,
        "198.51.100.44",
        "2026-05-01T10:00:00.000Z",
      ],
    );

    const before = await sql("select * from audit_log order by id");
    const response = await auditRoute.GET(request(admin.cookie));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.entries.length >= 5);
    assertClean(body.entries);
    const supervision = body.entries.find((entry) => entry.action === "supervision.ended");
    assert.equal(supervision.sentence, "Listened for 42 s (left)");
    assert.equal(supervision.personName, "Maya Staff");
    assert.equal(supervision.callId, "call_secret");
    const played = body.entries.find((entry) => entry.action === "recording.playback");
    assert.equal(played.callId, null);
    const unknown = body.entries.find((entry) => entry.action === "call.some_new_action");
    assert.equal(unknown.sentence, "call.some_new_action");
    assert.equal(unknown.type, null);
    assert.equal(unknown.callId, null);
    for (const entry of body.entries) {
      assert.deepEqual(
        Object.keys(entry).sort(),
        ["action", "at", "callId", "id", "personId", "personName", "sentence", "type"],
      );
    }
    const after = await sql("select * from audit_log order by id");
    assert.deepEqual(after, before, "reading the activity log never changes an entry");
  } finally {
    await seedCenterRecords({ [personKey]: null });
  }
});

test("every activity table sentence ignores poisoned detail and resource data", () => {
  const poisoned = SECRETS.join(" ");
  for (const action of Object.keys(ACTIVITY_TABLE)) {
    const outcome = activityFor(action, { detail: poisoned, resource: poisoned });
    assert.ok(typeof outcome.sentence === "string" && outcome.sentence.length > 0, action);
    assertClean(outcome.sentence, action);
  }
});

test("there is no way to change or delete an activity entry through the audit API", async () => {
  assert.deepEqual(
    Object.keys(auditRoute).filter((key) => key !== "dynamic" && key !== "runtime"),
    ["GET"],
  );
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(auditRoute[method], undefined);
  }
  const admin = await signedInUser({ username: "privacy.readonly", role: "admin" });
  await sql("delete from audit_log");
  await writeAudit({ userId: "u_readonly", role: "admin", action: "auth.login", detail: "Signed in" });
  const before = await sql("select * from audit_log order by id");
  const response = await auditRoute.GET(request(admin.cookie));
  assert.equal(response.status, 200);
  const after = await sql("select * from audit_log order by id");
  assert.deepEqual(after, before);
});
