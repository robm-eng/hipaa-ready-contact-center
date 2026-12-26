"use client";
import { staffHint } from "../../lib/supervision.mjs";
import { viewerOf } from "./wire.mjs";
import "./supervision.css";

// Quiet line on the staff member's call bar when a supervisor is listening,
// coaching or on the call. It has no sound and no controls.
export default function StaffNote({ d }) {
  const state = d?.state || d;
  if (state?.supervisionEnabled !== true) return null;
  const call = d?.call || d?.stage || null;
  if (!call) return null;
  const viewer = viewerOf(state, d?.viewer);
  const staffId = viewer.id || d?.agent?.id || "";
  const entries = (Array.isArray(call.supervision) ? call.supervision : [])
    .filter((e) => !(staffId && e && e.supervisor_id && e.supervisor_id === staffId))
    .map((e) => {
      if (!e) return e;
      const normalized = { ...e, state: e.state ?? "active" };
      if (
        !Object.prototype.hasOwnProperty.call(e, "target_id") &&
        (e.mode === "coach" || e.mode === "join")
      ) {
        normalized.target_id = staffId;
      }
      return normalized;
    });
  const text = staffHint({ ...call, supervision: entries }, staffId);
  if (!text) return null;
  return (
    <span className="supervision-staff-note" role="status">
      {text}
    </span>
  );
}
