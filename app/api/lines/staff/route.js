import crypto from "node:crypto";
import {
  accessDeniedResponse,
  accessTokenFromRequest,
  crossOriginError,
  errorJson,
  jsonResponse,
  readJsonBodyOrError,
  resolveRequestAccess,
} from "../../../../lib/access-http.mjs";
import { personLoginEnabled } from "../../../../lib/access.mjs";
import { pageAccess, requireAction, withViewer } from "../../../../lib/viewer.mjs";
import { verifyUserSessionToken } from "../../../../lib/operator-gate.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { applyPersonChange, ensurePeopleReady, touchSessionFor } from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function staffKey(staffId) {
  return `staff_${crypto.createHash("sha256").update(String(staffId)).digest("hex").slice(0, 16)}`;
}

function publicView(data) {
  return {
    people: (data.people ?? []).map((person) => ({
      key: staffKey(person.staff_id),
      name: person.name,
      line_ids: person.line_ids,
    })),
    lines: (data.lines ?? []).map((line) => ({ id: line.id, name: line.name })),
  };
}

async function pageLinesAccess(request) {
  const token = accessTokenFromRequest(request);
  if (token) {
    const verified = verifyUserSessionToken(token, process.env, Date.now());
    if (verified.ok) return { sessionId: verified.sessionId };
    if (personLoginEnabled()) return errorJson(401, "SIGNED_OUT", "Sign in to continue.");
  }
  return pageAccess(request);
}

async function loadStaff(access) {
  const app = await ensureApp();
  return app.ask("lineStaff", { ...access, questionAction: "lines:manage" });
}

export async function GET(request) {
  const access = await pageLinesAccess(request);
  if (access instanceof Response) return access;
  try {
    await ensurePeopleReady();
    const data = await loadStaff(access);
    return jsonResponse({ ok: true, ...publicView(data) });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    const message =
      status === 403
        ? "You do not have permission to change who answers which line."
        : error?.message || "Request failed";
    return errorJson(status, error?.code || "FORBIDDEN", message);
  }
}

export async function POST(request) {
  const cross = crossOriginError(request);
  if (cross) return cross;
  const now = Date.now();
  await ensurePeopleReady();
  const auth = await resolveRequestAccess(request, now);
  if (!auth.ok) return errorJson(auth.status, auth.code, auth.message);
  const actor = {
    kind: "person",
    person: auth.person,
    session: auth.session,
    staff: auth.staff,
    permissions: auth.permissions,
    role_name: auth.role_name,
  };
  const blocked = requireAction(actor, "lines:manage");
  if (blocked) return errorJson(403, "FORBIDDEN", "You do not have permission to change who answers which line.");
  const denied = accessDeniedResponse(
    auth.person,
    auth.session,
    "lines:manage",
    now,
    auth.staff,
    auth.permissions,
  );
  if (denied) return denied;
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const updates = Array.isArray(body.updates) ? body.updates : [];
  if (updates.length === 0) {
    return errorJson(400, "LINES_REQUIRED", "Choose who answers each line.");
  }
  const app = await ensureApp();
  let current;
  try {
    current = await app.ask("lineStaff", {
      session_id: auth.session.id,
      questionAction: "lines:manage",
    });
  } catch (error) {
    return errorJson(Number.isInteger(error?.status) ? error.status : 403, error?.code || "FORBIDDEN", error?.message || "You do not have permission to change who answers which line.");
  }
  const byKey = new Map((current.people ?? []).map((person) => [staffKey(person.staff_id), person]));
  const mapped = [];
  for (const update of updates) {
    const person = byKey.get(String(update?.key ?? ""));
    if (!person) return errorJson(404, "NOT_FOUND", "That person was not found.");
    if (!Array.isArray(update?.line_ids)) {
      return errorJson(400, "LINES_REQUIRED", "Choose who answers each line.");
    }
    if (update?.started_line_ids !== undefined && !Array.isArray(update.started_line_ids)) {
      return errorJson(400, "LINES_REQUIRED", "Choose who answers each line.");
    }
    mapped.push({
      staff_id: person.staff_id,
      line_ids: update.line_ids.map(String),
      ...(update?.started_line_ids !== undefined
        ? { started_line_ids: update.started_line_ids.map(String) }
        : {}),
    });
  }
  const event = withViewer(actor, {
    session_id: auth.session.id,
    type: "lines.staffChanged",
    updates: mapped,
  });
  const turn = await applyPersonChange(event);
  const result = turn?.result;
  if (!result?.ok) {
    const known = {
      lines_required: [400, "LINES_REQUIRED", "Choose who answers each line."],
      line_not_found: [400, "LINE_NOT_FOUND", "That line was not found."],
      not_found: [404, "NOT_FOUND", "That person was not found."],
      profile_not_found: [400, "PROFILE_NOT_FOUND", "That staff profile was not found."],
      changed: [409, "CHANGE_STALE", "Someone else changed this. Load it again."],
    };
    const [status, code, message] = result?.denied
      ? [403, "FORBIDDEN", "You do not have permission to change who answers which line."]
      : known[result?.error] || [400, "CHANGE_FAILED", "Could not save who answers which line. Try again."];
    return errorJson(status, code, message);
  }
  await touchSessionFor(auth.session.id, false).catch(() => {});
  const fresh = await app
    .ask("lineStaff", { session_id: auth.session.id, questionAction: "lines:manage" })
    .catch(() => current);
  return jsonResponse({ ok: true, ...publicView(fresh) });
}
