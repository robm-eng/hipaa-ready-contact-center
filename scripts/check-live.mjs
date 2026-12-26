#!/usr/bin/env node
// Read-only live release check. It reads health endpoints with GET requests
// and asks the signed-in Telnyx CLI for list/read answers (revisions, actors,
// and SELECT queries on the live SQL database). It needs no secret, prints no
// secret, and sends nothing that changes the account or the data.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PAGE_VERSION_HEADER,
  VERSION_WAY_BACK,
  comparePageVersions,
  pageVersionFromHtml,
  pageVersionFromScript,
  scriptUrlsFromHtml,
} from "./page-version-check.mjs";

export const LIVE = Object.freeze({
  siteName: "contact-center",
  siteFuncId: "00000000-0000-4000-8000-000000000001",
  siteUrl: "https://contact-center.example.com",
  relayName: "cc-audio-relay",
  relayFuncId: "00000000-0000-4000-8000-000000000002",
  relayUrl: "https://audio-relay.example.com",
  databaseId: "00000000-0000-4000-8000-000000000003",
});

export const AFTER_STAGES = Object.freeze(["relay", "import", "site"]);
export const REQUIRED_WORKLOADS = Object.freeze(["function", "center", "sender"]);
export const REQUIRED_ACTORS = Object.freeze(["AudioRelay", "CenterActor", "SenderActor"]);
export const EXPECTED_SWITCHES = Object.freeze({
  personLogin: true,
  transfers: false,
  busyLines: false,
});

export const IMPORT_REQUEST_SQL =
  "SELECT id, kind, created_at, state, count, hash, error, finished_at FROM changeover_requests WHERE kind = 'import' ORDER BY created_at DESC, rowid DESC LIMIT 1";
export const CENTER_RECORDS_COUNT_SQL = "SELECT COUNT(*) AS n FROM center_records";

export const DEFAULT_EDGE_BIN =
  "telnyx-edge";
export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_CLI_TIMEOUT_MS = 60_000;

const MISSING_HELP = {
  APP_PUBLIC_URL: "the public site address",
  CENTER_RELAY_URL: "the relay address",
  CENTER_SECRET: "the shared site-to-relay signing secret",
  CENTER_URL: "the call service address",
  CC_OPERATOR_PASSWORD: "the shared site password",
  CC_SESSION_SECRET: "the person sign-in signing secret",
  SOFTPHONE_RELAY_SECRET: "the relay control secret",
  SOFTPHONE_RELAY_URL: "the relay address",
  TELNYX_API_KEY: "the Telnyx API key",
  TELNYX_PUBLIC_KEY: "the Telnyx webhook verify key",
};

const SWITCH_LABELS = {
  personLogin: "person sign-in",
  transfers: "transfers",
  busyLines: "busy lines",
};

export function explainMissing(name) {
  const help = MISSING_HELP[name];
  return help ? `${name} (${help})` : String(name);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeText(value, limit = 180) {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function normalizeKey(name) {
  return String(name ?? "").trim().toLowerCase();
}

function getField(row, names) {
  if (Array.isArray(row)) return row[0];
  if (!isObject(row)) return undefined;
  const wanted = names.map(normalizeKey);
  const keys = Object.keys(row);
  for (const name of wanted) {
    const found = keys.find((key) => normalizeKey(key) === name);
    if (found !== undefined) return row[found];
  }
  return undefined;
}

function firstFieldValue(row) {
  if (Array.isArray(row)) return row[0];
  if (isObject(row)) {
    const keys = Object.keys(row);
    if (keys.length > 0) return row[keys[0]];
  }
  return undefined;
}

function columnNames(value) {
  if (!isObject(value)) return null;
  for (const key of ["columns", "fields", "names", "cols"]) {
    const list = value[key];
    if (Array.isArray(list)) {
      return list.map((item) =>
        typeof item === "string" ? item : String(item?.name ?? item?.field ?? ""),
      );
    }
  }
  return null;
}

function normalizeRow(row, columns = null) {
  if (Array.isArray(row)) {
    if (columns && columns.length >= row.length) {
      const obj = {};
      columns.forEach((column, index) => {
        obj[column] = row[index];
      });
      return obj;
    }
    return row;
  }
  if (isObject(row)) return row;
  return { value: row };
}

// The CLI's --json output may be a plain row array, a columns+rows object, a
// D1-style results array, or a one-statement result wrapper. Read all of them.
export function rowsFromJson(input, columnsHint = null) {
  if (typeof input === "string") input = parseCliJson(input);
  if (input === null || input === undefined) return [];
  if (Array.isArray(input)) {
    if (columnsHint && input.length > 0 && input.every((row) => Array.isArray(row))) {
      return input.map((row) => normalizeRow(row, columnsHint));
    }
    const wrappers = input.filter(
      (item) =>
        isObject(item) &&
        !Array.isArray(item) &&
        ("rows" in item || "results" in item || "result" in item || "data" in item),
    );
    if (input.length > 0 && wrappers.length === input.length) {
      return input.flatMap((item) => rowsFromJson(item));
    }
    return input.map((row) => normalizeRow(row, columnsHint));
  }
  if (!isObject(input)) return [];
  const columns = columnsHint || columnNames(input);
  if ("rows" in input) {
    if (Array.isArray(input.rows)) {
      return input.rows.map((row) => normalizeRow(row, columns));
    }
    if (isObject(input.rows)) return rowsFromJson(input.rows, columns);
  }
  if ("results" in input) {
    if (Array.isArray(input.results)) {
      if (input.results.length === 0) return [];
      const wrappers = input.results.every(
        (item) =>
          isObject(item) &&
          ("rows" in item || "results" in item || "result" in item || "data" in item),
      );
      if (wrappers) {
        return input.results.flatMap((item) => rowsFromJson(item, columns));
      }
      return input.results.map((row) => normalizeRow(row, columns));
    }
    if (isObject(input.results)) return rowsFromJson(input.results, columns);
  }
  if ("result" in input) {
    const rows = rowsFromJson(input.result, columns);
    if (rows.length > 0) return rows;
    if (isObject(input.result)) return rows;
  }
  if (Array.isArray(input.data)) {
    return input.data.map((row) => normalizeRow(row, columns));
  }
  if (Array.isArray(input.values)) {
    return input.values.map((row) => normalizeRow(row, columns));
  }
  if (
    !["ok", "success", "error", "columns", "fields", "names", "cols"].some(
      (key) => key in input,
    )
  ) {
    return [input];
  }
  return [];
}

export function parseCliJson(text) {
  if (typeof text !== "string") return text;
  const raw = text.trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    /* try the other shapes below */
  }
  // Some commands print a short notice before the JSON. Try from the first
  // bracket to the last matching one.
  const start = raw.search(/[{[]/);
  if (start >= 0) {
    const endCandidates = [raw.lastIndexOf("}"), raw.lastIndexOf("]")]
      .filter((end) => end > start)
      .sort((a, b) => b - a);
    for (const end of endCandidates) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        /* keep trying */
      }
    }
  }
  // Last try: one JSON value per line.
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 0) {
    const values = [];
    let all = true;
    for (const line of lines) {
      try {
        values.push(JSON.parse(line));
      } catch {
        all = false;
        break;
      }
    }
    if (all) return values;
  }
  return null;
}

