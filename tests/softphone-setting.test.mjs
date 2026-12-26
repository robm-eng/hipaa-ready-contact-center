import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "0";
for (const key of [
  "CENTER_RELAY_URL",
  "SOFTPHONE_RELAY_URL",
  "SOFTPHONE",
  "SOFTPHONE_RELAY_SECRET",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "COPY_OF_LIVE",
]) {
  delete process.env[key];
}

const NOW = Date.now();
const RELAY = "https://copy-relay.example.test";
const COPY_ENV = { CENTER_RELAY_URL: RELAY };

const softphone = await import("../lib/softphone.mjs");
const { LIVE_RELAY_URL } = await import("../lib/copy-guard.mjs");
const { importLegacy } = await import("../lib/center/import-legacy.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");

function legacyBatch({ config = null } = {}) {
  const entry = (results = []) => ({ results, meta: { changes: 0 } });
  const out = Array.from({ length: 13 }, () => entry([]));
  if (config) out[0] = entry([{ data: JSON.stringify(config) }]);
  return async () => out;
}

test("softphone setting derives browser calling from plain settings without the relay secret", () => {
  assert.equal(typeof softphone.softphoneSetting, "function");
  assert.equal(softphone.softphoneSetting({}), false);
  assert.equal(softphone.softphoneSetting({ CENTER_RELAY_URL: RELAY }), true);
  assert.equal(softphone.softphoneSetting({ SOFTPHONE_RELAY_URL: RELAY }), true);
  assert.equal(
    softphone.softphoneSetting({ CENTER_RELAY_URL: RELAY, SOFTPHONE: "0" }),
    false,
  );
  assert.equal(
    softphone.softphoneSetting({ CENTER_RELAY_URL: LIVE_RELAY_URL, COPY_OF_LIVE: "1" }),
    false,
  );
  assert.equal(
    softphone.softphoneSetting({ CENTER_RELAY_URL: RELAY, COPY_OF_LIVE: "1" }),
    true,
  );
  assert.equal(
    softphone.softphoneConfig({ CENTER_RELAY_URL: RELAY }).enabled,
    false,
    "the secret is still required before actual browser audio is set up",
  );
});

test("softphone setting is never imported, stored or trusted; Center derives it on start and refresh", async () => {
  const oldConfig = {
    settings: { autoRing: true, softphone: true, mode: "demo" },
  };
  const records = await importLegacy(NOW, {
    batch: legacyBatch({ config: oldConfig }),
    env: COPY_ENV,
  });
  assert.equal(
    Object.hasOwn(records.settings, "softphone"),
    false,
    "import ignores both the old stored value and env requirements, and stores no softphone flag",
  );

  const backing = new MemoryStore({ records, version: 1 });
  const commits = [];
  const store = {
    load: () => backing.load(),
    commit: async (changed, options) => {
      commits.push(JSON.parse(JSON.stringify(changed)));
      return backing.commit(changed, options);
    },
  };
  const app = await openApp({
    store,
    clock: () => NOW,
    start: false,
    env: COPY_ENV,
  });
  try {
    const admin = app.read({ role: "admin" });
    assert.equal(admin.softphone.enabled, true);
    assert.equal(admin.snapshot.settings.softphone, true);

    const state = await app.ask("state", { viewer: { role: "admin" } });
    assert.equal(state.softphone.enabled, true);
    assert.equal(state.snapshot.settings.softphone, true);

    for (const [agentId, tab] of [
      ["agt_maya", "tab-maya"],
      ["agt_luis", "tab-luis"],
    ]) {
      await app.submit({
        type: "call.setBrowserPresence",
        agentId,
        patch: { tab, ready: true, mic: "granted", epoch: "e1", seq: 1 },
        now: NOW,
      });
    }
    await app.submit({
      type: "call.enqueueInbound",
      input: {
        caller_number: "+12125550100",
        destination_number: "+12028675300",
        queue_id: "q_intake",
      },
    });
    const call = Object.entries(app.center.read())
      .filter(([key]) => key.startsWith("call:"))
      .map(([, value]) => value)[0];
    assert.ok(call, "inbound call was created");
    assert.equal(call.offered_agent_id, "agt_maya");
    assert.equal(call.staff_audio, "browser", "the call is offered in the browser");

    const result = await app.submit({
      type: "call.updateSettings",
      internal: true,
      patch: { autoRing: true, softphone: false, retentionDays: 31 },
    });
    assert.equal(result.result?.settings?.retentionDays, 31);
    const after = app.center.read().settings;
    assert.equal(after.retentionDays, 31);
    assert.equal(after.softphone, true, "a stored softphone value is ignored and derivation wins");
    assert.ok(commits.length > 0, "the settings change was saved");
    for (const changed of commits) {
      if (Object.hasOwn(changed, "settings")) {
        assert.equal(
          Object.hasOwn(changed.settings, "softphone"),
          false,
          "softphone is never written to the durable settings record",
        );
      }
    }
    const durable = await backing.load();
    assert.equal(Object.hasOwn(durable.records.settings, "softphone"), false);
  } finally {
    await closeApp();
  }
});

test("softphone setting ignores a stored true when plain settings refuse or turn it off", async () => {
  const {
    openCenter,
  } = await import("../lib/center/center.mjs");
  const records = {
    settings: { autoRing: false, softphone: true, mode: "demo" },
  };
  for (const [env, expected] of [
    [{}, false],
    [{ CENTER_RELAY_URL: RELAY, SOFTPHONE: "0" }, false],
    [{ CENTER_RELAY_URL: LIVE_RELAY_URL, COPY_OF_LIVE: "1" }, false],
    [{ CENTER_RELAY_URL: RELAY }, true],
  ]) {
    const store = new MemoryStore({ records, version: 1 });
    const center = await openCenter({
      store,
      clock: () => NOW,
      deriveSoftphone: () => softphone.softphoneSetting(env),
    });
    assert.equal(center.read().settings.softphone, expected);
  }
});
