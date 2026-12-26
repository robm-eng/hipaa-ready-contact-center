// Whole-center record transfer through the signed Center door.
//
// The live records of the new version can sit in SQL (center_records) or in
// the hosted Edge Center actor's own storage. These plans let an operator
// move a whole record set in either direction without a Telnyx API key:
//   - records.export       read every live record (staging keys excluded)
//   - records.clear        guarded internal clear: remove every record except
//                          the new-version-only kept keys (people, access
//                          audits/failures/staff state, history audit, seq
//                          and recording settings)
//   - records.import       stage one part of a one-time import into an EMPTY Center
//   - records.import.abort throw away an unfinished import's staged parts
//
// The server plans are exported separately from the signed HTTP client so
// they can be tested over the local stand-in and wired into the Edge door.
// Import events must arrive without an event id: an event id makes the Center
// add a dedupe record, which would break the exact count and hash of a copy.
import crypto from "node:crypto";

export const RECORD_TRANSFER_FORMAT = "cc-center-records-v1";
export const TRANSFER_STAGE_PREFIX = "__ct:";
// The recording due hook writes this derived record as soon as the new code
// starts, even while the hosted Center is still waiting for its one-time
// import. Import replaces it with the source record or removes it at the end.
export const IMPORT_AMBIENT_RECORD_KEYS = new Set(["recording:settings"]);
// Records the new version owns and keeps on a clear and across an import.
// A kept record already in the Center wins over the imported record with the
// same key; kept records are excluded from the import comparison on both sides.
export const KEPT_RECORD_PREFIXES = [
  "person:",
  "access:fail:",
  "access:audit:",
  "history:audit:",
  "access:staff:",
];
export const KEPT_RECORD_KEYS = new Set(["access:seq"]);
export function isKeptRecordKey(key) {
  if (typeof key !== "string") return false;
  if (KEPT_RECORD_KEYS.has(key)) return true;
  return KEPT_RECORD_PREFIXES.some((prefix) => key.startsWith(prefix));
}
export function isClearKeptRecordKey(key) {
  return isKeptRecordKey(key) || IMPORT_AMBIENT_RECORD_KEYS.has(key);
}
export function expectedKeptAfterImport(key, value, importedRecords) {
  if (!key.startsWith("person:") || !value || typeof value !== "object") return value;
  const staffId = typeof value.staff_id === "string" ? value.staff_id.trim() : "";
  if (!staffId) return value;
  if (`agent:${staffId}` in importedRecords) return value;
  return { ...value, staff_id: null };
}
const MAX_PARTS = 10000;
const TRANSFER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

// Center.read() derives settings.softphone from the deployment; it is never
// stored on the settings record, so changeover copies and hashes treat it as
// absent even if an older SQL row still carries it.
export function storedCenterRecord(key, value) {
  if (
    key === "settings" &&
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.hasOwn(value, "softphone")
  ) {
    const { softphone: _softphone, ...stored } = value;
    return stored;
  }
  return value;
}

function transferError(code, message, { status = 400, details } = {}) {
  const error = Object.assign(new Error(message), { code, status });
  if (details !== undefined) error.details = details;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalValue);
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalValue(value[key]);
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

export function recordsHash(records) {
  const entries = Object.keys(records)
    .sort()
    .map((key) => [key, records[key]]);
  return crypto.createHash("sha256").update(canonicalJson(entries)).digest("hex");
}

export function summarizeRecordSet(records) {
  const count = Object.keys(records).length;
  return { format: RECORD_TRANSFER_FORMAT, count, hash: recordsHash(records) };
}

function validateTransferId(value) {
  const id = String(value ?? "");
  if (!TRANSFER_ID_RE.test(id)) {
    throw transferError(
      "BAD_TRANSFER_ID",
      "Import transfer id must be 1-80 letters, digits, dots, dashes or underscores.",
    );
  }
  return id;
}

function assertNoEventId(event, action) {
  if (event?.id !== undefined && event?.id !== null && String(event.id) !== "") {
    throw transferError(
      "IMPORT_EVENT_ID_FORBIDDEN",
      `${action} must use a raw signed door event with no event id, so no dedupe record is added.`,
      { status: 400 },
    );
  }
}

