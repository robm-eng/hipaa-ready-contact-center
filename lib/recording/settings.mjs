// Recording settings: the single-row configuration (off by default), the
// storage config shape, transcript engine list and shared helpers.
//
// Docs used (copied under ../docs):
// - recording-start.md: max_length max 43200 s.
// - storing-call-recordings.md / create-a-custom-storage-credential.md /
//   authentication.md: custom s3-generic bucket; the S3 access key id is the
//   Telnyx API key and the secret is ignored. Bucket, region, endpoint and
//   login are all required before recording can be turned on.
// - create-a-custom-storage-credential.md: the storage setting belongs to the
//   voice app connection_id (GET /custom_storage_credentials/{connection_id},
//   CredentialsResponse data.backend and data.configuration.bucket; backend
//   enum gcs|s3|s3-generic|azure). Without an s3-generic setting naming our
//   bucket the audio would stay at Telnyx, so switching recording ON checks
//   it first and refuses with a plain sentence.
// - transcribe-speech-to-text.md / p-models.md: engine list comes from
//   ./transcribe-telnyx.mjs, the one file that knows the engine names.
import { sql } from "../db.mjs";
import { writeAudit } from "../auth.mjs";
import { logger } from "../logger.mjs";
import { createTelnyxClient } from "../telnyx-client.mjs";
import { defaultEnv } from "../env-default.mjs";
import { createRecordingStorage } from "./storage.mjs";
import { DEFAULT_ENGINE, TRANSCRIPTION_ENGINES } from "./transcribe-telnyx.mjs";

const STORAGE_SETTING_MISSING =
  "Recording isn't set up on this system yet. Tell the person who installed this system.";
const STORAGE_SETTING_UNCHECKED =
  "The phone system could not be checked just now. Try again.";
const STORAGE_SETTING_TIMEOUT_MS = 10_000;

const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_NOTICE_TEXT = "This call may be recorded for quality and service.";
export const TRANSCRIBE_DEFAULT_MODEL = DEFAULT_ENGINE;

export function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

export function recordingExpiresAt(retentionDays, fromMs = Date.now()) {
  const days = Number(retentionDays ?? 0);
  const keep = Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS;
  const from = Number.isFinite(Number(fromMs)) ? Number(fromMs) : Date.now();
  return new Date(from + keep * 86400 * 1000).toISOString();
}

export function recordingConfig(env = defaultEnv()) {
  const bucket = String(env.CC_RECORDING_BUCKET ?? "").trim();
  const region = String(env.CC_RECORDING_REGION ?? "").trim();
  const endpoint = String(env.CC_RECORDING_ENDPOINT ?? "").trim();
  return {
    bucket,
    region,
    endpoint,
    accessKey: String(env.TELNYX_API_KEY ?? "").trim(),
    secretKey: "",
    bucketConfigured: Boolean(bucket),
    regionConfigured: Boolean(region),
    endpointConfigured: Boolean(endpoint),
  };
}

let storageFactoryOverride = null;

export function setRecordingStorageFactoryForTests(factory) {
  storageFactoryOverride = typeof factory === "function" ? factory : null;
}

// Test-only seam for suites that cover recording behaviour other than the
// Telnyx storage-setting on-switch check (which has its own suite).
let storageSettingCheckOverride = null;

export function setRecordingStorageSettingCheckForTests(check) {
  storageSettingCheckOverride = typeof check === "function" ? check : null;
}

export async function recordingStorage({ env = defaultEnv(), storage = null, fetchImpl } = {}) {
  if (storage) return storage;
  const config = recordingConfig(env);
  if (storageFactoryOverride) {
    return storageFactoryOverride({
      bucket: config.bucket,
      region: config.region,
      endpoint: config.endpoint || undefined,
      accessKey: config.accessKey,
      secretKey: config.secretKey,
      fetch: fetchImpl ?? fetch,
    });
  }
  if (!config.bucket || !config.region || !config.endpoint || !config.accessKey) return null;
  return createRecordingStorage({
    bucket: config.bucket,
    region: config.region,
    endpoint: config.endpoint,
    accessKey: config.accessKey,
    secretKey: config.secretKey,
    fetch: fetchImpl ?? fetch,
  });
}

// ---------------------------------------------------------------------------
// Settings (single row id='main', off by default)
// ---------------------------------------------------------------------------
function engineChoices(engines = TRANSCRIPTION_ENGINES) {
  const list = Array.isArray(engines) && engines.length ? engines : TRANSCRIPTION_ENGINES;
  return list.map((item) => {
    if (item && typeof item === "object") {
      const id = String(item.id ?? "").trim();
      return { id, name: String(item.name ?? id).trim() || id };
    }
    const id = String(item ?? "").trim();
    return { id, name: id };
  }).filter((item) => item.id);
}

