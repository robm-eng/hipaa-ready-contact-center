import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

// Another process (a test runner, inspector, or backup) can hold a short read
// lock on the local SQLite file. A web write must wait for it instead of
// failing the request with a SQLite busy error.
test("local SQLite writes wait for a short reader lock instead of failing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aie-db-busy-"));
  const file = join(dir, "busy.sqlite");
  process.env.CC_LOCAL_DB_PATH = file;
  const { batchSql } = await import("../lib/db.mjs");
  await batchSql([{ sql: "select 1 as ok", params: [] }]);

  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.env.BUSY_DB_FILE);
    db.exec("begin");
    db.prepare("select name from schema_migrations").all();
    process.stdout.write("LOCKED\\n");
    setTimeout(() => {
      db.exec("commit");
      db.close();
      process.exit(0);
    }, 600);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, BUSY_DB_FILE: file },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error("lock holder never locked")), 5000);
      child.on("exit", () => clearTimeout(timer));
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
        if (out.includes("LOCKED")) { clearTimeout(timer); resolve(); }
      });
      child.on("exit", (code) => {
        if (!out.includes("LOCKED")) reject(new Error(`lock holder exited early with ${code}`));
      });
    });
    const started = Date.now();
    await batchSql([
      {
        sql: "insert into schema_migrations (name) values (?)",
        params: ["busy-lock-test"],
      },
    ]);
    assert.ok(Date.now() - started >= 300, "the write waited for the lock holder");
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
