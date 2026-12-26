import { lineColor } from "./line-colors.mjs";

export const CHART_MIN_MINUTES = 5;
export const CHART_OVER_SECONDS = 120;

const LABEL_CHAR_WIDTH = 6.4;
const LABEL_PAD = 16;
const LABEL_GAP = 8;
const LABEL_DOT_GAP = 10;

// The shared time axis starts at 5 minutes and grows a minute at a time.
export function chartAxis(secondsList = []) {
  const longest = secondsList.reduce(
    (max, seconds) => Math.max(max, Number(seconds) || 0),
    0,
  );
  const maxMinutes = Math.max(CHART_MIN_MINUTES, Math.ceil(longest / 60));
  return {
    maxMinutes,
    span: maxMinutes * 60,
    ticks: Array.from({ length: maxMinutes + 1 }, (_, minute) => minute),
  };
}

export function tickLabel(minute) {
  return minute === 0 ? "0" : minute + " min";
}

export function chartPct(seconds, span) {
  if (!(span > 0)) return 0;
  return Math.max(0, Math.min(100, (seconds / span) * 100));
}

// Dots sit at their wait time; names go to the right unless that would cross
// the right edge, then to the left. A second level appears only when labels
// would touch.
export function placeMarks(entries, width, span) {
  const plotWidth = Math.max(1, Number(width) || 1);
  const overEdge = (CHART_OVER_SECONDS / span) * plotWidth;
  const placed = [];
  const marks = [...entries]
    .sort((a, b) => a.seconds - b.seconds)
    .map((entry) => {
      const seconds = Math.max(
        0,
        Math.min(span, Number(entry.seconds) || 0),
      );
      const x = (seconds / span) * plotWidth;
      const text = entry.name + " " + entry.timeText;
      const estimate = text.length * LABEL_CHAR_WIDTH + LABEL_PAD;
      const place = (side) => {
        if (side === "right") {
          const start = x + LABEL_DOT_GAP;
          return { side, start, end: start + estimate };
        }
        const end = x - LABEL_DOT_GAP;
        return { side, start: end - estimate, end };
      };
      const isOver = seconds >= CHART_OVER_SECONDS;
      const fits = (box) =>
        box.start >= 2 &&
        box.end <= plotWidth - 4 &&
        (isOver ? box.start >= overEdge : box.end <= overEdge);
      const right = place("right");
      const left = place("left");
      let box = fits(right) ? right : fits(left) ? left : null;
      if (!box) {
        box = right.end <= plotWidth - 4 ? right : left.start >= 2 ? left : right;
      }
      const lastEnd = (level) =>
        placed
          .filter((item) => item.level === level)
          .reduce((max, item) => Math.max(max, item.end), -Infinity);
      let level = [0, 1].find((lv) => lastEnd(lv) + LABEL_GAP <= box.start);
      if (level == null) level = lastEnd(0) <= lastEnd(1) ? 0 : 1;
      placed.push({ level, ...box });
      return {
        ...entry,
        seconds,
        text,
        leftPct: (seconds / span) * 100,
        side: box.side,
        level,
      };
    });
  return { marks, twoLevels: marks.some((mark) => mark.level === 1) };
}

export function chartRows(lines, entries, width, span) {
  return lines.map((line) => {
    const own = entries.filter((entry) => entry.lineId === line.id);
    const { marks, twoLevels } = placeMarks(own, width, span);
    return {
      ...line,
      color: lineColor(line.id, lines),
      marks,
      twoLevels,
    };
  });
}
