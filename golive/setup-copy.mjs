#!/usr/bin/env node
// One-line setup for the test copy. Zero packages; the Telnyx key stays in memory.
// Never prints or writes the key. Account changes only for the copy's own names
// and the single copy number +12028675303; the live line is always refused.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeSecret, parseSecretList, SECRET_LENGTH, SECRET_NAMES } from "./keys.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..");
export const DEFAULT_SETUP_DIR = path.resolve(REPO_ROOT, "..", "copy-setup");
export const DEFAULT_QUIET_FILE = path.resolve(REPO_ROOT, "..", "QUIET");
export const DEFAULT_VOICE_APP_FILE = path.join(HERE, "copy", "voice-app.json");
export const DEFAULT_ENV_FILE = path.join(REPO_ROOT, ".env");

export const APP_NAME = "contact-center-test";
export const NUMBER = "+12028675303";
export const LIVE_LINE = "+12028675300";
export const COPY_SITE_URL = "https://contact-center-staging.example.com";
export const WEBHOOK_URL = `${COPY_SITE_URL}/api/telnyx/voice/webhook`;
export const COPY_SETUP_SECRET = "COPY_SETUP_PASSWORD";
export const DONE_LINE = "Done. You can close this window.";
export const DEFAULT_QUIET_WAIT_MS = 12 * 60 * 1000;
export const DEFAULT_QUIET_POLL_MS = 5000;
const OFFICIAL_API = "https://api.telnyx.com/v2";

function digits(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function scrub(text, secrets) {
  let out = String(text ?? "");
  for (const value of secrets) {
    if (typeof value === "string" && value) out = out.split(value).join("<hidden>");
  }
  return out;
}

function loadDotEnv(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`Cannot read the env file ${file} (${error?.code || "read failed"}).`);
  }
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

function loopbackBase(raw) {
  const value = String(raw || "").trim().replace(/\/+$/, "");
  if (!value) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("The fake Telnyx address is not a valid URL.");
  }
  const host = parsed.hostname;
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
    throw new Error("The fake Telnyx address must be loopback (127.0.0.1 or localhost).");
  }
  return value;
}

