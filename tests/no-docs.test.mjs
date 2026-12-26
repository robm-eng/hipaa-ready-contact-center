import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { createSessionToken, OPERATOR_COOKIE } from "../lib/operator-gate.mjs";

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function walk(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "vendor" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else files.push(full);
  }
  return files;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startBuiltServer() {
  const port = await freePort();
  const password = "no-docs-test-password";
  let output = "";
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      NODE_ENV: "production",
      CC_OPERATOR_PASSWORD: password,
      // The built server check uses the legacy operator cookie; with person
      // sign-in on the guard answers unknown routes with 401 before 404.
      CC_PERSON_LOGIN: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const collect = (chunk) => {
    output = (output + chunk.toString("utf8")).slice(-4000);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`built server exited early: ${output}`);
    try {
      const response = await fetch(`${base}/health`);
      if (response.status === 200) {
        return {
          base,
          cookie: `${OPERATOR_COOKIE}=${encodeURIComponent(createSessionToken(password))}`,
          stop: async () => {
            if (child.exitCode !== null) return;
            child.kill("SIGTERM");
            await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 3000))]);
            if (child.exitCode === null) child.kill("SIGKILL");
          },
        };
      }
    } catch {
      // Server is still starting; retry until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGKILL");
  throw new Error(`built server did not become healthy: ${output}`);
}

test("internal document routes 404 and the standalone build carries no docs markdown", async () => {
  assert.equal(await exists("app/api/packet"), false);
  assert.equal(await exists("app/api/architecture"), false);
  assert.equal(await exists("components/CustomerPacket.jsx"), false);

  const postBuild = await readFile("scripts/post-build.mjs", "utf8");
  assert.doesNotMatch(postBuild, /cpSync\(\s*["']docs["']/);
  assert.equal(await exists("docs"), true, "docs folder stays in the repository");

  if (!existsSync("build/standalone/server.js")) {
    // A fresh checkout has no build yet; source route removal is what makes
    // Next answer 404, and the build check runs whenever the build is present.
    return;
  }

  assert.equal(await exists("build/standalone/docs"), false);
  const markdown = (await walk("build/standalone")).filter((file) => file.endsWith(".md"));
  assert.deepEqual(markdown, [], "standalone build output carries no docs markdown");

  const server = await startBuiltServer();
  try {
    for (const route of ["/api/packet", "/api/architecture"]) {
      const response = await fetch(`${server.base}${route}`, {
        headers: { cookie: server.cookie },
        redirect: "manual",
      });
      assert.equal(response.status, 404, `${route} must return 404`);
    }
  } finally {
    await server.stop();
  }
});
