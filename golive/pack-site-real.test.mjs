// Real pack run: packs HEAD with golive/pack-site.sh into a temporary folder,
// starts the packed site with node server.mjs on a free port in 3140-3160
// without any Telnyx key, checks /health, the sign-in page and that the page
// version matches the server version, then changes the folder's
// build-version.txt, rebuilds from source in that folder, starts it again and
// checks the new version. Stops each server by pid and removes the folder.
// This is part of the release battery, not the quick suite, because it runs
// full Next builds.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PAGE_VERSION_HEADER,
  pageVersionFromHtml,
  pageVersionFromScript,
  scriptUrlsFromHtml,
} from "./page-version-check.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACK_SCRIPT = path.join(REPO_ROOT, "golive", "pack-site.sh");
const SCRUB_KEYS = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "TELNYX_LITELLM_API_KEY",
  "CC_BUILD_VERSION",
];

function scrubbedEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of SCRUB_KEYS) delete env[key];
  return env;
}

function freePortInRange() {
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      if (port > 3160) return reject(new Error("no free port in 3140-3160"));
      const probe = net.createServer();
      probe.once("error", () => tryPort(port + 1));
      probe.listen(port, "127.0.0.1", () => {
        probe.close(() => resolve(port));
      });
    };
    tryPort(3140);
  });
}

async function waitFor(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = new Error(`status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw lastError ?? new Error(`timed out waiting for ${url}`);
}

function stopPid(pid) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    process.kill(pid, "SIGTERM");
    const poll = setInterval(() => {
      try {
        process.kill(pid, 0);
      } catch {
        clearInterval(poll);
        finish();
      }
    }, 100);
    setTimeout(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
      clearInterval(poll);
      finish();
    }, 5000);
  });
}

async function startPackedSite(t, dest) {
  const port = await freePortInRange();
  const env = scrubbedEnv({
    PORT: String(port),
    HOST: "127.0.0.1",
    CC_LOCAL_DB_PATH: ":memory:",
    CC_OPERATOR_PASSWORD: "test-only-password",
  });
  delete env.CC_PERSON_LOGIN;
  const child = spawn(process.execPath, ["server.mjs"], { cwd: dest, env, stdio: "pipe" });
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await stopPid(child.pid);
  };
  t.after(async () => {
    await stop();
  });

  try {
    const health = await waitFor(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.ok, true);

    const signIn = await fetch(`http://127.0.0.1:${port}/__login`);
    assert.equal(signIn.status, 200, `sign-in page status ${signIn.status}`);
    const signInHtml = await signIn.text();
    assert.match(signInHtml, /Sign in/);

    const login = await fetch(`http://127.0.0.1:${port}/__login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-only-password",
      redirect: "manual",
    });
    assert.equal(login.status, 303, `login status ${login.status}`);
    const cookie = String(login.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(cookie, "login sets a session cookie");

    const home = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie },
      redirect: "manual",
    });
    assert.equal(home.status, 200, `home page status ${home.status}`);
    const html = await home.text();
    const scriptVersions = [];
    for (const scriptUrl of scriptUrlsFromHtml(html, `http://127.0.0.1:${port}`)) {
      const script = await fetch(scriptUrl, { headers: { cookie } });
      if (!script.ok) continue;
      const version = pageVersionFromScript(await script.text());
      if (version !== null && !scriptVersions.includes(version)) scriptVersions.push(version);
    }
    const stateProbe = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: { cookie },
    });
    const stateProbeBody = await stateProbe.json();
    const stateVersion = stateProbe.headers.get(PAGE_VERSION_HEADER);
    // The page works with the version it carries: one refresh with that
    // header returns the workspace snapshot, not another reload request.
    const pageVersion = pageVersionFromHtml(html) ?? "";
    const state = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: { cookie, [PAGE_VERSION_HEADER]: pageVersion },
    });
    const stateBody = await state.json();
    return {
      body,
      port,
      stateProbeBody,
      stateVersion,
      stateStatus: state.status,
      stateBody,
      pageVersion,
      scriptVersions,
      log: () => log,
      stop,
    };
  } catch (error) {
    error.message += `\nserver log:\n${log.slice(-2000)}`;
    await stop();
    throw error;
  }
}

function assertOneVersionEverywhere(site, expected) {
  assert.equal(site.body.pageVersion, expected, "health page version");
  assert.equal(site.pageVersion, expected, "page meta version");
  assert.deepEqual(site.scriptVersions, [expected], "shipped script version");
  assert.equal(site.stateVersion, expected, "/api/state header version");
  assert.equal(site.stateProbeBody?.reload, true);
  assert.equal(site.stateProbeBody?.pageVersion, expected);
  assert.equal(site.stateStatus, 200, "page state request status");
  assert.notEqual(site.stateBody?.reload, true, "page is not asked to reload again");
  assert.ok(site.stateBody?.snapshot, "page receives the workspace snapshot");
}

