import { requireViewer, requireAction, withViewer, json, errorResponse } from "../../../../lib/viewer.mjs";
import { getRecordingSettings, saveRecordingSettings } from "../../../../lib/recording/settings.mjs";
import { recordingSettingsRecord } from "../../../../lib/recording/due-hook.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { defaultEnv } from "../../../../lib/env-default.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Recording settings are admin-only (settings:write is granted to admin only).
export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "settings:write");
  if (denied) return denied;
  try {
    const settings = await getRecordingSettings(defaultEnv());
    return json({ settings });
  } catch (error) {
    return errorResponse(error);
  }
}

// One save, one Center trip: the small recording:settings record carries the
// call-time values so a call asks nobody. saveRecordingSettings writes the one
// audit row for the change.
export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "settings:write");
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => ({}));
    const settings = await saveRecordingSettings(body ?? {}, { actor: viewer, env: defaultEnv() });
    const record = recordingSettingsRecord(settings);
    const app = await ensureApp();
    const turn = await app.submit(
      withViewer(viewer, {
        type: "recording.settings",
        recordCalls: record.recordCalls,
        noticeText: record.noticeText,
      }),
    );
    if (turn?.result?.ok === false) {
      throw Object.assign(new Error("Not allowed to change recording settings."), {
        status: 403,
        code: "FORBIDDEN",
      });
    }
    return json({ settings });
  } catch (error) {
    return errorResponse(error);
  }
}
