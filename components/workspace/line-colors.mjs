// One color for each queue line, in queue order. Every screen reads the same
// table so a line keeps its color wherever its name shows.
export const LINE_COLORS = [
  "#2453c6",
  "#7a3f97",
  "#0b7180",
  "#a3466f",
  "#4d5fa8",
  "#5f6b2c",
];

// Lighter versions for dark theme bars and dots, keeping them at 3:1 or more
// against the dark page.
export const LINE_ON_INK = [
  "#b8c7ff",
  "#e3c4f7",
  "#9be7f0",
  "#ffc4dc",
  "#c4cdff",
  "#dbe7a8",
];

export function lineColor(lineId, lines = []) {
  if (!lineId || !Array.isArray(lines)) return "";
  const index = lines.findIndex((line) => line?.id === lineId);
  return index < 0 ? "" : LINE_COLORS[index % LINE_COLORS.length];
}

export function lineColorOnInk(color) {
  if (!color) return "";
  const index = LINE_COLORS.indexOf(String(color).toLowerCase());
  return index < 0 ? "" : LINE_ON_INK[index];
}