function splitTableLine(line) {
  let raw = String(line ?? "").trim();
  if (!raw) return null;
  let starred = false;
  if (/^[*•→>]\s+/.test(raw)) {
    starred = true;
    raw = raw.replace(/^[*•→>]\s+/, "");
  } else if (/^\*\S/.test(raw)) {
    starred = true;
    raw = raw.slice(1);
  }
  if (!raw || /^[\s|+\-=─━┼┬┴├┤┌┐└┘╭╮╰╯:]+$/.test(raw)) return null;
  let cells;
  if (/[|│┃]/.test(raw)) {
    cells = raw.split(/[|│┃]/).map((cell) => cell.trim());
    while (cells.length > 0 && cells[0] === "") cells.shift();
    while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
  } else if (raw.includes("\t")) {
    cells = raw.split("\t").map((cell) => cell.trim());
  } else {
    cells = raw.split(/\s{2,}/).map((cell) => cell.trim()).filter(Boolean);
  }
  if (cells.length === 1 && /\s/.test(cells[0])) {
    cells = cells[0].split(/\s+/).filter(Boolean);
  }
  return { cells, starred, raw };
}

function sameCells(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  return left.every(
    (cell, index) => normalizeKey(cell) === normalizeKey(right[index]),
  );
}

function isRevisionHeader(cells) {
  const asked = cells.map((cell) => cell.toUpperCase());
  const joined = asked.join(" ");
  if (/\bREVISION\b/.test(joined)) return true;
  return (
    asked.some((cell) => cell === "ID") &&
    asked.some((cell) => /ACTIVE|STATUS|CREATED|STATE/.test(cell))
  );
}

const REVISION_ID_RE = /^[0-9a-f]{6,64}$/i;
const ACTOR_TYPE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:Actor|Relay)$/;

function cleanRevisionId(raw) {
  let value = String(raw ?? "").trim();
  if (!value) return "";
  value = value.replace(/^[*•→>]+/, "").replace(/[*•→<]+$/, "").trim();
  if (!value) return "";
  if (/\s/.test(value)) {
    const first = value.split(/\s+/)[0].replace(/^[*•→>]+/, "");
    if (first) value = first;
  }
  if (REVISION_ID_RE.test(value)) return value;
  const token = value.match(/[0-9a-f]{6,64}/i);
  if (token) return token[0];
  return value;
}

function revisionFromCells(parsed, headers) {
  const { cells, starred } = parsed;
  let active = Boolean(starred);
  let id = "";
  if (headers) {
    const idIndex = headers.findIndex(
      (header) => /REVISION/i.test(header) || normalizeKey(header) === "id",
    );
    if (idIndex >= 0 && cells[idIndex] !== undefined) {
      id = cleanRevisionId(cells[idIndex]);
    }
    const activeIndex = headers.findIndex((header) =>
      /^(active|is[_\s-]?active|current|status|state)$/i.test(header.trim()),
    );
    if (activeIndex >= 0 && cells[activeIndex] !== undefined) {
      const value = normalizeKey(cells[activeIndex]);
      if (
        value === "active" ||
        value === "current" ||
        value === "live" ||
        value === "*" ||
        value === "yes" ||
        value === "true" ||
        value === "1" ||
        (/\bactive\b/.test(value) && !/inactive|not/.test(value))
      ) {
        active = true;
      }
    }
  }
  if (!id) {
    for (const cell of cells) {
      const clean = cleanRevisionId(cell);
      if (clean && REVISION_ID_RE.test(clean)) {
        id = clean;
        break;
      }
    }
  }
  if (!id && headers) {
    const idIndex = headers.findIndex(
      (header) => /REVISION/i.test(header) || normalizeKey(header) === "id",
    );
    if (idIndex >= 0 && cells[idIndex] !== undefined) {
      id = cleanRevisionId(cells[idIndex]);
    }
  }
  if (!id) {
    for (const cell of cells) {
      const value = normalizeKey(cell);
      if (!value || value === "*" || value === "active" || value === "current") continue;
      if (/^(yes|no|true|false)$/.test(value)) continue;
      const cleaned = cleanRevisionId(cell);
      if (cleaned && !/^(revision|id|status|active|state|created)$/.test(cleaned.toLowerCase())) {
        id = cleaned;
        break;
      }
    }
  }
  if (!id) return null;
  if (cells.some((cell) => /^\*+$/.test(cell.trim()))) active = true;
  if (cells.some((cell) => /^(active|current|live)$/i.test(cell.trim()))) active = true;
  if (/\bactive\b/i.test(parsed.raw) && !/inactive/i.test(parsed.raw)) active = true;
  if (/\(\s*active\s*\)/i.test(parsed.raw)) active = true;
  return { id, active, cells };
}

export function parseRevisions(text) {
  const raw = String(text ?? "");
  const json = parseCliJson(raw);
  if (
    json !== null &&
    typeof json === "object" &&
    (Array.isArray(json) ||
      Array.isArray(json.revisions) ||
      Array.isArray(json.rows) ||
      Array.isArray(json.results))
  ) {
    const rowsSource = Array.isArray(json.revisions) ? json.revisions : json;
    const rows = rowsFromJson(rowsSource)
      .map((row) => {
        const idRaw = getField(row, [
          "id",
          "revision_id",
          "revisionId",
          "revision",
          "name",
        ]);
        const id = cleanRevisionId(idRaw);
        const activeRaw = getField(row, [
          "active",
          "is_active",
          "is_current",
          "current",
          "serving",
          "status",
          "state",
        ]);
        let active = false;
        if (typeof activeRaw === "boolean") active = activeRaw;
        else if (typeof activeRaw === "number") active = activeRaw !== 0;
        else if (activeRaw !== null && activeRaw !== undefined) {
          const value = String(activeRaw).trim().toLowerCase();
          active =
            value === "*" ||
            value === "active" ||
            value === "current" ||
            value === "live" ||
            value === "yes" ||
            value === "true" ||
            value === "1" ||
            (/\bactive\b/.test(value) && !/inactive|not/.test(value));
        }
        return { id, active, cells: [] };
      })
      .filter((row) => row.id);
    return { rows, headers: [] };
  }

  const rows = [];
  let headers = null;
  for (const line of raw.split(/\r?\n/)) {
    const parsed = splitTableLine(line);
    if (!parsed) continue;
    if (!headers && isRevisionHeader(parsed.cells)) {
      headers = parsed.cells;
      continue;
    }
    if (headers && sameCells(headers, parsed.cells)) continue;
    if (
      parsed.cells.some((cell) => /^revision\s*id$/i.test(cell)) &&
      parsed.cells.some((cell) => /^(active|status|created|state)$/i.test(cell))
    ) {
      headers = parsed.cells;
      continue;
    }
    const row = revisionFromCells(parsed, headers);
    if (row) rows.push(row);
  }
  return { rows, headers: headers ?? [] };
}

