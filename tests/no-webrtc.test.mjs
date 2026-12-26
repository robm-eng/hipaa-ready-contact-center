import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const FORBIDDEN_DEPENDENCIES = [
  "@telnyx/webrtc",
  "@telnyx/rtc-sipjs",
  "sip.js",
];

const FORBIDDEN_SOURCE = [
  "@telnyx/webrtc",
  "@telnyx/rtc-sipjs",
  "TelnyxRTC",
  "rtc.telnyx.com",
  "sip.js",
  "sip.telnyx.com",
  "RTCPeerConnection",
  "test-desk",
  "TestDesk",
];

async function walk(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (["node_modules", ".next", ".git", ".pglite", "docs", "tests", "contact-center-handoff", ".data", "build"].includes(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else files.push(full);
  }
  return files;
}

test("product has no Telnyx WebRTC or sip.js dependency, source or product", async () => {
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  const declared = {
    ...(manifest.dependencies ?? {}),
    ...(manifest.devDependencies ?? {}),
  };
  const forbiddenDependencies = Object.keys(declared).filter((name) =>
    FORBIDDEN_DEPENDENCIES.some((needle) => name.toLowerCase().includes(needle.toLowerCase())),
  );
  assert.deepEqual(forbiddenDependencies, []);
  assert.equal(declared["sip.js"], undefined, "browser softphone dependency was removed in favor of external endpoints");

  const files = await walk(".");
  const offenders = [];
  for (const file of files) {
    if (!/\.(js|jsx|mjs|ts|tsx|json)$/.test(file)) continue;
    if (file.endsWith("package-lock.json")) continue;
    const text = await readFile(file, "utf8");
    for (const needle of FORBIDDEN_SOURCE) {
      if (text.toLowerCase().includes(needle.toLowerCase())) {
        offenders.push(`${file}: ${needle}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("proxy allows the microphone for this site and denies camera", async () => {
  const proxy = await readFile("proxy.js", "utf8");
  assert.match(proxy, /Permissions-Policy": "microphone=\(self\), camera=\(\)"/);
  assert.equal(/RTCPeerConnection|@telnyx\/webrtc|sip\.js/.test(proxy), false);
});
