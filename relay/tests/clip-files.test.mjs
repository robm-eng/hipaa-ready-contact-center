// Clip file loader: main relay/clips first, stand-in fallback second, safe ids only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createClipLoader } from "../src/clip-files.mjs";

test("clip loader reads main clips, falls back to stand-ins, and refuses unsafe ids", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-clip-loader-"));
  try {
    await mkdir(path.join(dir, "standin"), { recursive: true });
    const main = Buffer.from([1, 2, 3]);
    const standin = Buffer.from([4, 5, 6]);
    await writeFile(path.join(dir, "position_2.ulaw"), main);
    await writeFile(path.join(dir, "standin", "callback_offer.ulaw"), standin);
    await writeFile(path.join(dir, "standin", "position_2.ulaw"), Buffer.from([9]));
    await writeFile(path.join(dir, "empty.ulaw"), Buffer.alloc(0));
    const load = createClipLoader({ clipsDir: dir });

    assert.deepEqual(load("position_2"), main, "main clip wins over stand-in");
    assert.deepEqual(load("callback_offer"), standin, "stand-in fallback");
    assert.equal(load("missing"), null);
    assert.equal(load("empty"), null, "empty clip is not playable");
    for (const bad of ["", "../position_2", "a/b", "A", "position-2", null, 7]) {
      assert.equal(load(bad), null, "refuses " + JSON.stringify(bad));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("clip loader returns null on read failures and accepts injected readers", () => {
  const reads = [];
  const load = createClipLoader({
    clipsDir: "/clips",
    readFile(file) {
      reads.push(file);
      if (file === "/clips/ok.ulaw") return new Uint8Array([7]);
      if (file === "/clips/denied.ulaw") throw Object.assign(new Error("denied"), { code: "EACCES" });
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  });
  assert.deepEqual(load("ok"), Buffer.from([7]));
  assert.equal(load("denied"), null, "non-missing read error is not retried as fallback");
  assert.deepEqual(reads, ["/clips/ok.ulaw", "/clips/denied.ulaw"]);
  assert.deepEqual(createClipLoader({ clipsDir: "/clips", readFile: () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } }).call(null, "x"), null);
});

test("clip loader reads packaged module data before files", () => {
  const reads = [];
  const packaged = Buffer.from([1, 3, 5]);
  const load = createClipLoader({
    clipsDir: "/clips",
    clipData: {
      closing: packaged.toString("base64"),
      empty_module: "",
      bytes_module: new Uint8Array([8, 9]),
    },
    readFile(file) {
      reads.push(file);
      if (file === "/clips/closing.ulaw") return Buffer.from([9, 9, 9]);
      if (file === "/clips/empty_module.ulaw") return Buffer.from([7]);
      if (file === "/clips/fallback.ulaw") return Buffer.from([6]);
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  });

  assert.deepEqual(load("closing"), packaged, "module data wins over a local file");
  assert.equal(reads.length, 0, "module hits do not touch the filesystem");
  assert.deepEqual(load("bytes_module"), Buffer.from([8, 9]));
  assert.equal(load("empty_module"), null, "empty module entry is not playable");
  assert.deepEqual(load("fallback"), Buffer.from([6]), "ids not in module still read files");
  assert.deepEqual(reads, ["/clips/fallback.ulaw"], "a present module entry does not fall back to files");

  const prototypeSafe = createClipLoader({
    clipsDir: "/clips",
    clipData: {},
    readFile: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
  });
  assert.equal(prototypeSafe("__proto__"), null);
  assert.equal(prototypeSafe("constructor"), null);
  assert.equal(load("../closing"), null);
});
