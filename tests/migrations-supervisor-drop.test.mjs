import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const MIGRATION = "020_drop_supervisor_action_log.sql";

function startApp(file) {
  const script = `
    import { openApp, closeApp } from "./lib/center/app.mjs";
    const app = await openApp();
    await app.ask("state", { viewer: { role: "admin" } }).catch(() => null);
    await closeApp();
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  `;
  const env = { ...process.env, CC_LOCAL_DB_PATH: file };
  delete env.TELNYX_API_KEY;
  delete env.TELNYX_PUBLIC_KEY;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(result.status, 0, `start failed: ${result.stderr || result.stdout}`);
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  assert.deepEqual(JSON.parse(line), { ok: true });
}

function inspect(file) {
  const script = `
    import { sql } from "./lib/db.mjs";
    const oldTable = await sql("select name from sqlite_master where type = 'table' and name = 'supervisor_action_log'");
    const applied = await sql("select name from schema_migrations where name = ?", [${JSON.stringify(MIGRATION)}]);
    console.log(JSON.stringify({ oldTable, applied }));
    process.exit(0);
  `;
  const env = { ...process.env, CC_LOCAL_DB_PATH: file };
  delete env.TELNYX_API_KEY;
  delete env.TELNYX_PUBLIC_KEY;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(result.status, 0, `inspect failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout.trim().split("\n").filter(Boolean).pop());
}

function withTempDir(run) {
  const dir = mkdtempSync(path.join(tmpdir(), "aie-drop-migration-"));
  return Promise.resolve()
    .then(() => run(path.join(dir, "center.sqlite")))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("a new database starts and records the supervisor log drop migration", async () => {
  await withTempDir(async (file) => {
    await startApp(file);
    const state = inspect(file);
    assert.deepEqual(state.oldTable, []);
    assert.deepEqual(state.applied, [{ name: MIGRATION }]);
  });
});

test("an old database with supervisor_action_log starts and drops the table", async () => {
  await withTempDir(async (file) => {
    const db = new DatabaseSync(file);
    db.exec("create table if not exists schema_migrations (name text primary key)");
    const files = readdirSync("migrations")
      .filter((name) => name.endsWith(".sql") && name < MIGRATION)
      .sort();
    for (const name of files) {
      const text = readFileSync(path.join("migrations", name), "utf8");
      if (text.trim()) db.exec(text);
      db.prepare("insert into schema_migrations (name) values (?)").run(name);
    }
    db.prepare(
      "insert into supervisor_action_log (call_id, action, mode) values (?, ?, ?)",
    ).run("call_old", "supervisor", "monitor");
    db.close();

    await startApp(file);
    const state = inspect(file);
    assert.deepEqual(state.oldTable, []);
    assert.deepEqual(state.applied, [{ name: MIGRATION }]);
  });
});