function normalizeRecords(
  records,
  { maxRecords = 100000, label = "records", allowLiveCalls = false } = {},
) {
  if (!isPlainObject(records)) {
    throw transferError("BAD_RECORDS", `${label} must be an object of record key to JSON value.`);
  }
  const keys = Object.keys(records);
  if (keys.length > maxRecords) {
    throw transferError(
      "IMPORT_TOO_LARGE",
      `Import has ${keys.length} records in one part; the limit is ${maxRecords}.`,
      { status: 400 },
    );
  }
  const out = {};
  for (const key of keys) {
    if (typeof key !== "string" || key === "") {
      throw transferError("BAD_RECORD_KEY", "Every record key must be a non-empty string.");
    }
    if (key.startsWith(TRANSFER_STAGE_PREFIX)) {
      throw transferError("BAD_RECORD_KEY", `Record key ${key} uses the reserved import staging prefix.`);
    }
    const value = records[key];
    if (!allowLiveCalls && key.startsWith("call:")) {
      const id =
        typeof value?.id === "string" && value.id ? value.id : key.slice("call:".length);
      const state = typeof value?.state === "string" && value.state ? value.state : "unknown";
      throw transferError(
        "LIVE_CALLS_PRESENT",
        `Cannot move records while a call is unfinished: ${id} (${state}). Finish every call first.`,
        { status: 409, details: { id, state } },
      );
    }
    if (value === undefined) {
      throw transferError("BAD_RECORD_VALUE", `Record ${key} is undefined; JSON data is required.`);
    }
    let json;
    try {
      json = JSON.stringify(value);
    } catch {
      throw transferError("BAD_RECORD_VALUE", `Record ${key} cannot be turned into JSON.`);
    }
    if (typeof json !== "string") {
      throw transferError("BAD_RECORD_VALUE", `Record ${key} is not JSON data.`);
    }
    out[key] = JSON.parse(json);
  }
  return out;
}

function diffSummary(existing, expected) {
  const missing = [];
  const unexpected = [];
  const changed = [];
  for (const key of Object.keys(expected)) {
    if (!(key in existing)) missing.push(key);
    else if (canonicalJson(existing[key]) !== canonicalJson(expected[key])) changed.push(key);
  }
  for (const key of Object.keys(existing)) {
    if (!(key in expected)) unexpected.push(key);
  }
  const sortLimit = (list) => list.sort().slice(0, 30);
  return {
    missing: sortLimit(missing),
    unexpected: sortLimit(unexpected),
    changed: sortLimit(changed),
    counts: { missing: missing.length, unexpected: unexpected.length, changed: changed.length },
  };
}

function stagingKey(transferId, suffix) {
  return `${TRANSFER_STAGE_PREFIX}${transferId}:${suffix}`;
}

function existingStagingKeys(state, transferId) {
  const prefix = `${TRANSFER_STAGE_PREFIX}${transferId}:`;
  return Object.keys(state)
    .filter((key) => key.startsWith(prefix))
    .sort();
}

export function importBlockingRecords(records) {
  const out = {};
  for (const [key, value] of Object.entries(records ?? {})) {
    if (key.startsWith(TRANSFER_STAGE_PREFIX)) continue;
    if (isClearKeptRecordKey(key)) continue;
    out[key] = value;
  }
  return out;
}

// The imported (non-kept, non-staging) records. Import count/hash proofs
// compare only this set: kept records on either side are excluded.
export function importedRecordSet(records) {
  const out = {};
  for (const [key, value] of Object.entries(records ?? {})) {
    if (key.startsWith(TRANSFER_STAGE_PREFIX)) continue;
    if (isKeptRecordKey(key)) continue;
    out[key] = value;
  }
  return out;
}

export function keptRecordSet(records) {
  const out = {};
  for (const [key, value] of Object.entries(records ?? {})) {
    if (key.startsWith(TRANSFER_STAGE_PREFIX)) continue;
    if (isKeptRecordKey(key)) out[key] = value;
  }
  return out;
}

function liveRecordSet(state) {
  const out = {};
  for (const key of Object.keys(state).sort()) {
    if (key.startsWith(TRANSFER_STAGE_PREFIX)) continue;
    out[key] = storedCenterRecord(key, state[key]);
  }
  return out;
}

function assertTargetEmpty(state, transferId) {
  const prefix = `${TRANSFER_STAGE_PREFIX}${transferId}:`;
  const blocking = Object.keys(state).filter(
    (key) => !key.startsWith(prefix) && !isClearKeptRecordKey(key),
  );
  if (blocking.length > 0) {
    throw transferError(
      "TARGET_NOT_EMPTY",
      `The Center already holds ${blocking.length} record(s). Import runs once into an empty Center.`,
      { status: 409, details: { count: blocking.length, sample: blocking.sort().slice(0, 10) } },
    );
  }
}

