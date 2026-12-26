// Checks a test copy before anyone calls it: asks /health on the copy site
// and the copy relay, and prints in plain words what is missing or busy.
// Never prints secret values. Read-only: only GET /health is sent.
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PAGE_VERSION_HEADER,
  comparePageVersions,
  pageVersionFromHtml,
  pageVersionFromScript,
  scriptUrlsFromHtml,
} from "./page-version-check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_QUIET_FILE = path.resolve(HERE, "..", "..", "QUIET");
export const DEFAULT_QUIET_OVER_FILE = path.resolve(HERE, "..", "..", ".quiet-over");

// ../QUIET is a stop sign; ../.quiet-over written after it lifts the stop.
export function quietIsActive(quietFile, quietOverFile, stat = statSync) {
  let quietAt = null;
  try {
    quietAt = stat(quietFile).mtimeMs;
  } catch {
    return false;
  }
  let overAt = null;
  if (quietOverFile) {
    try {
      overAt = stat(quietOverFile).mtimeMs;
    } catch {
      overAt = null;
    }
  }
  return !(Number.isFinite(overAt) && overAt >= quietAt);
}

const NAME_HELP = {
  CC_OPERATOR_PASSWORD: "the shared site password (CC_OPERATOR_PASSWORD)",
  CC_SESSION_SECRET: "the person sign-in signing secret (CC_SESSION_SECRET)",
  APP_PUBLIC_URL: "the public address of the copy site (APP_PUBLIC_URL)",
  CENTER_RELAY_URL: "the copy relay address (CENTER_RELAY_URL)",
  CENTER_SECRET: "the shared site-to-relay signing secret (CENTER_SECRET)",
  CENTER_URL: "the copy Center address (CENTER_URL)",
  SOFTPHONE_RELAY_SECRET: "the relay control secret (SOFTPHONE_RELAY_SECRET)",
  SOFTPHONE_RELAY_URL: "the copy relay address (SOFTPHONE_RELAY_URL)",
  TELNYX_API_KEY: "the Telnyx API key",
  TELNYX_PUBLIC_KEY: "the Telnyx webhook verify key (TELNYX_PUBLIC_KEY)",
};

export function explainMissing(name) {
  return NAME_HELP[name] ?? `the setting ${name}`;
}

function cleanUrl(raw) {
  const value = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    return value;
  } catch {
    return "";
  }
}

async function fetchHealth(url, fetchImpl, label, healthPath = "/health") {
  try {
    const response = await fetchImpl(`${url}${healthPath}`, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: response.ok, status: response.status, body, error: null, label };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: null,
      error: error?.message || "request failed",
      label,
    };
  }
}

async function fetchPage(fetchImpl, url, accept) {
  try {
    const response = await fetchImpl(url, { method: "GET", headers: { accept } });
    let body = null;
    try {
      body = await response.text();
    } catch {
      body = null;
    }
    let pageVersion = null;
    try {
      if (typeof response?.headers?.get === "function") {
        pageVersion = response.headers.get(PAGE_VERSION_HEADER);
      }
    } catch {
      pageVersion = null;
    }
    return { status: Number(response?.status) || 0, body, error: null, pageVersion };
  } catch (error) {
    return {
      status: 0,
      body: null,
      error: error?.message || "request failed",
      pageVersion: null,
    };
  }
}

function addMissing(problems, names, where) {
  for (const name of Array.isArray(names) ? names : []) {
    problems.push({
      code: `MISSING_${name}`,
      message: `${where} is missing ${explainMissing(name)}.`,
    });
  }
}

function addCopyProblems(problems, copy, where) {
  const list = Array.isArray(copy?.problems) ? copy.problems : [];
  for (const problem of list) {
    const message = String(problem?.message || problem?.code || "copy setup problem");
    problems.push({
      code: String(problem?.code || "COPY_PROBLEM"),
      message: `${where}: ${message}`,
    });
  }
  if (copy && copy.ofLive !== true) {
    problems.push({
      code: "COPY_FLAG_OFF",
      message: `${where} is not marked as a test copy (COPY_OF_LIVE=1).`,
    });
  }
}

