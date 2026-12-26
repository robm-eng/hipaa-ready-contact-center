import test from "node:test";
import assert from "node:assert/strict";
import { RELAY_BUILD_VERSION } from "../src/build-version.mjs";
import { createEdgeHandler } from "../src/relay.mjs";
import relayDefault from "../src/index.ts";

test("relay health reports the build commit constant only", async () => {
  assert.equal(RELAY_BUILD_VERSION, "dev");
  const handler = createEdgeHandler({
    getConfig: () => {
      throw new Error("health must not read config");
    },
  });
  const response = await handler(new Request("https://relay.test/health"), {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.relayVersion, RELAY_BUILD_VERSION);
});

test("hosted relay health includes relayVersion", async (t) => {
  const keys = ["CENTER_SECRET", "TELNYX_API_KEY", "APP_PUBLIC_URL", "COPY_OF_LIVE"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.CENTER_SECRET = "s".repeat(32);
  process.env.TELNYX_API_KEY = "test-key";
  process.env.APP_PUBLIC_URL = "https://app.test";
  delete process.env.COPY_OF_LIVE;
  const env = {
    APP_PUBLIC_URL: "https://app.test",
    SECRETS: {
      async get(name) {
        if (name === "SOFTPHONE_RELAY_SECRET") return "relay-secret";
        if (name === "TELNYX_PUBLIC_KEY") return "relay-public";
        return "";
      },
    },
    CENTER: { idFromName: () => ({ health: async () => ({ ok: true, missing: [] }) }) },
    SENDER: { idFromName: () => ({ health: async () => ({ ok: true, missing: [] }) }) },
  };
  const response = await relayDefault.fetch(new Request("https://relay.test/health"), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.relayVersion, RELAY_BUILD_VERSION);
});
