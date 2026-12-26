// Runs tests/t-delay.cjs unchanged with marks-helper.cjs attached (TEST ONLY).
// No existing test/app/relay file is edited: this wrapper patches scenario's
// runTest in memory so it can see the staff page and the active browser call
// room id, then starts the marks helper for that room.
//
// Live command (same env as the normal live delay test):
//   DELAY_MARKS=1 node tools/softphone-tests/runner.cjs --execute --only=delay
// (the runner opens the app test run and swaps the delay test for this
// wrapper; see runner.cjs), or directly:
//   SOFTPHONE_MARKS_OUT=/path/delay.marks.json \
//     node tools/softphone-tests/marks-run-delay.cjs
//
// Output: helper JSON at SOFTPHONE_MARKS_OUT (default
// tools/softphone-tests/out/marks-delay-<stamp>.json; one file per call room).
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const helper = require("./marks-helper.cjs");
const scenario = require("./scenario.cjs");

const origRunTest = scenario.runTest;
const startedAt = new Date().toISOString().replace(/[:.]/g, "-");
const baseOut =
  process.env.SOFTPHONE_MARKS_OUT
    ? path.resolve(process.env.SOFTPHONE_MARKS_OUT)
    : path.join(__dirname, "out", `marks-delay-${startedAt}.json`);

function outForIndex(i) {
  if (i === 0) return baseOut;
  const ext = path.extname(baseOut) || ".json";
  const stem = baseOut.slice(0, baseOut.length - ext.length);
  return `${stem}-${i + 1}${ext}`;
}

scenario.runTest = (def) =>
  origRunTest({
    ...def,
    async run(ctx) {
      const watchers = new Map(); // room -> { watcher, outPath }
      const order = [];
      let poller = null;
      let polling = false;
      let stopped = false;

      const stopAll = () => {
        if (stopped) return;
        stopped = true;
        if (poller) clearInterval(poller);
        poller = null;
        for (const { watcher, outPath } of watchers.values()) {
          try {
            const doc = watcher.stop();
            const last = doc.samples[doc.samples.length - 1] || null;
            console.log(
              `marks: room=${doc.room} samples=${doc.samples.length} arms=${doc.control.arms} ` +
                `marksSent=${last?.counters?.marksSent ?? 0} markRtt=${JSON.stringify(last?.markRtt || null)} out=${outPath}`,
            );
          } catch {}
        }
      };

      const findActiveRoom = (state) => {
        const calls = Array.isArray(state?.snapshot?.calls) ? state.snapshot.calls : [];
        for (const c of calls) {
          if (!c || !c.id) continue;
          if (["ended", "transferred"].includes(c.state)) continue;
          const browserCall =
            c.staff_audio === "browser" ||
            c.stream_state !== undefined ||
            c.stream_via_dial === true ||
            c.stream_answer_sent === true ||
            c.stream_ring === true;
          if (browserCall) return c.id;
        }
        return null;
      };

      const watchStaff = (staff) => {
        if (!staff || !staff.page) return;
        if (poller) return;
        poller = setInterval(async () => {
          if (polling || stopped) return;
          polling = true;
          try {
            if (staff.page.isClosed?.()) return;
            const state = await ctx.appState(staff);
            const room = findActiveRoom(state);
            if (!room || watchers.has(room)) return;
            const outPath = outForIndex(order.length);
            order.push(room);
            const watcher = await helper.startMarksWatch({
              room,
              relayUrl: process.env.SOFTPHONE_RELAY_URL || helper.DEFAULT_RELAY_URL,
              secretFile: helper.DEFAULT_SECRET_FILE,
              outPath,
              page: staff.page,
              intervalMs: 2000,
              durationMs: 180000,
              log: (line) => console.log(`marks: ${line}`),
            });
            watchers.set(room, { watcher, outPath });
            console.log(`marks: watching room=${room} out=${outPath}`);
          } catch (error) {
            console.log(`marks: helper error ${String(error && error.message ? error.message : error).slice(0, 160)}`);
          } finally {
            polling = false;
          }
        }, 500);
        poller.unref?.();
      };

      const origLaunch = ctx.launchStaff.bind(ctx);
      ctx.launchStaff = async (...args) => {
        const staff = await origLaunch(...args);
        try {
          watchStaff(staff);
        } catch (error) {
          console.log(`marks: attach error ${String(error && error.message ? error.message : error).slice(0, 160)}`);
        }
        return staff;
      };

      try {
        return await def.run(ctx);
      } finally {
        stopAll();
      }
    },
  });

require("./tests/t-delay.cjs");
