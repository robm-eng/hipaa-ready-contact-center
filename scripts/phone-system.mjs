#!/usr/bin/env node
// Installer checks and small fixes for a running site. Uses the same routes
// the Setup page uses (/api/telnyx/setup and /api/test-run) and never prints
// a password, cookie or key.
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TIMEOUT_MS = 20000;
const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const USAGE = `Usage:
  node scripts/phone-system.mjs check [options]
  node scripts/phone-system.mjs set-application ID [options]
  node scripts/phone-system.mjs transcript-engine [ID] [options]
  node scripts/phone-system.mjs test-run start|stop [options]

Options:
  --site URL            Site address (or SOFTPHONE_APP_URL / APP_PUBLIC_URL)
  --username NAME       Sign in as a person (or CC_USERNAME). Without this,
                        the shared-password sign-in (/__login) is used.
  --password-file FILE  Read the password from FILE
  --minutes N           test-run start: minutes (server default 120)
  --max-calls N         test-run start: call limit (server default 30)

Environment:
  Operator sign-in: CC_OPERATOR_PASSWORD or SOFTPHONE_PASSWORD_FILE
  Person sign-in:   CC_USERNAME and CC_PASSWORD or CC_PASSWORD_FILE
`;

class CliError extends Error {}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const clean = arg.slice(2);
    const eq = clean.indexOf("=");
    if (eq !== -1) {
      out[clean.slice(0, eq)] = clean.slice(eq + 1);
      continue;
    }
    if (clean === "help") {
      out.help = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[clean] = true;
      continue;
    }
    out[clean] = next;
    i += 1;
  }
  return out;
}

function cleanSite(raw) {
  const value = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!value) return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new CliError("The site address is not a full http or https address.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new CliError("The site address must start with http:// or https://.");
  }
  if (
    url.protocol === "http:" &&
    !LOCAL_HTTP_HOSTS.has(url.hostname.toLowerCase())
  ) {
    throw new CliError(
      "Use https:// for the site address. http:// is only allowed for localhost, 127.0.0.1 or [::1].",
    );
  }
  if (url.username || url.password) {
    throw new CliError("Do not put a password in the site address. Use --password-file or CC_OPERATOR_PASSWORD.");
  }
  return value;
}

function siteFrom(args, env) {
  const site = cleanSite(
    args.site || args["app-url"] || env.SOFTPHONE_APP_URL || env.APP_PUBLIC_URL || env.CC_SITE_URL,
  );
  if (!site) {
    throw new CliError("Set the site address with --site URL (or SOFTPHONE_APP_URL).");
  }
  return site;
}

function readPasswordFile(file, label) {
  if (!existsSync(file)) throw new CliError(`${label} password file not found.`);
  let value = "";
  try {
    value = readFileSync(file, "utf8").trim();
  } catch {
    throw new CliError(`${label} password file could not be read.`);
  }
  if (!value) throw new CliError(`${label} password file is empty.`);
  return value;
}

function signInChoice(args, env) {
  const username = String(args.username || env.CC_USERNAME || "").trim();
  if (username) {
    let password = "";
    const file = args["password-file"] || env.CC_PASSWORD_FILE;
    if (file) password = readPasswordFile(String(file), "Person");
    else if (env.CC_PASSWORD) password = String(env.CC_PASSWORD).trim();
    if (!password) {
      throw new CliError("Set CC_PASSWORD or CC_PASSWORD_FILE (or --password-file) for person sign-in.");
    }
    return { mode: "person", username, password };
  }
  let password = "";
  if (args["password-file"] || env.SOFTPHONE_PASSWORD_FILE) {
    const file = String(args["password-file"] || env.SOFTPHONE_PASSWORD_FILE);
    password = readPasswordFile(file, "Operator");
  } else if (env.CC_OPERATOR_PASSWORD) {
    password = String(env.CC_OPERATOR_PASSWORD).trim();
  }
  if (!password) {
    throw new CliError(
      "The shared password is not set. Set CC_OPERATOR_PASSWORD or SOFTPHONE_PASSWORD_FILE, or sign in as a person with --username.",
    );
  }
  return { mode: "operator", username: "", password };
}

