import { requireViewer, requireAction, auditRequest, json, errorResponse } from "../../../../../lib/viewer.mjs";
import { getRecordingRow } from "../../../../../lib/recording/calls.mjs";
import { recordingStorage } from "../../../../../lib/recording/settings.mjs";
import {
  PLAYBACK_CHUNK_LIMIT,
  PLAYBACK_DEFAULT_CHUNK,
} from "../../../../../lib/recording/files.mjs";
import {
  viewerPermissions,
  ownOnlyPermissions,
  readVisibility,
} from "../../../../../lib/access.mjs";
import { ensureApp } from "../../../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseRange(header, total) {
  const value = String(header ?? "").trim();
  if (!value) return { ok: true, start: 0, end: null };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match) return { ok: false };
  let start;
  let end;
  if (match[1] === "" && match[2] === "") return { ok: false };
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false };
    if (total == null) return { ok: false };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? null : Number(match[2]);
    if (!Number.isFinite(start) || start < 0) return { ok: false };
    if (end != null && (!Number.isFinite(end) || end < start)) return { ok: false };
  }
  if (total != null && start >= total) return { ok: false };
  return { ok: true, start, end };
}

// Login required + recording:listen. Audio is streamed from our bucket in
// bounded chunks only; this server never stores or exposes recording links.
// storage.read end is EXCLUSIVE (live bucket check: read(path,{start:0,end:43})
// returns 43 bytes). Chunks cap at the Edge 32 MiB reply limit, default 4 MiB.
export async function GET(request, { params }) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "recording:listen");
  if (denied) return denied;
  try {
    const { id } = await params;
    const row = await getRecordingRow(id);
    if (!row) return errorResponse(Object.assign(new Error("Recording not found"), { status: 404 }));
    if (ownOnlyPermissions(viewerPermissions(viewer))) {
      const app = await ensureApp();
      const found = await app.ask("callWithLegs", { callId: row.call_id });
      const reads = readVisibility(viewer);
      if (!found?.call || !reads.call(found.call)) {
        return json(
          { error: "Agents may only play recordings on their own calls.", code: "FORBIDDEN" },
          403,
        );
      }
    }
    if (row.status === "deleted" || row.deleted_at) {
      return errorResponse(Object.assign(new Error("This recording was deleted."), { status: 410 }));
    }
    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      return errorResponse(Object.assign(new Error("This recording has expired."), { status: 410 }));
    }
    if (row.status !== "completed" || !row.bucket_path) {
      return errorResponse(Object.assign(new Error("This call has no saved recording to play."), { status: 409 }));
    }
    const store = await recordingStorage({ env: process.env });
    if (!store) {
      return errorResponse(
        Object.assign(new Error("Recording isn't set up on this system yet. Tell the person who installed this system."), {
          status: 503,
          code: "RECORDING_STORAGE_UNAVAILABLE",
        }),
      );
    }
    let total = null;
    try {
      const size = await store.size(row.bucket_path);
      if (typeof size === "number" && Number.isFinite(size) && size >= 0) total = size;
    } catch {
      // Fall back to the stored byte size when the bucket does not answer size.
    }
    if (total == null && row.byte_size != null) total = Number(row.byte_size);
    const range = parseRange(request.headers.get("range"), total);
    if (!range.ok) {
      const headers = { "Content-Range": total != null ? `bytes */${total}` : "bytes */*" };
      return new Response(null, { status: 416, headers });
    }
    const start = range.start;
    let wantedEnd = range.end;
    if (wantedEnd == null) {
      wantedEnd = start + PLAYBACK_DEFAULT_CHUNK - 1;
      if (total != null) wantedEnd = Math.min(wantedEnd, total - 1);
    }
    const maxEnd = start + PLAYBACK_CHUNK_LIMIT - 1;
    if (wantedEnd > maxEnd) wantedEnd = maxEnd;
    if (total != null && wantedEnd >= total) wantedEnd = total - 1;
    if (wantedEnd < start) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": total != null ? `bytes */${total}` : "bytes */*" },
      });
    }
    // storage.read end is exclusive.
    const chunk = await store.read(row.bucket_path, { start, end: wantedEnd + 1 });
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const actualEnd = start + Math.max(0, bytes.length - 1);
    const partial = Boolean(request.headers.get("range")) || (total != null && wantedEnd < total - 1);
    const headers = {
      "Content-Type": "audio/wav",
      "Accept-Ranges": "bytes",
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...(total != null ? { "Content-Range": `bytes ${start}-${actualEnd}/${total}` } : {}),
    };
    // One audit row per play, not per 4 MB piece: only the byte-0 request.
    if (start === 0) {
      await auditRequest(viewer, request, "recording.playback", row.id, `bytes=${start}-${actualEnd}`);
    }
    return new Response(bytes, { status: partial ? 206 : 200, headers });
  } catch (error) {
    return errorResponse(error);
  }
}

// Playback audio is read-only. A POST is refused plainly, never treated as a read.
export async function POST() {
  return json({ error: "Method not allowed" }, 405);
}
