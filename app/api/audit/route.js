import { requireViewer, requireAction, json, errorResponse } from "../../../lib/viewer.mjs";
import { listAuditPage } from "../../../lib/auth.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import { logger } from "../../../lib/logger.mjs";
import {
  ACTIVITY_TYPES,
  actionsForType,
  listAuditPersonIds,
  personChoices,
  personNamesFor,
  personRecordIdsFor,
  recordingCallIdsFor,
  recordingIdsFor,
  shapeAuditEntry,
} from "../../../lib/activity.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ISO_MOMENT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

// Exact ISO time with a zone. Returns the same moment as a UTC ISO string, or
// null when the text is not a real calendar time.
function parseMoment(value) {
  const match = ISO_MOMENT_RE.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const dayCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    dayCheck.getUTCFullYear() !== year ||
    dayCheck.getUTCMonth() !== month - 1 ||
    dayCheck.getUTCDate() !== day
  ) {
    return null;
  }
  const millis = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  let offsetMinutes = 0;
  if (match[8] !== "Z") {
    const offH = Number(match[10]);
    const offM = Number(match[11]);
    if (offH > 23 || offM > 59) return null;
    offsetMinutes = (match[9] === "+" ? 1 : -1) * (offH * 60 + offM);
  }
  const ms =
    Date.UTC(year, month - 1, day, hour, minute, second, millis) -
    offsetMinutes * 60000;
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function invalid(message) {
  return json({ error: message, code: "INVALID_FILTER" }, 400);
}

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "audit:read");
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const person = (url.searchParams.get("person") || "").trim() || null;
    const type = (url.searchParams.get("type") || "").trim() || null;
    const from = (url.searchParams.get("from") || "").trim() || null;
    const to = (url.searchParams.get("to") || "").trim() || null;
    const cursorRaw = (url.searchParams.get("cursor") || "").trim();
    const fromMoment = from ? parseMoment(from) : null;
    if (from && !fromMoment) return invalid("from must be an ISO time with a zone.");
    const toMoment = to ? parseMoment(to) : null;
    if (to && !toMoment) return invalid("to must be an ISO time with a zone.");
    if (fromMoment && toMoment && fromMoment >= toMoment) {
      return invalid("from must be before to.");
    }
    let cursor = null;
    if (cursorRaw) {
      if (!/^\d+$/.test(cursorRaw)) return invalid("cursor must be an audit entry id.");
      cursor = Number(cursorRaw);
    }
    const actions = type ? actionsForType(type) : null;
    const firstPage = cursor === null;
    const [page, personIds] = await Promise.all([
      listAuditPage({
        person,
        actions,
        from: fromMoment,
        to: toMoment,
        cursor,
        limit: 50,
      }),
      firstPage ? listAuditPersonIds() : Promise.resolve([]),
    ]);
    const app = await ensureApp();
    const ids = [
      ...new Set([...personRecordIdsFor(page.entries), ...(firstPage ? personIds : [])]),
    ];
    const access =
      viewer?.kind === "person" && viewer?.session?.id
        ? { sessionId: viewer.session.id }
        : { viewer };
    let names = new Map();
    try {
      names = await personNamesFor(ids, {
        ask: (name, args) => app.ask(name, args),
        access,
      });
    } catch (error) {
      logger.warn("audit_person_names_failed", {
        code: error?.code ?? null,
        status: error?.status ?? null,
      });
    }
    let recordingCalls = new Map();
    try {
      recordingCalls = await recordingCallIdsFor(recordingIdsFor(page.entries));
    } catch (error) {
      logger.warn("audit_call_ids_failed", {
        code: error?.code ?? null,
        status: error?.status ?? null,
      });
    }
    return json({
      entries: page.entries.map((row) => shapeAuditEntry(row, names, recordingCalls)),
      nextCursor: page.nextCursor,
      ...(firstPage ? { people: personChoices(personIds, names) } : {}),
      types: [...ACTIVITY_TYPES],
    });
  } catch (error) {
    return errorResponse(error);
  }
}
