import { pressRoute } from "../../../../lib/press-route.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Staff Pause/Resume. One saved Center turn updates the call's recording wish
// and queues record_pause/record_resume; Telnyx acceptance arrives later as a
// command result. The reply reports the accepted status, which does not move
// until Telnyx accepts. Staff may only pause their own call.
export async function POST(request) {
  return pressRoute(request, ({ body }) => {
    const callId = String(body?.callId ?? "").trim();
    if (!callId) {
      throw Object.assign(new Error("A call is required."), { status: 400 });
    }
    const paused = Boolean(body?.paused);
    return {
      permission: "recording:control",
      event: { type: paused ? "recording.pause" : "recording.resume", callId },
      respond: (result) => ({
        accepted: result?.ok === true && result?.result?.ok !== false,
        recording: result?.result?.recording ?? null,
      }),
      audit: (result) => ({
        action: paused ? "recording.pause" : "recording.resume",
        resource: callId,
        detail: `accepted=${result?.ok === true ? "yes" : "no"}`,
      }),
      auditFailure: (result) => {
        const status = Number.isInteger(result?.status) ? result.status : 500;
        const code = typeof result?.code === "string" && result.code ? ` code=${result.code}` : "";
        return {
          action: status === 403
            ? "recording.pause_refused"
            : paused
              ? "recording.pause_failed"
              : "recording.resume_failed",
          resource: callId,
          detail: status === 403 ? "status=403 ownership" : `status=${status}${code}`,
        };
      },
    };
  });
}
