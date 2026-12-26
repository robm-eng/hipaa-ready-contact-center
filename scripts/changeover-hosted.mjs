#!/usr/bin/env node
// Moves a whole Center record set between SQL (center_records) and the hosted
// Edge Center's own storage through its signed door.
//
//   import --url <center> --db <sqlite> [--part-size 100] [--transfer-id id]
//   export --url <center> --out <bundle.json> [--db <sqlite>]
//
// The Center secret comes from CENTER_SECRET or --secret and is never printed.
// Import runs once into an empty hosted Center, in parts, and checks the final
// count and hash. Export reads every live record from the hosted Center and
// verifies the count and hash before writing a bundle or syncing SQL.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ChangeoverError,
  createLocalAdapter,
} from "./changeover-db.mjs";
import {
  RECORD_TRANSFER_FORMAT,
  TRANSFER_STAGE_PREFIX,
  canonicalJson,
  createRecordDoor,
  exportRecordsFromDoor,
  importRecordsThroughDoor,
  recordsHash,
  storedCenterRecord,
  summarizeRecordSet,
} from "../lib/center/edge/transfer-records.mjs";

function parseJson(text, where) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ChangeoverError("CENTER_DATA_CORRUPT", `${where} is not valid JSON`);
  }
}

export async function readSqlCenterRecords(adapter) {
  const tables = await adapter.query(
    "select name from sqlite_master where type = 'table' and name in ('center_records', 'center_version')",
    [],
  );
  const names = new Set(tables.map((row) => row.name));
  if (!names.has("center_records") || !names.has("center_version")) {
    throw new ChangeoverError(
      "CENTER_TABLES_MISSING",
      "SQL center tables are missing; apply migration 013_center_store.sql first.",
    );
  }
  const rows = await adapter.query("select key, value from center_records order by key", []);
  const records = {};
  for (const row of rows) {
    if (typeof row.key !== "string" || !row.key || typeof row.value !== "string") {
      throw new ChangeoverError("CENTER_DATA_CORRUPT", "center_records contains a malformed row");
    }
    if (row.key.startsWith(TRANSFER_STAGE_PREFIX)) {
      throw new ChangeoverError("CENTER_DATA_CORRUPT", `center_records contains staging key ${row.key}`);
    }
    records[row.key] = storedCenterRecord(row.key, parseJson(row.value, `center_records row ${row.key}`));
  }
  const versionRows = await adapter.query(
    "select version from center_version where id = 'main'",
    [],
  );
  if (versionRows.length === 0) {
    throw new ChangeoverError(
      "CENTER_VERSION_MISSING",
      "Center version row is missing (center_version has no main row). Use a fresh copy of the old database; this file cannot be changed over.",
    );
  }
  const version = Number(versionRows[0].version);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new ChangeoverError("CENTER_DATA_CORRUPT", "center_version main row is malformed");
  }
  return { records, version, ...summarizeRecordSet(records) };
}

export async function writeSqlCenterRecords(adapter, exported) {
  if (!exported || typeof exported !== "object" || !exported.records) {
    throw new ChangeoverError("BAD_EXPORT", "Export bundle has no records.");
  }
  const manifest = summarizeRecordSet(exported.records);
  if (exported.count !== undefined && Number(exported.count) !== manifest.count) {
    throw new ChangeoverError("BAD_EXPORT", "Export bundle count does not match its records.");
  }
  if (exported.hash !== undefined && exported.hash !== manifest.hash) {
    throw new ChangeoverError("BAD_EXPORT", "Export bundle hash does not match its records.");
  }
  const existing = await readSqlCenterRecords(adapter);
  if (
    existing.count === manifest.count &&
    existing.hash === manifest.hash &&
    canonicalJson(existing.records) === canonicalJson(exported.records)
  ) {
    return { changed: false, noOp: true, ...manifest, version: existing.version };
  }
  if (existing.count > 0) {
    const marker = existing.records.changeover;
    if (!marker || typeof marker !== "object" || !Number.isFinite(Number(marker.asOf))) {
      throw new ChangeoverError(
        "TARGET_NOT_EMPTY",
        "SQL center_records already holds records without a changeover marker; refusing to overwrite.",
      );
    }
  }

  const expectedVersion = existing.version;
  const nextVersion = expectedVersion + 1;
  const rows = [];
  for (const key of Object.keys(exported.records).sort()) {
    const value = exported.records[key];
    if (value === undefined) {
      throw new ChangeoverError("BAD_EXPORT", `Record ${key} is undefined.`);
    }
    rows.push([key, JSON.stringify(value)]);
  }
  const statements = [];
  const updatedAt = new Date().toISOString();
  statements.push({
    sql: "delete from center_records where (select version from center_version where id = 'main') = ?",
    params: [expectedVersion],
  });
  for (const [key, json] of rows) {
    statements.push({
      sql: "insert into center_records (key, value, updated_at) select ?, ?, ? where (select version from center_version where id = 'main') = ?",
      params: [key, json, updatedAt, expectedVersion],
    });
  }
  statements.push({
    sql: "update center_version set version = ?, updated_at = ? where id = 'main' and version = ?",
    params: [nextVersion, updatedAt, expectedVersion],
  });
  statements.push({
    sql: "select case when (select version from center_version where id = 'main') = ? and (select count(*) from center_records) = ? then 1 else 0 end as guard",
    params: [nextVersion, rows.length],
  });
  const results = await adapter.batch(statements);
  const versionResult = results[1 + rows.length];
  if (Number(versionResult?.meta?.changes ?? 0) !== 1) {
    throw new ChangeoverError(
      "CENTER_SYNC_GUARD_FAILED",
      "SQL center_records sync was refused because the target changed.",
    );
  }
  const guardRow = results[2 + rows.length]?.results?.[0];
  if (!guardRow || Number(guardRow.guard) !== 1) {
    throw new ChangeoverError(
      "CENTER_SYNC_GUARD_FAILED",
      "SQL center_records sync guard failed after writing.",
    );
  }
  const after = await readSqlCenterRecords(adapter);
  if (
    after.count !== manifest.count ||
    after.hash !== manifest.hash ||
    canonicalJson(after.records) !== canonicalJson(exported.records)
  ) {
    throw new ChangeoverError("VERIFY_FAILED", "SQL center_records do not match the exported records.");
  }
  return { changed: true, noOp: false, ...manifest, version: nextVersion };
}