function finalSpecOf(event) {
  if (isPlainObject(event.final)) return event.final;
  if (event.finalCount !== undefined || event.finalHash !== undefined) {
    return { count: event.finalCount, hash: event.finalHash };
  }
  return null;
}

export function transferRecordPlans({ maxPartRecords = 5000, maxTotalRecords = 100000 } = {}) {
  function exportPlan(state) {
    const records = liveRecordSet(state);
    const summary = summarizeRecordSet(records);
    return {
      changes: {},
      keys: [],
      commands: [],
      result: { ...summary, records },
    };
  }

  function clearPlan(state, event) {
    assertNoEventId(event, "Record clear");
    if (!isPlainObject(event)) throw transferError("BAD_CLEAR", "Clear event must be an object.");
    const expected = typeof event.hash === "string" ? event.hash : "";
    if (!HASH_RE.test(expected)) {
      throw transferError(
        "BAD_CLEAR_HASH",
        "Clear must carry the lowercase sha256 hash of the exported records.",
      );
    }
    const records = liveRecordSet(state);
    const summary = summarizeRecordSet(records);
    if (summary.hash !== expected) {
      throw transferError(
        "CENTER_CHANGED",
        "The Center changed after the export; run a new export and clear request.",
        { status: 409, details: { expected, actual: summary.hash } },
      );
    }
    const changes = {};
    let kept = 0;
    let removed = 0;
    for (const key of Object.keys(state)) {
      if (isClearKeptRecordKey(key)) {
        kept += 1;
        continue;
      }
      changes[key] = null;
      removed += 1;
    }
    return {
      changes,
      keys: [],
      commands: [],
      result: { cleared: true, count: kept, kept, removed, hash: summary.hash },
    };
  }

  function importPlan(state, event, now) {
    assertNoEventId(event, "Record import");
    if (!isPlainObject(event)) throw transferError("BAD_IMPORT", "Import event must be an object.");
    const transferId = validateTransferId(event.transferId);
    const parts = Number(event.parts);
    const part = Number(event.part);
    if (!Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS) {
      throw transferError("BAD_IMPORT_PARTS", `Import parts must be a whole number from 1 to ${MAX_PARTS}.`);
    }
    if (!Number.isInteger(part) || part < 0 || part >= parts) {
      throw transferError("BAD_IMPORT_PART", "Import part number is outside the declared part count.");
    }
    const format = event.format === undefined ? RECORD_TRANSFER_FORMAT : String(event.format);
    if (format !== RECORD_TRANSFER_FORMAT) {
      throw transferError("BAD_IMPORT_FORMAT", `Unsupported record transfer format: ${format}`);
    }
    assertTargetEmpty(state, transferId);

    const metaKey = stagingKey(transferId, "meta");
    const partKey = stagingKey(transferId, `part:${part}`);
    const meta = state[metaKey] ?? null;
    if (meta !== null) {
      if (
        !isPlainObject(meta) ||
        meta.parts !== parts ||
        meta.format !== format ||
        meta.transferId !== transferId ||
        !Array.isArray(meta.received)
      ) {
        throw transferError(
          "IMPORT_STATE_CONFLICT",
          "An unfinished import for this transfer id has different part settings. Abort it first.",
          { status: 409 },
        );
      }
    }

    const chunk = normalizeRecords(event.records ?? {}, {
      maxRecords: maxPartRecords,
      label: "Import part records",
    });
    const existingPart = state[partKey];
    const partAlreadyStaged = existingPart !== undefined;
    if (partAlreadyStaged && canonicalJson(existingPart) !== canonicalJson(chunk)) {
      throw transferError(
        "IMPORT_PART_CONFLICT",
        `Import part ${part} was already received with different records.`,
        { status: 409, details: { transferId, part } },
      );
    }

    const isFinal = part === parts - 1;
    if (!isFinal && partAlreadyStaged) {
      return {
        changes: {},
        keys: [],
        commands: [],
        result: {
          part,
          parts,
          received: Array.isArray(meta?.received) ? meta.received.length : 1,
          duplicate: true,
          imported: false,
        },
      };
    }

    const received = new Set(Array.isArray(meta?.received) ? meta.received : []);
    received.add(part);
    const receivedSorted = [...received].sort((a, b) => a - b);
    const nextMeta = {
      version: 1,
      transferId,
      parts,
      format,
      received: receivedSorted,
      updatedAt: now,
      ...(meta?.createdAt ? { createdAt: meta.createdAt } : { createdAt: now }),
    };

    if (!isFinal) {
      const changes = {};
      if (!partAlreadyStaged) changes[partKey] = chunk;
      changes[metaKey] = nextMeta;
      return {
        changes,
        keys: [],
        commands: [],
        result: {
          part,
          parts,
          received: receivedSorted.length,
          duplicate: false,
          imported: false,
        },
      };
    }

    const finalSpec = finalSpecOf(event);
    if (!isPlainObject(finalSpec)) {
      throw transferError(
        "IMPORT_FINAL_MISSING",
        "The last import part must carry the final record count and hash.",
      );
    }
    if (!Number.isInteger(Number(finalSpec.count)) || Number(finalSpec.count) < 0) {
      throw transferError("BAD_IMPORT_MANIFEST", "Final import count must be a non-negative whole number.");
    }
    if (typeof finalSpec.hash !== "string" || !HASH_RE.test(finalSpec.hash)) {
      throw transferError("BAD_IMPORT_MANIFEST", "Final import hash must be a lowercase sha256 hex string.");
    }

    const combined = {};
    for (let index = 0; index < parts; index += 1) {
      const staged =
        index === part
          ? chunk
          : state[stagingKey(transferId, `part:${index}`)];
      if (!isPlainObject(staged)) {
        throw transferError(
          "IMPORT_PARTS_MISSING",
          `Import part ${index} has not been received yet.`,
          { status: 409, details: { transferId, missingPart: index } },
        );
      }
      for (const [key, value] of Object.entries(staged)) {
        if (key in combined) {
          throw transferError(
            "IMPORT_DUPLICATE_KEY",
            `Record ${key} appears in more than one import part.`,
            { status: 409, details: { key } },
          );
        }
        combined[key] = value;
      }
    }
    const normalized = normalizeRecords(combined, {
      maxRecords: maxTotalRecords,
      label: "Imported records",
    });
    const actualCount = Object.keys(normalized).length;
    if (actualCount !== Number(finalSpec.count)) {
      throw transferError(
        "IMPORT_COUNT_MISMATCH",
        `Imported record count is ${actualCount}, but the final count says ${finalSpec.count}.`,
        { status: 409, details: { actual: actualCount, expected: Number(finalSpec.count) } },
      );
    }
    const actualHash = recordsHash(normalized);
    if (actualHash !== finalSpec.hash) {
      throw transferError(
        "IMPORT_HASH_MISMATCH",
        "Imported records do not match the final record hash.",
        { status: 409, details: { actual: actualHash, expected: finalSpec.hash } },
      );
    }

    const changes = {};
    for (const key of existingStagingKeys(state, transferId)) changes[key] = null;
    if (!partAlreadyStaged) changes[partKey] = null;
    for (const key of Object.keys(state)) {
      if (IMPORT_AMBIENT_RECORD_KEYS.has(key) && !(key in normalized)) {
        changes[key] = null;
      } else if (isKeptRecordKey(key)) {
        const updated = expectedKeptAfterImport(key, state[key], normalized);
        if (updated !== state[key]) changes[key] = updated;
      }
    }
    // Kept records already in the Center win on collision. Incoming kept
    // records are added only if missing.
    for (const [key, value] of Object.entries(normalized)) {
      if (isKeptRecordKey(key) && key in state) continue;
      changes[key] = value;
    }
    return {
      changes,
      keys: [],
      commands: [],
      result: {
        imported: true,
        transferId,
        format,
        count: actualCount,
        hash: actualHash,
        parts,
      },
    };
  }

  function abortPlan(state, event) {
    assertNoEventId(event, "Record import abort");
    const transferId = validateTransferId(event?.transferId);
    const keys = existingStagingKeys(state, transferId);
    const changes = {};
    for (const key of keys) changes[key] = null;
    return {
      changes,
      keys: [],
      commands: [],
      result: { aborted: keys.length > 0, removed: keys.length, transferId },
    };
  }

  return {
    "records.export": exportPlan,
    "records.clear": clearPlan,
    "records.import": importPlan,
    "records.import.abort": abortPlan,
  };
}

