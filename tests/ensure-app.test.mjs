import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listenLocalCenter } from "../lib/center/edge/local.mjs";
import { ensureApp, closeApp, openApp } from "../lib/center/app.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";

// These tests drive the Center door, actor sender and record transfer with
// internal events and direct seeds, not person sessions; pin sign-in off so
// their promise holds in both suites.
process.env.CC_PERSON_LOGIN = "0";

const saved = { url: process.env.CENTER_URL, secret: process.env.CENTER_SECRET };

test.afterEach(async () => {
  if (saved.url === undefined) delete process.env.CENTER_URL;
  else process.env.CENTER_URL = saved.url;
  if (saved.secret === undefined) delete process.env.CENTER_SECRET;
  else process.env.CENTER_SECRET = saved.secret;
  await closeApp();
});

test("ensureApp picks the remote app when CENTER_URL and CENTER_SECRET are set", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-ensure-app-"));
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: "ensure-secret",
  });
  t.after(async () => {
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });
  delete process.env.CENTER_URL;
  delete process.env.CENTER_SECRET;
  const localApp = await ensureApp();
  assert.equal(typeof localApp.submit, "function");
  assert.equal(typeof localApp.ask, "function");
  assert.equal(typeof localApp.press, "function");
  assert.equal(typeof localApp.subscribe, "function");
  assert.deepEqual(Object.keys(localApp).sort(), ["ask", "press", "submit", "subscribe"]);
  const agent = await localApp.ask("agent", { agentId: "agt_maya" });
  assert.ok(agent || agent === null);

  process.env.CENTER_URL = local.url;
  process.env.CENTER_SECRET = "ensure-secret";
  await closeApp();
  const remoteApp = await ensureApp();
  assert.equal(await ensureApp(), remoteApp, "one remote app per process");
  assert.equal(typeof remoteApp.submit, "function");
  assert.equal(typeof remoteApp.ask, "function");
  assert.equal(typeof remoteApp.press, "function");
  assert.equal(typeof remoteApp.subscribe, "function");
  assert.deepEqual(Object.keys(remoteApp).sort(), ["ask", "press", "submit", "subscribe"]);
  await remoteApp.submit({ id: "evt-ensure-seed", type: "app.bootstrap", records: seedCallRecords() });
  const remoteAgent = await remoteApp.ask("agent", { agentId: "agt_maya" });
  assert.equal(remoteAgent.display_name, "Maya Chen");
  const localAgain = await openApp();
  assert.equal(typeof localAgain.ask, "function");
});
