import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
const previousPersonLogin = process.env.CC_PERSON_LOGIN;
process.env.CC_PERSON_LOGIN = "0";

const {
  PAGE_VERSION_HEADER,
  PAGE_VERSION_MARK_PREFIX,
  PAGE_RELOAD_KEY,
  pageVersion,
  pageVersionMark,
  pageVersionFromHeaders,
  pageVersionAnswer,
  pageReloadPlan,
  readReloadedVersion,
  markReloadedVersion,
  safeToAutoReload,
} = await import("../lib/page-version.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { ensureRuntime, resetRuntimeForTests } = await import("./helpers/center-harness.mjs");
const { closeApp } = await import("../lib/center/app.mjs");
const { GET: stateGET } = await import("../app/api/state/route.js");

after(async () => {
  await closeApp();
  await resetRuntimeForTests().catch(() => {});
  if (previousPersonLogin === undefined) delete process.env.CC_PERSON_LOGIN;
  else process.env.CC_PERSON_LOGIN = previousPersonLogin;
});

function req(headers = {}) {
  return new Request("http://127.0.0.1:3100/api/state", {
    headers: { host: "127.0.0.1:3100", ...headers },
  });
}

test("page version is one build value carried on the refresh header", () => {
  assert.equal(PAGE_VERSION_HEADER, "x-cc-page-version");
  assert.equal(pageVersion({}), "dev");
  assert.equal(pageVersion({ NEXT_PUBLIC_BUILD_VERSION: "  build-42 " }), "build-42");
  assert.equal(
    pageVersionFromHeaders({ "X-CC-Page-Version": "build-42" }),
    "build-42",
  );
  assert.equal(pageVersionFromHeaders(new Headers({ [PAGE_VERSION_HEADER]: "build-42" })), "build-42");
  assert.equal(pageVersionFromHeaders({}), "");

  assert.equal(pageVersionAnswer({ header: "build-42", version: "build-42" }), null);
  assert.deepEqual(pageVersionAnswer({ header: "", version: "build-42" }), {
    reload: true,
    pageVersion: "build-42",
  });
  assert.deepEqual(pageVersionAnswer({ header: "build-41", version: "build-42" }), {
    reload: true,
    pageVersion: "build-42",
  });

  assert.equal(
    safeToAutoReload({ activeCall: false, draft: false, dialogOpen: false }),
    true,
  );
  assert.equal(safeToAutoReload({ activeCall: true }), false);
  assert.equal(safeToAutoReload({ draft: true }), false);
  assert.equal(safeToAutoReload({ dialogOpen: true }), false);
});

test("page that reloaded once for the server version works on instead of looping", () => {
  const storage = new Map();
  const fakeStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
  };
  assert.equal(readReloadedVersion(fakeStorage), "");
  assert.deepEqual(pageReloadPlan({ serverVersion: "v2", reloadedVersion: "" }), {
    action: "reload",
    serverVersion: "v2",
  });
  markReloadedVersion(fakeStorage, "v2");
  assert.equal(storage.get(PAGE_RELOAD_KEY), "v2");
  assert.equal(readReloadedVersion(fakeStorage), "v2");
  assert.deepEqual(pageReloadPlan({ serverVersion: "v2", reloadedVersion: "v2" }), {
    action: "work-on",
    serverVersion: "v2",
  });
  assert.deepEqual(pageReloadPlan({ serverVersion: "v3", reloadedVersion: "v2" }), {
    action: "reload",
    serverVersion: "v3",
  });
  // A missing or broken session storage never throws.
  assert.equal(readReloadedVersion(null), "");
  assert.equal(readReloadedVersion({ getItem: () => { throw new Error("blocked"); } }), "");
  markReloadedVersion({ setItem: () => { throw new Error("blocked"); } }, "v2");
});

test("build config embeds one non-empty page version and never invents a time stamp", async () => {
  const { default: config, buildVersion } = await import("../next.config.mjs");
  const version = config.env?.NEXT_PUBLIC_BUILD_VERSION;
  assert.equal(typeof version, "string");
  assert.ok(version.length > 0);
  assert.match(version, /^[A-Za-z0-9._-]+$/);
  assert.equal(buildVersion, version);
  // Without CC_BUILD_VERSION and without build-version.txt the version is
  // the constant "dev" on page and server alike, not a clock value.
  if (!String(process.env.CC_BUILD_VERSION ?? "").trim() && !existsSync(new URL("../build-version.txt", import.meta.url))) {
    assert.equal(version, "dev");
  }
  assert.equal(config.env?.NEXT_PUBLIC_PAGE_VERSION_MARK, `${PAGE_VERSION_MARK_PREFIX}${version}`);
  assert.equal(
    pageVersionMark(),
    String(process.env.NEXT_PUBLIC_PAGE_VERSION_MARK ?? "").trim() ||
      `${PAGE_VERSION_MARK_PREFIX}${pageVersion()}`,
  );
});

test("state refresh answers reload for a missing or old page version and state for the current one", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const signed = await signedInUser({
    username: "page.version.maya",
    role: "agent",
    staffId: "agt_maya",
    displayName: "Maya Chen",
  });
  const cookie = signed.cookie;
  const version = pageVersion();

  const missing = await stateGET(req({ cookie }));
  assert.equal(missing.status, 200);
  assert.equal(missing.headers.get(PAGE_VERSION_HEADER), version);
  assert.deepEqual(await missing.json(), { reload: true, pageVersion: version });

  const unsigned = await stateGET(req({ host: "example.test" }));
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.headers.get(PAGE_VERSION_HEADER), version);

  const old = await stateGET(req({ cookie, [PAGE_VERSION_HEADER]: "old-build" }));
  assert.equal(old.status, 200);
  assert.deepEqual(await old.json(), { reload: true, pageVersion: version });

  const current = await stateGET(req({ cookie, [PAGE_VERSION_HEADER]: version }));
  assert.equal(current.status, 200);
  const body = await current.json();
  assert.equal(body.reload, undefined);
  assert.ok(body.snapshot);
  assert.equal(body.viewer.agentId, "agt_maya");
});
