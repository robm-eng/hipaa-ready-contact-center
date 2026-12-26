import {
  requireViewer,
  requireAction,
  json,
  errorResponse,
  auditRequest,
} from "../../../lib/viewer.mjs";
import {
  brandGreetingLine,
  brandHoldMessage,
  getBranding,
} from "../../../lib/branding.mjs";
import { saveBranding } from "../../../lib/settings.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  try {
    const branding = await getBranding();
    const preview = {
      greeting: brandGreetingLine({
        organizationName: branding.organization_name,
        greeting: branding.greeting,
      }),
      hold_message: brandHoldMessage({ organizationName: branding.organization_name }),
    };
    return json({ branding, preview });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "settings:write");
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => ({}));
    const branding = await saveBranding(
      {
        organizationName: body.organizationName ?? body.organization_name,
        greeting: body.greeting,
      },
      { actor: viewer, viewer },
    );
    await auditRequest(viewer, request, "branding.updated", branding.id);
    const preview = {
      greeting: brandGreetingLine({
        organizationName: branding.organization_name,
        greeting: branding.greeting,
      }),
      hold_message: brandHoldMessage({ organizationName: branding.organization_name }),
    };
    return json({ branding, preview });
  } catch (error) {
    return errorResponse(error);
  }
}

export const PUT = POST;
