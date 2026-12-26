import {
  requireViewer,
  requireAnyAction,
  requireAction,
  json,
  errorResponse,
  auditRequest,
  withViewer,
} from "../../../../lib/viewer.mjs";
import { requireFeature } from "../../../../lib/features.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import {
  completeAiHandoff,
  createAssistant,
  endAiSession,
  getAiSession,
  listAiSessions,
  listAssistants,
  requestAiHandoff,
  startAiSession,
  updateAiSessionContext,
  updateAssistant,
} from "../../../../lib/ai-assistants.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("ai_assistants");
  if (disabled) return disabled;
  const denied = requireAnyAction(viewer, ["settings:write", "call:own"]);
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId");
    const assistants = await listAssistants({ includeArchived: url.searchParams.get("archived") === "1" });
    const sessions = await listAiSessions({ callId: url.searchParams.get("callId") || null });
    let session = null;
    if (sessionId) {
      session = await getAiSession(sessionId);
      if (!session) return json({ error: "AI session not found" }, 404);
    }
    return json({ assistants, sessions, session });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("ai_assistants");
  if (disabled) return disabled;
  try {
    const body = await request.json().catch(() => ({}));
    const action = body.action;
    if (action === "create" || action === "update") {
      const denied = requireAction(viewer, "settings:write");
      if (denied) return denied;
      if (action === "create") {
        const assistant = await createAssistant(body, { actor: viewer });
        await auditRequest(viewer, request, "ai.assistant_created", assistant.id);
        return json({ assistant }, 201);
      }
      const assistant = await updateAssistant(body.id, body, { actor: viewer });
      await auditRequest(viewer, request, "ai.assistant_updated", assistant.id);
      return json({ assistant });
    }

    const denied = requireAnyAction(viewer, ["call:own", "settings:write"]);
    if (denied) return denied;
    if (action === "start-session") {
      const session = await startAiSession({
        callId: body.callId,
        assistantId: body.assistantId,
        context: body.context ?? {},
        actor: viewer,
      });
      await auditRequest(viewer, request, "ai.session_started", session.id);
      return json({ session }, 201);
    }
    if (action === "update-context") {
      const session = await updateAiSessionContext(body.sessionId, body.context ?? {}, { actor: viewer });
      await auditRequest(viewer, request, "ai.context_updated", session.id);
      return json({ session });
    }
    if (action === "request-handoff") {
      const app = await ensureApp();
      const queues = (await app.ask("state", { viewer: { role: "admin" }, light: true })).snapshot.queues;
      const result = await requestAiHandoff(
        {
          sessionId: body.sessionId,
          queueId: body.queueId,
          summary: body.summary,
          context: body.context ?? {},
          queues,
          transfer: async ({ callId, queueId }) => {
            const call = await app.ask("call", { callId });
            if (!call || call.state === "ended" || call.state === "transferred") {
              return { commands: [] };
            }
            const queue = await app.ask("queue", { queueId });
            const submitted =
              call.agent_id && ["bridged", "held"].includes(call.state)
                ? await app.submit(withViewer(viewer, {
                    type: "transfer.start",
                    callId,
                    agentId: call.agent_id,
                    kind: "send_straight",
                    target: { kind: "line", id: queueId, label: queue?.name ?? queueId },
                  }))
                : await app.submit(withViewer(viewer, {
                    type: "transfer.enqueueLine",
                    callId,
                    lineId: queueId,
                  }));
            if (submitted.result?.ok === false) {
              return { commands: [] };
            }
            return { commands: submitted.commandIds ?? [] };
          },
        },
        { actor: viewer },
      );
      await auditRequest(viewer, request, "ai.handoff_requested", body.sessionId);
      return json(result);
    }
    if (action === "complete-handoff") {
      const session = await completeAiHandoff(body.sessionId, { agentId: body.agentId ?? viewer.agentId ?? null, actor: viewer });
      await auditRequest(viewer, request, "ai.handed_off", session.id);
      return json({ session });
    }
    if (action === "end-session") {
      const session = await endAiSession(body.sessionId, { actor: viewer });
      await auditRequest(viewer, request, "ai.session_ended", session.id);
      return json({ session });
    }
    return json({ error: "Unknown AI assistant action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
