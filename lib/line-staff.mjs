// Pure rules for the "Who answers which line" check boxes. No storage,
// network, timers or clock here: the screen and the server both read these.
export function lineIdsFromSkills(skills, lines) {
  const held = new Set(
    (Array.isArray(skills) ? skills : [])
      .map((entry) => (typeof entry === "string" ? entry : entry?.skill))
      .filter(Boolean),
  );
  return (Array.isArray(lines) ? lines : [])
    .filter((line) => held.has(line.skill))
    .map((line) => line.id);
}

export function toggleStaffLine(rows, key, lineId) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    if (row.key !== key) return row;
    const current = Array.isArray(row.line_ids) ? row.line_ids : [];
    const line_ids = current.includes(lineId)
      ? current.filter((id) => id !== lineId)
      : [...current, lineId];
    return { ...row, line_ids };
  });
}

export function lineStaffChangedRows(before, after) {
  const prior = new Map(
    (Array.isArray(before) ? before : []).map((row) => [row.key, [...(row.line_ids ?? [])].sort()]),
  );
  return (Array.isArray(after) ? after : []).filter((row) => {
    const old = prior.get(row.key) ?? [];
    const next = [...(row.line_ids ?? [])].sort();
    return old.length !== next.length || old.some((id, index) => id !== next[index]);
  });
}

function assignedCount(rows, lineId) {
  return (Array.isArray(rows) ? rows : []).filter(
    (row) => Array.isArray(row.line_ids) && row.line_ids.includes(lineId),
  ).length;
}

// A warning appears only when a line had someone before and has nobody after.
export function lineStaffWarnings(before, after, lines) {
  const warnings = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (assignedCount(before, line.id) > 0 && assignedCount(after, line.id) === 0) {
      warnings.push(`Nobody will answer ${line.name}`);
    }
  }
  return warnings;
}

export function lineStaffUpdates(before, after) {
  const prior = new Map(
    (Array.isArray(before) ? before : []).map((row) => [row.key, row]),
  );
  return lineStaffChangedRows(before, after).map((row) => ({
    key: row.key,
    line_ids: [...(row.line_ids ?? [])],
    started_line_ids: [...(prior.get(row.key)?.line_ids ?? [])],
  }));
}
