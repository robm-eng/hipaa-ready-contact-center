import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseManifest, scanEnvNames } from "./helpers/env-scan.mjs";

const ENTRY = "lib/center/edge/center-actor.ts";

// Every process.env name the code reachable from the hosted Center actor reads,
// where the function gets it. Kinds:
//   env_var       plain env var declared in relay/telnyx.toml [env_vars.shared]
//   binding       injected by a manifest binding ([telnyx] -> TELNYX_API_KEY)
//   secret        org secret declared in relay/telnyx.toml [[secrets]]
//   center_setting stored on the Center settings record; env is local fallback
//   reserved      set by the platform/runtime; never declared in [env_vars]
//   site          site/deployment setting or secret, not read by the function
//   local         local development or test only
//   optional      optional env var with a safe code default
const INVENTORY = {
  CC_ACTOR_CALLS: { scope: "both", kind: "local", detail: "actor call-order switch in lib/center/edge/actor-calls.mjs (strict throws, live logs and skips)" },
  CC_ALLOW_MEMORY_DB: { scope: "actor", kind: "local", detail: "local SQLite memory opt-in in lib/db.mjs" },
  CC_CLIENT_IP_HEADER: { scope: "actor", kind: "optional", detail: "optional platform header name for client IP in lib/auth.mjs" },
  CC_BUSY_LINES: { scope: "both", kind: "env_var", detail: "feature switch in lib/access.mjs (default off)" },
  CC_CALLBACKS: { scope: "both", kind: "env_var", detail: "feature switch in lib/access.mjs (default off)" },
  CC_LOCAL_DB_PATH: { scope: "actor", kind: "local", detail: "local SQLite file path in lib/db.mjs" },
  CC_OPERATOR_PASSWORD: { scope: "actor", kind: "site", detail: "site operator gate secret" },
  CC_PERSON_LOGIN: { scope: "both", kind: "env_var", detail: "feature switch in lib/access.mjs (default off)" },
  CC_FEATURE_RECORDING: { scope: "both", kind: "optional", detail: "recording feature flag; refused on a copy without its own bucket" },
  CC_RECORDING_BUCKET: { scope: "both", kind: "env_var", detail: "live recording bucket in both manifests; a copy must never use it" },
  CC_RECORDING_ENDPOINT: { scope: "actor",
    kind: "env_var",
    detail: "recording storage endpoint in lib/recording/settings.mjs",
  },
  CC_RECORDING_REGION: { scope: "actor",
    kind: "env_var",
    detail: "recording storage region in lib/recording/settings.mjs",
  },
  CC_SESSION_SECRET: { scope: "actor", kind: "site", detail: "site user-session signing secret" },
  CC_SUPERVISION: { scope: "both", kind: "env_var", detail: "feature switch in lib/access.mjs (default off)" },
  CC_TRANSFERS: { scope: "both", kind: "env_var", detail: "feature switch in lib/access.mjs (default off)" },
  CONTACT_CENTER_NAME: { scope: "actor", kind: "optional", detail: "optional organization display name in lib/branding.mjs" },
  APP_PUBLIC_URL: { scope: "both", kind: "env_var", detail: "public base URL for Telnyx webhook and status URLs" },
  CENTER_SECRET: { scope: "both", kind: "secret", detail: "shared by site and centerFetch to sign control requests" },
  CENTER_RELAY_URL: { scope: "both", kind: "env_var", detail: "copy preferred relay address; live falls back to SOFTPHONE_RELAY_URL" },
  CENTER_URL: { scope: "both", kind: "site", detail: "site-only: tells the Next app to use the hosted Center" },
  COPY_ALLOWED_NUMBERS: { scope: "both", kind: "env_var", detail: "copy-only allowlist of test numbers" },
  COPY_MAX_CALLS: { scope: "both", kind: "env_var", detail: "copy call limit per version (clamped at 30)" },
  COPY_MAX_CALL_MINUTES: { scope: "both", kind: "env_var", detail: "copy per-call minute limit (clamped at 5)" },
  COPY_MAX_CONCURRENT: { scope: "both", kind: "env_var", detail: "copy concurrent call limit (clamped at 4)" },
  COPY_MAX_DOLLARS: { scope: "both", kind: "env_var", detail: "copy dollar limit per version (clamped at 12)" },
  COPY_OF_LIVE: { scope: "both", kind: "env_var", detail: "marks a test copy; enables copy guard rails" },
  COPY_RECORDING_BUCKET: { scope: "both", kind: "env_var", detail: "copy own recording bucket; empty keeps recording off" },
  COPY_SETUP_PASSWORD: { scope: "actor", kind: "site", detail: "copy-only first-admin setup password; live uses CC_OPERATOR_PASSWORD" },
  COPY_VERSION: { scope: "both", kind: "env_var", detail: "copy version label for per-version limits" },
  DAPR_HOST: { scope: "actor", kind: "reserved", detail: "Dapr sidecar host set by the runtime" },
  DAPR_HTTP_PORT: { scope: "actor", kind: "reserved", detail: "Dapr sidecar port set by the runtime" },
  EC_SQLDB_ROUTER_URL: { scope: "actor", kind: "reserved", detail: "SQLDB router URL set by the runtime" },
  NODE_ENV: { scope: "both", kind: "reserved", detail: "set by the Node runtime; also selects strict actor call-order checks in lib/center/edge/actor-calls.mjs" },
  NODE_TEST_CONTEXT: { scope: "both", kind: "reserved", detail: "set by node --test; selects strict actor call-order checks in lib/center/edge/actor-calls.mjs" },
  SOFTPHONE: { scope: "actor", kind: "site", detail: "optional browser-softphone kill switch (browser audio off)" },
  SOFTPHONE_RELAY_SECRET: { scope: "actor",
    kind: "secret",
    detail: "relay and local proof read this to sign browser room tokens",
  },
  SOFTPHONE_RELAY_URL: { scope: "both", kind: "optional", detail: "account secret of the old site; CENTER_RELAY_URL is used instead" },
  TELNYX_ACCOUNT_ID: { scope: "actor", kind: "reserved", detail: "reserved everywhere; set by the platform" },
  TELNYX_ALLOWED_DESTINATIONS: { scope: "actor",
    kind: "optional",
    detail: "destination allowlist in lib/routing.mjs (empty means no extra restriction)",
  },
  TELNYX_API_BASE_URL: { scope: "actor", kind: "reserved", detail: "reserved in actor scope; set by the actor runtime" },
  TELNYX_API_KEY: { scope: "both",
    kind: "secret",
    binding: true,
    detail: "[telnyx] injects TELNYX_API_KEY into the function; actors read the [[secrets]] TELNYX_API_KEY binding",
  },
  TELNYX_CONNECTION_ID: { scope: "actor",
    kind: "center_setting",
    detail: "Center settings record connectionId; env is local fallback",
  },
  TELNYX_FAX_APPLICATION_ID: { scope: "actor", kind: "site", detail: "org secret for the parked fax surface only" },
  TELNYX_FROM_NUMBER: { scope: "actor",
    kind: "center_setting",
    detail: "Center settings record fromNumber; env is local fallback",
  },
  TELNYX_MESSAGING_PROFILE_ID: { scope: "actor", kind: "site", detail: "org secret for the parked messaging surface only" },
  TELNYX_PUBLIC_KEY: { scope: "actor", kind: "secret", detail: "Telnyx webhook signature public key" },
  TELNYX_RUNTIME_BINDINGS: { scope: "actor",
    kind: "reserved",
    detail: "reserved everywhere; tells lib/db.mjs which SQLDB binding is attached",
  },
};