function signHeaders(secret, rawBody, ts) {
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  return { "x-cc-ts": String(ts), "x-cc-sig": sig };
}

export function createRecordDoor({
  url,
  secret,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  clock = () => Math.floor(Date.now() / 1000),
} = {}) {
  if (!url || typeof url !== "string") {
    throw new TypeError("createRecordDoor needs a Center url");
  }
  if (!secret || typeof secret !== "string") {
    throw new TypeError("createRecordDoor needs the Center secret");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("createRecordDoor needs fetch");
  const base = url.replace(/\/+$/, "");

  async function post(path, payload) {
    const raw = JSON.stringify(payload);
    const ts = Number(clock());
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...signHeaders(secret, raw, ts) },
        body: raw,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
      throw transferError(
        timeout ? "CENTER_TIMEOUT" : "CENTER_UNAVAILABLE",
        timeout ? "Center request timed out" : "Center is unreachable",
        { status: timeout ? 504 : 503 },
      );
    }
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      throw transferError(
        (body && typeof body === "object" && body.code) || `CENTER_HTTP_${response.status}`,
        (body && typeof body === "object" && body.error) ||
          `Center returned HTTP ${response.status}`,
        { status: response.status },
      );
    }
    if (!isPlainObject(body) || body.ok !== true) {
      throw transferError("CENTER_BAD_RESPONSE", "Center returned an unexpected reply", {
        status: 502,
      });
    }
    return body.result;
  }

  return {
    submitRaw(event) {
      if (!isPlainObject(event)) {
        throw new TypeError("submitRaw needs an event object");
      }
      if (event.type === "records.clear") {
        throw transferError(
          "RECORDS_CLEAR_INTERNAL_ONLY",
          "Record clear is internal to the Center and cannot be sent through a record door.",
          { status: 403 },
        );
      }
      return post("/submit", { event });
    },
    ask(name, args = {}) {
      return post("/ask", { name, args });
    },
    changes(since = 0) {
      return post("/changes", { since }).then((result) => result ?? {});
    },
  };
}

