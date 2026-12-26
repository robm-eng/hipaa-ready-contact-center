// The release rehearsal takes the old commit itself (--old-commit <git-ref>).
// That old commit is the final live commit and has recording tables, so the
// rehearsal exports the commit, links node_modules beside it, seeds one
// fictional recording row, and checks call_recordings/recording_settings stay
// exactly as they were through forward and way back.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  RECORDING_TABLES,
  materializeOldCommit,
  oldDirFor,
  readRecordingTables,
  recordingTablesPresent,
  recordingTablesUnchanged,
  resolveOldCommit,
  seedRecordingFixture,
} from "../scripts/rehearsal/run.mjs";

const RUNNER = fileURLToPath(new URL("../scripts/rehearsal/run.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function tempRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "rehearsal-old-commit-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(path.join(dir, "package.json"), '{"name":"old","version":"1.0.0"}\n');
  writeFileSync(path.join(dir, ".gitignore"), "node_modules\n");
  mkdirSync(path.join(dir, "migrations"), { recursive: true });
  writeFileSync(path.join(dir, "migrations", "013_recording.sql"), "select 1;\n");
  mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "export {};\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "old live commit"]);
  return dir;
}

function recordingDb() {
  const dir = mkdtempSync(path.join(tmpdir(), "rehearsal-recording-"));
  const dbPath = path.join(dir, "old.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table call_recordings (
      id text primary key,
      call_id text not null unique,
      status text not null default 'starting',
      command_id text not null,
      client_state text not null,
      bucket_path text,
      duration_seconds integer,
      created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    create table recording_settings (
      id text primary key,
      record_calls integer not null default 0,
      notice_enabled integer not null default 0,
      notice_text text not null default 'Made-up notice.',
      retention_days integer not null default 30,
      updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_by text
    );
  `);
  db.close();
  return { dir, dbPath };
}

test("old commit is resolved and exported with node_modules linked beside it", () => {
  const repo = tempRepo();
  try {
    const sha = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(resolveOldCommit("HEAD", { repoRoot: repo }), sha);
    const dir = materializeOldCommit("HEAD", { workDir: ".tmp-work", repoRoot: repo });
    assert.ok(dir.startsWith(path.join(repo, ".tmp-work")));
    assert.equal(readFileSync(path.join(dir, "package.json"), "utf8"), '{"name":"old","version":"1.0.0"}\n');
    assert.ok(existsSync(path.join(dir, "migrations", "013_recording.sql")));
    assert.ok(lstatSync(path.join(dir, "node_modules")).isSymbolicLink());
    assert.ok(existsSync(path.join(dir, "node_modules", "pkg", "index.js")));
    assert.throws(() => resolveOldCommit("no-such-ref", { repoRoot: repo }), /old commit not found/);
    assert.equal(oldDirFor({ oldDir: ".build/live-copy", repoRoot: repo }), ".build/live-copy");
    assert.equal(oldDirFor({ oldCommit: "HEAD", workDir: ".tmp-work", repoRoot: repo }), dir);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("recording tables are seeded with a fictional row and compared whole", () => {
  const { dir, dbPath } = recordingDb();
  try {
    assert.deepEqual(recordingTablesPresent(dbPath), ["call_recordings", "recording_settings"]);
    assert.deepEqual([...RECORDING_TABLES].sort(), ["call_recordings", "recording_settings"]);
    const empty = readRecordingTables(dbPath);
    assert.equal(empty.call_recordings.length, 0);
    assert.equal(empty.recording_settings.length, 0);

    const seeded = seedRecordingFixture(dbPath);
    assert.equal(seeded.seeded, true);
    const before = readRecordingTables(dbPath);
    assert.equal(before.call_recordings.length, 1);
    assert.equal(before.recording_settings.length, 1);
    assert.equal(before.call_recordings[0].id, "rec_rehearsal_1");
    assert.equal(before.call_recordings[0].call_id, "call_finished_1");
    assert.equal(before.recording_settings[0].id, "main");
    assert.equal(seedRecordingFixture(dbPath).seeded, false);
    assert.equal(recordingTablesUnchanged(before, readRecordingTables(dbPath)), true);

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("update recording_settings set record_calls = 0 where id = 'main'").run();
    } finally {
      db.close();
    }
    assert.equal(recordingTablesUnchanged(before, readRecordingTables(dbPath)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("absent recording tables may appear empty but never filled", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rehearsal-recording-none-"));
  const dbPath = path.join(dir, "none.sqlite");
  try {
    const db = new DatabaseSync(dbPath);
    db.exec("create table other (id text)");
    db.close();
    assert.deepEqual(recordingTablesPresent(dbPath), []);
    const before = readRecordingTables(dbPath);
    assert.equal(before.call_recordings, null);
    assert.equal(recordingTablesUnchanged(before, { call_recordings: [], recording_settings: null }), true);
    assert.equal(
      recordingTablesUnchanged(before, { call_recordings: [{ id: "x" }], recording_settings: null }),
      false,
    );
    assert.equal(seedRecordingFixture(dbPath).seeded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the runner refuses an unknown --old-commit before starting anything", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rehearsal-cli-"));
  try {
    const result = spawnSync(
      process.execPath,
      [RUNNER, "--rehearse", "--old-commit", "no-such-commit", "--work-dir", dir, "--db", path.join(dir, "r.sqlite")],
      { cwd: ROOT, encoding: "utf8", timeout: 20000 },
    );
    assert.notEqual(result.status, 0);
    assert.match(`${result.stderr}\n${result.stdout}`, /old commit not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
