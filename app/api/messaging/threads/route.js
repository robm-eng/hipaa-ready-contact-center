import {
  requireViewer,
  requireAction,
  requireAnyAction,
  json,
  errorResponse,
  auditRequest,
} from "../../../../lib/viewer.mjs";
import { requireFeature } from "../../../../lib/features.mjs";
import {
  assignThread,
  getUnifiedThread,
  listUnifiedThreads,
  markThreadRead,
  messagingSummary,
  replyToUnifiedThread,
  setThreadPriority,
} from "../../../../lib/messaging-workspace.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("unified_messaging");
  if (disabled) return disabled;
  const denied = requireAction(viewer, "texting:read");
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const threadId = url.searchParams.get("threadId");
    if (threadId) {
      const thread = await getUnifiedThread(threadId);
      if (!thread) return json({ error: "Thread not found" }, 404);
      return json({ thread });
    }
    const threads = await listUnifiedThreads({
      kind: url.searchParams.get("kind") || null,
      assignedTo: url.searchParams.get("assignedTo") || null,
      unreadOnly: url.searchParams.get("unread") === "1",
      priority: url.searchParams.get("priority"),
      search: url.searchParams.get("search"),
    });
    return json({ threads, summary: await messagingSummary() });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("unified_messaging");
  if (disabled) return disabled;
  try {
    const body = await request.json().catch(() => ({}));
    const action = body.action;
    if (action === "assign") {
      const denied = requireAction(viewer, "texting:assign");
      if (denied) return denied;
      const thread = await assignThread(body.threadId, body.assignedTo, { actor: viewer });
      await auditRequest(viewer, request, "inbox.assigned", thread.id);
      return json({ thread });
    }
    const denied = requireAnyAction(viewer, ["texting:send", "texting:assign"]);
    if (denied) return denied;
    if (action === "priority") {
      const thread = await setThreadPriority(body.threadId, body.priority, { actor: viewer });
      await auditRequest(viewer, request, "inbox.priority_changed", thread.id);
      return json({ thread });
    }
    if (action === "mark-read") {
      const thread = await markThreadRead(body.threadId, { actor: viewer });
      await auditRequest(viewer, request, "inbox.marked_read", thread.id);
      return json({ thread });
    }
    if (action === "reply") {
      const result = await replyToUnifiedThread({
        threadId: body.threadId,
        body: body.body ?? body.text,
        template: body.template,
        actor: viewer,
      });
      await auditRequest(viewer, request, "inbox.reply_sent", body.threadId);
      return json(result, result.ok === false ? 422 : 200);
    }
    return json({ error: "Unknown messaging action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