function resolveEdgeBin() {
  const root = path.resolve(REPO_ROOT, "..", "tools-cli", "v0.8.1");
  let dirs = [];
  try {
    dirs = fs.readdirSync(root).sort();
  } catch {
    throw new Error(`Could not find the Telnyx CLI under ${root}.`);
  }
  for (const name of dirs) {
    const candidate = path.join(root, name, "telnyx-edge");
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not find telnyx-edge under ${root}.`);
}

function makeCtx(env = process.env) {
  const fakeUrl = loopbackBase(env.COPY_FAKE_URL || env.LIVE_FAKE_URL || "");
  const fake = Boolean(fakeUrl);
  const setupDir = env.COPY_SETUP_DIR
    ? path.resolve(env.COPY_SETUP_DIR)
    : DEFAULT_SETUP_DIR;
  const quietFile = env.COPY_QUIET_FILE
    ? path.resolve(env.COPY_QUIET_FILE)
    : DEFAULT_QUIET_FILE;
  const quietWaitMs = positiveMs(env.COPY_QUIET_WAIT_MS, DEFAULT_QUIET_WAIT_MS);
  const quietPollMs = positiveMs(env.COPY_QUIET_POLL_MS, DEFAULT_QUIET_POLL_MS);
  const voiceAppFile = env.COPY_VOICE_APP_FILE
    ? path.resolve(env.COPY_VOICE_APP_FILE)
    : DEFAULT_VOICE_APP_FILE;
  const envFile = env.COPY_ENV_FILE
    ? path.resolve(env.COPY_ENV_FILE)
    : env.LIVE_ENV_FILE
      ? path.resolve(env.LIVE_ENV_FILE)
      : DEFAULT_ENV_FILE;
  const edgeBin =
    env.TELNYX_EDGE_BIN || env.COPY_EDGE_BIN || (() => {
      try {
        return resolveEdgeBin();
      } catch {
        return "telnyx-edge";
      }
    })();
  const testTty =
    fake &&
    (env.COPY_TEST_TTY === "1" || env.LIVE_TEST_TTY === "1");
  return {
    env,
    fake,
    apiBase: fake ? `${fakeUrl}/v2` : OFFICIAL_API,
    setupDir,
    quietFile,
    quietWaitMs,
    quietPollMs,
    voiceAppFile,
    envFile,
    edgeBin,
    isTTY: process.stdin.isTTY === true || testTty,
    key: null,
    secrets: [],
  };
}

async function loadKey(ctx) {
  const vars = loadDotEnv(ctx.envFile);
  const key = String(vars.TELNYX_API_KEY || "").trim();
  if (!key) throw new Error(`TELNYX_API_KEY is not set in ${ctx.envFile}.`);
  ctx.key = key;
  ctx.secrets.push(key);
}

function positiveMs(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// QUIET counts unless it is older than .quiet-over beside it: then the live
// tests it stood for have ended.
function liveTestRunning(ctx) {
  const at = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return at(ctx.quietFile) > at(path.join(path.dirname(ctx.quietFile), ".quiet-over"));
}

async function ensureQuiet(ctx, say) {
  if (!liveTestRunning(ctx)) return;
  say("The live site is being tested, waiting up to 12 minutes...");
  const deadline = Date.now() + ctx.quietWaitMs;
  while (liveTestRunning(ctx) && Date.now() < deadline) {
    const left = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(ctx.quietPollMs, left)));
  }
  if (fs.existsSync(ctx.quietFile)) {
    say("The live site test is taking long; going on by itself now.");
  } else {
    say("The live site test has finished; going on.");
  }
}

function runEdge(ctx, argv) {
  const res = spawnSync(ctx.edgeBin, argv, {
    encoding: "utf8",
    env: { ...process.env, ...ctx.env },
  });
  if (res.error) {
    throw new Error(`Could not run telnyx-edge (${res.error.code || "spawn failed"}).`);
  }
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

async function listSecretNames(ctx) {
  const res = runEdge(ctx, ["secrets", "list"]);
  if (res.status !== 0) {
    throw new Error(`Could not list secrets with telnyx-edge. ${scrub(res.stderr, ctx.secrets)}`.trim());
  }
  return parseSecretList(res.stdout);
}

async function addSecret(ctx, name, value) {
  const res = runEdge(ctx, ["secrets", "add", name, value]);
  if (res.status !== 0) {
    throw new Error(
      `Could not add the secret ${name}. ${scrub(`${res.stderr} ${res.stdout}`, [...ctx.secrets, value])}`.trim(),
    );
  }
}

async function deleteSecret(ctx, name) {
  const res = runEdge(ctx, ["secrets", "delete", name]);
  if (res.status !== 0) {
    throw new Error(
      `Could not remove the secret ${name}. ${scrub(`${res.stderr} ${res.stdout}`, ctx.secrets)}`.trim(),
    );
  }
}

async function api(ctx, method, pathname, { body, allow = [200] } = {}) {
  const headers = { authorization: `Bearer ${ctx.key}`, accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(`${ctx.apiBase}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`Telnyx API ${method} ${pathname} could not be reached (${scrub(error?.message || "network error", ctx.secrets)}).`);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!allow.includes(response.status)) {
    let detail = "";
    if (data && Array.isArray(data.errors) && data.errors.length) {
      detail = data.errors
        .map((e) => [e.title, e.detail || e.message].filter(Boolean).join(": "))
        .filter(Boolean)
        .join("; ")
        .slice(0, 240);
    } else if (typeof data === "object" && data) {
      detail = "";
    } else if (typeof data === "string") {
      detail = data.slice(0, 240);
    }
    throw new Error(
      scrub(
        `Telnyx API ${method} ${pathname} failed (HTTP ${response.status}${detail ? `: ${detail}` : ""}).`,
        ctx.secrets,
      ),
    );
  }
  return data;
}

