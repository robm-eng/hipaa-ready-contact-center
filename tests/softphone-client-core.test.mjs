import test from "node:test";
import assert from "node:assert/strict";
import {
  mapMicError,
  mapLevel,
  MIC_BLOCKED_MESSAGE,
  NO_MIC_MESSAGE,
  MIC_CONSTRAINTS,
  MIC_UNAVAILABLE_MESSAGE,
} from "../lib/softphone-client/audio-engine.mjs";

test("microphone errors map to plain states and words", () => {
  const denied = mapMicError({ name: "NotAllowedError" });
  assert.equal(denied.mic, "denied");
  assert.equal(denied.kind, "denied");
  assert.equal(denied.message, MIC_BLOCKED_MESSAGE);
  assert.match(denied.message, /allow/i);

  const missing = mapMicError({ name: "NotFoundError" });
  assert.equal(missing.mic, "none");
  assert.equal(missing.message, NO_MIC_MESSAGE);

  const gone = mapMicError({ name: "OverconstrainedError" });
  assert.equal(gone.mic, "none");

  const busy = mapMicError({ name: "NotReadableError" });
  assert.equal(busy.mic, "prompt");
  assert.equal(busy.message, MIC_UNAVAILABLE_MESSAGE);

  // Unknown failures never claim the mic is granted.
  assert.equal(mapMicError(new Error("boom")).mic, "prompt");
  assert.equal(mapMicError(undefined).mic, "prompt");
});

test("capture constraints keep echo cancellation, noise suppression and gain", () => {
  assert.deepEqual(MIC_CONSTRAINTS, {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  });
});

test("level meter maps silence to zero and speech into a readable range", () => {
  assert.equal(mapLevel(0), 0);
  assert.equal(mapLevel(0.0001), 0);
  const quiet = mapLevel(0.02);
  const speech = mapLevel(0.1);
  const loud = mapLevel(0.8);
  assert.ok(quiet > 0.05 && quiet < speech, "quiet speech shows on the meter");
  assert.ok(speech > 0.35 && speech < 0.9, "normal speech is visible");
  assert.ok(loud <= 1 && loud > speech, "loud sound is capped at one");
  assert.equal(mapLevel(10), 1);
});
