import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  PUBLIC_SESSION_FALLBACK,
  assertStartupSecrets,
  createUserSessionToken,
  operatorGateDecision,
  userSessionSecret,
  verifyUserSessionToken,
} from "../lib/operator-gate.mjs";
import { checkWebhookSignature } from "../lib/webhook-guard.mjs";
import { createLocalCenter } from "../lib/center/edge/local.mjs";

test("person login refuses to start without a private session secret", () => {
  assert.throws(() => assertStartupSecrets({ CC_PERSON_LOGIN: "1" }), /Refusing to start/);
  assert.throws(
    () => assertStartupSecrets({ CC_PERSON_LOGIN: "1", CC_SESSION_SECRET: "   " }),
    /Refusing to start/,
  );
  assert.throws(
    () =>
      assertStartupSecrets({
        CC_PERSON_LOGIN: "1",
        CC_SESSION_SECRET: PUBLIC_SESSION_FALLBACK,
      }),
    /Refusing to start/,
  );
  assert.doesNotThrow(() =>
    assertStartupSecrets({ CC_PERSON_LOGIN: "1", CC_SESSION_SECRET: "private-startup-secret" }),
  );
  assert.throws(() => userSessionSecret({ CC_PERSON_LOGIN: "1" }), /CC_SESSION_SECRET/);
  assert.throws(
    () =>
      userSessionSecret({ CC_PERSON_LOGIN: "1", CC_SESSION_SECRET: PUBLIC_SESSION_FALLBACK }),
    /CC_SESSION_SECRET/,
  );
  const fallbackDecision = operatorGateDecision({
    method: "GET",
    pathname: "/api/state",
    headers: new Headers({ host: "contact-center.example.test" }),
    env: { CC_PERSON_LOGIN: "1", CC_SESSION_SECRET: PUBLIC_SESSION_FALLBACK },
  });
  assert.equal(fallbackDecision.action, "deny");
  assert.equal(fallbackDecision.reason, "person-login-secret-missing");
});

test("server entry exits before listening when person login is on without its secret", () => {
  const result = spawnSync(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CC_PERSON_LOGIN: "1",
      CC_SESSION_SECRET: "",
      PORT: "3999",
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(`${result.stdout}${result.stderr}`, /CC_SESSION_SECRET|Refusing to start/);
});

test("sign-in off still starts and never uses the public dev fallback constant", () => {
  assert.doesNotThrow(() => assertStartupSecrets({ CC_PERSON_LOGIN: "0" }));
  const publicDerived = createHash("sha256")
    .update(`aie-user-session-v1:${PUBLIC_SESSION_FALLBACK}`)
    .digest();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const legacy = { CC_PERSON_LOGIN: "0" };
    assert.equal(userSessionSecret(legacy).equals(publicDerived), false);
    const token = createUserSessionToken({ sessionId: "sess_legacy", expiresAtMs: Date.now() + 60_000 }, legacy);
    assert.equal(verifyUserSessionToken(token, legacy).ok, true);

    const passwordEnv = { CC_PERSON_LOGIN: "0", CC_OPERATOR_PASSWORD: "legacy-pass" };
    const expected = createHash("sha256").update("aie-user-session-v1:legacy-pass").digest();
    assert.equal(userSessionSecret(passwordEnv).equals(expected), true);
    assert.equal(
      userSessionSecret({ CC_PERSON_LOGIN: "0", CC_SESSION_SECRET: PUBLIC_SESSION_FALLBACK }).equals(publicDerived),
      false,
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(warnings.some((line) => line.includes("session_secret_fallback")));
});

test("demo webhooks are rejected outside loopback and local Center has no public default secret", () => {
  const env = {};
  const publicVerdict = checkWebhookSignature({
    rawBody: "{}",
    headers: new Headers({ host: "demo.example.test" }),
    env,
  });
  assert.equal(publicVerdict.ok, false);
  assert.equal(publicVerdict.mode, "fail_closed");
  const localVerdict = checkWebhookSignature({
    rawBody: "{}",
    headers: new Headers({ host: "127.0.0.1:3100" }),
    env,
  });
  assert.equal(localVerdict.ok, true);
  assert.equal(localVerdict.mode, "permissive");

  assert.throws(
    () => createLocalCenter({ file: "/tmp/never-written-center.json" }),
    /needs a private secret/,
  );
  const script = spawnSync(process.execPath, ["scripts/center-local.mjs", "--port", "3998"], {
    cwd: process.cwd(),
    env: { ...process.env, CENTER_SECRET: "" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.notEqual(script.status, 0);
  assert.match(`${script.stdout}${script.stderr}`, /CENTER_SECRET|secret is required/);
});
