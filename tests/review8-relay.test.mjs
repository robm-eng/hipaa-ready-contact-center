import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AudioRelay } from "../relay/src/index.ts";

test("review8: failed room save is dropped with no retry and background drain is unawaited", { todo: true }, async (t) => {
  const secret = "test-relay-secret";
  const pub = crypto.randomBytes(32).toString("base64");
  const stored = new Map();
  let failNext = true;
  const ctx = {
    id: "call-save-fail-review8",
    storage: {
      async get(key) {
        return stored.get(key);
      },
      async put(key, value) {
        if (failNext) {
          failNext = false;
          throw new Error("storage down");
        }
        stored.set(key, value);
      },
    },
  };
  const env = {
    APP_PUBLIC_URL: "https://app.test",
    SECRETS: {
      async get(name) {
        if (name === "SOFTPHONE_RELAY_SECRET") return secret;
        if (name === "TELNYX_PUBLIC_KEY") return pub;
        return "";
      },
    },
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => {
    console.warn = originalWarn;
  });
  const relay = new AudioRelay(ctx, env);
  await relay.reserveJti("jti-1", Math.floor(Date.now() / 1000) + 60);
  for (let i = 0; i < 20; i += 1) {
    if (!relay.saveRunning && relay.pendingSave === null) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(stored.get("room"), "latest room snapshot must be retried after a failed save");
});
