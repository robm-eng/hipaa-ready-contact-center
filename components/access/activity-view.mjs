// Plain helpers for the Setup activity log filters. Days are the viewer's own
// local days; the moments sent to the server are exact UTC ISO times.
export function whenRange(when, now = new Date()) {
  if (!when || when === "any") return {};
  const days = when === "7d" ? 7 : when === "30d" ? 30 : 1;
  const year = now.getFullYear();
  const month = now.getMonth();
  const date = now.getDate();
  const start = new Date(year, month, date - (days - 1), 0, 0, 0, 0);
  const end = new Date(year, month, date + 1, 0, 0, 0, 0);
  return { from: start.toISOString(), to: end.toISOString() };
}

export function buildAuditQuery(filters = {}, now = new Date()) {
  const params = new URLSearchParams();
  if (filters.person) params.set("person", filters.person);
  if (filters.type) params.set("type", filters.type);
  const range = whenRange(filters.when, now);
  if (range.from) params.set("from", range.from);
  if (range.to) params.set("to", range.to);
  if (filters.cursor) params.set("cursor", String(filters.cursor));
  return params.toString();
}