function actorTypeFromCells(cells) {
  for (const cell of cells) {
    const clean = String(cell ?? "").trim().replace(/^[*•→>]+/, "").replace(/[()]/g, " ");
    const tokens = clean.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      if (ACTOR_TYPE_RE.test(token)) return token;
    }
  }
  return "";
}

function actorFromCells(cells, headers, raw) {
  let type = "";
  if (headers) {
    const typeIndex = headers.findIndex((header) =>
      /^(actor\s*)?type$/i.test(header.trim()),
    );
    if (typeIndex >= 0 && cells[typeIndex] !== undefined) {
      const token = actorTypeFromCells([cells[typeIndex]]);
      if (token) type = token;
      else if (cells[typeIndex].trim()) type = cells[typeIndex].trim();
    }
  }
  if (!type) type = actorTypeFromCells(cells);
  if (!type) return null;
  if (/^(actor|type|function|owner|service)$/i.test(type)) return null;
  let owner = "";
  if (headers && headers.length === cells.length) {
    const ownerIndices = headers
      .map((header, index) =>
        /function|owner|service|app|func/i.test(header) && !/type/i.test(header)
          ? index
          : -1,
      )
      .filter((index) => index >= 0);
    if (ownerIndices.length > 0) {
      owner = ownerIndices.map((index) => cells[index]).filter(Boolean).join(" ");
    }
  }
  if (!owner) owner = cells.filter((cell) => actorTypeFromCells([cell]) !== cell).join(" ");
  if (!owner) owner = cells.join(" ");
  return { type, owner, cells, raw };
}

function stringValues(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (isObject(value)) return Object.values(value).flatMap(stringValues);
  return [String(value)];
}

function actorFromJsonRow(row) {
  const values = [];
  if (isObject(row)) {
    for (const [key, value] of Object.entries(row)) {
      for (const text of stringValues(value)) values.push({ key, value: text });
    }
  } else if (Array.isArray(row)) {
    row.forEach((value, index) => values.push({ key: String(index), value: String(value) }));
  }
  const typeEntry =
    values.find(({ key, value }) =>
      /^(type|actor_type|actorType|kind|name)$/i.test(key) && ACTOR_TYPE_RE.test(value),
    ) ||
    values.find(({ value }) => ACTOR_TYPE_RE.test(value)) ||
    values.find(({ value }) => /\b[A-Za-z][A-Za-z0-9_]*(?:Actor|Relay)\b/.test(value));
  if (!typeEntry) return null;
  const match = typeEntry.value.match(/[A-Za-z][A-Za-z0-9_]*(?:Actor|Relay)/);
  if (!match) return null;
  const type = match[0];
  const ownerValues = values
    .filter(({ key }) => /function|owner|service|app|func/i.test(key) && !/type/i.test(key))
    .map(({ value }) => value)
    .filter(Boolean);
  const owner =
    ownerValues.length > 0 ? ownerValues.join(" ") : values.map(({ value }) => value).join(" ");
  return { type, owner, cells: values.map(({ value }) => value), raw: owner };
}

export function parseActors(text) {
  const raw = String(text ?? "");
  const json = parseCliJson(raw);
  if (
    json !== null &&
    typeof json === "object" &&
    (Array.isArray(json) ||
      Array.isArray(json.actors) ||
      Array.isArray(json.rows) ||
      Array.isArray(json.results))
  ) {
    const rowsSource = Array.isArray(json.actors) ? json.actors : json;
    const rows = rowsFromJson(rowsSource)
      .map(actorFromJsonRow)
      .filter(Boolean);
    return { rows, headers: [] };
  }

  const rows = [];
  let headers = null;
  for (const line of raw.split(/\r?\n/)) {
    const parsed = splitTableLine(line);
    if (!parsed) continue;
    const upper = parsed.cells.map((cell) => cell.toUpperCase());
    const joined = upper.join(" ");
    if (
      (/ACTOR/i.test(joined) && /TYPE/.test(joined)) ||
      (upper.includes("TYPE") &&
        upper.some((cell) => /FUNCTION|OWNER|SERVICE|APP|ACTOR/.test(cell)))
    ) {
      if (!headers) headers = parsed.cells;
      continue;
    }
    if (headers && sameCells(headers, parsed.cells)) continue;
    if (/^no actors\b/i.test(joined)) continue;
    const row = actorFromCells(parsed.cells, headers, line.trim());
    if (row) rows.push(row);
  }
  return { rows, headers: headers ?? [] };
}

function describeMissing(names) {
  const list = Array.isArray(names) ? names.map(String).filter(Boolean) : [];
  return list.map(explainMissing).join(", ");
}

function normalizeCliResult(result) {
  if (typeof result === "string") {
    return { ok: true, status: 0, stdout: result, stderr: "", errorCode: null, errorMessage: null };
  }
  if (!isObject(result)) {
    return {
      ok: false,
      status: null,
      stdout: "",
      stderr: "",
      errorCode: "BAD_CLI_RESULT",
      errorMessage: null,
    };
  }
  const rawStatus = result.status ?? result.exitCode;
  const status =
    typeof rawStatus === "number"
      ? rawStatus
      : result.ok === true
        ? 0
        : rawStatus === null
          ? null
          : Number(rawStatus);
  const ok =
    typeof result.ok === "boolean"
      ? result.ok
      : Number.isFinite(status) && status === 0;
  return {
    ok,
    status: Number.isFinite(status) ? status : null,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    errorCode: result.errorCode ?? result.error?.code ?? null,
    errorMessage:
      result.errorMessage ??
      result.error?.message ??
      (typeof result.error === "string" ? result.error : null),
  };
}

export function runEdgeCli(args, options = {}) {
  const bin = options.bin || process.env.EDGE || DEFAULT_EDGE_BIN;
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    timeout: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  if (result.error) {
    return {
      ok: false,
      status: result.status ?? null,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      errorCode: result.error.code ?? "CLI_ERROR",
      errorMessage: result.error.message ?? null,
    };
  }
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    errorCode: null,
    errorMessage: null,
  };
}

async function callCli(cli, args) {
  try {
    return normalizeCliResult(await cli(args));
  } catch (error) {
    return {
      ok: false,
      status: null,
      stdout: "",
      stderr: "",
      errorCode: error?.code ?? "CLI_ERROR",
      errorMessage: error?.message ?? null,
    };
  }
}

function cliFailureText(res) {
  if (res.errorCode === "ENOENT") {
    return `telnyx-edge was not found at the release CLI path; set EDGE to the 0.8.1 telnyx-edge binary (${DEFAULT_EDGE_BIN})`;
  }
  if (Number.isFinite(res.status)) return `the Telnyx CLI exited ${res.status}`;
  if (res.errorMessage) return `the Telnyx CLI did not run (${safeText(res.errorMessage, 120)})`;
  return "the Telnyx CLI did not run";
}

function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      return AbortSignal.timeout(ms);
    }
  } catch {
    /* use no signal */
  }
  return undefined;
}