function unwrap(data) {
  return data && typeof data === "object" && data.data !== undefined ? data.data : data;
}

function writePrivateJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON; nothing was changed.`);
  }
}

function testLoginPath(ctx) {
  return path.join(ctx.setupDir, "test-login.json");
}

function numberBeforePath(ctx) {
  return path.join(ctx.setupDir, "number-before.json");
}

function passwordFromLoginFile(file) {
  const data = readJson(file);
  if (!data || typeof data !== "object" || Array.isArray(data)) return "";
  const value = data.password ?? data.setup_password ?? data.COPY_SETUP_PASSWORD ?? "";
  return typeof value === "string" ? value.trim() : "";
}

async function ensureBaseSecrets(ctx, existing, say, { write }) {
  for (const name of SECRET_NAMES) {
    if (existing.has(name)) {
      say(`${name}: already in place; left unchanged.`);
      continue;
    }
    if (!write) {
      say(`${name}: missing.`);
      continue;
    }
    const value = makeSecret(SECRET_LENGTH);
    ctx.secrets.push(value);
    await addSecret(ctx, name, value);
    existing.add(name);
    say(`${name}: created.`);
  }
}

async function ensureCopyPassword(ctx, existing, say, { write }) {
  const loginFile = testLoginPath(ctx);
  const present = existing.has(COPY_SETUP_SECRET);
  if (present) {
    let password = "";
    try {
      password = passwordFromLoginFile(loginFile);
    } catch (error) {
      throw new Error(`${error?.message || error} Nothing was changed.`);
    }
    if (!password) {
      throw new Error(
        `${COPY_SETUP_SECRET} already exists in secrets, but ${loginFile} is missing or has no password. ` +
          "This script cannot read an existing secret value; nothing was changed. Run with --undo, then again.",
      );
    }
    if (write) {
      try {
        fs.chmodSync(loginFile, 0o600);
      } catch {
        throw new Error(`Could not secure ${loginFile}; nothing was changed.`);
      }
    }
    say(`${COPY_SETUP_SECRET}: already in place; ${loginFile} already has the copy login.`);
    return;
  }
  if (!write) {
    say(`${COPY_SETUP_SECRET}: missing (the copy setup password for the first-admin screen).`);
    if (!fs.existsSync(loginFile)) say(`${loginFile}: missing.`);
    return;
  }
  const password = makeSecret(SECRET_LENGTH);
  ctx.secrets.push(password);
  writePrivateJson(loginFile, {
    site: COPY_SITE_URL,
    url: COPY_SITE_URL,
    password,
    setup_password: password,
    COPY_SETUP_PASSWORD: password,
    note: "Made-up first-admin setup password for the contact-center test copy only.",
  });
  await addSecret(ctx, COPY_SETUP_SECRET, password);
  existing.add(COPY_SETUP_SECRET);
  say(`${COPY_SETUP_SECRET}: created and saved to ${loginFile} (mode 600).`);
}

async function listVoiceApps(ctx) {
  const apps = [];
  for (let page = 1; page <= 20; page += 1) {
    const data = unwrap(
      await api(ctx, "GET", `/call_control_applications?page[size]=250&page[number]=${page}`),
    );
    const batch = Array.isArray(data) ? data : [];
    apps.push(...batch);
    if (batch.length < 250) break;
  }
  return apps;
}

function appName(app) {
  return String(app?.application_name ?? app?.name ?? "").trim();
}

function appWebhook(app) {
  return String(app?.webhook_event_url ?? app?.webhook_url ?? "").trim();
}

function outboundProfileId(app) {
  const outbound = app && typeof app.outbound === "object" && app.outbound ? app.outbound : null;
  return String(outbound?.outbound_voice_profile_id ?? "").trim();
}

async function findLiveOutboundProfile(ctx, say) {
  const data = unwrap(
    await api(
      ctx,
      "GET",
      `/phone_numbers?page[size]=50&filter[phone_number]=${encodeURIComponent(LIVE_LINE)}`,
    ),
  );
  const rows = Array.isArray(data) ? data : [];
  const exact = rows.filter((row) => digits(row?.phone_number) === digits(LIVE_LINE));
  if (exact.length !== 1) {
    say(`Live line ${LIVE_LINE}: not found once; no outbound voice profile to copy.`);
    return null;
  }
  const liveAppId = String(exact[0].connection_id ?? "").trim();
  if (!liveAppId) {
    say(`Live line ${LIVE_LINE}: has no voice application; no outbound voice profile to copy.`);
    return null;
  }
  const apps = await listVoiceApps(ctx);
  const liveApp = apps.find((item) => String(item.id ?? "").trim() === liveAppId);
  if (!liveApp) {
    say(`Live voice application (${liveAppId}): not found; no outbound voice profile to copy.`);
    return null;
  }
  const profileId = outboundProfileId(liveApp);
  if (!profileId) {
    say(`Live voice application (${liveAppId}): has no outbound voice profile; saying so and going on.`);
    return null;
  }
  say(`Live voice application (${liveAppId}): outbound voice profile ${profileId}.`);
  return profileId;
}

async function ensureVoiceApp(ctx, say, { write }) {
  const apps = await listVoiceApps(ctx);
  const liveProfileId = await findLiveOutboundProfile(ctx, say);
  const matches = apps.filter((app) => appName(app) === APP_NAME);
  if (matches.length > 1) {
    throw new Error(
      `More than one voice application is named ${JSON.stringify(APP_NAME)}; refusing to guess. Nothing was changed.`,
    );
  }
  let app = matches[0] || null;
  if (!app) {
    if (!write) {
      say(`Voice application ${JSON.stringify(APP_NAME)}: missing.`);
      return { app: null, outboundOk: true };
    }
    const createBody = { application_name: APP_NAME, webhook_event_url: WEBHOOK_URL };
    if (liveProfileId) createBody.outbound = { outbound_voice_profile_id: liveProfileId };
    const data = unwrap(
      await api(ctx, "POST", "/call_control_applications", {
        body: createBody,
        allow: [200, 201],
      }),
    );
    const id = String(data?.id ?? "").trim();
    if (!id) throw new Error("Telnyx did not return an id for the new voice application.");
    app = {
      id,
      application_name: APP_NAME,
      webhook_event_url: WEBHOOK_URL,
      ...(data?.outbound
        ? { outbound: data.outbound }
        : createBody.outbound
          ? { outbound: createBody.outbound }
          : {}),
    };
    say(`Voice application ${JSON.stringify(APP_NAME)}: created (${id}).`);
    if (liveProfileId) {
      say(`Voice application outbound voice profile: set to the live one (${liveProfileId}).`);
    } else {
      say("Voice application outbound voice profile: live voice application has none; left unset.");
    }
  } else {
    const id = String(app.id ?? "").trim();
    if (!id) throw new Error(`Voice application ${JSON.stringify(APP_NAME)} has no id; nothing was changed.`);
    say(`Voice application ${JSON.stringify(APP_NAME)}: already present (${id}).`);
    if (appWebhook(app) !== WEBHOOK_URL) {
      if (!write) {
        say(`Voice application webhook: wrong (${appWebhook(app) || "empty"}); expected ${WEBHOOK_URL}.`);
      } else {
        const data = unwrap(
          await api(ctx, "PATCH", `/call_control_applications/${encodeURIComponent(id)}`, {
            body: { webhook_event_url: WEBHOOK_URL },
            allow: [200],
          }),
        );
        const got = appWebhook(data);
        if (got && got !== WEBHOOK_URL) {
          throw new Error("The voice application webhook did not read back as the copy site webhook.");
        }
        say("Voice application webhook: pointed at the copy site.");
        app = { ...app, webhook_event_url: WEBHOOK_URL };
      }
    } else {
      say("Voice application webhook: already points at the copy site.");
    }
  }
  const id = String(app?.id ?? "").trim();
  let outboundOk = true;
  const currentProfile = outboundProfileId(app);
  if (liveProfileId && currentProfile !== liveProfileId) {
    if (!write) {
      outboundOk = false;
      say(
        `Voice application outbound voice profile: ${currentProfile || "missing"}; expected the live one (${liveProfileId}).`,
      );
    } else {
      const data = unwrap(
        await api(ctx, "PATCH", `/call_control_applications/${encodeURIComponent(id)}`, {
          body: {
            outbound: {
              ...(app && typeof app.outbound === "object" && app.outbound ? app.outbound : {}),
              outbound_voice_profile_id: liveProfileId,
            },
          },
          allow: [200],
        }),
      );
      const got = outboundProfileId(data);
      if (got && got !== liveProfileId) {
        throw new Error("The voice application outbound voice profile did not read back as the live one.");
      }
      say(`Voice application outbound voice profile: set to the live one (${liveProfileId}).`);
      app = { ...app, outbound: { ...(app.outbound || {}), outbound_voice_profile_id: liveProfileId } };
    }
  } else if (liveProfileId) {
    say("Voice application outbound voice profile: already matches the live voice application.");
  } else if (!currentProfile) {
    say("Voice application outbound voice profile: live voice application has none; left unset.");
  } else {
    say(`Voice application outbound voice profile: live voice application has none; kept ${currentProfile}.`);
  }
  if (write) {
    writePrivateJson(ctx.voiceAppFile, {
      id,
      name: APP_NAME,
      webhook_event_url: WEBHOOK_URL,
      updated_at: new Date().toISOString(),
    });
    say(`Voice application id saved to ${ctx.voiceAppFile}.`);
  }
  return { app, outboundOk };
}

async function findNumber(ctx) {
  const data = unwrap(
    await api(
      ctx,
      "GET",
      `/phone_numbers?page[size]=50&filter[phone_number]=${encodeURIComponent(NUMBER)}`,
    ),
  );
  const rows = Array.isArray(data) ? data : [];
  if (digits(NUMBER) === digits(LIVE_LINE)) {
    throw new Error(`Refusing: ${LIVE_LINE} is the live line and is never touched by the copy setup.`);
  }
  const exact = rows.filter((row) => digits(row?.phone_number) === digits(NUMBER));
  if (exact.length === 0) {
    throw new Error(`The number ${NUMBER} was not found on the account; nothing was changed.`);
  }
  if (exact.length > 1) {
    throw new Error(`More than one account number matched ${NUMBER}; refusing to guess. Nothing was changed.`);
  }
  const phone = exact[0];
  if (digits(phone.phone_number) === digits(LIVE_LINE)) {
    throw new Error(`Refusing: ${LIVE_LINE} is the live line and is never touched by the copy setup.`);
  }
  if (!phone.id) throw new Error(`The number ${NUMBER} has no phone number id; nothing was changed.`);
  return phone;
}

async function ensureNumber(ctx, voiceApp, say, { write }) {
  const voiceAppId = String(voiceApp?.id ?? "").trim();
  const phone = await findNumber(ctx);
  const current = phone.connection_id ?? null;
  const beforeFile = numberBeforePath(ctx);
  let before = null;
  if (fs.existsSync(beforeFile)) {
    before = readJson(beforeFile);
    if (!before || typeof before !== "object" || Array.isArray(before)) {
      throw new Error(`${beforeFile} is not a usable JSON object; nothing was changed.`);
    }
    const recorded = before.phone_number ?? before.number;
    if (recorded !== undefined && digits(recorded) !== digits(NUMBER)) {
      throw new Error(`${beforeFile} names a different number; refusing to use it. Nothing was changed.`);
    }
    if (before.phone_number_id && String(before.phone_number_id) !== String(phone.id)) {
      throw new Error(`${beforeFile} has a different phone number id; refusing to use it. Nothing was changed.`);
    }
  }
  if (current === voiceAppId) {
    if (!before) {
      throw new Error(
        `${NUMBER} is already attached to the copy voice application, but ${beforeFile} is missing. ` +
          "The restore target is unknown; nothing was changed.",
      );
    }
    say(`${NUMBER}: already attached to the copy voice application.`);
    return;
  }
  if (before && before.connection_id !== undefined && current !== before.connection_id) {
    throw new Error(
      `${NUMBER} is attached to ${current ?? "(none)"}, not the recorded ${before.connection_id ?? "(none)"}. ` +
        "Refusing to overwrite that change; nothing was changed.",
    );
  }
  if (!write) {
    say(`${NUMBER}: currently attached to ${current ?? "(none)"}; would move it to ${voiceAppId}.`);
    if (!before) say(`${beforeFile}: missing; it would record the current attachment first.`);
    return;
  }
  if (!before) {
    writePrivateJson(beforeFile, {
      number: NUMBER,
      phone_number: NUMBER,
      phone_number_id: String(phone.id),
      connection_id: current,
      previous_connection_id: current,
      connection_name: phone.connection_name ?? null,
      recorded_at: new Date().toISOString(),
    });
    say(`${NUMBER}: saved where it is attached now in ${beforeFile}.`);
    before = readJson(beforeFile);
  }
  const data = unwrap(
    await api(ctx, "PATCH", `/phone_numbers/${encodeURIComponent(phone.id)}`, {
      body: { connection_id: voiceAppId },
      allow: [200],
    }),
  );
  if (data && typeof data === "object" && "connection_id" in data) {
    if (String(data.connection_id ?? "") !== voiceAppId) {
      throw new Error(`${NUMBER} did not read back as attached to the copy voice application.`);
    }
  }
  say(`${NUMBER}: attached to the copy voice application (${voiceAppId}).`);
}

function ensureDirsForWrite(ctx) {
  fs.mkdirSync(ctx.setupDir, { recursive: true });
}

function askYes() {
  return new Promise((resolve) => {
    let buf = "";
    const finish = (line) => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.pause();
      resolve(String(line).trim().toLowerCase() === "yes");
    };
    const onData = (chunk) => {
      buf += String(chunk);
      const i = buf.indexOf("\n");
      if (i >= 0) finish(buf.slice(0, i));
    };
    const onEnd = () => finish(buf);
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.resume();
  });
}

export async function cmdSetup(ctx, say) {
  await ensureQuiet(ctx, say);
  await loadKey(ctx);
  const existing = await listSecretNames(ctx);
  say(
    `This will prepare the copy ${APP_NAME}: create/check copy secrets, make its voice application, and attach ${NUMBER} to it.`,
  );
  say("Type yes to continue: ");
  if (!(await askYes())) throw new Error("Not confirmed; nothing was changed.");
  ensureDirsForWrite(ctx);
  say("1/4 Copy secrets:");
  await ensureBaseSecrets(ctx, existing, say, { write: true });
  say("2/4 Copy first-admin password:");
  await ensureCopyPassword(ctx, existing, say, { write: true });
  say("3/4 Copy voice application:");
  const { app } = await ensureVoiceApp(ctx, say, { write: true });
  say("4/4 Copy number:");
  await ensureNumber(ctx, app, say, { write: true });
  say("Copy setup is ready.");
}

export async function cmdCheck(ctx, say) {
  await ensureQuiet(ctx, say);
  await loadKey(ctx);
  const existing = await listSecretNames(ctx);
  let ok = true;
  say("Copy setup check (read only):");
  say("1/4 Copy secrets:");
  for (const name of SECRET_NAMES) {
    const present = existing.has(name);
    if (!present) ok = false;
    say(`${name}: ${present ? "present" : "missing"}.`);
  }
  say("2/4 Copy first-admin password:");
  if (!existing.has(COPY_SETUP_SECRET)) {
    ok = false;
    say(`${COPY_SETUP_SECRET}: missing.`);
  } else {
    say(`${COPY_SETUP_SECRET}: present.`);
  }
  const loginFile = testLoginPath(ctx);
  if (!fs.existsSync(loginFile)) {
    ok = false;
    say(`${loginFile}: missing.`);
  } else {
    let password = "";
    try {
      password = passwordFromLoginFile(loginFile);
    } catch {
      password = "";
    }
    const mode = fs.statSync(loginFile).mode & 0o777;
    if (!password || mode !== 0o600) {
      ok = false;
      say(`${loginFile}: ${!password ? "has no password" : `mode is ${mode.toString(8)}, expected 600`}.`);
    } else {
      say(`${loginFile}: present (mode 600).`);
    }
  }
  say("3/4 Copy voice application:");
  const { app, outboundOk } = await ensureVoiceApp(ctx, say, { write: false });
  if (!app) ok = false;
  if (!outboundOk) ok = false;
  if (app) {
    if (appWebhook(app) !== WEBHOOK_URL) ok = false;
    const saved = fs.existsSync(ctx.voiceAppFile) ? readJson(ctx.voiceAppFile) : null;
    if (!saved || String(saved.id ?? "") !== String(app.id ?? "")) {
      ok = false;
      say(`${ctx.voiceAppFile}: missing or does not match the voice application.`);
    } else {
      say(`${ctx.voiceAppFile}: present and matches.`);
    }
  }
  say("4/4 Copy number:");
  const phone = await findNumber(ctx);
  const current = phone.connection_id ?? null;
  if (app && current === String(app.id)) {
    say(`${NUMBER}: attached to the copy voice application.`);
  } else {
    ok = false;
    say(`${NUMBER}: attached to ${current ?? "(none)"}, not the copy voice application.`);
  }
  if (fs.existsSync(numberBeforePath(ctx))) {
    say(`${numberBeforePath(ctx)}: present.`);
  } else {
    ok = false;
    say(`${numberBeforePath(ctx)}: missing.`);
  }
  if (ok) say("Copy setup check passed.");
  else say("Copy setup check found missing or wrong items.");
  return ok ? 0 : 1;
}

export async function cmdUndo(ctx, say) {
  await ensureQuiet(ctx, say);
  await loadKey(ctx);
  say("This will put +12028675303 back where it was, remove the copy voice application, and remove COPY_SETUP_PASSWORD.");
  say("Type yes to continue: ");
  if (!(await askYes())) throw new Error("Not confirmed; nothing was changed.");

  // 1. Put the number back first.
  const voiceFile = ctx.voiceAppFile;
  const saved = fs.existsSync(voiceFile) ? readJson(voiceFile) : null;
  const savedId = saved && typeof saved === "object" ? String(saved.id ?? "").trim() : "";
  let appId = savedId;
  if (!appId) {
    const apps = await listVoiceApps(ctx);
    const matches = apps.filter((app) => appName(app) === APP_NAME);
    if (matches.length > 1) {
      throw new Error(`More than one voice application is named ${APP_NAME}; refusing to guess.`);
    }
    if (matches.length === 1) appId = String(matches[0].id ?? "").trim();
  }
  const phone = await findNumber(ctx);
  const current = phone.connection_id ?? null;
  const beforeFile = numberBeforePath(ctx);
  if (current && appId && current === appId) {
    const before = fs.existsSync(beforeFile) ? readJson(beforeFile) : null;
    if (!before || typeof before !== "object" || Array.isArray(before)) {
      throw new Error(
        `${NUMBER} is attached to the copy voice application, but ${beforeFile} is missing; cannot put it back. Nothing was changed.`,
      );
    }
    const recorded = before.phone_number ?? before.number;
    if (recorded !== undefined && digits(recorded) !== digits(NUMBER)) {
      throw new Error(`${beforeFile} names a different number; refusing to use it. Nothing was changed.`);
    }
    const target = before.connection_id;
    if (target === undefined) {
      throw new Error(`${beforeFile} does not say where the number was attached; nothing was changed.`);
    }
    const data = unwrap(
      await api(ctx, "PATCH", `/phone_numbers/${encodeURIComponent(phone.id)}`, {
        body: { connection_id: target },
        allow: [200],
      }),
    );
    if (data && typeof data === "object" && "connection_id" in data) {
      if (String(data.connection_id ?? "") !== String(target ?? "")) {
        throw new Error(`${NUMBER} did not read back at its old attachment.`);
      }
    }
    say(`${NUMBER}: put back to ${target ?? "(none)"}.`);
  } else if (current && appId && current === appId) {
    throw new Error(`${NUMBER} is attached to the copy voice application, but its id is unknown; nothing was changed.`);
  } else {
    say(`${NUMBER}: is not attached to the copy voice application; nothing to put back.`);
  }

  // 2. Remove the copy voice application.
  if (appId) {
    let app = null;
    try {
      const apps = await listVoiceApps(ctx);
      app = apps.find((item) => String(item.id ?? "") === appId) || null;
    } catch (error) {
      throw new Error(`Could not read the voice application back before removing it: ${error?.message || error}`);
    }
    if (app) {
      if (appName(app) !== APP_NAME) {
        throw new Error(`Voice application ${appId} is named ${JSON.stringify(appName(app))}, not ${APP_NAME}; refusing to remove it.`);
      }
      const data = unwrap(
        await api(ctx, "DELETE", `/call_control_applications/${encodeURIComponent(appId)}`, {
          allow: [200, 202, 204, 404],
        }),
      );
      if (data && typeof data === "object" && appName(data) && appName(data) !== APP_NAME) {
        throw new Error(`Unexpected voice application answer while removing ${appId}.`);
      }
      say(`Voice application ${APP_NAME} (${appId}): removed.`);
    } else {
      say(`Voice application ${APP_NAME} (${appId}): already gone.`);
    }
  } else {
    say(`Voice application ${APP_NAME}: not found; nothing to remove.`);
  }
  if (fs.existsSync(voiceFile)) fs.rmSync(voiceFile, { force: true });

  // 3. Remove COPY_SETUP_PASSWORD (leave all other secrets alone).
  const existing = await listSecretNames(ctx);
  if (existing.has(COPY_SETUP_SECRET)) {
    await deleteSecret(ctx, COPY_SETUP_SECRET);
    say(`${COPY_SETUP_SECRET}: removed.`);
  } else {
    say(`${COPY_SETUP_SECRET}: already gone.`);
  }
  if (fs.existsSync(testLoginPath(ctx))) fs.rmSync(testLoginPath(ctx), { force: true });
  say("Copy undo finished.");
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  { say = (s) => process.stdout.write(`${s}\n`), warn = (s) => process.stderr.write(`${s}\n`) } = {},
) {
  const ctx = makeCtx(env);
  const out = (s) => say(scrub(s, ctx.secrets));
  const err = (s) => warn(scrub(s, ctx.secrets));
  try {
    let cmd = "setup";
    if (argv.length === 1 && argv[0] === "--check") cmd = "check";
    else if (argv.length === 1 && argv[0] === "--undo") cmd = "undo";
    else if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
      out("Usage: node golive/setup-copy.mjs [--check | --undo]");
      out("Sets up the test copy: copy secrets, first-admin password file, voice application, and the copy number.");
      return 0;
    } else if (argv.length) {
      throw new Error("Refused: unknown arguments.");
    }
    if (cmd !== "check" && !ctx.isTTY) {
      throw new Error("Refused: run this yourself in a terminal (stdin is not a TTY).");
    }
    if (cmd === "check") {
      const code = await cmdCheck(ctx, out);
      out(DONE_LINE);
      return code;
    }
    if (cmd === "undo") {
      await cmdUndo(ctx, out);
      out(DONE_LINE);
      return 0;
    }
    await cmdSetup(ctx, out);
    out(DONE_LINE);
    return 0;
  } catch (error) {
    err(String(error?.message || error));
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch(() => {
      process.stderr.write("Copy setup failed.\n");
      process.exitCode = 1;
    });
}
