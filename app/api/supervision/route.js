import {
  requireViewer,
  requireAction,
  json,
  withViewer,
} from "../../../lib/viewer.mjs";
import { supervisionEnabled } from "../../../lib/access.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const REFUSALS = {
  ended: "This call has ended.",
  not_staffed: "This call has no staff member on it.",
  busy: "This staff member already has a call.",
  already_joined: "Someone is already joined to this call.",
  not_listening: "You are not listening to this call.",
  not_allowed: "That is not allowed on this call right now.",
  stale: "This listening session has changed. Reload and try again.",
  off: "Supervisor listening is turned off.",
};

function refusal(code, status = 409) {
  return json({ error: REFUSALS[code] ?? "That did not work.", code }, status);
}

function requiredRight(action) {
  if (action === "start") return "call:listen";
  if (action === "mode") return "call:listen";
  return null;
}

const RIGHT_MESSAGES = {
  "call:listen": "You do not have permission to listen to calls.",
  "call:coach": "You do not have permission to coach calls.",
  "call:join": "You do not have permission to join calls.",
};

function rightDenied(action) {
  return json(
    { error: RIGHT_MESSAGES[action] ?? "You do not have permission to do that.", code: "not_allowed" },
    403,
  );
}

function staffIdFor(viewer) {
  const raw = viewer?.person?.staff_id ?? viewer?.agentId ?? null;
  const id = typeof raw === "string" ? raw.trim() : "";
  return id || null;
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  if (!supervisionEnabled()) return refusal("off");
  const body = await request.json().catch(() => ({}));
  const action = String(body?.action ?? "").trim();
  if (!["start", "mode", "stop"].includes(action)) {
    return refusal("not_allowed");
  }
  const callId = String(body?.callId ?? "").trim();
  const sessionId = String(body?.sessionId ?? "").trim();
  if (!callId) {
    return json({ error: "callId is required", code: "BAD_REQUEST" }, 400);
  }
  if (action === "mode") {
    const mode = String(body?.mode ?? "").trim();
    if (!["listen", "coach", "join"].includes(mode)) return refusal("not_allowed");
    const check =
      mode === "listen"
        ? requireAction(viewer, "call:listen")
        : mode === "coach"
          ? requireAction(viewer, "call:coach")
          : requireAction(viewer, "call:join");
    if (check) return rightDenied(`call:${mode}`);
  } else if (action === "start") {
    const check = requireAction(viewer, "call:listen");
    if (check) return rightDenied("call:listen");
  } else if (!sessionId) {
    return json({ error: "sessionId is required", code: "BAD_REQUEST" }, 400);
  }
  const staffId = staffIdFor(viewer);
  if (!staffId) return refusal("not_staffed");
  const userId = viewer?.person?.id ?? viewer?.id ?? null;
  const role = viewer?.role ?? null;
  const event =
    action === "start"
      ? {
          type: "supervision.start",
          callId,
          supervisorId: staffId,
          actorId: staffId,
          userId,
          role,
          name: viewer?.name ?? null,
        }
      : action === "mode"
        ? {
            type: "supervision.mode",
            callId,
            sessionId,
            mode: String(body.mode).trim(),
            ...(body.targetId != null ? { targetId: body.targetId } : {}),
            actorId: staffId,
            supervisorId: staffId,
            userId,
            role,
          }
        : {
            type: "supervision.stop",
            callId,
            sessionId,
            ...(body.reason ? { reason: String(body.reason) } : {}),
            ...(body.socket !== undefined && body.socket !== null ? { socket: body.socket } : {}),
            actorId: staffId,
            supervisorId: staffId,
            userId,
            role,
          };
  try {
    const app = await ensureApp();
    const turn = await app.submit(withViewer(viewer, event));
    const result = turn?.result ?? null;
    if (!result) return json({ ok: false, error: "Request failed", code: "stale" }, 500);
    if (result.denied === true) return refusal("not_allowed", 403);
    if (result.ok === false) {
      const code = typeof result.error === "string" ? result.error : "stale";
      if (action === "stop" && code === "not_listening") return json({ ok: true });
      if (code === "already" && result.session) {
        return json({ ok: true, session: result.session });
      }
      return refusal(Object.hasOwn(REFUSALS, code) ? code : "stale");
    }
    if (action === "stop") return json({ ok: true });
    return json({ ok: true, session: result.session ?? null });
  } catch (error) {
    const status = error?.status && Number.isInteger(error.status) ? error.status : 500;
    const message = error?.message || "Request failed";
    const code = typeof error?.code === "string" && error.code ? error.code : "stale";
    return json({ error: message, code }, status >= 400 && status < 600 ? status : 500);
  }
}
