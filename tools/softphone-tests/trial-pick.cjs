// Pure helpers used by the staff trial part c: accept whichever caller the
// app offers first and tie rows to the caller legs we placed.
"use strict";

function pickOfferedMeta(rowMeta, calls) {
  const list = Array.isArray(calls) ? calls : [];
  const byId = new Map(list.map((c) => [c.id, c]));
  for (const m of rowMeta || []) {
    const c = byId.get(m.row.id);
    if (!c) continue;
    const offered = c.offered_agent_id === "agt_maya" || c.agent_id === "agt_maya";
    if (offered && ["queued", "agent_ringing", "offered"].includes(c.state)) return m;
  }
  for (const m of rowMeta || []) {
    const c = byId.get(m.row.id);
    if (c && c.state === "agent_ringing") return m;
  }
  return null;
}

function mapRowToCcid(row, idx, ccidA, ccidB) {
  if (row && row.telnyx_ccid && (row.telnyx_ccid === ccidA || row.telnyx_ccid === ccidB)) return row.telnyx_ccid;
  return idx === 0 ? ccidA : ccidB;
}

module.exports = { pickOfferedMeta, mapRowToCcid };
