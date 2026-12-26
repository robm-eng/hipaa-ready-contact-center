import {
  requireViewer,
  requireAction,
  auditRequest,
  json,
  errorResponse,
} from "../../../lib/viewer.mjs";
import { requireFeature } from "../../../lib/features.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import { getCustomerProfile } from "../../../lib/customer-profile.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const disabled = requireFeature("customer_profile");
  if (disabled) return disabled;
  const denied = requireAction(viewer, "call:own");
  if (denied) return denied;
  try {
    const app = await ensureApp();
    const url = new URL(request.url);
    const profile = await getCustomerProfile({
      number: url.searchParams.get("number") || undefined,
      label: url.searchParams.get("label") || undefined,
      limit: url.searchParams.get("limit") || undefined,
      viewer,
      snapshot: await app.ask("snapshotWithHistory", { viewer }),
    });
    await auditRequest(
      viewer,
      request,
      "customer.profile_viewed",
      profile.identifier.number || profile.identifier.label || "unknown",
    );
    return json(profile);
  } catch (error) {
    return errorResponse(error);
  }
}
