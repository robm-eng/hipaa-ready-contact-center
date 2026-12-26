// The only reader for stored caller clips: packaged module data first, then
// relay/clips/<id>.ulaw, then the git-ignored local stand-ins in
// relay/clips/standin/. Clip ids are simple names, never paths.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLIP_DATA } from "./clips-data.mjs";

export const CLIPS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "clips",
);
const CLIP_ID = /^[a-z0-9_]+$/;

function decodeModuleClip(raw) {
  if (typeof raw === "string") return Buffer.from(raw, "base64");
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  return null;
}

export function createClipLoader({
  clipsDir = CLIPS_DIR,
  readFile = readFileSync,
  clipData = null,
} = {}) {
  const dirs = [clipsDir, path.join(clipsDir, "standin")];
  return function loadClip(id) {
    if (typeof id !== "string" || !CLIP_ID.test(id)) return null;
    if (clipData && Object.prototype.hasOwnProperty.call(clipData, id)) {
      const raw = clipData[id];
      if (raw == null) return null;
      const buffer = decodeModuleClip(raw);
      return buffer && buffer.length > 0 ? buffer : null;
    }
    for (const dir of dirs) {
      let raw;
      try {
        raw = readFile(path.join(dir, `${id}.ulaw`));
      } catch (error) {
        if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
        return null;
      }
      if (raw == null) continue;
      const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      return buffer.length > 0 ? buffer : null;
    }
    return null;
  };
}

export const loadClip = createClipLoader({ clipData: CLIP_DATA });