export async function checkCopy({
  siteUrl,
  relayUrl,
  fetchImpl = fetch,
  quietFile = DEFAULT_QUIET_FILE,
  quietOverFile = DEFAULT_QUIET_OVER_FILE,
  quietExists = existsSync,
  quietStat = statSync,
} = {}) {
  const site = cleanUrl(siteUrl);
  const relay = cleanUrl(relayUrl);
  const problems = [];
  const lines = [];
  if (!site) {
    problems.push({
      code: "NO_SITE_URL",
      message: "Give the copy site address with --site https://your-copy-site.",
    });
  }
  if (!relay) {
    problems.push({
      code: "NO_RELAY_URL",
      message: "Give the copy relay address with --relay https://your-copy-relay.",
    });
  }
  // Preflight: never run copy checks while another job is running.
  if (quietFile && quietExists(quietFile) && quietIsActive(quietFile, quietOverFile, quietStat)) {
    problems.push({
      code: "QUIET_PRESENT",
      message:
        "Another run is in progress right now: ../QUIET exists and is newer than ../.quiet-over. Wait until it is gone or ../.quiet-over is written after it before checking or calling the copy.",
    });
    lines.unshift("Copy check found 1 problem:");
    for (const problem of problems) lines.push(`- ${problem.message}`);
    return { ok: false, problems, lines, site: null, relay: null };
  }
  if (!site || !relay) {
    return { ok: false, problems, lines, site: null, relay: null };
  }
  const [siteHealth, relayHealth] = await Promise.all([
    fetchHealth(site, fetchImpl, "site", "/health?copy=1"),
    fetchHealth(relay, fetchImpl, "relay"),
  ]);
  for (const [health, where] of [
    [siteHealth, "The copy site"],
    [relayHealth, "The copy relay"],
  ]) {
    if (!health.body || typeof health.body !== "object") {
      problems.push({
        code: where === "The copy site" ? "SITE_UNREACHABLE" : "RELAY_UNREACHABLE",
        message: `${where} did not answer /health${
          health.status ? ` (HTTP ${health.status})` : health.error ? `: ${health.error}` : ""
        }.`,
      });
      continue;
    }
    const body = health.body;
    const isSite = where === "The copy site";
    const names = Array.isArray(body.missing)
      ? body.missing
      : Array.isArray(body.config?.missing)
        ? body.config.missing
        : [];
    const config = isSite && body.config && typeof body.config === "object" ? body.config : body;
    const appOk = isSite ? config.ok !== false && body.ok !== false : body.ok !== false;
    if (!appOk || health.ok === false) {
      if (names.length > 0) {
        addMissing(problems, names, where);
        lines.push(
          `${where} says it is not ready; missing: ${names.map((n) => `${n} (${explainMissing(n)})`).join("; ")}.`,
        );
      } else {
        problems.push({
          code: isSite ? "SITE_NOT_READY" : "RELAY_NOT_READY",
          message: `${where} says it is not ready (HTTP ${health.status}).`,
        });
      }
    }
    if (where === "The copy site") {
      const config = body.config ?? body;
      addCopyProblems(problems, config.copy, where);
      if (Array.isArray(config.copy?.problems)) {
        for (const problem of config.copy.problems) {
          lines.push(`${where}: ${problem.message}`);
        }
      }
      const voiceApp = config.copy?.voiceApp;
      if (voiceApp && typeof voiceApp === "object") {
        if (voiceApp.matches === true) {
          lines.push("Copy site voice app: matches the copy voice application.");
        } else if (voiceApp.matches === false) {
          problems.push({
            code: "VOICE_APP_MISMATCH",
            message:
              "The copy site's saved voice application is not the copy voice application (an import brings the old connectionId). In Setup on the copy, set the voice application to the connectionId in golive/copy/voice-app.json, save, then run this check again.",
          });
        } else {
          problems.push({
            code: "VOICE_APP_UNKNOWN",
            message:
              "The copy site could not read its saved voice application setting right now. If an import or start just ran, wait a moment and run this check again.",
          });
        }
      } else {
        problems.push({
          code: "VOICE_APP_UNKNOWN",
          message:
            "The copy site did not report whether its saved voice app is the copy voice application. Deploy the current copy build and check again.",
        });
      }
      const switches = config.switches;
      if (switches && typeof switches === "object") {
        lines.push(
          `Copy site switches: person sign-in ${switches.personLogin ? "on" : "off"}, transfers ${
            switches.transfers ? "on" : "off"
          }, busy lines ${switches.busyLines ? "on" : "off"}.`,
        );
      }
    } else {
      addCopyProblems(problems, body.copy, where);
      if (Array.isArray(body.copy?.problems)) {
        for (const problem of body.copy.problems) {
          lines.push(`${where}: ${problem.message}`);
        }
      }
      const active = Number(body.activeCalls);
      if (body.activeCalls === undefined || !Number.isFinite(active)) {
        problems.push({
          code: "ACTIVE_CALLS_UNKNOWN",
          message:
            "Could not check whether someone else is calling: the copy relay /health did not report activeCalls.",
        });
      } else if (active > 0) {
        problems.push({
          code: "CALLS_ACTIVE",
          message: `Someone else is already calling: the copy has ${active} active call${
            active === 1 ? "" : "s"
          }. Wait until there are none.`,
        });
      } else {
        lines.push("Copy relay active calls: 0 (nobody else is calling).");
      }
      if (body.switches && typeof body.switches === "object") {
        lines.push(
          `Copy relay switches: person sign-in ${body.switches.personLogin ? "on" : "off"}, transfers ${
            body.switches.transfers ? "on" : "off"
          }, busy lines ${body.switches.busyLines ? "on" : "off"}.`,
        );
      }
    }
  }
  const siteSwitches = siteHealth.body?.config?.switches ?? siteHealth.body?.switches;
  const relaySwitches = relayHealth.body?.switches;
  if (siteSwitches && relaySwitches) {
    for (const key of ["personLogin", "transfers", "busyLines"]) {
      if (Boolean(siteSwitches[key]) !== Boolean(relaySwitches[key])) {
        problems.push({
          code: `SWITCH_MISMATCH_${key}`,
          message: `The copy site and copy relay disagree about ${key}: site ${
            siteSwitches[key] ? "on" : "off"
          }, relay ${relaySwitches[key] ? "on" : "off"}. Make them the same.`,
        });
      }
    }
  }
  const siteCopy = siteHealth.body?.config?.copy ?? siteHealth.body?.copy;
  const relayCopy = relayHealth.body?.copy;
  if (siteHealth.body && siteHealth.body.ok !== false && siteCopy?.ofLive === true) {
    lines.push(`Copy site says it is ready. Allowed numbers on the copy: ${siteCopy.allowedNumbers ?? 0}.`);
  }
  if (relayHealth.body && relayHealth.body.ok === true && relayCopy?.ofLive === true) {
    lines.push("Copy relay says it is ready.");
  }
  // The page and its shipped scripts must carry the same build version that
  // /api/state answers with; otherwise the page can get stuck reloading for a
  // version it cannot load.
  const homeRes = await fetchPage(fetchImpl, `${site}/`, "text/html");
  const stateRes = await fetchPage(fetchImpl, `${site}/api/state`, "application/json");
  const stateVersion = stateRes.error ? "" : String(stateRes.pageVersion ?? "").trim();
  let htmlVersion = null;
  const scriptVersions = [];
  if (!homeRes.error && homeRes.status === 200) {
    htmlVersion = pageVersionFromHtml(homeRes.body);
    for (const scriptUrl of scriptUrlsFromHtml(homeRes.body, site)) {
      const scriptRes = await fetchPage(fetchImpl, scriptUrl, "application/javascript");
      if (scriptRes.error || scriptRes.status !== 200) continue;
      const version = pageVersionFromScript(scriptRes.body);
      if (version !== null && !scriptVersions.includes(version)) scriptVersions.push(version);
    }
  }
  const versionProblems = comparePageVersions({
    htmlVersion,
    scriptVersions,
    stateVersion,
  });
  for (const problem of versionProblems) problems.push(problem);
  if (versionProblems.length === 0) {
    lines.push(
      `Copy site page version: page, shipped scripts and /api/state all report ${stateVersion}.`,
    );
  }
  const ok = problems.length === 0;
  if (ok) lines.unshift("Copy check passed: both the copy site and copy relay answered /health and are ready.");
  else {
    lines.unshift(
      `Copy check found ${problems.length} problem${problems.length === 1 ? "" : "s"}:`,
    );
    for (const problem of problems) lines.push(`- ${problem.message}`);
  }
  return { ok, problems, lines, site: siteHealth.body, relay: relayHealth.body };
}