const REQUIRED_SHARED_ENV = [
  "CC_BUSY_LINES",
  "CC_CALLBACKS",
  "CC_PERSON_LOGIN",
  "CC_SUPERVISION",
  "CC_TRANSFERS",
  "APP_PUBLIC_URL",
  "CENTER_RELAY_URL",
];
const REQUIRED_SECRETS = [
  "CENTER_SECRET",
  "SOFTPHONE_RELAY_SECRET",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
];
const SITE_URL = "https://contact-center.example.com";

test("environment inventory lists every env name reachable from center-actor.ts with its source", () => {
  const scan = scanEnvNames(ENTRY);
  const scanned = new Set(scan.names);
  const listed = new Set(Object.keys(INVENTORY));
  const missing = scan.names.filter((name) => !listed.has(name));
  const extra = Object.keys(INVENTORY).filter((name) => !scanned.has(name));
  assert.deepEqual(missing, [], "unlisted env names reachable from center-actor.ts");
  assert.deepEqual(extra, [], "listed env names no longer reachable from center-actor.ts");

  const functionNames = new Set(scanEnvNames("lib/center/edge/http.mjs").names);
  for (const [name, entry] of Object.entries(INVENTORY)) {
    assert.ok(
      ["function", "actor", "both"].includes(entry.scope),
      `${name} must say function, actor, or both`,
    );
    const expected = functionNames.has(name) ? "both" : "actor";
    assert.equal(
      entry.scope,
      expected,
      `${name} scope must match where it is read (${expected})`,
    );
  }

  const manifestText = readFileSync("relay/telnyx.toml", "utf8");
  const manifest = parseManifest(manifestText);
  const shared = manifest.table("env_vars.shared");
  const flat = manifest.table("env_vars");
  const fn = manifest.table("env_vars.function");
  const actor = manifest.table("env_vars.actor");
  const declaredEnv = new Set([
    ...Object.keys(shared),
    ...Object.keys(flat),
    ...Object.keys(fn),
    ...Object.keys(actor),
  ]);
  for (const entry of manifest.array("env_vars")) {
    for (const key of Object.keys(entry.values)) declaredEnv.add(key);
  }
  const secretNames = new Set(manifest.array("secrets").map((entry) => entry.values.name));
  const telnyxBinding = manifest.table("telnyx").binding ?? "";

  for (const [name, entry] of Object.entries(INVENTORY)) {
    if (entry.kind === "env_var") {
      assert.ok(declaredEnv.has(name), `${name} must be declared under [env_vars.*] in relay/telnyx.toml`);
    } else {
      assert.equal(declaredEnv.has(name), false, `${name} (${entry.kind}) must not be declared under [env_vars.*]`);
    }
    if (entry.kind === "secret" || entry.binding === true) {
      assert.ok(secretNames.has(name), `${name} must be declared in [[secrets]] in relay/telnyx.toml`);
    } else {
      assert.equal(secretNames.has(name), false, `${name} (${entry.kind}) must not be declared in [[secrets]]`);
    }
  }
  assert.ok(telnyxBinding, "relay/telnyx.toml must declare [telnyx] binding");
  assert.equal(INVENTORY.TELNYX_API_KEY.binding, true);
  assert.equal(shared.APP_PUBLIC_URL, SITE_URL, "APP_PUBLIC_URL must be the site's address");
  assert.ok(shared.CENTER_RELAY_URL, "CENTER_RELAY_URL must be in [env_vars.shared]");

  for (const name of REQUIRED_SHARED_ENV) {
    assert.ok(Object.hasOwn(shared, name), `${name} must be in [env_vars.shared] so function and actors see it`);
    assert.equal(typeof shared[name], "string");
  }
  for (const name of REQUIRED_SECRETS) {
    assert.ok(secretNames.has(name), `${name} must be declared in [[secrets]]`);
  }
});

