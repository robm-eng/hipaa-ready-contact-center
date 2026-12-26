import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseManifest } from "../tests/helpers/env-scan.mjs";

const COPY_DIR = "golive/copy";

function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out.sort();
}

// Live identifiers and live actor type names must never appear in any copy
// file. Copy type names (CopyAudioRelay, ...) and shared bindings are allowed.
const BANNED = [
  { label: "live actor type AudioRelay", re: /(?<![A-Za-z0-9_])AudioRelay(?![A-Za-z0-9_])/ },
  { label: "live actor type CenterActor", re: /(?<![A-Za-z0-9_])CenterActor(?![A-Za-z0-9_])/ },
  { label: "live actor type SenderActor", re: /(?<![A-Za-z0-9_])SenderActor(?![A-Za-z0-9_])/ },
  { label: "live relay id", re: /00000000-0000-4000-8000-000000000002/i },
  { label: "live site id", re: /00000000-0000-4000-8000-000000000001/i },
  { label: "live database id", re: /00000000-0000-4000-8000-000000000003/i },
  { label: "live site address", re: /contact-center\.example\.com/i },
  { label: "live relay address", re: /audio-relay\.example\.com/i },
  { label: "live line +12028675300", re: /\+12028675300/ },
];

test("no copy file names a live type, function id, database id, address or line", () => {
  const files = filesUnder(COPY_DIR);
  assert.ok(files.length >= 3, "copy files exist");
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const { label, re } of BANNED) {
      assert.equal(re.test(text), false, `${file} must not name ${label}`);
    }
  }
});

test("copy relay manifest declares copy actor types with unchanged bindings and a separate main", () => {
  const text = readFileSync(path.join(COPY_DIR, "relay/telnyx.toml"), "utf8");
  const manifest = parseManifest(text);
  const name = text.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
  const main = text.match(/^main\s*=\s*"([^"]+)"/m)?.[1];
  assert.equal(name, "contact-center-test-sound");
  assert.equal(main, "main.ts");
  assert.equal(manifest.table("edge_compute").func_name, "contact-center-test-sound");
  assert.equal(manifest.table("edge_compute").func_id, "00000000-0000-4000-8000-000000000012");
  assert.equal(manifest.table("storage.sqldb.DB").id, "00000000-0000-4000-8000-000000000013");
  const actors = manifest.array("actors");
  assert.deepEqual(
    actors.map((entry) => [entry.values.binding, entry.values.type]),
    [
      ["ROOMS", "CopyAudioRelay"],
      ["CENTER", "CopyCenterActor"],
      ["SENDER", "CopySenderActor"],
    ],
  );
});

test("copy relay main exports the three copy classes as extensions of shared aliases", () => {
  const source = readFileSync(path.join(COPY_DIR, "relay/main.ts"), "utf8");
  assert.match(source, /export class CopyAudioRelay extends RelayRoomActor/);
  assert.match(source, /export class CopyCenterActor extends BaseCenterActor/);
  assert.match(source, /export class CopySenderActor extends BaseSenderActor/);
  assert.match(source, /relayDefault/);
  for (const banned of ["AudioRelay", "CenterActor", "SenderActor"]) {
    assert.equal(new RegExp(`(?<![A-Za-z0-9_])${banned}(?![A-Za-z0-9_])`).test(source), false);
  }
});

test("copy site and relay manifests use the same copy database id", () => {
  const site = parseManifest(readFileSync(path.join(COPY_DIR, "site/func.toml"), "utf8"));
  const relay = parseManifest(readFileSync(path.join(COPY_DIR, "relay/telnyx.toml"), "utf8"));
  assert.equal(site.table("storage.sqldb.DB").id, "00000000-0000-4000-8000-000000000013");
  assert.equal(relay.table("storage.sqldb.DB").id, "00000000-0000-4000-8000-000000000013");
  assert.equal(site.table("edge_compute").func_name, "contact-center-test");
  assert.equal(relay.table("edge_compute").func_name, "contact-center-test-sound");
});