function parseArgs(argv) {
  const out = { siteUrl: "", relayUrl: "", quietFile: DEFAULT_QUIET_FILE, json: false, help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--site") out.siteUrl = argv[++i] ?? "";
    else if (arg === "--relay") out.relayUrl = argv[++i] ?? "";
    else if (arg === "--quiet") out.quietFile = argv[++i] ?? "";
    else if (arg.startsWith("--site=")) out.siteUrl = arg.slice(7);
    else if (arg.startsWith("--relay=")) out.relayUrl = arg.slice(8);
    else if (arg.startsWith("--quiet=")) out.quietFile = arg.slice(8);
    else if (!arg.startsWith("-")) positional.push(arg);
  }
  if (!out.siteUrl && positional[0]) out.siteUrl = positional[0];
  if (!out.relayUrl && positional[1]) out.relayUrl = positional[1];
  if (!out.siteUrl) out.siteUrl = process.env.COPY_SITE_URL || "";
  if (!out.relayUrl) out.relayUrl = process.env.COPY_RELAY_URL || "";
  return out;
}

const HELP = `Usage: node golive/copy-check.mjs --site <copy site URL> --relay <copy relay URL> [--json]

Reads /health from both copy functions and prints in plain words what is
missing, whether the copy switches agree, and whether someone else is calling.
Checks that ../QUIET is absent or older than ../.quiet-over first. Sends no changes, prints no secrets.`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
  } else {
    const report = await checkCopy({ ...args, quietFile: args.quietFile || DEFAULT_QUIET_FILE });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else {
      for (const line of report.lines) console.log(line);
    }
    process.exitCode = report.ok ? 0 : 1;
  }
}