test("relay manifest declares the same SQLDB database the site uses", () => {
  const relay = parseManifest(readFileSync("relay/telnyx.toml", "utf8"));
  const site = parseManifest(readFileSync("func.toml", "utf8"));
  const relayDb = relay.table("storage.sqldb.DB");
  const siteDb = site.table("storage.sqldb.DB");
  assert.equal(typeof relayDb.id, "string");
  assert.match(relayDb.id, /^[0-9a-f-]{36}$/, "relay DB binding needs a database UUID");
  assert.equal(relayDb.id, siteDb.id, "relay and site must point at the same database");
});

test("live site and relay manifests agree on switches, addresses and recording values", () => {
  const site = parseManifest(readFileSync("func.toml", "utf8"));
  const relay = parseManifest(readFileSync("relay/telnyx.toml", "utf8"));
  const siteEnv = site.table("env_vars");
  const relayEnv = relay.table("env_vars.shared");
  const siteUrl = "https://contact-center.example.com";
  const relayUrl = "https://audio-relay.example.com";
  const recording = {
    CC_RECORDING_BUCKET: "cc-recordings-example",
    CC_RECORDING_REGION: "us-central-1",
    CC_RECORDING_ENDPOINT: "https://us-central-1.telnyxcloudstorage.com",
  };
  assert.equal(siteEnv.APP_PUBLIC_URL, siteUrl);
  assert.equal(relayEnv.APP_PUBLIC_URL, siteUrl);
  assert.equal(siteEnv.CENTER_URL, relayUrl);
  assert.equal(siteEnv.CENTER_RELAY_URL, relayUrl);
  // An account secret has this name; a manifest value beside it is not documented.
  assert.equal(siteEnv.SOFTPHONE_RELAY_URL, undefined);
  assert.equal(relayEnv.CENTER_RELAY_URL, relayUrl);
  assert.equal(relayEnv.SOFTPHONE_RELAY_URL, undefined);
  for (const name of ["CC_PERSON_LOGIN", "CC_TRANSFERS", "CC_BUSY_LINES", "CC_CALLBACKS", "COPY_OF_LIVE"]) {
    assert.equal(typeof siteEnv[name], "string", `${name} must be in func.toml [env_vars]`);
    assert.equal(relayEnv[name], siteEnv[name], `${name} must agree in both manifests`);
  }
  assert.equal(siteEnv.CC_PERSON_LOGIN, "1", "sign-in is ON in this release");
  assert.equal(relayEnv.CC_PERSON_LOGIN, "1", "sign-in is ON in this release");
  assert.equal(siteEnv.CC_TRANSFERS, "0", "transfers are OFF in this release");
  assert.equal(siteEnv.CC_BUSY_LINES, "0", "busy lines are OFF in this release");
  assert.equal(siteEnv.CC_CALLBACKS, "0", "call backs are OFF in this release");
  assert.equal(relayEnv.CC_CALLBACKS, "0", "call backs are OFF in this release");
  assert.equal(siteEnv.COPY_OF_LIVE, "0");
  assert.equal(relayEnv.COPY_OF_LIVE, "0");
  for (const [name, value] of Object.entries(recording)) {
    assert.equal(siteEnv[name], value, `${name} must match the live recording value in func.toml`);
    assert.equal(relayEnv[name], value, `${name} must match the live recording value in relay/telnyx.toml`);
  }
});

