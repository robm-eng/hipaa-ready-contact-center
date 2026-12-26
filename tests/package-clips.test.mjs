import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CLIP_IDS } from "../lib/clips.mjs";
import { missingClips, clipStatusLine } from "../scripts/package-clips.mjs";

test("package-clips lists missing clip ids and prints one clear line", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cc-package-clips-"));
  try {
    await writeFile(path.join(tmp, "position_1.ulaw"), Buffer.from([0xff]));
    await mkdir(path.join(tmp, "standin"), { recursive: true });
    await writeFile(path.join(tmp, "standin", "callback_offer.ulaw"), Buffer.from([0xff]));
    const missing = missingClips({ clipsDir: tmp });
    assert.equal(missing.includes("position_1"), false);
    assert.equal(missing.includes("callback_offer"), false);
    assert.deepEqual(missing, CLIP_IDS.filter((id) => !["position_1", "callback_offer"].includes(id)));
    const line = clipStatusLine(missing);
    assert.equal(line.includes("\n"), false);
    assert.match(line, new RegExp(`^package-clips: ${missing.length} of ${CLIP_IDS.length} caller clips missing`));
    assert.ok(line.includes(missing[0]));
    assert.match(clipStatusLine([]), new RegExp(`^package-clips: all ${CLIP_IDS.length} caller clips are present`));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("npm run build runs package-clips so the build prints the missing clip line", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  assert.match(pkg.scripts.build, /node scripts\/package-clips\.mjs/);
});