function cookiesFrom(response) {
  const list =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie") || ""];
  return list
    .map((item) => String(item || "").split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

function plainServerMessage(json, text) {
  const raw =
    typeof json?.error === "string"
      ? json.error
      : typeof json?.message === "string"
        ? json.message
        : "";
  const clean = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  if (clean) return clean;
  return String(text || "").trim() ? "The site answered with an error." : "The site gave no reason.";
}

async function signIn(site, args, env, fetchImpl) {
  const choice = signInChoice(args, env);
  let response;
  if (choice.mode === "person") {
    try {
      response = await fetchImpl(`${site}/api/auth/sign-in`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ username: choice.username, password: choice.password }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
    } catch {
      throw new CliError("Could not reach the site.");
    }
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    const cookie = cookiesFrom(response);
    if (!response.ok || !cookie.includes("cc_access_session=")) {
      if (response.status === 401) {
        throw new CliError("The site refused that username and password (HTTP 401).");
      }
      throw new CliError(
        `Person sign-in failed (HTTP ${response.status}): ${plainServerMessage(json, text)}`,
      );
    }
    return cookie;
  }

  try {
    response = await fetchImpl(`${site}/__login`, {
      method: "POST",
      headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded" },
      body: "password=" + encodeURIComponent(choice.password),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    throw new CliError("Could not reach the site.");
  }
  const cookie = cookiesFrom(response);
  if (response.status === 404) {
    throw new CliError(
      "This site uses person sign-in (/__login is 404). Pass --username and a password (CC_USERNAME and CC_PASSWORD_FILE).",
    );
  }
  if (response.status >= 400 || !cookie.includes("cc_operator_session=")) {
    if (response.status === 401) {
      throw new CliError("The site refused that shared password (HTTP 401).");
    }
    throw new CliError(`Shared-password sign-in failed (HTTP ${response.status}).`);
  }
  return cookie;
}

async function apiRequest(site, cookie, method, pathname, body, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${site}${pathname}`, {
      method,
      headers: {
        accept: "application/json",
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    throw new CliError("Could not reach the site.");
  }
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new CliError(
        `The site refused this sign-in for ${pathname} (HTTP ${response.status}). Use an admin account with settings permission.`,
      );
    }
    throw new CliError(
      `${pathname} failed (HTTP ${response.status}): ${plainServerMessage(json, text)}`,
    );
  }
  if (!json || typeof json !== "object") {
    throw new CliError(`${pathname} did not answer with JSON.`);
  }
  return json;
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function appName(app) {
  return String(app?.application_name || app?.name || app?.id || "Unnamed application");
}

function engineName(engine) {
  const id = String(engine?.id || "");
  const name = String(engine?.name || "").trim();
  return name && name !== id ? `${name} (${id})` : id || "Unnamed engine";
}

function phoneSystemLine(phoneSystem) {
  if (!phoneSystem || typeof phoneSystem !== "object") return "Phone system: unknown";
  const message = String(phoneSystem.message || "unknown");
  const contact = String(phoneSystem.contact || "").trim();
  const wrong = ["not_working", "partly_working"].includes(phoneSystem.status);
  return `Phone system: ${message}${wrong && contact ? `. Tell ${contact}.` : ""}`;
}

function modeLabel(mode) {
  return mode === "live" ? "live" : "practice";
}

function formatCheck(setup, site) {
  const apps = list(setup.callControlApplications);
  const numbers = list(setup.phoneNumbers);
  const app = apps.find((item) => item.id === setup.connectionId) || null;
  const num = numbers.find((item) => item.phone_number === setup.fromNumber) || null;
  const live = setup.mode === "live";
  const lines = [];

  lines.push(`Mode: ${modeLabel(setup.mode)}`);
  lines.push(phoneSystemLine(setup.phoneSystem));

  if (!live) lines.push("Voice API credentials: not checked in practice mode");
  else if (setup.keyTest?.ok === true) lines.push("Voice API credentials: accepted");
  else if (setup.keyTest?.ok === false) {
    const status = Number(setup.keyTest.status) ? ` (HTTP ${setup.keyTest.status})` : "";
    const refused = [401, 403].includes(Number(setup.keyTest.status));
    lines.push(`Voice API credentials: ${refused ? "refused" : "check failed"}${status}`);
  } else lines.push("Voice API credentials: not checked");

  if (!setup.fromNumber && !setup.connectionId) {
    lines.push("Number mapping: not set");
  } else if (!setup.fromNumber) {
    lines.push(
      `Number mapping: unverified (no number customers see; application ${app ? `${appName(app)} (${app.id})` : setup.connectionId || "not set"})`,
    );
  } else if (!num) {
    lines.push(`Number mapping: unverified (${setup.fromNumber} is not in the number list)`);
  } else if (!num.connection_id) {
    lines.push(`Number mapping: unverified (${num.phone_number} has no application)`);
  } else if (!setup.connectionId) {
    lines.push(`Number mapping: unverified (no Call Control application selected)`);
  } else if (num.connection_id !== setup.connectionId) {
    lines.push(
      `Number mapping: mismatch (${num.phone_number} belongs to ${num.connection_name || num.connection_id}, not ${app ? appName(app) : setup.connectionId})`,
    );
  } else if (!app) {
    lines.push(
      `Number mapping: unverified (application ${setup.connectionId} is not in the application list)`,
    );
  } else {
    lines.push(`Number mapping: matched (${num.phone_number} on ${appName(app)})`);
  }

  if (!live) {
    lines.push("Voice webhook: not checked in practice mode");
  } else if (app?.webhook_event_url) {
    lines.push("Voice webhook: listed (delivery has not been tested)");
  } else {
    lines.push("Voice webhook: missing on the selected application");
  }
  const fallbackHook = `${site}/api/telnyx/voice/webhook`;
  lines.push(
    app?.webhook_event_url
      ? `Webhook address: ${app.webhook_event_url}`
      : `Webhook address: ${fallbackHook} (default address; the selected application has no webhook listed)`,
  );

  lines.push(
    live
      ? `Signature verification: ${setup.signatureEnforced ? "enforced" : "not enforced"}`
      : `Signature verification: ${setup.signatureEnforced ? "enforced" : "not enforced in practice mode"}`,
  );

  const endpointCheck = setup.agentEndpointCheck;
  const endpoint = endpointCheck?.endpoint || setup.agentEndpoint || "";
  if (!endpoint) lines.push("Staff phone: none saved");
  else if (endpointCheck?.ok === false) {
    lines.push(
      `Staff phone: blocked (${endpoint}): ${endpointCheck.message || endpointCheck.code || "not allowed"}`,
    );
  } else if (endpointCheck?.ok === true) {
    lines.push(`Staff phone: allowed (${endpoint}); this does not prove the phone rings`);
  } else lines.push(`Staff phone: saved (${endpoint}); not checked`);

  lines.push(
    `Selected application: ${app ? `${appName(app)} (${app.id})` : setup.connectionId || "none"}`,
  );
  lines.push(`Selected number: ${setup.fromNumber || "none"}`);

  lines.push(`Call Control applications (${apps.length}):`);
  if (!apps.length) lines.push("  none listed");
  for (const item of apps) {
    lines.push(
      `  ${item.id}  ${appName(item)}  webhook: ${item.webhook_event_url || "none"}`,
    );
  }

  lines.push(`Phone numbers (${numbers.length}):`);
  if (!numbers.length) lines.push("  none listed");
  for (const item of numbers) {
    const connection = item.connection_name
      ? `${item.connection_name} (${item.connection_id || "no application"})`
      : item.connection_id || "no application";
    lines.push(
      `  ${item.phone_number}  ${item.status || "active"}  application: ${connection}`,
    );
  }

  if (setup.warning) lines.push(`Warning: ${setup.warning}`);
  return lines.join("\n");
}

function timeText(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso || "unknown time");
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function positiveInteger(value, label) {
  if (value === undefined) return undefined;
  if (typeof value === "boolean" || String(value).trim() === "") {
    throw Object.assign(new CliError(`${label} must be a whole number of 1 or more.`), { usage: true });
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw Object.assign(new CliError(`${label} must be a whole number of 1 or more.`), { usage: true });
  }
  return number;
}

export async function runPhoneSystem(argv = process.argv.slice(2), options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((line) => console.log(line));
  const args = parseArgs(argv);
  const command = args._[0];
  if (args.help || !command) throw Object.assign(new CliError(USAGE.trim()), { usage: true });
  if (
    command !== "check" &&
    command !== "set-application" &&
    command !== "transcript-engine" &&
    command !== "test-run"
  ) {
    throw Object.assign(new CliError(`Unknown command "${command}".\n${USAGE.trim()}`), { usage: true });
  }
  const site = siteFrom(args, env);

  let applicationId = "";
  if (command === "set-application") {
    applicationId = String(args._[1] || "").trim();
    if (!applicationId) {
      throw Object.assign(new CliError("Tell me which application id to use: set-application ID"), { usage: true });
    }
  }
  const engineId = command === "transcript-engine" ? String(args._[1] || "").trim() : "";

  let action = "";
  const testRunBody = {};
  if (command === "test-run") {
    action = args._[1];
    if (action !== "start" && action !== "stop") {
      throw Object.assign(new CliError("Use test-run start or test-run stop."), { usage: true });
    }
    testRunBody.action = action;
    if (action === "start") {
      const minutes = positiveInteger(args.minutes, "Minutes");
      const maxCalls = positiveInteger(args["max-calls"], "Max calls");
      if (minutes !== undefined) testRunBody.minutes = minutes;
      if (maxCalls !== undefined) testRunBody.maxCalls = maxCalls;
    }
  }

  const cookie = await signIn(site, args, env, fetchImpl);

  if (command === "check") {
    const setup = await apiRequest(site, cookie, "GET", "/api/telnyx/setup", undefined, fetchImpl);
    log(formatCheck(setup, site));
    return 0;
  }

  if (command === "set-application") {
    const setup = await apiRequest(site, cookie, "GET", "/api/telnyx/setup", undefined, fetchImpl);
    const apps = list(setup.callControlApplications);
    const app = apps.find((item) => item.id === applicationId);
    if (!app) {
      const known = apps.map((item) => item.id).join(", ");
      log(
        `No Call Control application has id "${applicationId}" on this site. Nothing was changed.${known ? ` Known ids: ${known}` : " The site listed no applications."}`,
      );
      return 1;
    }
    await apiRequest(site, cookie, "POST", "/api/telnyx/setup", { connectionId: app.id }, fetchImpl);
    log(`Application set to ${appName(app)} (${app.id}).`);
    const updated = await apiRequest(site, cookie, "GET", "/api/telnyx/setup", undefined, fetchImpl);
    log(phoneSystemLine(updated.phoneSystem));
    return 0;
  }

  if (command === "transcript-engine") {
    const answer = await apiRequest(site, cookie, "GET", "/api/recordings/settings", undefined, fetchImpl);
    const engines = list(answer.settings?.transcribeEngines);
    const currentId = String(answer.settings?.transcribeEngine || "");
    const current = engines.find((item) => item.id === currentId) || (currentId ? { id: currentId, name: "" } : null);
    if (!engineId) {
      log(`Transcript engine: ${current ? engineName(current) : "none saved"}`);
      log(`Available transcript engines (${engines.length}):`);
      if (!engines.length) log("  none listed");
      for (const engine of engines) log(`  ${engine.id}  ${engine.name || engine.id}`);
      return 0;
    }
    const engine = engines.find((item) => item.id === engineId);
    if (!engine) {
      const known = engines.map((item) => item.id).join(", ");
      log(
        `No transcript engine has id "${engineId}" on this site. Nothing was changed.${known ? ` Known ids: ${known}` : " The site listed no engines."}`,
      );
      return 1;
    }
    await apiRequest(
      site,
      cookie,
      "POST",
      "/api/recordings/settings",
      { transcribeEngine: engine.id },
      fetchImpl,
    );
    log(`Transcript engine set to ${engineName(engine)}.`);
    const updated = await apiRequest(site, cookie, "GET", "/api/recordings/settings", undefined, fetchImpl);
    const savedId = String(updated.settings?.transcribeEngine || "");
    const saved = list(updated.settings?.transcribeEngines).find((item) => item.id === savedId) ||
      (savedId ? { id: savedId, name: "" } : null);
    log(`Transcript engine: ${saved ? engineName(saved) : "none saved"}`);
    return 0;
  }

  const state = await apiRequest(site, cookie, "POST", "/api/test-run", testRunBody, fetchImpl);
  const run = state.testRun || {};
  if (action === "start") {
    if (run.active) {
      log(
        `Test calls are running until ${timeText(run.expiresAt)} (${run.expiresAt}), up to ${run.maxCalls ?? "?"} calls.`,
      );
    } else {
      log("The site did not start a test run.");
      return 1;
    }
  } else {
    log(run.active ? "The test run is still on." : "Test calls stopped.");
    if (run.active) return 1;
  }
  return 0;
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  runPhoneSystem().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      if (error instanceof CliError) {
        console.error(error.message);
        process.exitCode = error.usage ? 2 : 1;
      } else {
        console.error("The phone system command failed.");
        process.exitCode = 1;
      }
    },
  );
}
