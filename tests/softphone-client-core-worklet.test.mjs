import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

async function walk(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else files.push(full);
  }
  return files;
}

test("browser softphone uses AudioWorklet processors, never ScriptProcessor", async () => {
  const worklets = await readdir("public/softphone");
  assert.deepEqual(worklets.sort(), [
    "capture-worklet.js",
    "playback-worklet.js",
    "ticker-worker.js",
  ]);
  const capture = await readFile("public/softphone/capture-worklet.js", "utf8");
  const playback = await readFile("public/softphone/playback-worklet.js", "utf8");
  assert.match(capture, /registerProcessor\("cc-capture"/);
  assert.match(playback, /registerProcessor\("cc-playback"/);
  for (const file of [...(await walk("public/softphone")), ...(await walk("lib/softphone-client"))]) {
    const text = await readFile(file, "utf8");
    assert.equal(/ScriptProcessor|createScriptProcessor/.test(text), false, `${file} must not use ScriptProcessor`);
    assert.equal(/RTCPeerConnection|@telnyx\/webrtc|sip\.js|sip\.telnyx\.com/i.test(text), false, `${file} must not use WebRTC calling`);
  }
});

test("capture worklet stops sending sound while muted", async () => {
  const capture = await readFile("public/softphone/capture-worklet.js", "utf8");
  // Mute is applied in the worklet itself (not only in the main thread) and
  // the mute message resets any partly filled block.
  assert.match(capture, /msg\.type === "mute"[\s\S]{0,200}this\.muted = Boolean\(msg\.on\)/);
  assert.match(capture, /if \(this\.muted\) return true;/);
  const afterMuteTest = capture.slice(capture.indexOf("process(inputs, outputs)"));
  assert.match(afterMuteTest, /if \(this\.muted\) return true;\s*\n\s*const channel/);
});
