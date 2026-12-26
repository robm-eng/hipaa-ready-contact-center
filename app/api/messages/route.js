import { requireViewer, requireAction, json, errorResponse } from "../../../lib/viewer.mjs";
import { getThread, listThreads, findClinicianThread } from "../../../lib/message-engine.mjs";
import { ensureStarted } from "../../../lib/startup.mjs";
import { sendClinicianMessage } from "../../../lib/messages.mjs";
import { readScope } from "../../../lib/read-scope.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function resolveThread(body) {
  if (body.threadId) return getThread(body.threadId);
  const contactNumber = body.patientNumber ?? body.contactNumber ?? body.to;
  if (body.clinicianId && contactNumber) {
    const thread = await findClinicianThread({ clinicianId: body.clinicianId, contactNumber });
    return thread ? getThread(thread.id) : null;
  }
  return null;
}

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "texting:read");
  if (denied) return denied;
  try {
    await ensureStarted();
    const scope = readScope(viewer);
    const url = new URL(request.url);
    const threadId = url.searchParams.get("threadId");
    if (threadId) {
      const thread = await getThread(threadId);
      if (!thread || !scope.threadVisible(thread)) {
        return json({ error: "Thread not found" }, 404);
      }
      return json({ thread, messages: thread.messages });
    }
    const kind = url.searchParams.get("kind") || "clinician";
    const threads = (await listThreads(kind)).filter((thread) => scope.threadVisible(thread));
    return json({ threads });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "texting:send");
  if (denied) return denied;
  try {
    await ensureStarted();
    const body = await request.json().catch(() => ({}));
    if (body.action === "send-message" || body.action === "send") {
      const result = await sendClinicianMessage({
        clinicianId: body.clinicianId,
        patientNumber: body.patientNumber ?? body.to ?? body.contactNumber,
        patientLabel: body.patientLabel ?? body.contactName,
        body: body.body ?? body.text ?? body.message,
      });
      return json(result);
    }
    if (body.action === "list-thread") {
      const thread = await resolveThread(body);
      if (!thread || !readScope(viewer).threadVisible(thread)) {
        return json({ error: "Thread not found" }, 404);
      }
      return json({ thread, messages: thread.messages });
    }
    return json({ error: "Unknown message action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
