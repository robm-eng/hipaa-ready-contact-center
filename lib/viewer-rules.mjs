// Pure viewer rules shared by the site routes and the hosted Center actor.
// Kept apart from viewer.mjs so the relay bundle never pulls in the Cursor
// identity helper (only the site's legacy requireViewer path reads it).
import {
  canViewAllPermissions,
  hasPermission,
  ownOnlyPermissions,
  permissionsForRole,
  resolveStaffId,
  roleRecord,
  viewerPermissions,
} from "./access.mjs";
import { isLiveMode } from "./mode.mjs";
import { staffStateFor } from "./people.mjs";
import { accessDenied, accessDeniedResponse, errorJson, lockedNow } from "./access-http.mjs";

// Every event a person sends through an app route carries who sent it. The
// route builds this from the verified viewer, never from the request body.
export function withViewer(viewer, event = {}) {
  const personId = viewer?.person?.id ?? viewer?.id ?? null;
  const sessionId = viewer?.session?.id ?? null;
  const { internal: _ignored, legacy_viewer: _ignoredLegacy, ...rest } = event ?? {};
  const stamped = {
    ...rest,
    session_id: rest.session_id ?? sessionId,
    by: { personId, sessionId },
  };
  if (!sessionId && viewer && typeof viewer === "object") {
    stamped.legacy_viewer = {
      role: typeof viewer.role === "string" ? viewer.role : null,
      permissions: viewerPermissions(viewer),
      agentId: typeof viewer.agentId === "string" && viewer.agentId ? viewer.agentId : null,
    };
  }
  return stamped;
}

// One person access check shared by the site routes and the Center press door:
// ended access, revoked/expired session (a finishing call may continue), a
// required password change, and the lock screen.
export function checkPersonViewer({ person, session, staff = null, now = Date.now(), allowFinishing = true } = {}) {
  if (!person || !person.active) {
    return { ok: false, status: 401, code: "ACCESS_ENDED", message: "Access ended. Your access was removed." };
  }
  if (!session) {
    return { ok: false, status: 401, code: "SIGNED_OUT", message: "Sign in again." };
  }
  const state = staff ?? staffStateFor(person);
  const expires = Date.parse(session.expires_at);
  const expired = !Number.isFinite(expires) || expires <= now;
  if (session.revoked_at || expired) {
    if (allowFinishing && state.finishingCall) {
      return { ok: true, finishing: true, staff: state };
    }
    if (session.revoked_at) {
      return { ok: false, status: 401, code: "SESSION_REVOKED", message: "Access reset. Sign in again." };
    }
    return { ok: false, status: 401, code: "SESSION_EXPIRED", message: "Your session ended. Sign in again." };
  }
  if (person.must_change_password && !state.finishingCall) {
    return { ok: false, status: 403, code: "PASSWORD_CHANGE_REQUIRED", message: "Choose a new password first." };
  }
  if (lockedNow(person, session, now, state)) {
    return { ok: false, status: 401, code: "SESSION_LOCKED", message: "Screen is locked. Enter your password to unlock." };
  }
  return { ok: true, staff: state };
}

export function personViewer(person, session, staff = null, access = null) {
  const permissions = Array.isArray(access?.permissions)
    ? access.permissions
    : permissionsForRole([], person.role);
  const record = roleRecord([], person.role);
  const roleName =
    typeof access?.role_name === "string" && access.role_name
      ? access.role_name
      : record?.name ?? person.role;
  return {
    id: person.id,
    name: person.display_name || person.username,
    kind: "person",
    role: person.role,
    role_name: roleName,
    permissions,
    agentId: person.staff_id ?? null,
    username: person.username,
    person,
    session,
    staff,
  };
}

export function actionDenial(viewer, action, now = Date.now()) {
  if (viewer?.kind === "person" && viewer.person && viewer.session) {
    return accessDenied(
      viewer.person,
      viewer.session,
      action,
      now,
      viewer.staff,
      viewerPermissions(viewer),
    );
  }
  if (hasPermission(viewerPermissions(viewer), action)) return null;
  return {
    status: 403,
    code: "FORBIDDEN",
    message: "You do not have permission to do that.",
  };
}

export function requireAction(viewer, action) {
  const denied = actionDenial(viewer, action);
  if (!denied) return null;
  return errorJson(denied.status, denied.code, denied.message);
}

export function requireAnyAction(viewer, actions = []) {
  if (viewer?.kind === "person" && viewer.person && viewer.session) {
    let firstDenied = null;
    for (const action of actions) {
      const denied = accessDeniedResponse(
        viewer.person,
        viewer.session,
        action,
        Date.now(),
        viewer.staff,
        viewerPermissions(viewer),
      );
      if (!denied) return null;
      if (!firstDenied) firstDenied = denied;
    }
    return firstDenied || forbidden("You do not have permission to do that.");
  }
  const permissions = viewerPermissions(viewer);
  if (actions.some((action) => hasPermission(permissions, action))) return null;
  return forbidden("You do not have permission to do that.");
}

export function canViewAll(viewer) {
  return canViewAllPermissions(viewerPermissions(viewer));
}

// Server-derived agent identity: agent-role users can only act as themselves;
// client-supplied agentId values are ignored for them.
export function effectiveAgentId(viewer, requestedAgentId = null) {
  const ownOnly = ownOnlyPermissions(viewerPermissions(viewer));
  if (viewer?.kind === "person" && viewer.person) {
    if (ownOnly) {
      // Own-only staff always act as their own staff link; in live mode an
      // explicit attempt to act as someone else is refused.
      return resolveStaffId(viewer.person, isLiveMode() ? requestedAgentId : null, !isLiveMode());
    }
    return resolveStaffId(viewer.person, requestedAgentId, !isLiveMode());
  }
  if (ownOnly) {
    if (!viewer?.agentId) {
      throw Object.assign(new Error("This account is not linked to a staff member"), { status: 403 });
    }
    return viewer.agentId;
  }
  return requestedAgentId || viewer?.agentId || null;
}

function forbidden(message = "forbidden") {
  return Response.json(
    { error: message, code: "FORBIDDEN" },
    { status: 403, headers: { "Cache-Control": "private, no-store" } },
  );
}
