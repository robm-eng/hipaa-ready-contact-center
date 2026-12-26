#!/usr/bin/env node
// Read-only gap check for the release switch.
// Usage: node golive/window-check.mjs <before-export.sqlite> <after-site-up-export.sqlite>
// Lists old-site writes between the two exports (ids and times only; never
// phone numbers, names, notes or config values). Exit 0 when nothing changed,
// 3 when old-site writes exist, 2 on usage or read errors.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HELP = `Usage: node golive/window-check.mjs <before-export.sqlite> <after-site-up-export.sqlite>

Reads the old-site tables in both SQLite exports and lists old-site writes made
between them (new, changed or removed rows): calls, legs, callbacks, drafts,
config, settings, staff endpoints and number routes. It prints only ids and
times (a number route id is an opaque hash, never the phone number) and never
prints phone numbers, names, notes or config values. For a callback asked in
the gap it prints the callback id with a note that a person must call back and
look the callback up by that id. Exits 0 when nothing changed, 3 when old-site
writes exist, 2 on a usage or read error.`;

const TABLES = [
  {
    table: "runtime_calls",
    label: "calls",
    columns: ["id", "state", "agent_id", "queue_id", "data", "updated_at"],
    key: ["id"],
    display: (row) => `call ${row.id}`,
    time: (row) => row.updated_at,
  },
  {
    table: "runtime_legs",
    label: "legs",
    columns: ["id", "work_item_id", "data", "updated_at"],
    key: ["id"],
    display: (row) => `leg ${row.id}`,
    time: (row) => row.updated_at,
  },
  {
    table: "runtime_callbacks",
    label: "callbacks",
    columns: ["id", "data", "updated_at"],
    key: ["id"],
    display: (row) => `callback ${row.id}`,
    time: (row) => row.updated_at,
    callback: true,
  },
  {
    table: "call_drafts",
    label: "drafts",
    columns: ["call_id", "agent_id", "notes", "outcome", "updated_at"],
    key: ["call_id", "agent_id"],
    display: (row) => `draft ${row.call_id}/${row.agent_id}`,
    time: (row) => row.updated_at,
  },
  {
    table: "runtime_config",
    label: "config",
    columns: ["id", "data", "updated_at"],
    key: ["id"],
    display: (row) => `config ${row.id}`,
    time: (row) => row.updated_at,
  },
  {
    table: "telnyx_settings",
    label: "settings",
    columns: [
      "id",
      "connection_id",
      "from_number",
      "agent_endpoint",
      "auto_ring",
      "updated_at",
    ],
    key: ["id"],
    display: (row) => `settings ${row.id}`,
    time: (row) => row.updated_at,
  },
  {
    table: "agent_endpoints",
    label: "staff endpoints",
    columns: ["agent_id", "endpoint_type", "endpoint_value", "updated_at"],
    key: ["agent_id"],
    display: (row) => `staff endpoint ${row.agent_id}`,
    time: (row) => row.updated_at,
  },
  {
    table: "number_routes",
    label: "number routes",
    columns: [
      "phone_number",
      "label",
      "greeting",
      "menu_prompt",
      "queue_map",
      "default_queue",
      "priority",
      "enabled",
      "updated_at",
    ],
    key: ["phone_number"],
    display: (row) => `number route ${routeId(row.phone_number)}`,
    time: (row) => row.updated_at,
  },
];

function routeId(phoneNumber) {
  return createHash("sha256")
    .update(String(phoneNumber ?? ""))
    .digest("hex")
    .slice(0, 12);
}

function cleanTime(value) {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
  return text || "unknown time";
}

function keyOf(spec, row) {
  return JSON.stringify(spec.key.map((column) => row[column]));
}

function valueOf(spec, row) {
  return JSON.stringify(spec.columns.map((column) => row[column]));
}

function readTable(db, spec) {
  const found = db
    .prepare("select name from sqlite_master where type = 'table' and name = ?")
    .get(spec.table);
  if (!found) return new Map();
  const rows = db.prepare(`select ${spec.columns.join(", ")} from ${spec.table}`).all();
  const map = new Map();
  for (const row of rows) map.set(keyOf(spec, row), { row, value: valueOf(spec, row) });
  return map;
}

export function compareWindow(beforePath, afterPath) {
  for (const [name, file] of [
    ["before export", beforePath],
    ["after export", afterPath],
  ]) {
    if (!file) throw Object.assign(new Error(`missing ${name} sqlite path`), { usage: true });
    if (!existsSync(file)) throw new Error(`${name} sqlite file does not exist`);
  }
  const beforeDb = new DatabaseSync(beforePath, { readOnly: true });
  let afterDb;
  try {
    afterDb = new DatabaseSync(afterPath, { readOnly: true });
    const tables = [];
    const totals = { new: 0, changed: 0, removed: 0 };
    const newCallbacks = [];
    for (const spec of TABLES) {
      const before = readTable(beforeDb, spec);
      const after = readTable(afterDb, spec);
      const changes = [];
      for (const [key, entry] of after) {
        const prior = before.get(key);
        if (!prior) {
          changes.push({ kind: "new", row: entry.row });
          totals.new += 1;
          if (spec.callback) newCallbacks.push(entry.row);
        } else if (prior.value !== entry.value) {
          changes.push({ kind: "changed", row: entry.row });
          totals.changed += 1;
        }
      }
      for (const [key, entry] of before) {
        if (!after.has(key)) {
          changes.push({ kind: "removed", row: entry.row });
          totals.removed += 1;
        }
      }
      tables.push({ spec, changes, counts: countKinds(changes) });
    }
    return { tables, totals, newCallbacks };
  } finally {
    beforeDb.close();
    if (afterDb) afterDb.close();
  }
}

function countKinds(changes) {
  const counts = { new: 0, changed: 0, removed: 0 };
  for (const change of changes) counts[change.kind] += 1;
  return counts;
}

export function formatReport(report) {
  const lines = [];
  const changedTotal = report.totals.new + report.totals.changed + report.totals.removed;
  if (changedTotal === 0) {
    lines.push(
      "OK: no old-site writes between the two exports (0 new, 0 changed, 0 removed rows in the old tables).",
    );
    return { lines, exitCode: 0 };
  }
  lines.push(
    `Old-site writes between the two exports: ${report.totals.new} new, ${report.totals.changed} changed, ${report.totals.removed} removed.`,
  );
  for (const { spec, changes, counts } of report.tables) {
    lines.push(
      `${spec.label} (${spec.table}): ${counts.new} new, ${counts.changed} changed, ${counts.removed} removed.`,
    );
    for (const change of changes) {
      lines.push(
        `  ${change.kind} ${spec.display(change.row)} at ${cleanTime(spec.time(change.row))}`,
      );
    }
  }
  lines.push(
    "These old-site rows are missing from the new version: the old tables were copied once by the export, and recordings and messages are shared and stay.",
  );
  for (const row of report.newCallbacks) {
    lines.push(
      `A person must call back: callback ${row.id} was asked during the gap at ${cleanTime(row.updated_at)} — look it up by id ${row.id}.`,
    );
  }
  return { lines, exitCode: 3 };
}

function parseArgs(argv) {
  const out = { before: "", after: "", help: false, error: null };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg.startsWith("-")) out.error = `unknown option ${arg}`;
    else if (!out.before) out.before = arg;
    else if (!out.after) out.after = arg;
    else out.error = "too many arguments";
  }
  if (!out.help && !out.error && (!out.before || !out.after)) {
    out.error = "two sqlite paths are required: before export, then after-site-up export";
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
  } else if (args.error) {
    console.error(`window-check: ${args.error}`);
    console.error(HELP);
    process.exitCode = 2;
  } else {
    try {
      const report = compareWindow(args.before, args.after);
      const formatted = formatReport(report);
      for (const line of formatted.lines) console.log(line);
      process.exitCode = formatted.exitCode;
    } catch (error) {
      console.error(`window-check: ${error?.message || "could not read the sqlite files"}`);
      process.exitCode = 2;
    }
  }
}