async function getUrl(url, fetchImpl, options = {}) {
  const {
    parseJson = true,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    accept = "application/json",
  } = options;
  const init = {
    method: "GET",
    headers: { accept },
    redirect: "manual",
  };
  const signal = timeoutSignal(timeoutMs);
  if (signal) init.signal = signal;
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    const timedOut =
      error?.name === "TimeoutError" ||
      error?.name === "AbortError" ||
      /aborted|timeout/i.test(String(error?.message ?? ""));
    const errorText = timedOut
      ? `timed out after ${Math.round(timeoutMs / 1000)} seconds`
      : safeText(error?.message || "the request failed", 160);
    return { status: 0, body: null, error: errorText };
  }
  const status = Number(response?.status) || 0;
  let body = null;
  try {
    if (parseJson) {
      body = typeof response?.json === "function" ? await response.json() : null;
    } else if (typeof response?.text === "function") {
      body = await response.text();
    }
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
  return { status, body, error: null, pageVersion };
}

function addProblem(problems, code, message) {
  problems.push({ code, message });
}

function switchesText(switches) {
  return `person sign-in ${switches.personLogin ? "on" : "off"}, transfers ${
    switches.transfers ? "on" : "off"
  }, busy lines ${switches.busyLines ? "on" : "off"}`;
}

function checkExpectedSwitches(switches, where, codePrefix, problems) {
  if (!isObject(switches)) {
    addProblem(
      problems,
      `${codePrefix}_SWITCHES_MISSING`,
      `${where} did not report the three feature switches (person sign-in, transfers, busy lines).`,
    );
    return false;
  }
  let ok = true;
  for (const key of Object.keys(EXPECTED_SWITCHES)) {
    const want = EXPECTED_SWITCHES[key];
    const got = switches[key];
    if (typeof got !== "boolean") {
      ok = false;
      addProblem(
        problems,
        `${codePrefix}_SWITCH_MISSING_${key}`,
        `${where} did not report the ${SWITCH_LABELS[key]} switch.`,
      );
    } else if (got !== want) {
      ok = false;
      addProblem(
        problems,
        `${codePrefix}_SWITCH_${key}`,
        `${where} has ${SWITCH_LABELS[key]} ${got ? "on" : "off"}, but this release needs it ${want ? "on" : "off"}.`,
      );
    }
  }
  return ok;
}

async function checkRelay({ fetchImpl, cli, problems, details, preSite }) {
  const health = await getUrl(`${LIVE.relayUrl}/health`, fetchImpl);
  let body = null;
  if (health.error) {
    addProblem(
      problems,
      "RELAY_UNREACHABLE",
      `The relay did not answer /health: ${health.error}. If the ship just finished, wait a moment and run the check again.`,
    );
  } else if (!isObject(health.body)) {
    addProblem(
      problems,
      "RELAY_BAD_JSON",
      health.status === 200
        ? "The relay /health did not return JSON."
        : `The relay /health answered HTTP ${health.status} without a JSON report.`,
    );
    if (health.status !== 200) {
      addProblem(
        problems,
        "RELAY_HEALTH_STATUS",
        `The relay /health answered HTTP ${health.status}, not 200.`,
      );
    }
  } else {
    body = health.body;
    if (health.status !== 200) {
      addProblem(
        problems,
        "RELAY_HEALTH_STATUS",
        `The relay /health answered HTTP ${health.status}, not 200.`,
      );
    }
    if (body.ok !== true) {
      addProblem(
        problems,
        "RELAY_NOT_READY",
        "The relay /health says it is not ready.",
      );
    }
    const workloads = isObject(body.workloads) ? body.workloads : null;
    const reportedMissing = new Set();
    if (!workloads) {
      addProblem(
        problems,
        "RELAY_WORKLOADS_MISSING",
        "The relay /health did not report the function, center and sender workloads.",
      );
    }
    for (const name of REQUIRED_WORKLOADS) {
      const workload = workloads?.[name];
      if (!isObject(workload)) {
        addProblem(
          problems,
          `RELAY_WORKLOAD_${name.toUpperCase()}_ABSENT`,
          `The relay /health did not report the ${name} workload.`,
        );
        continue;
      }
      const missing = Array.isArray(workload.missing)
        ? workload.missing.map(String).filter(Boolean)
        : [];
      for (const item of missing) reportedMissing.add(item);
      if (workload.ok !== true || missing.length > 0) {
        if (missing.length > 0) {
          addProblem(
            problems,
            `RELAY_WORKLOAD_${name.toUpperCase()}_MISSING`,
            `The relay ${name} workload is not ready; it is missing ${describeMissing(missing)}. Fix the relay manifest or secrets and ship the relay again.`,
          );
        } else {
          const extra = workload.error ? ` (${safeText(workload.error, 80)})` : "";
          addProblem(
            problems,
            `RELAY_WORKLOAD_${name.toUpperCase()}_NOT_READY`,
            `The relay ${name} workload is not ready${extra}.`,
          );
        }
      }
    }
    if (Array.isArray(body.missing)) {
      for (const item of body.missing.map(String).filter(Boolean)) {
        reportedMissing.add(item);
      }
    }
    const ownMissing = isObject(body.relay) && Array.isArray(body.relay.missing)
      ? body.relay.missing.map(String).filter(Boolean)
      : [];
    const leftover = [...reportedMissing].filter(
      (name) =>
        !ownMissing.includes(name) &&
        !REQUIRED_WORKLOADS.some((workloadName) =>
          Array.isArray(body.workloads?.[workloadName]?.missing)
            ? body.workloads[workloadName].missing.map(String).includes(name)
            : false,
        ),
    );
    if (leftover.length > 0) {
      addProblem(
        problems,
        "RELAY_MISSING",
        `The relay /health reports missing settings: ${describeMissing(leftover)}.`,
      );
    }
    if (isObject(body.relay)) {
      if (body.relay.ok !== true || ownMissing.length > 0) {
        addProblem(
          problems,
          "RELAY_SELF_NOT_READY",
          ownMissing.length > 0
            ? `The relay itself is not ready; it is missing ${describeMissing(ownMissing)}.`
            : "The relay /health says the relay itself is not ready.",
        );
      }
    }
    if (body.activeCalls !== undefined && body.activeCalls !== null) {
      const activeCalls = Number(body.activeCalls);
      if (!Number.isFinite(activeCalls) || activeCalls < 0) {
        addProblem(
          problems,
          "RELAY_ACTIVE_CALLS_UNREADABLE",
          "The relay /health did not give a readable active call count.",
        );
      } else if (activeCalls > 0) {
        addProblem(
          problems,
          "RELAY_ACTIVE_CALLS",
          `The relay reports ${activeCalls} active call${
            activeCalls === 1 ? "" : "s"
          }; wait until no calls are in flight and run the check again.`,
        );
      }
    }
    const copyOfLive = body.copy?.ofLive;
    if (copyOfLive !== false) {
      addProblem(
        problems,
        "RELAY_COPY_FLAG",
        copyOfLive === true
          ? "The relay is marked as a test copy (COPY_OF_LIVE is on); this check is for the live relay."
          : "The relay /health did not confirm that it is the live relay, not a test copy.",
      );
    }
    checkExpectedSwitches(body.switches, "The relay", "RELAY", problems);
  }

  const activeRevision = await checkRevisions(
    cli,
    LIVE.relayName,
    "relay",
    "The relay",
    "RELAY",
    problems,
  );
  const actors = await checkActors(cli, problems);
  if (preSite) {
    const oldSite = await getUrl(`${LIVE.siteUrl}/health`, fetchImpl);
    if (oldSite.error) {
      addProblem(
        problems,
        "OLD_SITE_UNREACHABLE",
        `The old site did not answer /health: ${oldSite.error}. It should still be serving on its old revision until step 4.`,
      );
    } else if (oldSite.status !== 200) {
      addProblem(
        problems,
        "OLD_SITE_STATUS",
        `The old site /health answered HTTP ${oldSite.status}, not 200; it should still be serving on its old revision until step 4.`,
      );
    } else if (!isObject(oldSite.body) || oldSite.body.ok !== true) {
      addProblem(
        problems,
        "OLD_SITE_NOT_READY",
        "The old site /health does not say ok; it should still be serving on its old revision until step 4.",
      );
    }
  }
  if (activeRevision) details.push(`Relay: active revision ${activeRevision}.`);
  if (actors) {
    const oldSiteText = preSite ? "the old site is still serving; " : "";
    details.push(
      `Relay: /health is ready; ${oldSiteText}AudioRelay, CenterActor and SenderActor are owned by the live relay; no active calls; copy flag off; switches ${switchesText(
        EXPECTED_SWITCHES,
      )}.`,
    );
  }
  return {
    switches:
      body && isObject(body.switches) ? body.switches : null,
    activeRevision,
  };
}

