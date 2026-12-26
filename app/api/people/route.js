import {
  accessDeniedResponse,
  accessTokenFromRequest,
  crossOriginError,
  errorJson,
  jsonResponse,
  publicPeople,
  readJsonBodyOrError,
  resolveRequestAccess,
} from "../../../lib/access-http.mjs";
import { hashNewPassword } from "../../../lib/auth.mjs";
import { pageAccess, requireAction, withViewer } from "../../../lib/viewer.mjs";
import { verifyUserSessionToken } from "../../../lib/operator-gate.mjs";
import { personLoginEnabled } from "../../../lib/access.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import {
  applyPersonChange,
  ensurePeopleReady,
  newTempPassword,
  touchSessionFor,
} from "../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PERSON_ERRORS = {
  invalid_username: [
    400,
    "INVALID_USERNAME",
    "Username must be 2 to 40 characters: lowercase letters, numbers, dots, dashes, or underscores.",
  ],
  username_taken: [409, "USERNAME_TAKEN", "That username is already in use."],
  id_taken: [409, "ID_TAKEN", "That person id is already in use."],
  invalid_role: [400, "INVALID_ROLE", "Choose a role."],
  role_required: [400, "ROLE_REQUIRED", "Choose a role for this person."],
  staff_id_required: [400, "STAFF_LINK_REQUIRED", "Agents need a staff profile."],
  profile_required: [400, "PROFILE_REQUIRED", "Agents need a staff profile."],
  profile_taken: [409, "PROFILE_TAKEN", "That staff profile already has a login."],
  profile_not_found: [400, "PROFILE_NOT_FOUND", "That staff profile was not found."],
  lines_required: [400, "LINES_REQUIRED", "Choose at least one line."],
  line_not_found: [400, "LINE_NOT_FOUND", "That line was not found."],
  invalid_credential: [500, "INVALID_CREDENTIAL", "Could not save the password. Try again."],
  not_found: [404, "NOT_FOUND", "That person was not found."],
  already_removed: [409, "ALREADY_REMOVED", "That person is already removed."],
  already_active: [409, "ALREADY_ACTIVE", "That person already has access."],
  self_change_forbidden: [409, "SELF_CHANGE_FORBIDDEN", "Ask another admin to change your own access."],
  changed: [409, "CHANGE_STALE", "That person changed. Reload and try again."],
  last_admin: [409, "LAST_ADMIN", "At least one admin must stay."],
  forbidden: [403, "FORBIDDEN", "You do not have permission to manage people."],
  signed_out: [401, "ACCESS_ENDED", "Access ended. Your access was removed."],
  unknown_change: [400, "UNKNOWN_CHANGE", "Unknown change."],
};

const DENIED_ERRORS = {
  role: [403, "FORBIDDEN", "You do not have permission to manage people."],
  signed_out: [401, "ACCESS_ENDED", "Access ended. Your access was removed."],
  revoked: [401, "SESSION_REVOKED", "Access reset. Sign in again."],
  expired: [401, "SESSION_EXPIRED", "Your session ended. Sign in again."],
  must_change_password: [403, "PASSWORD_CHANGE_REQUIRED", "Choose a new password first."],
  locked: [401, "SESSION_LOCKED", "Screen is locked. Enter your password to unlock."],
  changed: [409, "CHANGE_STALE", "That person changed. Reload and try again."],
  staff_link_required: [403, "STAFF_LINK_REQUIRED", "This sign-in has no staff link."],
  not_own: [403, "FORBIDDEN", "Cannot act as another staff member."],
  internal_only: [403, "FORBIDDEN", "You do not have permission to do that."],
  no_rule: [403, "FORBIDDEN", "You do not have permission to do that."],
};

function personFailure(error) {
  const [status, code, message] = PERSON_ERRORS[error] || [
    400,
    "CHANGE_FAILED",
    "Could not save the change. Try again.",
  ];
  return errorJson(status, code, message);
}

function personDenied(reason) {
  const [status, code, message] = DENIED_ERRORS[reason] || [
    403,
    "FORBIDDEN",
    "You do not have permission to manage people.",
  ];
  return errorJson(status, code, message);
}

async function pagePeopleAccess(request) {
  const token = accessTokenFromRequest(request);
  if (token) {
    const verified = verifyUserSessionToken(token, process.env, Date.now());
    if (verified.ok) return { sessionId: verified.sessionId };
    if (personLoginEnabled()) return errorJson(401, "SIGNED_OUT", "Sign in to continue.");
  }
  return pageAccess(request);
}

