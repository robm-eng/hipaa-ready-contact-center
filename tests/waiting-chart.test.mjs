import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LINE_COLORS,
  LINE_ON_INK,
  lineColor,
  lineColorOnInk,
} from "../components/workspace/line-colors.mjs";
import {
  chartAxis,
  chartRows,
  placeMarks,
  tickLabel,
} from "../components/workspace/waiting-chart.mjs";

const mark = (id, seconds, extra = {}) => ({
  kind: "call",
  id,
  name: "Caller " + id,
  timeText:
    Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0"),
  seconds,
  ...extra,
});

test("Waiting now axis starts at 0 to 5 minutes and grows with the longest wait", () => {
  assert.deepEqual(chartAxis([]), {
    maxMinutes: 5,
    span: 300,
    ticks: [0, 1, 2, 3, 4, 5],
  });
  assert.deepEqual(chartAxis([0, 170, 299]).ticks, [0, 1, 2, 3, 4, 5]);
  assert.equal(chartAxis([300]).maxMinutes, 5);
  assert.deepEqual(chartAxis([301]), {
    maxMinutes: 6,
    span: 360,
    ticks: [0, 1, 2, 3, 4, 5, 6],
  });
  assert.equal(chartAxis([361]).maxMinutes, 7);
  assert.equal(chartAxis([545]).maxMinutes, 10);
  assert.equal(chartAxis([601]).span, 660);
  assert.deepEqual(chartAxis([601]).ticks, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(tickLabel(0), "0");
  assert.equal(tickLabel(1), "1 min");
  assert.equal(tickLabel(11), "11 min");
});

test("labels sit right of the dot unless they would cross the right edge, then left", () => {
  const { marks, twoLevels } = placeMarks([mark("ann", 30)], 800, 300);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].side, "right");
  assert.equal(marks[0].level, 0);
  assert.equal(marks[0].text, "Caller ann 0:30");
  assert.ok(Math.abs(marks[0].leftPct - 10) < 0.001);
  assert.equal(twoLevels, false);

  const edge = placeMarks([mark("bea", 295)], 800, 300);
  assert.equal(edge.marks[0].side, "left");
  assert.equal(edge.marks[0].level, 0);
  assert.equal(edge.marks[0].leftPct > 98, true);
});

test("labels stay on their own side of the over-2-min edge and inside the plot", () => {
  const edge = (120 / 300) * 800; // 320
  const below = placeMarks([mark("ann", 100)], 800, 300);
  assert.equal(below.marks[0].side, "left");
  assert.ok((100 / 300) * 800 - 10 <= edge);
  assert.ok((100 / 300) * 800 - 10 >= 2);

  const above = placeMarks([mark("bea", 125)], 800, 300);
  assert.equal(above.marks[0].side, "right");
  assert.ok((125 / 300) * 800 + 10 >= edge);

  const rightEdge = placeMarks([mark("cam", 295)], 800, 300);
  assert.equal(rightEdge.marks[0].side, "left");
  assert.ok((295 / 300) * 800 - 10 >= edge);

  const narrowEdge = (120 / 300) * 400; // 160
  const narrow = placeMarks([mark("dee", 110)], 400, 300);
  assert.equal(narrow.marks[0].side, "left");
  assert.ok((110 / 300) * 400 - 10 <= narrowEdge);
});

test("labels only drop to a second level when they are close", () => {
  const far = placeMarks([mark("ann", 20), mark("bea", 150)], 800, 300);
  assert.deepEqual(far.marks.map((item) => item.level), [0, 0]);
  assert.equal(far.twoLevels, false);

  const close = placeMarks([mark("ann", 30), mark("bea", 32)], 800, 300);
  assert.deepEqual(close.marks.map((item) => item.id), ["ann", "bea"]);
  assert.deepEqual(close.marks.map((item) => item.level), [0, 1]);
  assert.equal(close.twoLevels, true);

  const three = placeMarks(
    [mark("ann", 30), mark("bea", 31), mark("cam", 32)],
    800,
    300,
  );
  assert.equal(three.twoLevels, true);
  assert.equal(
    three.marks.every((item) => item.level === 0 || item.level === 1),
    true,
  );

  const ordered = placeMarks([mark("late", 100), mark("early", 10)], 800, 300);
  assert.deepEqual(ordered.marks.map((item) => item.id), ["early", "late"]);
});