async function checkRevisions(cli, name, label, where, prefix, problems) {
  const res = await callCli(cli, ["revisions", "list", name]);
  if (!res.ok) {
    addProblem(
      problems,
      `${prefix}_REVISIONS_CLI`,
      `Could not list ${label} revisions: ${cliFailureText(res)}.`,
    );
    return null;
  }
  const parsed = parseRevisions(res.stdout);
  const active = parsed.rows.filter((row) => row.active);
  if (active.length === 0) {
    addProblem(
      problems,
      `${prefix}_NO_ACTIVE_REVISION`,
      parsed.rows.length === 0
        ? `The Telnyx CLI listed no ${label} revisions.`
        : `No ${label} revision is marked active; wait for the ship to finish and run the check again.`,
    );
    return null;
  }
  return active[0].id;
}

function ownerIsLiveRelay(row) {
  const text = `${row.owner ?? ""} ${row.raw ?? ""} ${(row.cells ?? []).join(" ")}`;
  return text.includes(LIVE.relayName) || text.includes(LIVE.relayFuncId);
}

function summarizeOwner(row) {
  const owner = safeText(row?.owner || (row?.cells ?? []).join(" "), 120);
  return owner || "another function";
}

async function checkActors(cli, problems) {
  const res = await callCli(cli, ["actors", "list"]);
  if (!res.ok) {
    addProblem(
      problems,
      "ACTORS_CLI",
      `Could not list actor types with the Telnyx CLI: ${cliFailureText(res)}.`,
    );
    return false;
  }
  const parsed = parseActors(res.stdout);
  let allOk = true;
  for (const type of REQUIRED_ACTORS) {
    const matches = parsed.rows.filter((row) => row.type === type);
    if (matches.length === 0) {
      allOk = false;
      addProblem(
        problems,
        `ACTOR_${type}_MISSING`,
        `The actor list from the Telnyx CLI has no ${type} owned by the live relay (${LIVE.relayName}). Ship the relay manifest and check again.`,
      );
      continue;
    }
    if (!matches.some(ownerIsLiveRelay)) {
      allOk = false;
      addProblem(
        problems,
        `ACTOR_${type}_OWNER`,
        `The ${type} actor is owned by ${summarizeOwner(matches[0])}, not the live relay (${LIVE.relayName}). Each actor type has one owner.`,
      );
    }
  }
  return allOk;
}

function jsonErrorSnippet(parsed) {
  if (!isObject(parsed)) return "";
  if (parsed.ok === false || parsed.success === false) {
    return safeText(parsed.error || parsed.message || "the command said it failed", 160);
  }
  return "";
}

async function queryDatabase(cli, sql, prefix, problems, what, hint) {
  const res = await callCli(cli, [
    "storage",
    "sqldb",
    "execute",
    LIVE.databaseId,
    "--remote",
    "--command",
    sql,
    "--json",
  ]);
  if (!res.ok) {
    addProblem(
      problems,
      `${prefix}_CLI`,
      `Could not ${what}: ${cliFailureText(res)}.${hint ? ` ${hint}` : ""}`,
    );
    return { ok: false, rows: [] };
  }
  const parsed = parseCliJson(res.stdout);
  if (parsed === null) {
    addProblem(
      problems,
      `${prefix}_JSON`,
      `Could not ${what}: the database answer was not JSON.${hint ? ` ${hint}` : ""}`,
    );
    return { ok: false, rows: [] };
  }
  const queryError = jsonErrorSnippet(parsed);
  if (queryError) {
    addProblem(
      problems,
      `${prefix}_JSON`,
      `Could not ${what}: ${queryError}.${hint ? ` ${hint}` : ""}`,
    );
    return { ok: false, rows: [] };
  }
  let rows = [];
  try {
    rows = rowsFromJson(parsed);
  } catch {
    rows = [];
  }
  if (!Array.isArray(rows)) rows = [];
  return { ok: true, rows };
}

