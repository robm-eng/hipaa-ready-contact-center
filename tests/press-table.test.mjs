// Point 2 of connect-4: the press count table covers every person press on
// both doors with sign-in on. A short run keeps trips and saves before the
// answer at one for every press.
import test from "node:test";
import assert from "node:assert/strict";

const { PRESS_ACTIONS, MADE_UP_ROLE, runPressTable, formatTable } = await import(
  "../scripts/press-table.mjs"
);

test("every press on both doors is one trip and one save before the answer", async () => {
  const rows = await runPressTable({ samples: 1 });
  assert.equal(rows.length, PRESS_ACTIONS.length * 2);
  assert.deepEqual(
    rows.map((row) => row.action),
    PRESS_ACTIONS.flatMap((action) => [action, action]),
    "every press appears once per door",
  );
  for (const row of rows) {
    assert.equal(row.trips, 1, `${row.action} (${row.door}) trips`);
    assert.equal(row.savesBeforeAnswer, 1, `${row.action} (${row.door}) saves before answer`);
    assert.ok(Number.isFinite(row.middleMs) && row.middleMs >= 0, `${row.action} (${row.door}) middle ms`);
    assert.ok(Number.isFinite(row.slowestMs) && row.slowestMs >= row.middleMs, `${row.action} (${row.door}) slowest ms`);
    assert.ok(row.bytes > 0, `${row.action} (${row.door}) bytes`);
  }
  const table = formatTable(rows);
  assert.match(table, /\| Answer \| process \| 1 \| 1 \|/);
  assert.match(table, /\| status \| remote \| 1 \| 1 \|/);
  assert.match(table, /\| Answer \| process \| 1 \| 1 \|.*\| off \|/);
  assert.equal(rows.some((row) => row.recordingStarted), false);
});

test("with recording on, Answer starts recording in the same trip and save", async () => {
  const rows = await runPressTable({
    samples: 1,
    actions: ["Answer", "Hold", "Hang up"],
    recordingOn: true,
  });
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.recording, "on");
    assert.equal(row.trips, 1, `${row.action} (${row.door}) trips`);
    const expectedSaves = row.action === "Answer" && row.door === "remote" ? 2 : 1;
    assert.equal(
      row.savesBeforeAnswer,
      expectedSaves,
      `${row.action} (${row.door}) saves before answer`,
    );
    assert.ok(Number.isFinite(row.middleMs) && row.middleMs >= 0);
    assert.ok(row.recordingStarted, `${row.action} (${row.door}) recording started`);
  }
  const table = formatTable(rows);
  assert.match(table, /\| Answer \| process \| 1 \| 1 \|.*\| on \|/);
  assert.match(table, /\| Answer \| remote \| 1 \| 2 \|.*\| on \|/);
});

test("every press is still one trip and one save with a made-up role", async () => {
  assert.equal(MADE_UP_ROLE.built_in, false);
  assert.equal(MADE_UP_ROLE.id.startsWith("role_"), true);
  const rows = await runPressTable({ samples: 1, role: MADE_UP_ROLE });
  assert.equal(rows.length, PRESS_ACTIONS.length * 2);
  for (const row of rows) {
    assert.equal(row.trips, 1, `${row.action} (${row.door}) trips with made-up role`);
    assert.equal(row.savesBeforeAnswer, 1, `${row.action} (${row.door}) saves before answer with made-up role`);
    assert.ok(Number.isFinite(row.middleMs) && row.middleMs >= 0);
    assert.ok(Number.isFinite(row.slowestMs) && row.slowestMs >= row.middleMs);
    assert.ok(row.bytes > 0);
  }
});
