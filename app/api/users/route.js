import { requireViewer, requireAction, json, errorResponse, auditRequest } from "../../../lib/viewer.mjs";
import { createUser, listUsers, setUserActive, setUserPassword } from "../../../lib/auth.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "users:manage");
  if (denied) return denied;
  try {
    return json({ users: await listUsers() });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "users:manage");
  if (denied) return denied;
  try {
    const body = await request.json();
    if (String(body.role ?? "").toLowerCase() === "agent") {
      const app = await ensureApp();
      if (!(await app.ask("agent", { agentId: body.agentId }))) {
        throw Object.assign(new Error("Unknown agentId for agent user"), { status: 400 });
      }
    }
    const user = await createUser(body, viewer);
    await auditRequest(viewer, request, "user.create", user.id, `Created ${user.role} ${user.username}`);
    return json({ user }, 201);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "users:manage");
  if (denied) return denied;
  try {
    const body = await request.json();
    if (!body.userId) throw Object.assign(new Error("userId is required"), { status: 400 });
    if (body.active !== undefined) {
      const user = await setUserActive(body.userId, Boolean(body.active), viewer);
      await auditRequest(viewer, request, "user.active_changed", body.userId, `active=${Boolean(body.active)}`);
      return json({ user });
    }
    if (body.password) {
      await setUserPassword(body.userId, body.password, viewer);
      await auditRequest(viewer, request, "user.password_changed", body.userId, "Password reset");
      return json({ ok: true });
    }
    throw Object.assign(new Error("No user change requested"), { status: 400 });
  } catch (error) {
    return errorResponse(error);
  }
}
