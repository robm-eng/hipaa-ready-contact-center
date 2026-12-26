// Shared fakes for review-8 tests. Real CenterActor / SenderActor classes are
// loaded from lib/center/edge/center-actor.ts by the test files.
import {
  assertWritableStorageKey,
  listStorageEntries,
} from "../../lib/center/edge/storage-rules.mjs";
export const RELEASE_ENV = {
  APP_PUBLIC_URL: "https://site.example.test",
  SOFTPHONE_RELAY_URL: "https://relay.example.test",
  CENTER_RELAY_URL: "https://relay.example.test",
  CC_PERSON_LOGIN: "1",
  CC_TRANSFERS: "0",
  CC_BUSY_LINES: "0",
  CC_CALLBACKS: "0",
  COPY_OF_LIVE: "0",
};

const ENV_KEYS = [
  ...Object.keys(RELEASE_ENV),
  "CENTER_SECRET",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "CC_LOCAL_DB_PATH",
];

export function withEnv(t, values = {}) {
  const previous = {};
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  const next = { ...RELEASE_ENV, ...values };
  for (const key of ENV_KEYS) {
    if (next[key] === undefined) delete process.env[key];
    else process.env[key] = next[key];
  }
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}

export function memoryStorage({ records = null, version = 1 } = {}) {
  const data = new Map();
  if (records) {
    for (const [key, value] of Object.entries(records)) {
      data.set(`r:${key}`, JSON.stringify(value));
    }
    data.set("__center_version", version);
  }
  let alarm = null;
  const alarms = [];
  let deleted = 0;
  const control = {
    failTransaction: null,
    failDeleteAlarm: false,
    failSetAlarm: false,
    alarms,
    get deleted() {
      return deleted;
    },
    get alarm() {
      return alarm;
    },
    data,
  };
  const storage = {
    alarms,
    control,
    async get(key) {
      return data.has(key) ? data.get(key) : undefined;
    },
    async put(key, value) {
      assertWritableStorageKey(key);
      data.set(key, value);
    },
    async delete(key) {
      assertWritableStorageKey(key);
      data.delete(key);
    },
    async deleteAll() {
      data.clear();
    },
    async list(options = {}) {
      return new Map(listStorageEntries([...data.entries()], options));
    },
    async transaction(fn) {
      if (control.failTransaction) {
        const error = control.failTransaction;
        control.failTransaction = null;
        throw error;
      }
      return fn({
        get: async (key) => (data.has(key) ? data.get(key) : undefined),
        put: async (key, value) => {
          assertWritableStorageKey(key);
          data.set(key, value);
        },
        delete: async (key) => {
          assertWritableStorageKey(key);
          data.delete(key);
        },
      });
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(at) {
      if (control.failSetAlarm) {
        control.failSetAlarm = false;
        throw new Error("storage setAlarm failed");
      }
      alarm = at;
      alarms.push(at);
    },
    async deleteAlarm() {
      if (control.failDeleteAlarm) {
        control.failDeleteAlarm = false;
        throw new Error("storage deleteAlarm failed");
      }
      deleted += 1;
      alarm = null;
    },
  };
  return storage;
}

export function actorCtx(t, storage) {
  let blocked = Promise.resolve();
  const ctx = {
    storage,
    broadcast() {},
    blockConcurrencyWhile(fn) {
      blocked = Promise.resolve().then(fn);
      t.after(() => blocked.catch(() => {}));
    },
  };
  return { ctx, blocked: () => blocked };
}

export function secrets(values = { TELNYX_API_KEY: "test-key", SOFTPHONE_RELAY_SECRET: "relay-secret" }) {
  const reads = [];
  return {
    reads,
    async get(name) {
      reads.push(name);
      return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : "";
    },
  };
}

export function centerStub(overrides = {}) {
  const calls = { due: 0, work: 0, ask: 0, submit: 0, runDue: 0 };
  const stub = {
    calls,
    async due() {
      calls.due += 1;
      return [];
    },
    async beginSend() {
      return null;
    },
    async markResult() {
      return {};
    },
    async submit() {
      calls.submit += 1;
      return { ok: true };
    },
    async work() {
      calls.work += 1;
      return { hasCommands: false, hasHistory: false, nextAt: null };
    },
    async ask(name) {
      calls.ask += 1;
      if (name === "recordingPendingRows") return [];
      return {};
    },
    async runDue() {
      calls.runDue += 1;
      return { ran: false, nextAt: null };
    },
    read() {
      return {};
    },
    ...overrides,
  };
  return stub;
}

export function signRequest(path, payload, secret) {
  const raw = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  return { raw, ts };
}
