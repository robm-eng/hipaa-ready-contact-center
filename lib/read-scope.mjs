// One read-scope helper for faxes, fax media, message threads, messages and
// patient records. Supervisors/admins read everything; an agent reads rows
// assigned to their own user or staff id. Unassigned faxes stay in the agent
// list because somebody has to take them; everything else out of reach is
// hidden on list reads and answered as 404 on id reads.
import { readVisibility } from "./access.mjs";

export function readScope(viewer) {
  const reads = readVisibility(viewer);
  const all = reads.scope === "all";
  const own = reads.scope === "own";
  return {
    scope: reads.scope,
    reads,
    faxVisible(row) {
      if (all) return true;
      if (!own || !row) return false;
      const assigned = row.assigned_to;
      if (assigned == null || String(assigned).trim() === "") return true;
      return reads.fax(row);
    },
    threadVisible(thread) {
      if (all) return true;
      if (!own || !thread) return false;
      return reads.messageThread(thread);
    },
    messageVisible(message, thread = null) {
      if (all) return true;
      if (!own || !message) return false;
      return reads.message(message, thread);
    },
    patientVisible(patient, threads = []) {
      if (all) return true;
      if (!own || !patient) return false;
      return threads.some(
        (thread) =>
          thread?.patient_id === patient.id &&
          reads.messageThread(thread),
      );
    },
  };
}

export function hiddenNotFound(json) {
  return json({ error: "Not found" }, 404);
}
