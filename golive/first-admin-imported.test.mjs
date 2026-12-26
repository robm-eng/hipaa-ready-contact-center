// Runbook check for the first owner login: person login on, no admin yet, and
// an old database whose old `users` table has a row that changeover counted
// but did not import. The shared site password must still set up the first
// admin, and the old user must not become a person.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createOldDatabase } from "../tests/changeover-fixture.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SHARED = "shared-pass-for-first-admin";
const SESSION = "first-admin-import-test-secret";

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(TELNYX_|CC_|COPY_)/.test(key)) continue;
    if (key === "CENTER_URL" || key === "CENTER_SECRET" || key === "CENTER_RELAY_URL") continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

test("person login on, no admin yet: first admin works after changeover from an old database with users", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "first-admin-imported-"));
  const db = path.join(dir, "old.sqlite");
  try {
    createOldDatabase(db, {});
    const before = new DatabaseSync(db);
    try {
      assert.equal(before.prepare("select count(*) as count from users").get().count, 1);
    } finally {
      before.close();
    }

    const change = spawnSync(
      process.execPath,
      ["scripts/changeover.mjs", "--db", db, "--apply", "--json", "--as-of", "2026-12-25T12:00:00.000Z"],
      { cwd: ROOT, encoding: "utf8", env: cleanEnv() },
    );
    assert.equal(change.status, 0, change.stderr || change.stdout);
    const report = JSON.parse(change.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.old.counts.users, 1);

    const probe = `
      import { GET as bootstrapGET } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "app/api/auth/bootstrap/route.js")).href)};
      import { POST as firstAdminPOST } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "app/api/auth/first-admin/route.js")).href)};
      import { stateForTests } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "lib/people.mjs")).href)};
      const base = "http://127.0.0.1:3100";
      const before = await (await bootstrapGET()).json();
      const response = await firstAdminPOST(new Request(base + "/api/auth/first-admin", {
        method: "POST",
        headers: { host: "127.0.0.1:3100", "content-type": "application/json" },
        body: JSON.stringify({
          setup_password: ${JSON.stringify(SHARED)},
          username: "avery.admin",
          display_name: "Avery Admin",
          password: "admin-pass-1234",
        }),
      }));
      const created = await response.json();
      const afterBootstrap = await (await bootstrapGET()).json();
      const people = stateForTests().people.map((person) => ({
        username: person.username,
        role: person.role,
      }));
      console.log(JSON.stringify({ before, status: response.status, created, afterBootstrap, people }));
      process.exit(0);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: ROOT,
      encoding: "utf8",
      env: cleanEnv({
        CC_LOCAL_DB_PATH: db,
        CC_PERSON_LOGIN: "1",
        CC_SESSION_SECRET: SESSION,
        CC_OPERATOR_PASSWORD: SHARED,
      }),
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const out = JSON.parse(child.stdout.trim().split("\n").pop());
    assert.equal(out.before.ok, true);
    assert.equal(out.before.needs_first_admin, true);
    assert.ok(Array.isArray(out.before.lines), "first-admin bootstrap lists lines");
    assert.equal(out.status, 200);
    assert.equal(out.created.ok, true);
    assert.equal(out.created.next, "workspace");
    assert.equal(out.created.person.role, "admin");
    assert.deepEqual(out.afterBootstrap, { ok: true, needs_first_admin: false });
    assert.deepEqual(out.people, [{ username: "avery.admin", role: "admin" }]);

    const after = new DatabaseSync(db);
    try {
      assert.equal(after.prepare("select count(*) as count from users").get().count, 1);
    } finally {
      after.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
