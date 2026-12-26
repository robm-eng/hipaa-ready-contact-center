import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "0";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
]) {
  delete process.env[key];
}

const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { ensureApp, closeApp } = await import("../lib/center/app.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");

const ENV_KEYS = [
  "CENTER_URL",
  "CENTER_SECRET",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
];
const savedEnv = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

test.afterEach(async () => {
  await closeApp().catch(() => {});
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

test("site fills only site-known config values on state and press replies", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-site-config-"));
  const secret = "site-config-center-secret";
  // The actor snapshots process.env once, like the hosted platform builds an
  // actor's settings on start. The API key is its secret; the site-only
  // secrets below are not in the actor's declared settings list.
  process.env.TELNYX_API_KEY = "center-api-key";
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret,
  });
  t.after(async () => {
    await closeApp().catch(() => {});
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });

  process.env.CENTER_URL = local.url;
  process.env.CENTER_SECRET = secret;
  // The site's own environment has no API key here, so Center-owned values
  // must still come from the Center actor (live) and stored settings.
  delete process.env.TELNYX_API_KEY;
  process.env.TELNYX_PUBLIC_KEY = "site-public-key";
  process.env.TELNYX_FAX_APPLICATION_ID = "site-fax-app";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "site-messaging-profile";
  process.env.TELNYX_CONNECTION_ID = "site-env-connection-must-not-win";
  process.env.TELNYX_FROM_NUMBER = "+15550009999";
  await closeApp();

  const app = await ensureApp();
  await app.submit({
    id: "evt-site-config-seed",
    type: "app.bootstrap",
    records: seedCallRecords({
      settings: {
        softphone: false,
        autoRing: false,
        mode: "demo",
        connectionId: "stored_conn",
        fromNumber: "+15550001111",
      },
    }),
  });

  const state = await app.ask("state", { viewer: { role: "admin" } });
  assert.equal(state.mode, "live", "Center API key owns mode");
  assert.equal(state.apiKeyConfigured, true, "Center API key owns apiKeyConfigured");
  assert.equal(state.liveReady, true, "Center API key and stored settings own liveReady");
  assert.equal(state.snapshot.settings.connectionId, "stored_conn");
  assert.equal(state.snapshot.settings.fromNumber, "+15550001111");
  assert.equal(state.signatureEnforced, true, "site public key fills signatureEnforced");
  assert.equal(state.faxSetup.live, true);
  assert.equal(state.faxSetup.applicationIdConfigured, true);
  assert.equal(state.faxSetup.fromNumberConfigured, true);
  assert.equal(state.faxSetup.warning, null);
  assert.equal(state.messagingSetup.live, true);
  assert.equal(state.messagingSetup.profileConfigured, true);
  assert.equal(state.messagingSetup.fromNumberConfigured, true);
  assert.equal(state.messagingSetup.warning, null);

  const light = await app.ask("state", { viewer: { role: "admin" }, light: true });
  assert.equal(light.signatureEnforced, true);
  assert.equal(light.faxSetup.applicationIdConfigured, true);
  assert.equal(light.messagingSetup.profileConfigured, true);

  const scoped = await app.ask("state", {
    viewer: { role: "agent", agentId: "agt_maya" },
  });
  assert.equal(scoped.signatureEnforced, true);
  assert.equal(scoped.snapshot.settings.connectionId, undefined);
  assert.equal(scoped.faxSetup.fromNumberConfigured, true);
  assert.equal(scoped.messagingSetup.fromNumberConfigured, true);

  delete process.env.TELNYX_PUBLIC_KEY;
  const noSignature = await app.ask("state", { viewer: { role: "admin" } });
  assert.equal(noSignature.signatureEnforced, false, "site public key absent is false");
  assert.equal(noSignature.faxSetup.applicationIdConfigured, true, "other site values stay");

  process.env.TELNYX_PUBLIC_KEY = "site-public-key";
  const pressed = await app.press({
    viewer: { role: "admin" },
    agentId: "agt_maya",
    event: { type: "agent.status", agentId: "agt_maya", status: "Available" },
  });
  assert.equal(pressed.ok, true, JSON.stringify(pressed));
  assert.equal(pressed.state.signatureEnforced, true);
  assert.equal(pressed.state.faxSetup.applicationIdConfigured, true);
  assert.equal(pressed.state.messagingSetup.profileConfigured, true);
});
