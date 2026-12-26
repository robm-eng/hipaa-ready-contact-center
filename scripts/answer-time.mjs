// Measures Answer route press -> first caller sound at Maya's browser, in the
// in-process full world only. Not a test and has no pass/fail threshold.
// Real network, Telnyx and the hosted store are not in this loop.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openWorld } from "../tests/helpers/full-world.mjs";

const RUNS = 20;
const FRAME_INTERVAL_MS = 20;
const FEED_WARMUP_MS = 40;
const GIVE_UP_MS = 10000;

function startCallerFeeder(world) {
  let index = 0;
  const timer = setInterval(() => {
    if (!world.telnyx || world.telnyx.readyState !== 1) return;
    const frame = Buffer.alloc(160);
    for (let i = 0; i < 160; i++) {
      frame[i] = (index * 13 + i * 3 + 17) & 0xff;
    }
    index += 1;
    try {
      world.telnyx.recvJson({
        event: "media",
        media: { payload: frame.toString("base64") },
      });
    } catch {}
  }, FRAME_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function runOne({ recording = false } = {}) {
  const world = await openWorld({ recording });
  let stopFeeder = () => {};
  try {
    await world.connect("agt_maya", { join: false });
    const callId = await world.callIn();
    // The workspace connects the browser phone before pressing Answer.
    await world.join("agt_maya");
    await world.pump();

    const engine = world.clients.agt_maya.engine;
    const originalHandle = engine.handleIncoming.bind(engine);
    let firstSoundAt = null;
    engine.handleIncoming = (frame) => {
      if (firstSoundAt == null) firstSoundAt = performance.now();
      return originalHandle(frame);
    };

    stopFeeder = startCallerFeeder(world);
    await new Promise((resolve) => setTimeout(resolve, FEED_WARMUP_MS));

    const startedAt = performance.now();
    const answer = world.route("agt_maya", "POST", "/api/calls", {
      action: "answer",
      callId,
    });
    const res = await answer;
    if (res.status !== 200) {
      throw new Error(`answer route failed: ${res.status} ${await res.clone().text()}`);
    }
    const deadline = performance.now() + GIVE_UP_MS;
    while (firstSoundAt == null) {
      await world.pump();
      if (firstSoundAt == null) {
        if (performance.now() > deadline) {
          throw new Error("no caller sound reached Maya's browser");
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    const call = world.app.center.read()[`call:${callId}`];
    return {
      ms: firstSoundAt - startedAt,
      recordingStatus: call?.recording?.status ?? "none",
    };
  } finally {
    stopFeeder();
    await world.close();
  }
}

export async function measureAnswer({ recording = false, runs = RUNS } = {}) {
  const times = [];
  const statuses = new Set();
  for (let i = 0; i < runs; i += 1) {
    const one = await runOne({ recording });
    times.push(one.ms);
    statuses.add(one.recordingStatus);
  }
  const sorted = [...times].sort((a, b) => a - b);
  const middle = (sorted[runs / 2 - 1] + sorted[runs / 2]) / 2;
  const worst = sorted[runs - 1];
  return { runs, middle, worst, statuses: [...statuses] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  for (const recording of [false, true]) {
    const result = await measureAnswer({ recording });
    console.log(
      `recording ${recording ? "on" : "off"}: middle ${result.middle.toFixed(1)} ms, worst ${result.worst.toFixed(1)} ms, status ${result.statuses.join("/")}`,
    );
  }
}
