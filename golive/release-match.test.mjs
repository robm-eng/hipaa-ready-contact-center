import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "release-match.mjs");

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

function makeRepo(t) {
  const repo = mkdtempSync(path.join(os.tmpdir(), "relmatch-repo-"));
  const bareParent = mkdtempSync(path.join(os.tmpdir(), "relmatch-bare-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bareParent, { recursive: true, force: true });
  });
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(path.join(repo, "file.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "one"]);
  const remote = path.join(bareParent, "remote.git");
  git(bareParent, ["clone", "-q", "--bare", repo, remote]);
  git(repo, ["remote", "add", "github", remote]);
  const full = git(repo, ["rev-parse", "HEAD"]);
  const short = git(repo, ["rev-parse", "--short=12", full]);
  return { repo, remote, full, short };
}

async function standIn(t, body) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function run(repo, commit, site, relay) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [SCRIPT, commit, "--site", site.url, "--relay", relay.url, "--repo", repo],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

test("release-match prints one line each and exits 0 when site, sound program and github agree", async (t) => {
  const { repo, full, short } = makeRepo(t);
  const site = await standIn(t, { ok: true, pageVersion: short });
  const relay = await standIn(t, { ok: true, relayVersion: short });
  const result = await run(repo, full, site, relay);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], `site commit: ${short} matches ${short}`);
  assert.equal(lines[1], `sound program commit: ${short} matches ${short}`);
  assert.equal(lines[2], `github remote: ${short} is on github`);
  assert.deepEqual(site.requests, ["GET /health"]);
  assert.deepEqual(relay.requests, ["GET /health"]);
});

test("release-match exits 1 when either commit or the github remote differs", async (t) => {
  const { repo, full, short } = makeRepo(t);
  const site = await standIn(t, { ok: true, pageVersion: "aaaaaaaaaaaa" });
  const relay = await standIn(t, { ok: true, relayVersion: short });
  const mismatch = await run(repo, full, site, relay);
  assert.equal(mismatch.status, 1);
  const first = mismatch.stdout.trim().split("\n");
  assert.equal(first.length, 3);
  assert.equal(first[0], `site commit: aaaaaaaaaaaa does not match ${short}`);
  assert.equal(first[1], `sound program commit: ${short} matches ${short}`);
  assert.match(first[2], /is on github/);

  writeFileSync(path.join(repo, "file.txt"), "two\n");
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "two"]);
  const nextFull = git(repo, ["rev-parse", "HEAD"]);
  const nextShort = git(repo, ["rev-parse", "--short=12", nextFull]);
  const nextSite = await standIn(t, { ok: true, pageVersion: nextShort });
  const nextRelay = await standIn(t, { ok: true, relayVersion: nextShort });
  const remote = await run(repo, nextFull, nextSite, nextRelay);
  assert.equal(remote.status, 1);
  const last = remote.stdout.trim().split("\n");
  assert.equal(last[0], `site commit: ${nextShort} matches ${nextShort}`);
  assert.equal(last[1], `sound program commit: ${nextShort} matches ${nextShort}`);
  assert.equal(last[2], `github remote: ${nextShort} is not on github`);
});

test("release-match reports a missing sound program commit as a difference", async (t) => {
  const { repo, full, short } = makeRepo(t);
  const site = await standIn(t, { ok: true, pageVersion: short });
  const relay = await standIn(t, { ok: true });
  const result = await run(repo, full, site, relay);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /sound program commit: missing \(released [0-9a-f]{12}\)/);
});
