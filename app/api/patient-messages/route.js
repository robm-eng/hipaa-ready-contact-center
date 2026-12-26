import { requireViewer, requireAction, requireAnyAction, json, errorResponse } from "../../../lib/viewer.mjs";
import { getThread, listThreads } from "../../../lib/message-engine.mjs";
import {
  PATIENT_TEMPLATES,
  findPatientThread,
  getPatientById,
  listPatients,
  setPatientConsent,
} from "../../../lib/patient-messaging.mjs";
import { ensureStarted } from "../../../lib/startup.mjs";
import { receivePatientReply, sendPatientMessage } from "../../../lib/messages.mjs";
import { readScope } from "../../../lib/read-scope.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function scopedPatientView(viewer) {
  const scope = readScope(viewer);
  const allThreads = await listThreads("patient");
  const visiblePatients = (await listPatients()).filter((patient) =>
    scope.patientVisible(patient, allThreads),
  );
  return {
    scope,
    allThreads,
    visiblePatients,
    visibleThreads: allThreads.filter((thread) => scope.threadVisible(thread)),
  };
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
    const view = await scopedPatientView(viewer);
    return json({
      patients: view.visiblePatients,
      templates: PATIENT_TEMPLATES,
      threads: view.visibleThreads,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAnyAction(viewer, ["texting:send", "texting:consent"]);
  if (denied) return denied;
  try {
    await ensureStarted();
    const body = await request.json().catch(() => ({}));
    const action = body.action || (body.template ? "send" : "");

    if (action === "send") {
      const view = await scopedPatientView(viewer);
      if (body.patientId) {
        const existing = await getPatientById(body.patientId);
        if (!existing || !view.scope.patientVisible(existing, view.allThreads)) {
          return json({ error: "Patient record not found" }, 404);
        }
      }
      const result = await sendPatientMessage({
        patientId: body.patientId,
        patientNumber: body.patientNumber,
        template: body.template,
      });
      if (!result.ok) {
        const after = await scopedPatientView(viewer);
        return json({ ...result, patients: after.visiblePatients });
      }
      const after = await scopedPatientView(viewer);
      return json({
        ...result,
        patients: after.visiblePatients,
        threads: after.visibleThreads,
      });
    }

    if (action === "list-thread") {
      const scope = readScope(viewer);
      let thread = body.threadId ? await getThread(body.threadId) : null;
      if (!thread && body.patientId) {
        const row = await findPatientThread(body.patientId);
        thread = row ? await getThread(row.id) : null;
      }
      if (!thread) {
        if (scope.scope === "all") return json({ thread: null, messages: [] });
        return json({ error: "Thread not found" }, 404);
      }
      if (!scope.threadVisible(thread)) {
        return json({ error: "Thread not found" }, 404);
      }
      return json({ thread, messages: thread.messages });
    }

    if (action === "set-consent") {
      const consentDenied = requireAction(viewer, "texting:consent");
      if (consentDenied) return consentDenied;
      const view = await scopedPatientView(viewer);
      const existing = await getPatientById(body.patientId);
      if (!existing || !view.scope.patientVisible(existing, view.allThreads)) {
        return json({ error: "Patient record not found" }, 404);
      }
      const patient = await setPatientConsent(body.patientId, Boolean(body.consent));
      if (!patient) return json({ error: "Patient record not found" }, 404);
      const after = await scopedPatientView(viewer);
      return json({ ok: true, patient, patients: after.visiblePatients });
    }

    if (action === "simulate-reply") {
      const view = await scopedPatientView(viewer);
      const existing = await getPatientById(body.patientId);
      if (!existing || !view.scope.patientVisible(existing, view.allThreads)) {
        return json({ error: "Patient record not found" }, 404);
      }
      const result = await receivePatientReply({
        patientId: body.patientId,
        text: body.text ?? "STOP",
      });
      const after = await scopedPatientView(viewer);
      return json({ ...result, patients: after.visiblePatients });
    }

    return json({ error: "Unknown patient message action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
