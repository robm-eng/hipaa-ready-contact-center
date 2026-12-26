import { requireViewer, requireAction, json, errorResponse, auditRequest } from "../../../lib/viewer.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import { updateRoutingConfig } from "../../../lib/settings.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  try {
    const app = await ensureApp();
    const state = await app.ask("state", { viewer });
    const snapshot = state.snapshot ?? {};
    return json({
      routes: snapshot.routes ?? [],
      queues: snapshot.queues ?? [],
      dispositions: snapshot.dispositions ?? [],
      settings: {
        retentionDays: snapshot.settings?.retentionDays,
        redactAfterDays: snapshot.settings?.redactAfterDays,
        autoRing: Boolean(snapshot.settings?.autoRing),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "routing:write");
  if (denied) return denied;
  try {
    const body = await request.json();
    const changes = {};
    const app = await ensureApp();
    if (body.route) {
      const route = body.route;
      const phoneNumber = String(route.phone_number ?? "");
      if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber)) {
        throw Object.assign(new Error("Enter a phone number with the country code, like +14155550100."), { status: 400 });
      }
      const snapshot = (await app.ask("state", { viewer })).snapshot ?? {};
      const existing = (snapshot.routes ?? []).some(
        (item) => String(item?.phone_number ?? "") === phoneNumber,
      );
      if (existing) {
        for (const field of ["greeting", "menu_prompt", "queue_map", "default_queue"]) {
          if (Object.prototype.hasOwnProperty.call(route, field)) {
            throw Object.assign(new Error("Change the menu in Setup, Phone menu."), {
              status: 400,
              code: "MENU_FIELDS_MOVED",
            });
          }
        }
      }
      if (route.queue_map) {
        for (const queueId of Object.values(route.queue_map)) {
          // Validated again inside runtime against configured queues.
          if (!queueId) throw Object.assign(new Error("queue_map values are required"), { status: 400 });
        }
      }
      if (!existing) {
        const lineIds = new Set((snapshot.queues ?? []).map((queue) => queue?.id));
        if (route.queue_map) {
          for (const queueId of Object.values(route.queue_map)) {
            if (!lineIds.has(queueId)) {
              throw Object.assign(new Error(`Line ${queueId} does not exist.`), {
                status: 400,
                code: "UNKNOWN_LINE",
              });
            }
          }
        }
        if (route.default_queue && !lineIds.has(route.default_queue)) {
          throw Object.assign(new Error(`Line ${route.default_queue} does not exist.`), {
            status: 400,
            code: "UNKNOWN_LINE",
          });
        }
      }
      changes.route = route;
    }
    if (body.removeRoute) changes.removeRoute = String(body.removeRoute);
    if (body.queue) changes.queue = body.queue;
    if (body.dispositions) changes.dispositions = body.dispositions;
    if (body.agent) changes.agent = body.agent;
    if (body.settings) changes.settings = body.settings;
    if (Object.keys(changes).length === 0) {
      throw Object.assign(new Error("No routing change requested"), { status: 400 });
    }
    await updateRoutingConfig(changes, viewer);
    await auditRequest(viewer, request, "routing.updated", body.route?.phone_number ?? body.removeRoute ?? body.queue?.id ?? null, Object.keys(changes).join(","));
    return json(await app.ask("state", { viewer }));
  } catch (error) {
    return errorResponse(error);
  }
}
