import {
  accessDeniedResponse,
  accessTokenFromRequest,
  crossOriginError,
  errorJson,
  jsonResponse,
  readJsonBodyOrError,
  resolveRequestAccess,
} from "../../../lib/access-http.mjs";
import { personLoginEnabled } from "../../../lib/access.mjs";
import { pageAccess, requireAction, withViewer } from "../../../lib/viewer.mjs";
import { verifyUserSessionToken } from "../../../lib/operator-gate.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import { ensurePeopleReady, submitPeopleEvent, touchSessionFor } from "../../../lib/people.mjs";
import { randomUUID } from "node:crypto";
import { PERMISSION_CHOICES } from "../../../lib/roles.mjs";

function newRoleId(name) {
  const slug =
    String(name ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 16) || "role";
  return `role_${slug}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ROLE_ERRORS = {
  invalid_permissions: [400, "INVALID_PERMISSIONS", "Send a list of permissions."],
  unknown_permission: [400, "UNKNOWN_PERMISSION", "One of those permissions is not known."],
  permission_not_allowed: [
    400,
    "PERMISSION_NOT_ALLOWED",
    "That permission cannot be given to this role.",
  ],
  missing_need: [400, "MISSING_NEED", "That choice needs another permission too."],
  partial_choice: [
    400,
    "PARTIAL_CHOICE",
    "Each choice is all or nothing: give all of its permissions or none.",
  ],
  name_required: [400, "NAME_REQUIRED", "Enter a name for the role."],
  name_invalid: [
    400,
    "NAME_INVALID",
    "Use at least one letter in the role name, with no line breaks or control characters.",
  ],
  name_too_long: [400, "NAME_TOO_LONG", "Role names can be up to 60 characters long."],
  invalid_id: [
    400,
    "INVALID_ID",
    "That role id can only use lowercase letters, numbers, dashes and underscores.",
  ],
  name_taken: [409, "NAME_TAKEN", "A role with that name already exists."],
  id_taken: [409, "ID_TAKEN", "A role with that id already exists."],
  not_found: [404, "NOT_FOUND", "That role was not found."],
  admin_locked: [
    409,
    "ADMIN_LOCKED",
    "Admin always has every permission and cannot be changed or deleted.",
  ],
  built_in_not_deletable: [
    409,
    "BUILT_IN_NOT_DELETABLE",
    "Agent, Supervisor and Admin cannot be deleted.",
  ],
  not_built_in: [
    400,
    "NOT_BUILT_IN",
    "Only Agent and Supervisor can be put back to their starting permissions.",
  ],
  changed: [409, "CHANGE_STALE", "That role changed. Reload and try again."],
};

const DENIED_ERRORS = {
  role: [403, "FORBIDDEN", "You do not have permission to manage roles."],
  not_found: [404, "NOT_FOUND", "That role was not found."],
  changed: [409, "CHANGE_STALE", "That role changed. Reload and try again."],
  signed_out: [401, "ACCESS_ENDED", "Access ended. Your access was removed."],
  revoked: [401, "SESSION_REVOKED", "Access reset. Sign in again."],
  expired: [401, "SESSION_EXPIRED", "Your session ended. Sign in again."],
  must_change_password: [403, "PASSWORD_CHANGE_REQUIRED", "Choose a new password first."],
  locked: [401, "SESSION_LOCKED", "Screen is locked. Enter your password to unlock."],
  internal_only: [403, "FORBIDDEN", "You do not have permission to manage roles."],
  no_rule: [403, "FORBIDDEN", "You do not have permission to manage roles."],
};

function roleFailure(error, result = {}) {
  if (error === "role_in_use") {
    const people = Array.isArray(result.people) ? result.people : [];
    const names = people.join(", ");
    return jsonResponse(
      {
        ok: false,
        error: names
          ? `This role is still assigned to active people: ${names}. Give them another role first.`
          : "This role is still assigned to active people. Give them another role first.",
        code: "ROLE_IN_USE",
        people,
      },
      409,
    );
  }
  const [status, code, message] = ROLE_ERRORS[error] || [
    400,
    "CHANGE_FAILED",
    "Could not save the role. Try again.",
  ];
  return errorJson(status, code, message);
}

function roleDenied(reason) {
  const [status, code, message] = DENIED_ERRORS[reason] || [
    403,
    "FORBIDDEN",
    "You do not have permission to manage roles.",
  ];
  return errorJson(status, code, message);
}

async function pageRolesAccess(request) {
  const token = accessTokenFromRequest(request);
  if (token) {
    const verified = verifyUserSessionToken(token, process.env, Date.now());
    if (verified.ok) return { sessionId: verified.sessionId };
    if (personLoginEnabled()) return errorJson(401, "SIGNED_OUT", "Sign in to continue.");
  }
  return pageAccess(request);
}

export async function GET(request) {
  const access = await pageRolesAccess(request);
  if (access instanceof Response) return access;
  try {
    await ensurePeopleReady();
    const app = await ensureApp();
    const result = await app.ask("roles", {
      ...access,
      questionAction: "roles:manage",
      withPeople: true,
    });
    const roles = Array.isArray(result) ? result : result?.roles ?? [];
    const people = Array.isArray(result?.people) ? result.people : [];
    return jsonResponse({ ok: true, roles, permission_choices: PERMISSION_CHOICES, people });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    const message =
      status === 403
        ? "You do not have permission to manage roles."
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
  const blocked = requireAction(actor, "roles:manage");
  if (blocked) return blocked;
  const denied = accessDeniedResponse(
    auth.person,
    auth.session,
    "roles:manage",
    now,
    auth.staff,
    auth.permissions,
  );
  if (denied) return denied;
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const kind = String(body.kind ?? "").trim();
  const event = withViewer(
    { person: auth.person, session: auth.session },
    { session_id: auth.session.id },
  );
  if (body.target_version !== undefined) event.target_version = body.target_version;
  else if (body.role_version !== undefined) event.target_version = body.role_version;

  if (kind === "create") {
    event.type = "access.createRole";
    event.name = typeof body.name === "string" ? body.name : "";
    event.role_id = newRoleId(event.name);
    if (Array.isArray(body.permissions)) event.permissions = body.permissions;
  } else if (kind === "change") {
    event.type = "access.changeRole";
    event.role_id = typeof body.role_id === "string" ? body.role_id : "";
    if (body.name !== undefined) event.name = typeof body.name === "string" ? body.name : "";
    if (Array.isArray(body.permissions)) event.permissions = body.permissions;
  } else if (kind === "put_back") {
    event.type = "access.putBackRole";
    event.role_id = typeof body.role_id === "string" ? body.role_id : "";
  } else if (kind === "delete") {
    event.type = "access.deleteRole";
    event.role_id = typeof body.role_id === "string" ? body.role_id : "";
  } else {
    return errorJson(400, "UNKNOWN_CHANGE", "Unknown change.");
  }

  const turn = await submitPeopleEvent(event);
  const result = turn?.result;
  if (!result?.ok) {
    if (result?.denied) return roleDenied(result.reason);
    return roleFailure(result?.error, result);
  }
  await touchSessionFor(auth.session.id, false).catch(() => {});
  const reply = { ok: true, roles: result.roles };
  if (result.role) reply.role = result.role;
  if (result.deleted) reply.deleted = result.deleted;
  if (Array.isArray(result.affected_people)) reply.affected_people = result.affected_people;
  if (Array.isArray(result.dropped_supervision_ids)) {
    reply.dropped_supervision_ids = result.dropped_supervision_ids;
  }
  if (Array.isArray(result.stopped_offer_ids)) reply.stopped_offer_ids = result.stopped_offer_ids;
  return jsonResponse(reply);
}