async function checkImport({ cli, problems, details }) {
  const query = await queryDatabase(
    cli,
    IMPORT_REQUEST_SQL,
    "IMPORT_QUERY",
    problems,
    "read the latest import request from the live database",
    "Run the import request step first.",
  );
  if (!query.ok) return false;
  if (query.rows.length === 0) {
    addProblem(
      problems,
      "IMPORT_ROW_MISSING",
      "No import request row was found in changeover_requests. Run the import request step first.",
    );
    return false;
  }
  const row = query.rows[0];
  const stateRaw = getField(row, ["state"]);
  const state = String(stateRaw ?? "").trim().toLowerCase();
  const errorRaw = getField(row, ["error"]);
  const errorText = safeText(errorRaw, 180);
  let done = false;
  if (!state) {
    addProblem(
      problems,
      "IMPORT_STATE_MISSING",
      "The import request row does not show a state.",
    );
  } else if (state === "open") {
    addProblem(
      problems,
      "IMPORT_OPEN",
      "The import request is still open; the Center has not finished it yet. Wait up to 15 seconds and run the check again.",
    );
  } else if (state === "failed") {
    addProblem(
      problems,
      "IMPORT_FAILED",
      errorText
        ? `The import request failed: ${errorText}. Fix that and make a fresh import request.`
        : "The import request failed without a recorded reason. Check the Center logs and make a fresh import request.",
    );
  } else if (state !== "done") {
    addProblem(
      problems,
      "IMPORT_STATE",
      `The latest import request is in state "${safeText(state, 40)}", not done.`,
    );
  } else {
    done = true;
    if (errorText) {
      addProblem(
        problems,
        "IMPORT_ERROR",
        `The import request is marked done but reports an error: ${errorText}.`,
      );
    }
    const countRaw = getField(row, ["count"]);
    const count =
      countRaw === null || countRaw === undefined || countRaw === ""
        ? NaN
        : Number(countRaw);
    if (!Number.isFinite(count) || !Number.isInteger(count) || count < 0) {
      addProblem(
        problems,
        "IMPORT_COUNT",
        "The import request does not show a valid record count.",
      );
    }
    const hashRaw = getField(row, ["hash"]);
    if (hashRaw === null || hashRaw === undefined || String(hashRaw).trim() === "") {
      addProblem(
        problems,
        "IMPORT_HASH",
        "The import request has no hash, so the import cannot be checked against the local changeover.",
      );
    }
  }

  if (done) {
    const cleanup = await queryDatabase(
      cli,
      CENTER_RECORDS_COUNT_SQL,
      "CLEANUP_QUERY",
      problems,
      "check whether the staged import rows were removed from center_records",
    );
    if (cleanup.ok) {
      if (cleanup.rows.length === 0) {
        addProblem(
          problems,
          "CLEANUP_COUNT_UNREADABLE",
          "The database did not return the center_records row count.",
        );
      } else {
        const rowCount = cleanup.rows[0];
        let rawCount = getField(rowCount, ["n", "count", "count(*)", "total"]);
        if (rawCount === undefined) rawCount = firstFieldValue(rowCount);
        const countRows =
          rawCount === null || rawCount === undefined || rawCount === ""
            ? NaN
            : Number(rawCount);
        if (!Number.isFinite(countRows) || countRows < 0) {
          addProblem(
            problems,
            "CLEANUP_COUNT_UNREADABLE",
            "The center_records row count could not be read.",
          );
        } else if (countRows > 0) {
          addProblem(
            problems,
            "CLEANUP_ROWS_LEFT",
            `Staged customer rows are still in center_records (${countRows} row${
              countRows === 1 ? "" : "s"
            }). Run the printed cleanup command now; leaving them makes saves slow.`,
          );
        } else if (problems.length === 0) {
          const countValue = Number(getField(row, ["count"]));
          details.push(
            `Import: the latest import request is done (${countValue} records, hash present) and staged center_records rows are removed.`,
          );
        }
      }
    }
  }
  return done;
}

function siteProblemUnreachable(problems, code, pathname, res) {
  addProblem(
    problems,
    code,
    `The site did not answer ${pathname}: ${res.error || "the request failed"}. If the site just started, wait a moment and run the check again.`,
  );
}