function validateExportResult(result, { allowLiveCalls = false } = {}) {
  if (!isPlainObject(result) || !isPlainObject(result.records)) {
    throw transferError("VERIFY_FAILED", "Center export did not contain a record set.", {
      status: 502,
    });
  }
  if (result.format !== RECORD_TRANSFER_FORMAT) {
    throw transferError("VERIFY_FAILED", "Center export used an unknown record format.", {
      status: 502,
    });
  }
  const normalized = normalizeRecords(result.records, {
    maxRecords: 1000000,
    label: "Exported records",
    allowLiveCalls,
  });
  const expectedCount = Number(result.count);
  const actualCount = Object.keys(normalized).length;
  if (actualCount !== expectedCount) {
    throw transferError(
      "VERIFY_FAILED",
      `Center export count ${expectedCount} does not match its ${actualCount} records.`,
      { status: 502, details: { expected: expectedCount, actual: actualCount } },
    );
  }
  const actualHash = recordsHash(normalized);
  if (actualHash !== result.hash) {
    throw transferError(
      "VERIFY_FAILED",
      "Center export hash does not match its records.",
      { status: 502, details: { expected: result.hash, actual: actualHash } },
    );
  }
  return normalized;
}

export async function exportRecordsFromDoor(door, { allowLiveCalls = false } = {}) {
  const response = await door.submitRaw({ type: "records.export" });
  const planResult = response?.result;
  const records = validateExportResult(planResult, { allowLiveCalls });
  const normalized = normalizeRecords(records, {
    maxRecords: 1000000,
    label: "Exported records",
    allowLiveCalls,
  });
  const summary = summarizeRecordSet(normalized);
  return {
    ...summary,
    records: normalized,
    version: Number.isFinite(Number(response?.version)) ? Number(response.version) : null,
  };
}

export async function abortRecordsImport(door, transferId) {
  const id = validateTransferId(transferId);
  const response = await door.submitRaw({ type: "records.import.abort", transferId: id });
  return response?.result ?? { aborted: false, removed: 0, transferId: id };
}

