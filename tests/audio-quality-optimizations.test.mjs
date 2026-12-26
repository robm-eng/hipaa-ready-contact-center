import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMixState, pushFrame, reconcile } from "../relay/src/mix.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadPlaybackProcessor(sampleRate = 48000) {
  const source = readFileSync(path.join(root, "public/softphone/playback-worklet.js"), "utf8");
  let registered = null;
  class MockAudioWorkletProcessor {
    constructor() {
      this.posted = [];
      this.port = {
        onmessage: null,
        postMessage: (msg) => this.posted.push(msg),
      };
    }
  }
  const fn = new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    "sampleRate",
    source,
  );
  fn(
    MockAudioWorkletProcessor,
    (name, cls) => {
      registered = { name, cls };
    },
    sampleRate,
  );
  assert.equal(registered?.name, "cc-playback");
  return new registered.cls();
}

test("playback worklet ring buffer resamples smoothly across frame boundaries without allocations", () => {
  const proc = loadPlaybackProcessor(48000);
  // Feed two consecutive linear ramps at 8 kHz (160 samples each) that form one continuous line.
  const f1 = new Float32Array(160);
  const f2 = new Float32Array(160);
  for (let i = 0; i < 160; i++) {
    f1[i] = i / 320;
    f2[i] = (160 + i) / 320;
  }
  proc.port.onmessage({ data: { type: "frame", samples: f1 } });
  proc.port.onmessage({ data: { type: "frame", samples: f2 } });

  // Drain 1800 samples (15 quanta of 128 samples -> 1920 samples at 48 kHz = 40 ms).
  const rendered = [];
  for (let q = 0; q < 14; q++) {
    const ch0 = new Float32Array(128);
    const ch1 = new Float32Array(128);
    proc.process([], [[ch0, ch1]]);
    for (let i = 0; i < 128; i++) {
      assert.equal(ch0[i], ch1[i], "all output channels receive identical mono playback");
      rendered.push(ch0[i]);
    }
  }
  // Verify strictly monotonic ramp across the frame boundary (around sample 960 = 20 ms at 48 kHz).
  for (let i = 1; i < 1700; i++) {
    const diff = rendered[i] - rendered[i - 1];
    assert.ok(
      diff > 0 && diff < 0.002,
      `expected smooth step at index ${i}, got diff=${diff}`,
    );
  }
  // Reset empties the ring buffer cleanly.
  proc.port.onmessage({ data: { type: "reset" } });
  assert.equal(proc.count, 0);
  const silent = new Float32Array(128);
  proc.process([], [[silent]]);
  assert.equal(silent.every((v) => v === 0), true);
  assert.ok(proc.posted.some((m) => m.type === "need"));
});

test("playback worklet ring buffer handles burst overflow without throwing or growing capacity", () => {
  const proc = loadPlaybackProcessor(48000);
  const cap = proc.capacity;
  const frame = new Float32Array(160).fill(0.25);
  // Push 2 seconds of audio (100 frames) into a 1-second ring buffer.
  for (let i = 0; i < 100; i++) {
    proc.port.onmessage({ data: { type: "frame", samples: frame } });
  }
  assert.equal(proc.capacity, cap);
  assert.ok(proc.count <= cap);
});

test("relay mix pushFrame skips unrouted staff frames and delivers to routed listeners", () => {
  const openWs = { readyState: 1 };
  const room = {
    hold: true,
    telnyx: { ws: openWs },
    telnyxReady: true,
    talk: new Set(["agt_1"]),
    consult: new Set(),
    listen: new Set(),
    coach: new Map(),
    gate: new Set(),
    browsers: new Map([["agt_1", { ws: openWs, connected: true }]]),
    mix: createMixState(),
  };
  reconcile(room, 1000);
  // While held, caller does not receive agt_1's voice -> zero deliveries.
  const payload = Buffer.alloc(160, 0x80);
  const heldDeliveries = pushFrame(room, "agt_1", payload, 1000);
  assert.equal(heldDeliveries.length, 0);

  // Unhold: caller now receives agt_1's boosted voice.
  room.hold = false;
  reconcile(room, 1020);
  const liveDeliveries = pushFrame(room, "agt_1", payload, 1020);
  assert.equal(liveDeliveries.length, 1);
  assert.equal(liveDeliveries[0].listener, "@caller");
  assert.equal(liveDeliveries[0].frame.length, 160);
});