async function checkSite({
  fetchImpl,
  cli,
  problems,
  details,
  relaySwitches,
}) {
  const healthRes = await getUrl(`${LIVE.siteUrl}/health`, fetchImpl);
  let siteSwitches = null;
  let siteVersion = null;
  if (healthRes.error) {
    siteProblemUnreachable(problems, "SITE_UNREACHABLE", "/health", healthRes);
  } else if (!isObject(healthRes.body)) {
    addProblem(
      problems,
      "SITE_BAD_JSON",
      healthRes.status === 200
        ? "The site /health did not return JSON."
        : `The site /health answered HTTP ${healthRes.status} without a JSON report.`,
    );
    if (healthRes.status !== 200) {
      addProblem(
        problems,
        "SITE_HEALTH_STATUS",
        `The site /health answered HTTP ${healthRes.status}, not 200.`,
      );
    }
  } else {
    const body = healthRes.body;
    if (healthRes.status !== 200) {
      addProblem(
        problems,
        "SITE_HEALTH_STATUS",
        `The site /health answered HTTP ${healthRes.status}, not 200.`,
      );
    }
    if (body.ok !== true) {
      addProblem(problems, "SITE_NOT_READY", "The site /health does not say ok.");
    }
    if (typeof body.pageVersion !== "string" || !body.pageVersion.trim()) {
      addProblem(
        problems,
        "SITE_VERSION_MISSING",
        "The site /health did not report a page version.",
      );
    } else {
      siteVersion = body.pageVersion.trim();
      if (siteVersion === "dev") {
        addProblem(
          problems,
          "SITE_VERSION_DEV",
          "The site reports page version dev; the build version was not embedded.",
        );
      }
    }
    const config = isObject(body.config) ? body.config : null;
    if (!config) {
      addProblem(
        problems,
        "SITE_CONFIG_MISSING",
        "The site /health did not include its configuration check.",
      );
    } else {
      const missing = Array.isArray(config.missing) ? config.missing.map(String).filter(Boolean) : null;
      if (config.ok !== true) {
        addProblem(
          problems,
          "SITE_CONFIG_NOT_OK",
          missing && missing.length > 0
            ? `The site configuration is not ready; it is missing ${describeMissing(missing)}.`
            : "The site /health says its configuration is not ready.",
        );
      }
      if (missing === null) {
        addProblem(
          problems,
          "SITE_CONFIG_MISSING_LIST",
          "The site /health did not report an empty missing-settings list.",
        );
      } else if (missing.length > 0 && config.ok === true) {
        addProblem(
          problems,
          "SITE_CONFIG_MISSING_NAMES",
          `The site configuration lists missing settings: ${describeMissing(missing)}.`,
        );
      }
      const copyOfLive = config.copy?.ofLive;
      if (copyOfLive !== false) {
        addProblem(
          problems,
          "SITE_COPY_FLAG",
          copyOfLive === true
            ? "The site is marked as a test copy (COPY_OF_LIVE is on); this check is for the live site."
            : "The site /health did not confirm that it is the live site, not a test copy.",
        );
      }
      if (isObject(config.switches)) {
        siteSwitches = config.switches;
        checkExpectedSwitches(config.switches, "The site", "SITE", problems);
      } else {
        addProblem(
          problems,
          "SITE_SWITCHES_MISSING",
          "The site /health did not report the three feature switches (person sign-in, transfers, busy lines).",
        );
      }
    }
  }
  if (siteSwitches && relaySwitches) {
    for (const key of Object.keys(EXPECTED_SWITCHES)) {
      if (
        typeof siteSwitches[key] === "boolean" &&
        typeof relaySwitches[key] === "boolean" &&
        siteSwitches[key] !== relaySwitches[key]
      ) {
        addProblem(
          problems,
          `SWITCH_MISMATCH_${key}`,
          `The site and relay disagree about ${SWITCH_LABELS[key]}: site ${
            siteSwitches[key] ? "on" : "off"
          }, relay ${relaySwitches[key] ? "on" : "off"}. Make both manifests the same and ship relay then site.`,
        );
      }
    }
  }

  const readinessRes = await getUrl(`${LIVE.siteUrl}/health/readiness`, fetchImpl);
  if (readinessRes.error) {
    siteProblemUnreachable(
      problems,
      "SITE_READINESS_UNREACHABLE",
      "/health/readiness",
      readinessRes,
    );
  } else if (!isObject(readinessRes.body)) {
    addProblem(
      problems,
      "SITE_READINESS_BAD_JSON",
      readinessRes.status === 200
        ? "The site /health/readiness did not return JSON."
        : `The site /health/readiness answered HTTP ${readinessRes.status} without a JSON report.`,
    );
  } else if (readinessRes.status !== 200 || readinessRes.body.ok !== true || readinessRes.body.status !== "ready") {
    const failed = isObject(readinessRes.body.checks)
      ? Object.entries(readinessRes.body.checks)
          .filter(([, check]) => check && check.ok === false)
          .map(([name]) => name)
      : [];
    addProblem(
      problems,
      "SITE_NOT_READY",
      `The site readiness check is not ready (HTTP ${readinessRes.status}${
        failed.length > 0 ? `; failed checks: ${failed.join(", ")}` : ""
      }).`,
    );
  }

  const deepRes = await getUrl(`${LIVE.siteUrl}/health/readiness?deep=1`, fetchImpl);
  if (deepRes.error) {
    siteProblemUnreachable(
      problems,
      "SITE_DEEP_UNREACHABLE",
      "/health/readiness?deep=1",
      deepRes,
    );
  } else if (!isObject(deepRes.body)) {
    addProblem(
      problems,
      "SITE_DEEP_BAD_JSON",
      deepRes.status === 200
        ? "The site deep readiness check did not return JSON."
        : `The site deep readiness check answered HTTP ${deepRes.status} without a JSON report.`,
    );
  } else {
    const body = deepRes.body;
    const checks = isObject(body.checks) ? body.checks : {};
    if (deepRes.status !== 200 || body.ok !== true || body.status !== "ready") {
      const failed = Object.entries(checks)
        .filter(([, check]) => check && check.ok === false)
        .map(([name]) => name);
      addProblem(
        problems,
        "SITE_DEEP_NOT_READY",
        `The site deep readiness check is not ready (HTTP ${deepRes.status}${
          failed.length > 0 ? `; failed checks: ${failed.join(", ")}` : ""
        }).`,
      );
    }
    const storage = checks.storage;
    if (!isObject(storage)) {
      addProblem(
        problems,
        "SITE_STORAGE_MISSING",
        "The site deep readiness check did not report database storage.",
      );
    } else {
      const detail = isObject(storage.detail) ? storage.detail : {};
      if (storage.ok !== true) {
        addProblem(
          problems,
          "SITE_STORAGE_NOT_READY",
          `The site database storage check failed${
            detail.reason || detail.kind
              ? ` (${safeText(detail.reason || detail.kind, 80)})`
              : ""
          }.`,
        );
      } else if (detail.kind !== "edge-sqldb") {
        addProblem(
          problems,
          "SITE_STORAGE_KIND",
          `The site database storage is ${detail.kind ? safeText(detail.kind, 60) : "not edge-sqldb"}, not edge-sqldb.`,
        );
      }
      const writable =
        detail.writable === true || (detail.writable === undefined && checks.storage_writable?.ok === true);
      if (
        detail.writable === false ||
        checks.storage_writable?.ok === false ||
        !writable
      ) {
        addProblem(
          problems,
          "SITE_STORAGE_NOT_WRITABLE",
          "The site database storage is not writable.",
        );
      }
    }
    const migrations = checks.migrations;
    if (!isObject(migrations)) {
      addProblem(
        problems,
        "SITE_MIGRATIONS_MISSING",
        "The site deep readiness check did not report applied migrations.",
      );
    } else {
      const detail = isObject(migrations.detail) ? migrations.detail : {};
      const missing = Array.isArray(detail.missing)
        ? detail.missing.map(String).filter(Boolean)
        : null;
      if (migrations.ok !== true) {
        addProblem(
          problems,
          "SITE_MIGRATIONS_NOT_OK",
          missing && missing.length > 0
            ? `The site is missing required migrations: ${missing.join(", ")}.`
            : `The site migration check failed${
                detail.reason ? ` (${safeText(detail.reason, 80)})` : ""
              }.`,
        );
      } else if (missing === null) {
        addProblem(
          problems,
          "SITE_MIGRATIONS_MISSING",
          "The site deep readiness check did not list its missing migrations.",
        );
      } else if (missing.length > 0) {
        addProblem(
          problems,
          "SITE_MIGRATIONS_MISSING",
          `The site is missing release migrations: ${missing.join(", ")}. Call the deep readiness check once more and read the site logs for migration errors.`,
        );
      }
    }
    const configCheck = checks.config;
    if (!isObject(configCheck)) {
      addProblem(
        problems,
        "SITE_CONFIG_CHECK_MISSING",
        "The site deep readiness check did not report its configuration check.",
      );
    } else {
      const detail = isObject(configCheck.detail) ? configCheck.detail : {};
      if (configCheck.ok !== true) {
        addProblem(
          problems,
          "SITE_CONFIG_CHECK_FAILED",
          `The site live configuration check failed${
            detail.reason ? ` (${safeText(detail.reason, 80)})` : ""
          }.`,
        );
      } else {
        if (detail.mode !== "live") {
          addProblem(
            problems,
            "SITE_CONFIG_MODE",
            `The site is running in ${detail.mode ? safeText(detail.mode, 40) : "unknown"} mode, not live.`,
          );
        }
        if (detail.signatureEnforced !== true) {
          addProblem(
            problems,
            "SITE_CONFIG_SIGNATURE",
            "The site is not enforcing Telnyx webhook signatures.",
          );
        }
      }
    }
  }

  const livenessRes = await getUrl(`${LIVE.siteUrl}/health/liveness`, fetchImpl, {
    parseJson: false,
  });
  if (livenessRes.error) {
    siteProblemUnreachable(problems, "SITE_LIVENESS_UNREACHABLE", "/health/liveness", livenessRes);
  } else if (livenessRes.status !== 200) {
    addProblem(
      problems,
      "SITE_LIVENESS_STATUS",
      `The site /health/liveness answered HTTP ${livenessRes.status}, not 200.`,
    );
  }

  const stateRes = await getUrl(`${LIVE.siteUrl}/api/state`, fetchImpl, {
    parseJson: false,
  });
  const stateVersion = stateRes.error ? "" : String(stateRes.pageVersion ?? "").trim();
  if (stateRes.error) {
    siteProblemUnreachable(problems, "SITE_STATE_UNREACHABLE", "/api/state", stateRes);
  } else if (stateRes.status !== 401) {
    addProblem(
      problems,
      "SITE_STATE_STATUS",
      `Unauthenticated /api/state answered HTTP ${stateRes.status}, not 401; it must require a sign-in.`,
    );
  }

  const homeRes = await getUrl(`${LIVE.siteUrl}/`, fetchImpl, {
    parseJson: false,
    accept: "text/html",
  });
  if (homeRes.error) {
    siteProblemUnreachable(problems, "SITE_HOME_UNREACHABLE", "/", homeRes);
  } else if (homeRes.status !== 200) {
    addProblem(
      problems,
      "SITE_HOME_STATUS",
      `The site home page / answered HTTP ${homeRes.status}, not 200.`,
    );
  } else {
    const htmlVersion = pageVersionFromHtml(homeRes.body);
    const scriptVersions = [];
    for (const scriptUrl of scriptUrlsFromHtml(homeRes.body, LIVE.siteUrl)) {
      const scriptRes = await getUrl(scriptUrl, fetchImpl, {
        parseJson: false,
        accept: "application/javascript",
      });
      if (scriptRes.error || scriptRes.status !== 200) continue;
      const version = pageVersionFromScript(scriptRes.body);
      if (version !== null && !scriptVersions.includes(version)) scriptVersions.push(version);
    }
    for (const problem of comparePageVersions({
      htmlVersion,
      scriptVersions,
      stateVersion,
    })) {
      addProblem(problems, problem.code, problem.message);
    }
    if (siteVersion && stateVersion && siteVersion !== stateVersion) {
      addProblem(
        problems,
        "SITE_SERVER_VERSION_MISMATCH",
        `The site /health reports page version ${siteVersion}, but /api/state reports ${stateVersion}. ${VERSION_WAY_BACK}`,
      );
    }
  }

  const legacyLoginRes = await getUrl(`${LIVE.siteUrl}/__login`, fetchImpl, {
    parseJson: false,
    accept: "text/html",
  });
  if (legacyLoginRes.error) {
    siteProblemUnreachable(
      problems,
      "SITE_LEGACY_LOGIN_UNREACHABLE",
      "/__login",
      legacyLoginRes,
    );
  } else if (legacyLoginRes.status !== 404) {
    addProblem(
      problems,
      "SITE_LEGACY_LOGIN_STATUS",
      `The old shared-password page /__login answered HTTP ${legacyLoginRes.status}, not 404; person sign-in should close it.`,
    );
  }

  const bootstrapRes = await getUrl(`${LIVE.siteUrl}/api/auth/bootstrap`, fetchImpl);
  if (bootstrapRes.error) {
    siteProblemUnreachable(
      problems,
      "SITE_BOOTSTRAP_UNREACHABLE",
      "/api/auth/bootstrap",
      bootstrapRes,
    );
  } else if (bootstrapRes.status !== 200) {
    addProblem(
      problems,
      "SITE_BOOTSTRAP_STATUS",
      `The first-admin check /api/auth/bootstrap answered HTTP ${bootstrapRes.status}, not 200.`,
    );
  } else if (!isObject(bootstrapRes.body)) {
    addProblem(
      problems,
      "SITE_BOOTSTRAP_BAD_JSON",
      "The first-admin check /api/auth/bootstrap did not return JSON.",
    );
  } else if (bootstrapRes.body.ok !== true) {
    addProblem(
      problems,
      "SITE_BOOTSTRAP_NOT_OK",
      "The first-admin check /api/auth/bootstrap says it is not ok.",
    );
  }

  const activeRevision = await checkRevisions(
    cli,
    LIVE.siteName,
    "site",
    "The site",
    "SITE",
    problems,
  );
  if (
    activeRevision &&
    problems.length === 0 &&
    (details.length > 0 || siteSwitches !== null)
  ) {
    details.push(
      `Site: active revision ${activeRevision}; /health is ready; page version ${siteVersion}; switches ${switchesText(
        EXPECTED_SWITCHES,
      )}; storage edge-sqldb writable; release migrations present (missing 0); live mode with webhook signatures enforced; /api/state is 401; /__login is 404; the first-admin check answers 200.`,
    );
  }
}

