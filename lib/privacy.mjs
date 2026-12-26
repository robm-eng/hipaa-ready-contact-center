import { getRecordingSettings } from "./recording/settings.mjs";
import { cleanSupportContact } from "./phone-system.mjs";

const DEFAULT_RETENTION_DAYS = 30;

// Unknown is never reported as "off": if the settings cannot be read, staff
// must assume calls may be recorded.
export const RECORDING_SUMMARY_UNKNOWN = Object.freeze({
  known: false,
  recordCalls: false,
  transcriptsEnabled: false,
  retentionDays: DEFAULT_RETENTION_DAYS,
  noticeEnabled: false,
  canRecord: false,
});

export function recordingSummaryFrom(settings) {
  const days = Number(settings?.retentionDays);
  return {
    known: true,
    recordCalls: Boolean(settings?.recordCalls),
    transcriptsEnabled: Boolean(settings?.transcriptsEnabled),
    retentionDays:
      Number.isFinite(days) && days > 0 ? Math.round(days) : DEFAULT_RETENTION_DAYS,
    noticeEnabled: Boolean(settings?.noticeEnabled),
    canRecord: Boolean(settings?.canRecord),
  };
}

export async function privacySummary(options = {}) {
  const read = options.read ?? getRecordingSettings;
  const rawContact =
    options.contact !== undefined ? options.contact : process.env.CC_SUPPORT_CONTACT;
  let recordingSummary;
  try {
    recordingSummary = recordingSummaryFrom(await read());
  } catch {
    recordingSummary = { ...RECORDING_SUMMARY_UNKNOWN };
  }
  return {
    recordingSummary,
    supportContact: cleanSupportContact(rawContact) || null,
  };
}