export function shapeRecordingSettings(row, env = defaultEnv(), engines = TRANSCRIPTION_ENGINES) {
  const config = recordingConfig(env);
  const engineList = engineChoices(engines);
  const engineIds = engineList.map((item) => item.id);
  const savedEngine = String(row?.transcribe_engine ?? "").trim();
  return {
    recordCalls: Boolean(Number(row?.record_calls ?? 0)),
    noticeEnabled: Boolean(Number(row?.notice_enabled ?? 0)),
    noticeText: String(row?.notice_text || DEFAULT_NOTICE_TEXT),
    transcriptsEnabled: Boolean(Number(row?.transcripts_enabled ?? 0)),
    transcribeEngine: engineIds.includes(savedEngine)
      ? savedEngine
      : engineIds.includes(TRANSCRIBE_DEFAULT_MODEL)
        ? TRANSCRIBE_DEFAULT_MODEL
        : engineIds[0],
    transcribeEngines: engineList,
    retentionDays: Math.min(365, Math.max(1, Number(row?.retention_days ?? DEFAULT_RETENTION_DAYS) || DEFAULT_RETENTION_DAYS)),
    bucketConfigured: config.bucketConfigured,
    regionConfigured: config.regionConfigured,
    endpointConfigured: config.endpointConfigured,
    loginConfigured: Boolean(config.accessKey),
    canRecord: Boolean(
      config.bucketConfigured && config.regionConfigured && config.endpointConfigured && config.accessKey,
    ),
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by ?? null,
  };
}

export async function getRecordingSettings(env = defaultEnv()) {
  const rows = await sql("select * from recording_settings where id = $1", ["main"]);
  const settings = shapeRecordingSettings(rows[0] ?? null, env, TRANSCRIPTION_ENGINES);
  if (!settings.canRecord) {
    logger.warn("recording_not_setup", {
      bucket: settings.bucketConfigured,
      region: settings.regionConfigured,
      endpoint: settings.endpointConfigured,
      login: settings.loginConfigured,
    });
  }
  return settings;
}

// The connection id the app already uses for its calls: the same sources as
// runtime startup (telnyx_settings.connection_id, then TELNYX_CONNECTION_ID).
async function recordingConnectionId(env) {
  let saved = "";
  try {
    const rows = await sql("select connection_id from telnyx_settings where id = $1", ["main"]);
    saved = String(rows[0]?.connection_id ?? "").trim();
  } catch {
    saved = "";
  }
  return saved || String(env.TELNYX_CONNECTION_ID ?? "").trim();
}

// docs/create-a-custom-storage-credential.md: GET the storage setting for our
// voice app (never called during a call, only when an admin switches ON).
// The GET answer is projected in telnyx-client.mjs to backend and bucket only;
// no key or credential is read, logged, stored or returned.
async function verifyRecordingStorageSetting(env, { client = null } = {}) {
  if (typeof storageSettingCheckOverride === "function") {
    const result = await storageSettingCheckOverride({ env });
    if (result === true || result === undefined) return;
    if (result && result.ok === true) return;
    if (result && result.ok === false && result.unchecked) {
      throw httpError(STORAGE_SETTING_UNCHECKED, 409, "RECORDING_STORAGE_CHECK_FAILED");
    }
    throw httpError(STORAGE_SETTING_MISSING, 409, "RECORDING_STORAGE_MISSING");
  }
  const config = recordingConfig(env);
  const connectionId = await recordingConnectionId(env);
  if (!connectionId) {
    throw httpError(STORAGE_SETTING_UNCHECKED, 409, "RECORDING_STORAGE_CHECK_FAILED");
  }
  let active = client;
  if (!active) {
    try {
      active = createTelnyxClient({ env });
    } catch {
      throw httpError(STORAGE_SETTING_UNCHECKED, 409, "RECORDING_STORAGE_CHECK_FAILED");
    }
  }
  if (typeof active.getCustomStorageCredentials !== "function") {
    throw httpError(STORAGE_SETTING_UNCHECKED, 409, "RECORDING_STORAGE_CHECK_FAILED");
  }
  let response;
  try {
    response = await active.getCustomStorageCredentials(connectionId, {
      timeoutMs: STORAGE_SETTING_TIMEOUT_MS,
    });
  } catch (error) {
    if (error?.status === 404) {
      throw httpError(STORAGE_SETTING_MISSING, 409, "RECORDING_STORAGE_MISSING");
    }
    logger.warn("recording_storage_check_failed", {
      status: error?.status ?? 0,
      code: error?.code ?? null,
    });
    throw httpError(STORAGE_SETTING_UNCHECKED, 409, "RECORDING_STORAGE_CHECK_FAILED");
  }
  const data = response?.data && typeof response.data === "object" ? response.data : null;
  const configuration =
    data?.configuration && typeof data.configuration === "object" ? data.configuration : null;
  const backend = data?.backend ?? configuration?.backend ?? null;
  const bucket = configuration?.bucket ?? data?.bucket ?? null;
  if (backend !== "s3-generic" || !config.bucket || String(bucket ?? "") !== config.bucket) {
    throw httpError(STORAGE_SETTING_MISSING, 409, "RECORDING_STORAGE_MISSING");
  }
}