export async function readBundleFile(file) {
  const raw = await readFile(file, "utf8");
  const parsed = parseJson(raw, file);
  if (!parsed || typeof parsed !== "object" || !parsed.records || typeof parsed.records !== "object") {
    throw new ChangeoverError("BAD_BUNDLE", `${file} is not a Center record bundle.`);
  }
  if (parsed.format !== undefined && parsed.format !== RECORD_TRANSFER_FORMAT) {
    throw new ChangeoverError("BAD_BUNDLE", `${file} uses an unknown record format.`);
  }
  const manifest = summarizeRecordSet(parsed.records);
  if (parsed.count !== undefined && Number(parsed.count) !== manifest.count) {
    throw new ChangeoverError("BAD_BUNDLE", `${file} count does not match its records.`);
  }
  if (parsed.hash !== undefined && parsed.hash !== manifest.hash) {
    throw new ChangeoverError("BAD_BUNDLE", `${file} hash does not match its records.`);
  }
  return { ...parsed, ...manifest, records: parsed.records };
}

export async function writeBundleFile(file, exported) {
  const bundle = {
    format: RECORD_TRANSFER_FORMAT,
    count: exported.count,
    hash: exported.hash,
    version: exported.version ?? null,
    records: exported.records,
  };
  await writeFile(file, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  return file;
}

export async function runHostedImport({
  door,
  records,
  partSize = 100,
  transferId = null,
  maxRecords = 100000,
}) {
  return importRecordsThroughDoor(door, records, { partSize, transferId, maxRecords });
}

export async function runHostedExport({ door, withLiveCalls = false }) {
  const exported = await exportRecordsFromDoor(door, { allowLiveCalls: Boolean(withLiveCalls) });
  // Double-check the export hash locally before anyone writes it.
  const manifest = summarizeRecordSet(exported.records);
  if (manifest.count !== exported.count || manifest.hash !== exported.hash) {
    throw new ChangeoverError("VERIFY_FAILED", "Export count or hash does not match its records.");
  }
  const liveCalls = Object.keys(exported.records)
    .filter((key) => key.startsWith("call:"))
    .sort();
  return { ...exported, withLiveCalls: Boolean(withLiveCalls), liveCalls };
}

function parseArgs(argv) {
  const out = { command: null, args: {}, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--with-live-calls") out.args["with-live-calls"] = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new ChangeoverError("BAD_ARGUMENT", `--${key} needs a value`);
      }
      out.args[key] = value;
      i += 1;
    } else if (!out.command) out.command = arg;
    else throw new ChangeoverError("BAD_ARGUMENT", `Unexpected argument: ${arg}`);
  }
  return out;
}

function usage() {
  return [
    "Usage:",
    "  node scripts/changeover-hosted.mjs import --url <center-url> --db <sqlite> [--part-size 100] [--transfer-id id] [--json]",
    "  node scripts/changeover-hosted.mjs import --url <center-url> --from-json <bundle.json> [--part-size 100] [--json]",
    "  node scripts/changeover-hosted.mjs export --url <center-url> --out <bundle.json> [--db <sqlite>] [--json]",
    "  node scripts/changeover-hosted.mjs export --url <center-url> --with-live-calls [--json]   (looking only)",
    "  The Center secret comes from CENTER_SECRET or --secret <secret>.",
  ].join("\n");
}