test("live manifests have no placeholder values", () => {
  for (const file of ["func.toml", "relay/telnyx.toml"]) {
    const manifest = parseManifest(readFileSync(file, "utf8"));
    for (const section of [...manifest.sections, ...Object.values(manifest.arrays).flat()]) {
      for (const [key, value] of Object.entries(section.values)) {
        assert.doesNotMatch(value, /<[^>]+>|\$\{|PLACEHOLDER|CHANGE_ME|TODO/i, `${file} ${key} has a placeholder`);
        if (key !== "COPY_ALLOWED_NUMBERS" && key !== "COPY_RECORDING_BUCKET") {
          assert.notEqual(value, "", `${file} ${section.name}.${key} is blank`);
        }
      }
    }
  }
});

test("environment scan finds a new env name through imports and ignores comments", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cc-env-scan-"));
  try {
    mkdirSync(path.join(dir, "lib"), { recursive: true });
    writeFileSync(
      path.join(dir, "lib/entry.ts"),
      [
        '// process.env.COMMENTED_OUT should not count',
        'import "./child.mjs";',
        "export const value = process.env.NEW_SETTING;",
      ].join("\n"),
    );
    writeFileSync(
      path.join(dir, "lib/child.mjs"),
      [
        'const KEY = "CHILD_SECRET";',
        "export function read(env = process.env) {",
        "  return env[KEY] ?? env.OTHER_FLAG;",
        "}",
      ].join("\n"),
    );
    const scan = scanEnvNames("lib/entry.ts", { root: dir });
    assert.deepEqual(scan.names, ["CHILD_SECRET", "NEW_SETTING", "OTHER_FLAG"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
