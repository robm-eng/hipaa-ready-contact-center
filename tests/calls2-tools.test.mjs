import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

function waitChild(child, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child timed out: ${out.slice(-200)} ${err.slice(-200)}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test("softphone test tools tell the dialer Call button from sidebar Call back buttons", () => {
  const selectors = require("../tools/softphone-tests/selectors.cjs");
  assert.equal(selectors.isCallButtonText("Call"), true);
  assert.equal(selectors.isCallButtonText("  Call  "), true);
  assert.equal(selectors.isCallButtonText("Call back"), false);
  assert.equal(selectors.isCallButtonText("Call back Jordan Alvarez"), false);
  assert.equal(selectors.isCallButtonText("Calling"), false);
  assert.equal(selectors.CALL_BUTTON_NAME.test("Call"), true);
  assert.equal(selectors.CALL_BUTTON_NAME.test("Call back"), false);
});

test("a failed softphone test hangs up its caller even while the caller is still waiting", async () => {
  const { createFakeTelnyx } = require("../tools/softphone-tests/local/fake-telnyx.cjs");
  const fake = createFakeTelnyx({ appUrl: "http://127.0.0.1:9", host: "127.0.0.1", port: 0, quiet: true });
  let url = null;
  try {
    url = (await fake.listen()).url;
    const env = { ...process.env };
    for (const key of ["COPY_TEST", "SOFTPHONE_COPY"]) delete env[key];
    env.SOFTPHONE_LOCAL = "1";
    env.SOFTPHONE_APP_URL = "http://127.0.0.1:9";
    env.SOFTPHONE_RELAY_URL = "http://127.0.0.1:9";
    env.SOFTPHONE_FAKE_TELNYX_URL = url;
    const script = `
      const { runTest } = require(${JSON.stringify(path.join(ROOT, "tools/softphone-tests/scenario.cjs"))});
      const config = require(${JSON.stringify(path.join(ROOT, "tools/softphone-tests/config.cjs"))});
      runTest({
        id: "calls2-unit-fail-cleanup",
        maxSeconds: 1,
        run: async (ctx) => {
          await ctx.placeInbound({ from: config.CALLER_FROM });
          await new Promise((resolve) => setTimeout(resolve, 6000));
        },
      });
    `;
    const child = spawn(process.execPath, ["-e", script], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    const done = await waitChild(child);
    assert.equal(done.code, 1, `child exits failed: ${done.err.slice(-300)}`);
    const calls = [...fake.calls.values()];
    assert.equal(calls.length, 1, "the test placed one inbound caller");
    assert.equal(calls[0].state, "hangup", "failed test cleanup hung up the caller");
    assert.equal(calls[0].endedBy, "caller", "the caller leg was hung up by its call control id");
  } finally {
    await fake.close().catch(() => {});
  }
});
