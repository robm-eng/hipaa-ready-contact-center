import {
  requireViewer,
  requireAction,
  requireAnyAction,
  json,
  errorResponse,
  auditRequest,
} from "../../../lib/viewer.mjs";
import { requireFeature } from "../../../lib/features.mjs";
import {
  addChannelMessage,
  CHANNEL_PHI_WARNING,
  closeChannelThread,
  createChannelThread,
  getChannelThread,
  listChannelThreads,
} from "../../../lib/channels.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("chat_email_channels");
  if (disabled) return disabled;
  const denied = requireAnyAction(viewer, ["texting:send", "texting:assign"]);
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const threadId = url.searchParams.get("threadId");
    if (threadId) {
      const thread = await getChannelThread(threadId);
      if (!thread) return json({ error: "Channel thread not found" }, 404);
      return json({ thread, warning: CHANNEL_PHI_WARNING });
    }
    const threads = await listChannelThreads({
      channel: url.searchParams.get("channel") || null,
      status: url.searchParams.get("status") || null,
    });
    return json({ threads, phiEnabled: false, warning: CHANNEL_PHI_WARNING });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("chat_email_channels");
  if (disabled) return disabled;
  try {
    const body = await request.json().catch(() => ({}));
    const action = body.action;
    if (action === "create-thread") {
      const denied = requireAction(viewer, "texting:assign");
      if (denied) return denied;
      const thread = await createChannelThread(
        {
          channel: body.channel,
          subject: body.subject,
          contactLabel: body.contactLabel,
          contactAddress: body.contactAddress,
          phiEnabled: body.phiEnabled === true,
        },
        { actor: viewer },
      );
      await auditRequest(viewer, request, "channel.thread_created", thread.id);
      return json({ thread, warning: CHANNEL_PHI_WARNING }, 201);
    }
    if (action === "close-thread") {
      const denied = requireAction(viewer, "texting:assign");
      if (denied) return denied;
      const thread = await closeChannelThread(body.threadId, { actor: viewer });
      await auditRequest(viewer, request, "channel.thread_closed", thread.id);
      return json({ thread });
    }
    if (action === "add-message" || action === "reply" || action === "receive") {
      const denied = requireAction(viewer, "texting:send");
      if (denied) return denied;
      const direction = action === "receive" ? "inbound" : action === "reply" ? "outbound" : body.direction === "outbound" ? "outbound" : "inbound";
      const result = await addChannelMessage(
        { threadId: body.threadId, direction, body: body.body, actor: viewer },
        {},
      );
      await auditRequest(viewer, request, "channel.message", body.threadId);
      return json(result, 201);
    }
    return json({ error: "Unknown channel action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