export async function importRecordsThroughDoor(
  door,
  records,
  { partSize = 100, transferId = null, maxRecords = 100000 } = {},
) {
  const normalized = normalizeRecords(records, { maxRecords, label: "Import records" });
  const summary = summarizeRecordSet(normalized);
  const sourceImported = importedRecordSet(normalized);
  const sourceImportedSummary = summarizeRecordSet(sourceImported);
  const before = await exportRecordsFromDoor(door);
  const beforeBlocking = importBlockingRecords(before.records);
  const beforeImported = importedRecordSet(before.records);
  const beforeImportedSummary = summarizeRecordSet(beforeImported);

  if (Object.keys(beforeBlocking).length > 0) {
    if (
      beforeImportedSummary.count === sourceImportedSummary.count &&
      beforeImportedSummary.hash === sourceImportedSummary.hash &&
      canonicalJson(beforeImported) === canonicalJson(sourceImported)
    ) {
      return {
        ok: true,
        changed: false,
        alreadyImported: true,
        ...summary,
        version: before.version,
      };
    }
    const blocking = importBlockingRecords(before.records);
    const blockingCount = Object.keys(blocking).length;
    if (blockingCount > 0) {
      const marker = before.records.changeover;
      if (!isPlainObject(marker) || !Number.isFinite(Number(marker.asOf))) {
        throw transferError(
          "TARGET_NOT_EMPTY",
          `The Center already holds ${blockingCount} record(s) with no changeover marker. Import runs once into an empty Center.`,
          { status: 409, details: { count: blockingCount } },
        );
      }
      const diff = diffSummary(blocking, normalized);
      throw transferError(
        "TARGET_DIFFERS",
        "The Center already holds different records. Import runs once into an empty Center.",
        { status: 409, details: diff },
      );
    }
  }

  const keys = Object.keys(normalized).sort();
  const size = Number(partSize);
  if (!Number.isInteger(size) || size < 1) {
    throw transferError("BAD_PART_SIZE", "Import part size must be a positive whole number.");
  }
  const parts = Math.max(1, Math.ceil(keys.length / size));
  if (parts > MAX_PARTS) {
    throw transferError("IMPORT_TOO_MANY_PARTS", `Import would need ${parts} parts; the limit is ${MAX_PARTS}.`);
  }
  const id = transferId === null || transferId === undefined
    ? `imp_${crypto.randomUUID()}`
    : validateTransferId(transferId);
  let lastVersion = null;
  try {
    for (let part = 0; part < parts; part += 1) {
      const chunk = {};
      for (const key of keys.slice(part * size, (part + 1) * size)) {
        chunk[key] = normalized[key];
      }
      const event = {
        type: "records.import",
        transferId: id,
        part,
        parts,
        format: RECORD_TRANSFER_FORMAT,
        records: chunk,
      };
      if (part === parts - 1) event.final = { count: summary.count, hash: summary.hash };
      const response = await door.submitRaw(event);
      if (Number.isFinite(Number(response?.version))) lastVersion = Number(response.version);
      if (part === parts - 1 && response?.result?.imported !== true) {
        throw transferError("IMPORT_FAILED", "Center did not confirm the final import part.", {
          status: 502,
        });
      }
    }
  } catch (error) {
    try {
      await abortRecordsImport(door, id);
    } catch {
      // Keep the original failure; a later run can resume or abort by id.
    }
    throw error;
  }

  const after = await exportRecordsFromDoor(door);
  const afterImported = importedRecordSet(after.records);
  const afterImportedSummary = summarizeRecordSet(afterImported);
  if (
    afterImportedSummary.count !== sourceImportedSummary.count ||
    afterImportedSummary.hash !== sourceImportedSummary.hash ||
    canonicalJson(afterImported) !== canonicalJson(sourceImported)
  ) {
    throw transferError("VERIFY_FAILED", "Hosted Center records do not match the imported records.", {
      status: 502,
      details: {
        expected: sourceImportedSummary,
        actual: afterImportedSummary,
      },
    });
  }
  const beforeKept = keptRecordSet(before.records);
  const afterKept = keptRecordSet(after.records);
  const sourceKept = keptRecordSet(normalized);
  for (const [key, value] of Object.entries(beforeKept)) {
    const expectedValue = expectedKeptAfterImport(key, value, normalized);
    if (!(key in afterKept) || canonicalJson(afterKept[key]) !== canonicalJson(expectedValue)) {
      throw transferError("VERIFY_FAILED", `Hosted Center changed kept record ${key} during import.`, {
        status: 502,
      });
    }
  }
  for (const [key, value] of Object.entries(sourceKept)) {
    if (key in beforeKept) continue;
    if (!(key in afterKept) || canonicalJson(afterKept[key]) !== canonicalJson(value)) {
      throw transferError("VERIFY_FAILED", `Hosted Center did not keep imported record ${key}.`, {
        status: 502,
      });
    }
  }
  return {
    ok: true,
    changed: true,
    alreadyImported: false,
    ...summary,
    parts,
    transferId: id,
    version: after.version ?? lastVersion,
  };
}