export async function GET(request) {
  const access = await pagePeopleAccess(request);
  if (access instanceof Response) return access;
  try {
    await ensurePeopleReady();
    const app = await ensureApp();
    const result = await app.ask("people", {
      ...access,
      questionAction: "users:manage",
      withProfiles: true,
    });
    return jsonResponse({
      ok: true,
      people: result.people,
      lines: result.lines,
      profiles: result.profiles,
      roles: result.roles,
    });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    const message =
      status === 403
        ? "You do not have permission to manage people."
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
  const blocked = requireAction(actor, "users:manage");
  if (blocked) return errorJson(403, "FORBIDDEN", "You do not have permission to manage people.");
  const denied = accessDeniedResponse(
    auth.person,
    auth.session,
    "users:manage",
    now,
    auth.staff,
    auth.permissions,
  );
  if (denied) return denied;
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  const kind = String(body.kind ?? "").trim();
  const event = withViewer(actor, { session_id: auth.session.id });
  if (body.actor_version !== undefined) event.actor_version = body.actor_version;
  if (body.target_version !== undefined) event.target_version = body.target_version;
  else if (body.person_version !== undefined) event.target_version = body.person_version;
  let tempPassword = null;
  if (kind === "create" || kind === "reset" || kind === "restore") {
    const temp = newTempPassword();
    let cred;
    try {
      cred = hashNewPassword(temp);
    } catch (error) {
      return errorJson(
        400,
        "INVALID_PASSWORD",
        error?.message || "Password must be at least 8 characters.",
      );
    }
    tempPassword = temp;
    event.password_hash = cred.hash;
    event.password_salt = cred.salt;
  }
  const copyProfileFields = () => {
    if (body.profile !== undefined) event.profile = String(body.profile ?? "");
    if (body.takes_calls !== undefined) event.takes_calls = body.takes_calls === true;
    if (body.line_ids !== undefined) {
      event.line_ids = Array.isArray(body.line_ids)
        ? body.line_ids.map((id) => String(id ?? ""))
        : body.line_ids;
    }
    if (body.staff_id !== undefined) event.staff_id = String(body.staff_id ?? "");
    else if (body.profile_id !== undefined) event.staff_id = String(body.profile_id ?? "");
  };
  if (kind === "create") {
    event.type = "access.addPerson";
    if (body.username !== undefined) event.username = String(body.username ?? "");
    if (body.display_name !== undefined) event.display_name = String(body.display_name ?? "");
    if (body.role !== undefined) event.role = String(body.role ?? "");
    copyProfileFields();
  } else if (kind === "reset") {
    event.type = "access.resetPerson";
    event.person_id = typeof body.person_id === "string" ? body.person_id : "";
  } else if (kind === "remove") {
    event.type = "access.removePerson";
    event.person_id = typeof body.person_id === "string" ? body.person_id : "";
  } else if (kind === "role") {
    event.type = "access.setRole";
    event.person_id = typeof body.person_id === "string" ? body.person_id : "";
    event.role = String(body.role ?? "");
    copyProfileFields();
  } else if (kind === "lines") {
    event.type = "access.setRole";
    event.person_id = typeof body.person_id === "string" ? body.person_id : "";
    copyProfileFields();
  } else if (kind === "rename") {
    event.type = "access.renamePerson";
    event.person_id = typeof body.person_id === "string" ? body.person_id : "";
    if (body.username !== undefined) event.username = String(body.username ?? "");
    if (body.display_name !== undefined) event.display_name = String(body.display_name ?? "");
  } else if (kind === "restore") {
    event.type = "access.restorePerson";
    event.person_id = typeof body.person_id === "string" ? body.person_id : "";
    if (body.username !== undefined) event.username = String(body.username ?? "");
    if (body.display_name !== undefined) event.display_name = String(body.display_name ?? "");
    if (body.role !== undefined) event.role = String(body.role ?? "");
    copyProfileFields();
  } else {
    return errorJson(400, "UNKNOWN_CHANGE", "Unknown change.");
  }
  const turn = await applyPersonChange(event);
  const result = turn?.result;
  if (!result?.ok) {
    if (result?.denied) return personDenied(result.reason);
    return personFailure(result?.error);
  }
  await touchSessionFor(auth.session.id, false).catch(() => {});
  const app = await ensureApp();
  const lists = await app
    .ask("staffProfiles", {
      session_id: auth.session.id,
      questionAction: "users:manage",
    })
    .catch(() => ({ lines: [], profiles: [], roles: [] }));
  const reply = {
    ok: true,
    people: publicPeople(result.people),
    lines: lists.lines ?? [],
    profiles: lists.profiles ?? [],
    roles: lists.roles ?? [],
    reset_staff_ids: result.reset_staff_ids ?? [],
    removed_staff_ids: result.removed_staff_ids ?? [],
    dropped_supervision_ids: result.dropped_supervision_ids ?? [],
  };
  if (tempPassword) reply.temp_password = tempPassword;
  return jsonResponse(reply);
}