function parseBool(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true" || value === "on") return true;
  if (value === 0 || value === "0" || value === "false" || value === "off" || value === "") return false;
  throw httpError("Expected a yes or no setting.", 400, "RECORDING_SETTING_INVALID");
}

export async function saveRecordingSettings(patch = {}, { actor = null, env = defaultEnv() } = {}) {
  const current = await getRecordingSettings(env);
  const recordCalls = parseBool(patch.recordCalls, current.recordCalls);
  const noticeEnabled = parseBool(patch.noticeEnabled, current.noticeEnabled);
  const transcriptsEnabled = parseBool(patch.transcriptsEnabled, current.transcriptsEnabled);
  const engineIds = current.transcribeEngines.map((item) => item.id);
  let transcribeEngine = current.transcribeEngine;
  if (patch.transcribeEngine !== undefined) {
    const wanted = String(patch.transcribeEngine ?? "").trim();
    if (!engineIds.includes(wanted)) {
      throw httpError("Choose one of the available transcript engines.", 400, "RECORDING_TRANSCRIBE_ENGINE_INVALID");
    }
    transcribeEngine = wanted;
  }
  let retentionDays = current.retentionDays;
  if (patch.retentionDays !== undefined) {
    const parsed = Number(patch.retentionDays);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 365) {
      throw httpError("Keep recordings for 1 to 365 days.", 400, "RECORDING_RETENTION_INVALID");
    }
    retentionDays = Math.round(parsed);
  }
  let noticeText = current.noticeText;
  if (patch.noticeText !== undefined) {
    noticeText = String(patch.noticeText ?? "").trim();
    if (noticeText.length > 400) {
      throw httpError("Caller notice wording is too long.", 400, "RECORDING_NOTICE_TOO_LONG");
    }
  }
  if (!noticeText) noticeText = DEFAULT_NOTICE_TEXT;
  if (recordCalls && !current.bucketConfigured) {
    throw httpError(STORAGE_SETTING_MISSING, 409, "RECORDING_BUCKET_MISSING");
  }
  if (recordCalls && !current.regionConfigured) {
    throw httpError(STORAGE_SETTING_MISSING, 409, "RECORDING_REGION_MISSING");
  }
  if (recordCalls && !current.endpointConfigured) {
    throw httpError(STORAGE_SETTING_MISSING, 409, "RECORDING_ENDPOINT_MISSING");
  }
  if (recordCalls && !current.loginConfigured) {
    throw httpError(STORAGE_SETTING_MISSING, 409, "RECORDING_LOGIN_MISSING");
  }
  // Only when switching ON (off -> on); never on a call path or for other
  // setting changes. Telnyx must have an s3-generic setting naming our bucket.
  if (!current.recordCalls && recordCalls) {
    await verifyRecordingStorageSetting(env);
  }
  const now = new Date().toISOString();
  const rows = await sql(
    `insert into recording_settings (
       id, record_calls, notice_enabled, notice_text, transcripts_enabled,
       transcribe_engine, retention_days, updated_at, updated_by
     ) values ('main', $1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (id) do update set
       record_calls = excluded.record_calls,
       notice_enabled = excluded.notice_enabled,
       notice_text = excluded.notice_text,
       transcripts_enabled = excluded.transcripts_enabled,
       transcribe_engine = excluded.transcribe_engine,
       retention_days = excluded.retention_days,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by
     returning *`,
    [
      recordCalls ? 1 : 0,
      noticeEnabled ? 1 : 0,
      noticeText,
      transcriptsEnabled ? 1 : 0,
      transcribeEngine,
      retentionDays,
      now,
      actor?.id ?? null,
    ],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "recording.settings",
    resource: "main",
    detail: `Recording settings updated (record=${recordCalls ? "on" : "off"}, notice=${noticeEnabled ? "on" : "off"}, transcripts=${transcriptsEnabled ? "on" : "off"}, engine=${transcribeEngine}, keep=${retentionDays}d)`,
  }).catch(() => {});
  return shapeRecordingSettings(rows[0], env, current.transcribeEngines);
}
