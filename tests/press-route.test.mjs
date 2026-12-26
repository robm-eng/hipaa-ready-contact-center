import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const { POST: callsPOST } = await import("../app/api/calls/route.js");
const { openApp, closeApp, ensureApp } = await import("../lib/center/app.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { createUserSessionToken } = await import("../lib/operator-gate.mjs");

const NOW = Date.now();
const ISO = (ms) => new Date(ms).toISOString();

function pressRecords() {
  const records = seedCallRecords({ settings: { softphone: false, autoRing: false, mode: "demo" } });
  records["person:person_press"] = {
    id: "person_press",
    username: "press.admin",
    display_name: "Press Admin",
    role: "admin",
    staff_id: "agt_maya",
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: ISO(NOW - 1000),
    updated_at: ISO(NOW - 1000),
  };
  records["session:sess_press"] = {
    id: "sess_press",
    user_id: "person_press",
    created_at: ISO(NOW - 1000),
    expires_at: ISO(NOW + 12 * 60 * 60 * 1000),
    idle_at: ISO(NOW - 1000),
    revoked_at: null,
  };
  records["agent:agt_maya"] = {
    ...(records["agent:agt_maya"] ?? { id: "agt_maya" }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550199",
  };
  records["call:call_press"] = {
    id: "call_press",
    state: "queued",
    direction: "inbound",
    queue_id: "q_intake",
    caller_label: "Press Caller",
    caller_number: "+14155550181",
    created_at: ISO(NOW - 1000),
    queue_entered_at: ISO(NOW - 1000),
    offered_agent_id: "agt_maya",
    skill: "intake",
    disposition: null,
  };
  return records;
}

function answerRequest(cookie) {
  return new Request("http://127.0.0.1:3100/api/calls", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ action: "answer", callId: "call_press", agentId: "agt_maya" }),
  });
}

class CountingStore extends MemoryStore {
  constructor(options) {
    super(options);
    this.commits = 0;
  }
  async commit(changed, options) {
    this.commits += 1;
    return super.commit(changed, options);
  }
}

test("Answer through the route is one press, zero site ask/submit, one store save", async () => {
  const saved = {
    personLogin: process.env.CC_PERSON_LOGIN,
    sessionSecret: process.env.CC_SESSION_SECRET,
  };
  delete process.env.CC_PERSON_LOGIN;
  delete process.env.CC_SESSION_SECRET;
  const store = new CountingStore({ records: pressRecords(), version: 1 });
  const app = await openApp({ store, clock: () => NOW, start: false });
  try {
    const counts = { press: 0, ask: 0, submit: 0 };
    const realPress = app.press.bind(app);
    const realAsk = app.ask.bind(app);
    const realSubmit = app.submit.bind(app);
    app.press = (args) => {
      counts.press += 1;
      return realPress(args);
    };
    app.ask = (name, args) => {
      counts.ask += 1;
      return realAsk(name, args);
    };
    app.submit = (event) => {
      counts.submit += 1;
      return realSubmit(event);
    };
    store.commits = 0;
    const response = await callsPOST(answerRequest());
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(counts.press, 1, "the route asks Center once");
    assert.equal(counts.ask, 0, "the site asks no question");
    assert.equal(counts.submit, 0, "the site submits nothing directly");
    assert.equal(store.commits, 1, "one saved turn in the store");
  } finally {
    await closeApp();
    if (saved.personLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = saved.personLogin;
    if (saved.sessionSecret === undefined) delete process.env.CC_SESSION_SECRET;
    else process.env.CC_SESSION_SECRET = saved.sessionSecret;
  }
});

test("Answer through the remote door with sign-in on is one press and one save", async () => {
  const saved = {
    personLogin: process.env.CC_PERSON_LOGIN,
    sessionSecret: process.env.CC_SESSION_SECRET,
    url: process.env.CENTER_URL,
    centerSecret: process.env.CENTER_SECRET,
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-press-"));
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "press-route-secret";
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: "press-center-secret",
    clock: () => NOW,
  });
  try {
    await local.core.submit({ type: "app.bootstrap", internal: true, records: pressRecords() });
    let saves = 0;
    let turnSaves = 0;
    const realTransaction = local.centerStorage.transaction.bind(local.centerStorage);
    local.centerStorage.transaction = async (fn) => {
      saves += 1;
      const changed = new Set();
      const result = await realTransaction(async (txn) =>
        fn({
          get: (key) => txn.get(key),
          put: async (key, value) => {
            changed.add(String(key));
            return txn.put(key, value);
          },
          delete: async (key) => {
            changed.add(String(key));
            return txn.delete(key);
          },
          list: (options) => txn.list(options),
        }),
      );
      const records = [...changed]
        .filter((key) => key !== "__center_version")
        .map((key) => key.replace(/^r:/, ""));
      if (records.some((key) => !key.startsWith("cmd:"))) turnSaves += 1;
      return result;
    };
    process.env.CENTER_URL = local.url;
    process.env.CENTER_SECRET = "press-center-secret";
    await closeApp();
    const app = await ensureApp();
    const counts = { press: 0, ask: 0, submit: 0 };
    const realPress = app.press.bind(app);
    const realAsk = app.ask.bind(app);
    const realSubmitApp = app.submit.bind(app);
    app.press = (args) => {
      counts.press += 1;
      return realPress(args);
    };
    app.ask = (name, args) => {
      counts.ask += 1;
      return realAsk(name, args);
    };
    app.submit = (event) => {
      counts.submit += 1;
      return realSubmitApp(event);
    };
    const cookie = `cc_access_session=${encodeURIComponent(
      createUserSessionToken(
        { sessionId: "sess_press", expiresAtMs: NOW + 12 * 60 * 60 * 1000 },
        process.env,
      ),
    )}`;
    const response = await callsPOST(answerRequest(cookie));
    await local.senderIdle();
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(counts.press, 1, "the site makes one press trip");
    assert.equal(counts.ask, 0, "the site asks no question");
    assert.equal(counts.submit, 0, "the site submits nothing directly");
    assert.equal(turnSaves, 1, "the Center saves one press turn");
    assert.equal(saves, 3, "one press turn save plus the general sender begin and mark");
  } finally {
    await closeApp();
    await local.stop();
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ["CC_PERSON_LOGIN", saved.personLogin],
      ["CC_SESSION_SECRET", saved.sessionSecret],
      ["CENTER_URL", saved.url],
      ["CENTER_SECRET", saved.centerSecret],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
