import {
  requireViewer,
  requireAction,
  json,
  errorResponse,
  auditRequest,
} from "../../../lib/viewer.mjs";
import { requireFeature } from "../../../lib/features.mjs";
import {
  completeOnboardingStep,
  getOnboardingState,
  reopenOnboardingStep,
} from "../../../lib/onboarding.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("onboarding");
  if (disabled) return disabled;
  const denied = requireAction(viewer, "agent:own");
  if (denied) return denied;
  try {
    return json(await getOnboardingState({ env: process.env }));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("onboarding");
  if (disabled) return disabled;
  const denied = requireAction(viewer, "settings:write");
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => ({}));
    if (body.action === "complete-step") {
      const step = await completeOnboardingStep(body.stepId, { actor: viewer });
      await auditRequest(viewer, request, "onboarding.step_completed", body.stepId);
      return json({ step });
    }
    if (body.action === "reopen-step") {
      const step = await reopenOnboardingStep(body.stepId, { actor: viewer });
      await auditRequest(viewer, request, "onboarding.step_reopened", body.stepId);
      return json({ step });
    }
    return json({ error: "Unknown onboarding action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
