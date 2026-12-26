// Shared fakes for review-8 tests. Real CenterActor / SenderActor classes are
// loaded from lib/center/edge/center-actor.ts by the test files.
export const RELEASE_ENV = {
  APP_PUBLIC_URL: "https://site.example.test",
  SOFTPHONE_RELAY_URL: "https://relay.example.test",
  CENTER_RELAY_URL: "https://relay.example.test",
  CC_PERSON_LOGIN: "1",
  CC_TRANSFERS: "0",
  CC_BUSY_LINES: "0",
  COPY_OF_LIVE: "0",
};

const ENV_KEYS = [
  ...Object.keys(RELEASE_ENV),
  "CENTER_SECRET",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "CC_LOCAL_DB_PATH",
  "SOFTPHONE",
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
      return data.has(key) ? data.get(key) : null;
    },
    async put(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    async list({ prefix = "", limit = 1000, startAfter = null } = {}) {
      const entries = [...data.entries()]
        .filter(([key]) => key.startsWith(prefix) && (startAfter === null || key > startAfter))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, limit);
      return new Map(entries);
    },
    async transaction(fn) {
      if (control.failTransaction) {
        const error = control.failTransaction;
        control.failTransaction = null;
        throw error;
      }
      return fn({
        get: async (key) => (data.has(key) ? data.get(key) : null),
        put: async (key, value) => {
          data.set(key, value);
        },
        delete: async (key) => {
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
      if (name === "recordingPendingRows" || name === "pendingHistory") return [];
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
