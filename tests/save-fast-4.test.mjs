import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { createRemoteApp } = await import("../lib/center/edge/remote.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { featureSwitches } = await import("../lib/access.mjs");
const { pressRoute } = await import("../lib/press-route.mjs");
const { closeApp, ensureApp } = await import("../lib/center/app.mjs");
const { createUserSessionToken } = await import("../lib/operator-gate.mjs");

const SECRET = "save-fast-4-center-secret";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rawServer(t, handler) {
  const server = http.createServer(handler);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${server.address().port}`;
      t.after(async () => {
        server.closeAllConnections?.();
        await new Promise((done) => server.close(done));
      });
      resolve({ server, url });
    });
  });
}

test("save-fast 4: stale keep-alive socket is repeated only for id-carrying posts and reads", async (t) => {
  const seen = [];
  let killReused = 0;
  const { url } = await rawServer(t, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const reused = req.socket.__seen === true;
      req.socket.__seen = true;
      seen.push({ path: req.url, reused, body: raw ? JSON.parse(raw) : null });
      if (reused && killReused > 0) {
        killReused -= 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
      if (req.url === "/changes") {
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              full: true,
              records: {},
              version: 1,
              epoch: "epoch-1",
              switches: featureSwitches(),
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ ok: true, result: { ok: true } }));
    });
  });

  const remote = createRemoteApp({ url, secret: SECRET, timeoutMs: 2000 });
  // Opens one connection and records the switches so presses need no sync.
  await remote.ask("state", { viewer: { role: "admin" } });

  // A submit carries its event id, so a closed reused socket is repeated once.
  killReused = 1;
  const submitted = await remote.submit({ id: "evt_safe_1", type: "noop" });
  assert.deepEqual(submitted, { ok: true });
  const submits = seen.filter((entry) => entry.path === "/submit");
  assert.equal(submits.length, 2, "safe submit repeated once");
  assert.equal(submits[0].reused, true, "first submit used the kept-alive socket");
  assert.equal(submits[0].body.event.id, "evt_safe_1");
  assert.equal(submits[1].body.event.id, "evt_safe_1", "same id on the repeat");

  // A read is safe to repeat too.
  killReused = 1;
  const before = seen.filter((entry) => entry.path === "/changes").length;
  await remote.ask("state", { viewer: { role: "admin" } });
  const changes = seen.filter((entry) => entry.path === "/changes").length - before;
  assert.equal(changes, 2, "read repeated once");

  // A press without an event id is not safe to repeat.
  killReused = 1;
  await assert.rejects(
    () => remote.press({ action: "noop" }),
    (error) => error.code === "CENTER_UNAVAILABLE" && error.status === 503,
  );
  const presses = seen.filter((entry) => entry.path === "/press");
  assert.equal(presses.length, 1, "unsafe press was not repeated");
});

test("save-fast 4: site to front keeps its socket idle past 4 s and reports reuse in Server-Timing", async (t) => {
  const saved = {
    personLogin: process.env.CC_PERSON_LOGIN,
    sessionSecret: process.env.CC_SESSION_SECRET,
    centerUrl: process.env.CENTER_URL,
    centerSecret: process.env.CENTER_SECRET,
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-save-fast-4-"));
  const now = Date.now();
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "save-fast-4-session-secret";
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: SECRET,
  });
  t.after(async () => {
    await closeApp().catch(() => {});
    await local.stop();
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ["CC_PERSON_LOGIN", saved.personLogin],
      ["CC_SESSION_SECRET", saved.sessionSecret],
      ["CENTER_URL", saved.centerUrl],
      ["CENTER_SECRET", saved.centerSecret],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const records = seedCallRecords({
    settings: { mode: "demo", softphone: false, autoRing: false },
  });
  records["person:person_sf4"] = {
    id: "person_sf4",
    username: "sf4.admin",
    display_name: "SF4 Admin",
    role: "admin",
    staff_id: "agt_maya",
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: new Date(now - 1000).toISOString(),
    updated_at: new Date(now - 1000).toISOString(),
  };
  records["session:sess_sf4"] = {
    id: "sess_sf4",
    user_id: "person_sf4",
    created_at: new Date(now - 1000).toISOString(),
    expires_at: new Date(now + 12 * 60 * 60 * 1000).toISOString(),
    idle_at: new Date(now - 1000).toISOString(),
    revoked_at: null,
  };
  records["call:call_sf4"] = {
    id: "call_sf4",
    state: "bridged",
    direction: "inbound",
    queue_id: "q_intake",
    caller_label: "SF4 Caller",
    caller_number: "+14155550181",
    agent_id: "agt_maya",
    created_at: new Date(now - 1000).toISOString(),
    connected_at: new Date(now - 900).toISOString(),
    disposition: null,
  };
  await local.core.submit({ type: "app.bootstrap", internal: true, records });
  process.env.CENTER_URL = local.url;
  process.env.CENTER_SECRET = SECRET;
  // Replace globalThis.fetch after the import and before createRemoteApp:
  // the keep-alive path must still be the one used.
  const realFetch = globalThis.fetch;
  let globalFetchCalls = 0;
  globalThis.fetch = async () => {
    globalFetchCalls += 1;
    throw new Error("globalThis.fetch must not be used");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  await closeApp();
  await ensureApp();

  const cookie = `cc_access_session=${encodeURIComponent(
    createUserSessionToken(
      { sessionId: "sess_sf4", expiresAtMs: now + 12 * 60 * 60 * 1000 },
      process.env,
    ),
  )}`;
  const press = () =>
    pressRoute(
      new Request("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({}),
      }),
      () => ({
        permission: "call:own",
        agentId: "agt_maya",
        event: { type: "call.hold", callId: "call_sf4" },
      }),
    );

  const first = await press();
  assert.equal(first.status, 200);
  await sleep(4300);
  const second = await press();
  assert.equal(second.status, 200);
  const header = second.headers.get("server-timing") ?? "";
  assert.match(header, /(?:^|, )center-reused;dur=1(?:,|$)/, `reused socket in ${header}`);
  assert.equal(globalFetchCalls, 0, "globalThis.fetch was not used");
});
