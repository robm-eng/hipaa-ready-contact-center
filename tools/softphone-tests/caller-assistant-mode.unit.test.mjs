// Proof that live/caller-assistant-mode.cjs --set installs the hold-waiting
// wording and --restore puts the original instructions, tools and time limit
// back exactly. Runs against a local fake Telnyx server; never touches the
// real API or the real assistant snapshot.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "live", "caller-assistant-mode.cjs");

function runCli(mode, env, extra = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(env)) if (!/^TELNYX_/.test(k)) clean[k] = v;
  Object.assign(clean, env, extra);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, mode], { cwd: HERE, env: clean, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

test("caller-assistant-mode --set adds hold wording and --restore restores text, tools and limit exactly", async () => {
  const original = {
    id: "assistant-fake-local",
    instructions: "ORIGINAL CALLER ASSISTANT TEXT. Say your caller word and stay on the line.",
    tools: [{ type: "send_dtmf" }, { type: "hangup" }],
    telephony_settings: { time_limit_secs: 120, noise_suppression: "enabled" },
  };
  let state = JSON.parse(JSON.stringify(original));
  const posts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      if (req.method === "GET" && req.url === `/v2/ai/assistants/${original.id}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: state }));
        return;
      }
      if (req.method === "POST" && req.url === `/v2/ai/assistants/${original.id}`) {
        posts.push(body);
        state = {
          ...state,
          ...(body.instructions != null ? { instructions: body.instructions } : {}),
          ...(body.telephony_settings != null ? { telephony_settings: body.telephony_settings } : {}),
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: state }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: [{ title: "not found" }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spcam-"));
  const snapshotFile = path.join(tmp, "snapshot.json");
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TELNYX_API_KEY: "fake-local-test-key",
    SOFTPHONE_TELNYX_API_BASE: `http://127.0.0.1:${port}/v2`,
    SOFTPHONE_CALLER_SNAPSHOT: snapshotFile,
    SOFTPHONE_CALLER_ASSISTANT_ID: original.id,
  };
  try {
    const set1 = await runCli("--set", env, { CALLER_LIMIT_SECS: "180" });
    assert.equal(set1.status, 0, set1.stderr || set1.stdout);
    const setOut = JSON.parse(set1.stdout);
    assert.equal(setOut.mode, "set");
    assert.equal(state.telephony_settings.time_limit_secs, 180);
    assert.match(state.instructions, /pelican copper marigold/);
    assert.match(state.instructions, /up to three minutes/i);
    assert.match(state.instructions, /Never hang up because of silence/i);
    assert.equal(fs.statSync(snapshotFile).mode & 0o777, 0o600);
    const snap = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
    assert.equal(snap.instructions, original.instructions);
    assert.equal(snap.time_limit_secs, 120);

    // A second --set must not overwrite the original snapshot.
    const set2 = await runCli("--set", env);
    assert.equal(set2.status, 0, set2.stderr || set2.stdout);
    const snap2 = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
    assert.equal(snap2.instructions, original.instructions);
    assert.equal(snap2.time_limit_secs, 120);

    const restore = await runCli("--restore", env);
    assert.equal(restore.status, 0, restore.stderr || restore.stdout);
    const restored = JSON.parse(restore.stdout);
    assert.equal(restored.restored, true);
    assert.equal(restored.time_limit_secs, 120);
    assert.equal(state.instructions, original.instructions);
    assert.deepEqual(state.tools, original.tools);
    assert.equal(state.telephony_settings.time_limit_secs, 120);
    assert.equal(state.telephony_settings.noise_suppression, original.telephony_settings.noise_suppression);
    assert.ok(posts.length >= 3);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