function measurePacked(dest) {
  let bytes = 0;
  let files = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const pathName = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(pathName);
      else if (entry.isFile()) {
        files += 1;
        bytes += lstatSync(pathName).size;
      }
    }
  };
  walk(dest);
  return { bytes, files };
}

function assertSmallPackedWithoutModules(dest) {
  const vendor = path.join(dest, "build", "standalone", "vendor");
  assert.equal(existsSync(vendor), true, "standalone vendor is present");
  const vendorInfo = lstatSync(vendor);
  assert.ok(
    vendorInfo.isSymbolicLink() || vendorInfo.isDirectory(),
    "standalone vendor is a symlink or directory, never a FULL library copy",
  );
  if (vendorInfo.isSymbolicLink()) {
    const real = lstatSync(path.join(dest, "build", "standalone", "vendor"), {
      throwIfNoEntry: false,
    });
    assert.ok(real, "vendor symlink entry exists");
  }
  const { bytes, files } = measurePacked(dest);
  assert.ok(bytes <= 25 * 1024 * 1024, `packed folder ${bytes} bytes is over 25 MB`);
  assert.ok(files <= 2000, `packed folder has ${files} files, over 2,000`);
  assert.equal(
    readdirSync(path.join(dest, "build", "standalone")).includes("node_modules"),
    false,
    "standalone has no node_modules folder or link",
  );
  return { bytes, files };
}

function buildInFolder(t, dest, packEnv) {
  symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(dest, "node_modules"), "dir");
  const build = spawnSync("npm", ["run", "build"], {
    cwd: dest,
    env: packEnv,
    encoding: "utf8",
    timeout: 600000,
  });
  try {
    unlinkSync(path.join(dest, "node_modules"));
  } catch {}
  assert.equal(build.status, 0, (build.stderr || build.stdout).slice(-4000));
  assert.equal(existsSync(path.join(dest, "node_modules")), false);
  assert.equal(existsSync(path.join(dest, "build", "standalone", "server.js")), true);
  assertSmallPackedWithoutModules(dest);
}

test("packed site builds one version everywhere, also after a second build without the file", async (t) => {
  const dest = mkdtempSync(path.join(os.tmpdir(), "packsite-real-"));
  t.after(() => rmSync(dest, { recursive: true, force: true }));
  rmSync(dest, { recursive: true, force: true });

  const packEnv = scrubbedEnv({ PACK_REPO: REPO_ROOT });
  const pack = spawnSync("bash", [PACK_SCRIPT, "HEAD", dest], {
    cwd: REPO_ROOT,
    env: packEnv,
    encoding: "utf8",
    timeout: 600000,
  });
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);

  assert.equal(lstatSync(path.join(dest, "node_modules"), { throwIfNoEntry: false }), undefined);
  assert.equal(existsSync(path.join(dest, "build", "standalone", "server.js")), true);
  const packedSize = assertSmallPackedWithoutModules(dest);
  assert.ok(packedSize.files > 0 && packedSize.bytes > 0, "packed folder is not empty");

  const head = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "--short=12", "HEAD"], {
    encoding: "utf8",
  });
  assert.equal(head.status, 0, head.stderr);
  const firstExpected = head.stdout.trim();
  assert.equal(readFileSync(path.join(dest, "build-version.txt"), "utf8").trim(), firstExpected);

  const first = await startPackedSite(t, dest);
  assertOneVersionEverywhere(first, firstExpected);
  assert.notEqual(first.pageVersion, "dev");
  await first.stop();

  // A second build from the same packed folder picks up a new file value,
  // as a shipping tool rebuilding from source would; the page, shipped
  // scripts and server all carry the new value.
  const secondVersion = "second-build-20261225";
  writeFileSync(path.join(dest, "build-version.txt"), `${secondVersion}\n`);
  buildInFolder(t, dest, packEnv);
  const second = await startPackedSite(t, dest);
  assertOneVersionEverywhere(second, secondVersion);
  assert.notEqual(second.body.pageVersion, first.body.pageVersion);
  await second.stop();

  // Without build-version.txt and without CC_BUILD_VERSION the build uses
  // the constant "dev" on page and server alike; the page still works and
  // is never locked behind the reload notice.
  unlinkSync(path.join(dest, "build-version.txt"));
  buildInFolder(t, dest, packEnv);
  const dev = await startPackedSite(t, dest);
  assertOneVersionEverywhere(dev, "dev");
  await dev.stop();
});