/**
 * Run the read-only live checks for a stage. `--after relay` checks step 2;
 * `--after import` checks step 2 and step 3; `--after site` checks steps 2, 3
 * and 4. Every network request is a GET. Every CLI call is a list or SELECT.
 */
export async function checkLive({
  after,
  fetchImpl = globalThis.fetch,
  cli = (args) => runEdgeCli(args),
} = {}) {
  const stage = String(after ?? "").trim().toLowerCase();
  if (!AFTER_STAGES.includes(stage)) {
    throw new Error(`--after must be relay, import or site (got "${after ?? ""}")`);
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is not available");
  }
  const problems = [];
  const details = [];
  const checks = { relay: null, import: null, site: null };

  const relay = await checkRelay({
    fetchImpl,
    cli,
    problems,
    details,
    preSite: stage === "relay" || stage === "import",
  });
  checks.relay = relay;

  if (stage === "import" || stage === "site") {
    checks.import = { done: await checkImport({ cli, problems, details }) };
  }

  if (stage === "site") {
    await checkSite({
      fetchImpl,
      cli,
      problems,
      details,
      relaySwitches: relay.switches,
    });
    checks.site = { done: true };
  }

  const ok = problems.length === 0;
  const lines = [];
  if (ok) {
    lines.push(`OK: after ${stage}, every check passed.`);
    for (const detail of details) lines.push(detail);
  } else {
    lines.push(
      `NOT OK: after ${stage}, ${problems.length} problem${
        problems.length === 1 ? "" : "s"
      } found:`,
    );
    for (const problem of problems) lines.push(`- ${problem.message}`);
  }
  return { ok, after: stage, problems, lines, details, checks };
}

const HELP = `Usage: node scripts/check-live.mjs --after relay|import|site

Read-only check of the live release:
  --after relay   step 2: relay /health, active revision, actor types
  --after import  step 2 plus step 3: import request row and cleanup
  --after site    step 2, step 3 and step 4: site health, readiness,
                  sign-in gate, first-admin check and active revision

It only sends GET requests and runs Telnyx CLI list/read commands (revisions
list, actors list and read-only SELECT queries). It needs no secret, prints
no secret, and changes nothing.`;

function parseArgs(argv) {
  const out = { after: "", help: false, error: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--after") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        out.error = "--after needs a value: relay, import or site.";
      } else {
        out.after = value;
        index += 1;
      }
    } else if (arg.startsWith("--after=")) {
      out.after = arg.slice("--after=".length);
    } else if (!arg.startsWith("-") && !out.after) {
      out.after = arg;
    } else {
      out.error = `Unknown argument: ${arg}`;
    }
  }
  if (!out.help && !out.error) {
    out.after = out.after.trim().toLowerCase();
    if (!AFTER_STAGES.includes(out.after)) {
      out.error = out.after
        ? `--after must be relay, import or site (got "${out.after}").`
        : "--after is required: relay, import or site.";
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
  } else if (args.error) {
    console.error(`NOT OK: ${args.error}`);
    console.error(HELP);
    process.exitCode = 2;
  } else {
    try {
      const report = await checkLive({ after: args.after });
      for (const line of report.lines) console.log(line);
      process.exitCode = report.ok ? 0 : 1;
    } catch (error) {
      console.error(`NOT OK: ${safeText(error?.message || "the live check failed")}`);
      process.exitCode = 1;
    }
  }
}
