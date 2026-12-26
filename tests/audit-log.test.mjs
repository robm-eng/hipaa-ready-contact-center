import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "../lib/db.mjs";
import { GET as auditGET } from "../app/api/audit/route.js";
import { signedInUser } from "./helpers/person.mjs";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";

function request(url, cookie) {
  const headers = { host: "127.0.0.1:3100", [PAGE_VERSION_HEADER]: pageVersion() };
  if (cookie) headers.cookie = cookie;
  return new Request(url, { method: "GET", headers });
}

async function clearAudit() {
  await sql("delete from audit_log");
}

async function insertAudit({ userId = null, action, resource = null, detail = null, at }) {
  await sql(
    "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
    [userId, "admin", action, resource, detail, null, at],
  );
}

test("GET /api/audit checks audit:read on the server and refuses agents", async () => {
  const agent = await signedInUser({ username: "audit.agent", role: "agent", agentId: "agt_maya" });
  const admin = await signedInUser({ username: "audit.admin", role: "admin" });
  await clearAudit();
  await insertAudit({ userId: "person_admin", action: "auth.login", at: "2026-01-02T10:00:00.000Z" });
  const denied = await auditGET(request("http://127.0.0.1:3100/api/audit", agent.cookie));
  assert.equal(denied.status, 403);
  const allowed = await auditGET(request("http://127.0.0.1:3100/api/audit", admin.cookie));
  assert.equal(allowed.status, 200);
  const body = await allowed.json();
  assert.equal(body.entries.length, 1);
  assert.equal(body.entries[0].action, "auth.login");
});

test("GET /api/audit filters by person, type and from/to date with newest first", async () => {
  const admin = await signedInUser({ username: "audit.filter", role: "admin" });
  await clearAudit();
  await insertAudit({ userId: "person_a", action: "auth.login", at: "2026-01-01T09:00:00.000Z" });
  await insertAudit({ userId: "person_a", action: "user.created", at: "2026-01-02T09:00:00.000Z" });
  await insertAudit({ userId: "person_b", action: "auth.login", at: "2026-01-03T09:00:00.000Z" });
  await insertAudit({ userId: "person_c", action: "ivr.published", at: "2026-01-04T09:00:00.000Z" });

  const all = await (await auditGET(request("http://127.0.0.1:3100/api/audit", admin.cookie))).json();
  assert.deepEqual(all.entries.map((e) => e.action), ["ivr.published", "auth.login", "user.created", "auth.login"]);

  const byPerson = await (
    await auditGET(request("http://127.0.0.1:3100/api/audit?person=person_a", admin.cookie))
  ).json();
  assert.deepEqual(byPerson.entries.map((e) => e.action), ["user.created", "auth.login"]);

  const byType = await (
    await auditGET(request("http://127.0.0.1:3100/api/audit?type=Sign-in", admin.cookie))
  ).json();
  assert.deepEqual(byType.entries.map((e) => e.action), ["auth.login", "auth.login"]);

  const range = await (
    await auditGET(
      request(
        "http://127.0.0.1:3100/api/audit?from=2026-01-02T00%3A00%3A00.000Z&to=2026-01-04T00%3A00%3A00.000Z",
        admin.cookie,
      ),
    )
  ).json();
  assert.deepEqual(range.entries.map((e) => e.action), ["auth.login", "user.created"]);

  const combined = await (
    await auditGET(
      request("http://127.0.0.1:3100/api/audit?person=person_a&type=People", admin.cookie),
    )
  ).json();
  assert.deepEqual(combined.entries.map((e) => e.action), ["user.created"]);

  const injection = await (
    await auditGET(request("http://127.0.0.1:3100/api/audit?person=x%27%20or%201%3D1", admin.cookie))
  ).json();
  assert.equal(injection.entries.length, 0);

  const badDate = await auditGET(request("http://127.0.0.1:3100/api/audit?from=not-a-date", admin.cookie));
  assert.equal(badDate.status, 400);
  const dateOnly = await auditGET(
    request("http://127.0.0.1:3100/api/audit?from=2026-01-02", admin.cookie),
  );
  assert.equal(dateOnly.status, 400);
  const impossible = await auditGET(
    request("http://127.0.0.1:3100/api/audit?from=2026-02-30T00%3A00%3A00.000Z", admin.cookie),
  );
  assert.equal(impossible.status, 400);
  const backwards = await auditGET(
    request(
      "http://127.0.0.1:3100/api/audit?from=2026-01-04T00%3A00%3A00.000Z&to=2026-01-02T00%3A00%3A00.000Z",
      admin.cookie,
    ),
  );
  assert.equal(backwards.status, 400);
  const offsetRange = await (
    await auditGET(
      request(
        "http://127.0.0.1:3100/api/audit?from=2026-01-02T00%3A00%3A00-05%3A00&to=2026-01-04T00%3A00%3A00-05%3A00",
        admin.cookie,
      ),
    )
  ).json();
  assert.deepEqual(offsetRange.entries.map((e) => e.action), ["auth.login", "user.created"]);
});

test("GET /api/audit pages 50 at a time with an id cursor, newest first", async () => {
  const admin = await signedInUser({ username: "audit.page", role: "admin" });
  await clearAudit();
  for (let i = 1; i <= 55; i += 1) {
    const minute = String(i).padStart(2, "0");
    await insertAudit({
      userId: "person_page",
      action: "auth.login",
      at: `2026-02-01T10:${minute}:00.000Z`,
    });
  }
  const page1 = await (await auditGET(request("http://127.0.0.1:3100/api/audit", admin.cookie))).json();
  assert.equal(page1.entries.length, 50);
  const ids1 = page1.entries.map((e) => Number(e.id));
  assert.deepEqual(ids1, [...ids1].sort((a, b) => b - a));
  assert.equal(page1.nextCursor, String(ids1[49]));
  const rows = await sql("select id from audit_log order by id desc");
  const allIds = rows.map((r) => Number(r.id));
  assert.equal(ids1[0], allIds[0]);
  assert.deepEqual(ids1, allIds.slice(0, 50));

  const page2 = await (
    await auditGET(request(`http://127.0.0.1:3100/api/audit?cursor=${page1.nextCursor}`, admin.cookie))
  ).json();
  assert.equal(page2.entries.length, 5);
  assert.deepEqual(
    page2.entries.map((e) => Number(e.id)),
    allIds.slice(50),
  );
  assert.equal(page2.nextCursor, null);
});

test("GET /api/audit keeps filtering and limits in SQL with bound values", async () => {
  const admin = await signedInUser({ username: "audit.sql", role: "admin" });
  await clearAudit();
  await insertAudit({ userId: "person_sql", action: "auth.login", at: "2026-03-01T09:00:00.000Z" });
  const { listAuditPage } = await import("../lib/auth.mjs");
  const seen = [];
  const result = await listAuditPage({
    person: "person_sql",
    actions: ["auth.login"],
    from: "2026-03-01T00:00:00.000Z",
    to: "2026-03-02T00:00:00.000Z",
    cursor: null,
    limit: 50,
    execute: async (text, params) => {
      seen.push({ text, params });
      return sql(text, params);
    },
  });
  assert.equal(result.entries.length, 1);
  assert.equal(seen.length, 1);
  assert.match(seen[0].text, /where/i);
  assert.match(seen[0].text, /order by id desc/i);
  assert.match(seen[0].text, /limit \$\d+/i);
  assert.equal(seen[0].text.includes("person_sql"), false);
  assert.ok(seen[0].params.includes("person_sql"));
  assert.ok(seen[0].params.includes(51));
  assert.equal(result.nextCursor, null);
});