test("chart rows keep line order, line colors and group callers by line", () => {
  const lines = LINE_COLORS.map((_, index) => ({
    id: "line_" + index,
    name: "Line " + index,
  }));
  lines.push({ id: "line_6", name: "Line 6" });
  const entries = [
    { ...mark("bea", 60), lineId: "line_1" },
    { ...mark("ann", 20), lineId: "line_1" },
    { ...mark("cam", 150), lineId: "line_0" },
  ];
  const rows = chartRows(lines, entries, 800, 300);
  assert.deepEqual(rows.map((row) => row.id), lines.map((line) => line.id));
  assert.deepEqual(
    rows.map((row) => row.color),
    [...LINE_COLORS, LINE_COLORS[0]],
  );
  assert.deepEqual(rows[0].marks.map((item) => item.id), ["cam"]);
  assert.deepEqual(rows[1].marks.map((item) => item.id), ["ann", "bea"]);
  assert.equal(rows[2].marks.length, 0);
  assert.equal(rows[2].twoLevels, false);
});

test("line colors come from one helper in fixed order, light and dark", () => {
  assert.deepEqual(LINE_COLORS, [
    "#2453c6",
    "#7a3f97",
    "#0b7180",
    "#a3466f",
    "#4d5fa8",
    "#5f6b2c",
  ]);
  assert.equal(LINE_COLORS.length, LINE_ON_INK.length);
  const lines = LINE_COLORS.map((_, index) => ({ id: "l" + index }));
  LINE_COLORS.forEach((color, index) => {
    assert.equal(lineColor("l" + index, lines), color);
    assert.equal(lineColorOnInk(color), LINE_ON_INK[index]);
  });
  assert.equal(lineColor("l7", [...lines, { id: "l7" }]), LINE_COLORS[0]);
  assert.equal(lineColorOnInk("#2453C6"), LINE_ON_INK[0]);
  assert.equal(lineColor("missing", lines), "");
  assert.equal(lineColor("", lines), "");
  assert.equal(lineColor("l0", []), "");
  assert.equal(lineColorOnInk("#ffffff"), "");
});

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((index) => {
    const value = parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.03928
      ? value / 12.92
      : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort(
    (x, y) => y - x,
  );
  return (light + 0.05) / (dark + 0.05);
}

test("chart, board and navy tokens stay readable in light and dark", () => {
  const css = readFileSync(
    new URL("../app/design-system.css", import.meta.url),
    "utf8",
  );
  const pair = (name) => {
    const match = css.match(
      new RegExp(
        `--${name}:\\s*light-dark\\(\\s*(#[0-9a-fA-F]{6})\\s*,\\s*(#[0-9a-fA-F]{6})\\s*\\)`,
      ),
    );
    assert.ok(match, `light-dark pair for --${name}`);
    return { light: match[1].toLowerCase(), dark: match[2].toLowerCase() };
  };
  const paper = pair("paper");
  const tint = pair("over-tint");
  const ink = pair("ink");
  const muted = pair("muted");
  const danger = pair("danger");
  const boardBg = pair("board-bg");
  const boardInk = pair("board-ink");
  const boardMuted = pair("board-muted");
  const navy = pair("navy");

  for (const theme of ["light", "dark"]) {
    for (const text of [ink, muted, danger]) {
      assert.ok(contrast(text[theme], paper[theme]) >= 4.5, `text on paper ${theme}`);
      assert.ok(
        contrast(text[theme], tint[theme]) >= 4.5,
        `text on tint ${theme}`,
      );
    }
    for (const text of [boardInk, boardMuted]) {
      assert.ok(
        contrast(text[theme], boardBg[theme]) >= 4.5,
        `board text ${theme}`,
      );
    }
  }
  LINE_COLORS.forEach((color, index) => {
    assert.ok(contrast(color, paper.light) >= 3, `light dot ${color}`);
    assert.ok(contrast(color, tint.light) >= 3, `light dot on tint ${color}`);
    assert.ok(contrast(LINE_ON_INK[index], paper.dark) >= 3, `dark dot ${index}`);
    assert.ok(
      contrast(LINE_ON_INK[index], tint.dark) >= 3,
      `dark dot on tint ${index}`,
    );
  });
  assert.equal(navy.light, "#101c36");
  assert.ok(
    luminance(navy.dark) > luminance(paper.dark),
    "dark sidebar is lighter than the dark page",
  );
  assert.ok(
    contrast(navy.dark, paper.dark) >= 1.25,
    "dark sidebar stays visible against the dark page",
  );
});