export async function runHostedChangeover(options = {}) {
  const {
    command,
    url,
    secret,
    fetchImpl,
    dbPath = null,
    fromJsonPath = null,
    outPath = null,
    partSize = 100,
    transferId = null,
    maxRecords = 100000,
    withLiveCalls = false,
  } = options;
  if (!url) throw new ChangeoverError("BAD_ARGUMENT", "--url is required");
  if (!secret) throw new ChangeoverError("NOT_CONFIGURED", "CENTER_SECRET or --secret is required");
  const door = createRecordDoor({ url, secret, fetchImpl });

  if (command === "import") {
    if (!dbPath && !fromJsonPath) {
      throw new ChangeoverError("BAD_ARGUMENT", "import needs --db <sqlite> or --from-json <bundle.json>");
    }
    let records;
    if (fromJsonPath) {
      records = (await readBundleFile(fromJsonPath)).records;
    } else {
      const adapter = createLocalAdapter(dbPath, { readOnly: true });
      try {
        records = (await readSqlCenterRecords(adapter)).records;
      } finally {
        await adapter.close();
      }
    }
    const report = await runHostedImport({ door, records, partSize, transferId, maxRecords });
    return { command: "import", ...report };
  }

  if (command === "export") {
    if (!outPath && !dbPath && !withLiveCalls) {
      throw new ChangeoverError("BAD_ARGUMENT", "export needs --out <bundle.json> or --db <sqlite>");
    }
    const exported = await runHostedExport({ door, withLiveCalls });
    const report = { command: "export", ...exported };
    if (outPath) report.out = await writeBundleFile(outPath, exported);
    if (dbPath) {
      const adapter = createLocalAdapter(dbPath);
      try {
        report.sql = await writeSqlCenterRecords(adapter, exported);
      } finally {
        await adapter.close();
      }
    }
    return report;
  }

  throw new ChangeoverError("BAD_ARGUMENT", "Command must be import or export");
}

function printReport(report) {
  const where = report.command === "export" ? "hosted Center" : "SQL";
  if (report.command === "import") {
    if (report.alreadyImported) {
      console.log(`Hosted Center already has these ${report.count} records (hash ${report.hash}). Nothing changed.`);
      return;
    }
    console.log(`Imported ${report.count} records into the hosted Center in ${report.parts} part(s), hash ${report.hash}.`);
    return;
  }
  if (report.withLiveCalls) {
    console.log(
      `LOOK ONLY (--with-live-calls): export includes ${report.liveCalls?.length ?? 0} live call(s) ${JSON.stringify(report.liveCalls ?? [])}. Not for rollback while calls are open.`,
    );
  }
  console.log(`Exported ${report.count} records from the ${where}, hash ${report.hash}.`);
  if (report.out) console.log(`Wrote bundle: ${report.out}`);
  if (report.sql) {
    console.log(
      report.sql.noOp
        ? `SQL center_records already match (version ${report.sql.version}).`
        : `Updated SQL center_records to version ${report.sql.version}.`,
    );
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Hosted changeover stopped [${error.code ?? "ERROR"}]: ${error.message}`);
    process.exit(1);
    return;
  }
  if (parsed.help || !parsed.command) {
    console.log(usage());
    process.exit(parsed.help ? 0 : 1);
    return;
  }
  const secret = parsed.args.secret ?? process.env.CENTER_SECRET ?? "";
  try {
    const report = await runHostedChangeover({
      command: parsed.command,
      url: parsed.args.url,
      secret,
      dbPath: parsed.args.db ? path.resolve(parsed.args.db) : null,
      fromJsonPath: parsed.args["from-json"] ? path.resolve(parsed.args["from-json"]) : null,
      outPath: parsed.args.out ? path.resolve(parsed.args.out) : null,
      partSize: parsed.args["part-size"] ? Number(parsed.args["part-size"]) : 100,
      transferId: parsed.args["transfer-id"] ?? null,
      maxRecords: parsed.args["max-records"] ? Number(parsed.args["max-records"]) : 100000,
      withLiveCalls: parsed.args["with-live-calls"] === true,
    });
    if (parsed.json) {
      const { records, ...safe } = report;
      console.log(JSON.stringify(safe, null, 2));
    } else {
      printReport(report);
    }
  } catch (error) {
    console.error(`Hosted changeover stopped [${error.code ?? "ERROR"}]: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  main();
}
