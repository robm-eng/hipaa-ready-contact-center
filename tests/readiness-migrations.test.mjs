// The live database used the recording migration name 013_recording.sql.
// This release ships the same file as 016_recording.sql, so a row count of
// schema_migrations is one higher than the number of files here. Readiness
// compares by release file name only.
//
// The public template is a single-commit snapshot, so this test rebuilds that
// older shape from the current release files instead of a missing git object.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const OLD_RECORDING_NAME = "013_recording.sql";
const RELEASE_RECORDING_NAME = "016_recording.sql";

test("readiness reports missing 0 on a database built with the old recording migration name, and recording rows survive new migrations", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "readiness-old-recording-"));
  const dbPath = join(dir, "live.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const releaseFiles = readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort();
  assert.ok(releaseFiles.includes(RELEASE_RECORDING_NAME));
  assert.ok(!releaseFiles.includes(OLD_RECORDING_NAME));

  // Build the database as the older release did: same recording SQL, old file name.
  const db = new DatabaseSync(dbPath);
  db.exec("create table if not exists schema_migrations (name text primary key)");
  for (const file of releaseFiles) {
    const sqlName = file === RELEASE_RECORDING_NAME ? OLD_RECORDING_NAME : file;
    db.exec(readFileSync(join("migrations", file), "utf8"));
    db.prepare("insert into schema_migrations (name) values (?)").run(sqlName);
  }
  db.prepare(
    "insert into call_recordings (id, call_id, status, command_id, client_state, bucket_path, retention_days) values (?, ?, ?, ?, ?, ?, ?)",
  ).run("rec_old_1", "call_old_1", "completed", "cmd_old", "cs_old", "old/path.mp3", 30);
  db.prepare(
    "insert into recording_settings (id, record_calls, notice_enabled, transcripts_enabled, retention_days, updated_by) values (?, ?, ?, ?, ?, ?)",
  ).run("default", 1, 1, 0, 14, "old-user");
  db.close();

  process.env.CC_LOCAL_DB_PATH = dbPath;
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_PUBLIC_KEY = "test-public-key";
  t.after(() => {
    delete process.env.CC_LOCAL_DB_PATH;
    delete process.env.TELNYX_API_KEY;
    delete process.env.TELNYX_PUBLIC_KEY;
  });
  const { GET } = await import("../app/health/readiness/route.js");
  const res = await GET(new Request("https://desk.example.test/health/readiness?deep=1"));
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(body.checks.migrations.ok, true);
  assert.deepEqual(body.checks.migrations.detail.missing, []);
  assert.equal(body.checks.migrations.detail.missingCount, 0);
  assert.equal(body.checks.migrations.detail.releaseFiles, releaseFiles.length);

  const after = new DatabaseSync(dbPath);
  const names = after.prepare("select name from schema_migrations order by name").all().map((row) => row.name);
  assert.ok(names.includes(OLD_RECORDING_NAME), "old renamed row is kept");
  assert.ok(names.includes(RELEASE_RECORDING_NAME), "new file name is recorded");
  for (const file of releaseFiles) assert.ok(names.includes(file), `applied ${file}`);
  assert.ok(names.length > releaseFiles.length, "old row makes the row total one higher than file count");
  assert.deepEqual(
    { ...after.prepare("select id, call_id, status, bucket_path, retention_days from call_recordings").get() },
    { id: "rec_old_1", call_id: "call_old_1", status: "completed", bucket_path: "old/path.mp3", retention_days: 30 },
  );
  assert.deepEqual(
    { ...after.prepare("select id, record_calls, notice_enabled, transcripts_enabled, retention_days, updated_by from recording_settings").get() },
    { id: "default", record_calls: 1, notice_enabled: 1, transcripts_enabled: 0, retention_days: 14, updated_by: "old-user" },
  );

  // Failure path: a missing release file is named, and the count is the
  // number of missing names, never a total row count.
  after.prepare("delete from schema_migrations where name = ?").run("031_changeover_requests.sql");
  after.close();
  const missingRes = await GET(new Request("https://desk.example.test/health/readiness?deep=1"));
  const missingBody = await missingRes.json();
  assert.equal(missingBody.checks.migrations.ok, false);
  assert.deepEqual(missingBody.checks.migrations.detail.missing, ["031_changeover_requests.sql"]);
  assert.equal(missingBody.checks.migrations.detail.missingCount, 1);
});
