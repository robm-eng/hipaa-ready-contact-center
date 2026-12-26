#!/bin/bash
# Packs the live site folder for Edge shipping from a clean tree:
#   bash golive/pack-site.sh COMMIT DIR
# The live site ships from the packed folder with ~/bin/telnyx-edge (0.5.1).
# The relay ships from relay/ with 0.8.1. Never ships and never copies .env.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: golive/pack-site.sh COMMIT DIR" >&2
  exit 2
fi
COMMIT=$1
DIR=$2
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=${PACK_REPO:-$(cd "$HERE/.." && pwd)}
EXPECT=${PACK_EXPECT_FUNC_ID:-00000000-0000-4000-8000-000000000001}
MANIFEST=${PACK_MANIFEST:-}
TMP_MANIFEST=""

fail() {
  echo "refused: $*" >&2
  exit 1
}

case "$DIR" in
  /*) ;;
  *) DIR="$PWD/$DIR" ;;
esac

if [ -e "$DIR" ] || [ -L "$DIR" ]; then
  fail "$DIR already exists"
fi
if [ "${PACK_COPY:-0}" = "1" ]; then
  if [ -n "$(git -C "$REPO" status --porcelain --untracked-files=no)" ]; then
    fail "tracked files are dirty (uncommitted changes); commit them first"
  fi
else
  STATUS=$(git -C "$REPO" status --porcelain)
  if [ -n "$STATUS" ]; then
    OUTSIDE=$(printf '%s\n' "$STATUS" | grep -vE '^\?\? golive/' || true)
    if [ -n "$OUTSIDE" ]; then
      printf '%s\n' "$OUTSIDE" | head -5 >&2
      fail "working tree is dirty or has untracked files outside golive/; commit or remove them first"
    fi
  fi
fi
if ! git -C "$REPO" rev-parse --verify --quiet "$COMMIT^{commit}" >/dev/null; then
  fail "unknown commit $COMMIT"
fi

BAD_ENV=$(git -C "$REPO" ls-tree -r --name-only "$COMMIT" \
  | grep -E '(^|/)\.env($|\.)' | grep -vE '(^|/)\.env\.example$' || true)
if [ -n "$BAD_ENV" ]; then
  fail "commit contains an env file"
fi

if [ -n "$MANIFEST" ]; then
  [ -f "$MANIFEST" ] || fail "manifest $MANIFEST not found"
  SRC_MANIFEST=$MANIFEST
else
  TMP_MANIFEST=$(mktemp)
  if ! git -C "$REPO" show "$COMMIT:func.toml" > "$TMP_MANIFEST" 2>/dev/null; then
    rm -f "$TMP_MANIFEST"
    fail "commit has no func.toml"
  fi
  SRC_MANIFEST=$TMP_MANIFEST
fi
if ! grep -q "func_id = \"$EXPECT" "$SRC_MANIFEST"; then
  rm -f "$TMP_MANIFEST"
  fail "func.toml does not name func_id $EXPECT"
fi

cleanup() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    rm -rf "$DIR" || true
  fi
  rm -f "$TMP_MANIFEST"
}
trap cleanup EXIT

mkdir -p "$DIR"
git -C "$REPO" archive "$COMMIT" | tar -x -C "$DIR"
# The folder carries its own build version so shipping tools that rebuild from
# source pick up the release commit without any environment variable.
git -C "$REPO" rev-parse --short=12 "$COMMIT^{commit}" > "$DIR/build-version.txt"
[ -s "$DIR/build-version.txt" ] || fail "packed folder has no build-version.txt; the page and server versions would not match"
if [ -n "$MANIFEST" ]; then
  cp "$MANIFEST" "$DIR/func.toml"
fi
cd "$DIR"
rm -rf tests tools test-caller relay/tests relay/scripts .opencode docs golive build node_modules .build
rm -f relay/telnyx.toml
rm -f ./*.md

[ -d relay/src ] || fail "packed site is missing relay/src (the build imports it)"
if find . -type f \( -name '.env' -o -name '.env.*' \) ! -name '.env.example' | grep -q .; then
  fail "packed folder contains a .env file"
fi

[ -e "$REPO/node_modules" ] || fail "missing node_modules in $REPO"
ln -s "$REPO/node_modules" node_modules
LOG=$(mktemp)
if ! env -u TELNYX_API_KEY -u TELNYX_PUBLIC_KEY -u CC_BUILD_VERSION -u CC_STANDALONE_COPY_MODULES npm run build >"$LOG" 2>&1; then
  tail -30 "$LOG" >&2
  rm -f "$LOG"
  fail "build failed"
fi
rm -f "$LOG"
rm -f node_modules

# Drop files the site build and runtime never read so the Edge upload stays
# well under the 300 s one-by-one blob push limit (~433 files / ~1.01 MiB).
# Kept in scripts/: package-clips.mjs and post-build.mjs (npm run build runs them).
for f in scripts/*; do
  case "$f" in
    scripts/package-clips.mjs|scripts/post-build.mjs) ;;
    *) rm -rf "$f" ;;
  esac
done
rm -rf .build opencode.jsonc cursor-app.json \
  lib/center/edge/local.mjs \
  lib/center/edge/gate-errors.mjs \
  lib/center/edge/sql-rules.mjs \
  lib/center/edge/storage-rules.mjs \
  lib/center/edge/stub-rules.mjs

[ -s build-version.txt ] || fail "packed folder lost build-version.txt"
[ -f build/standalone/server.js ] || fail "build did not produce build/standalone/server.js"
[ -d build/standalone/vendor ] || [ -L build/standalone/vendor ] || fail "build did not produce build/standalone/vendor"
if [ -e node_modules ] || [ -L node_modules ]; then
  fail "packed folder still has node_modules after build"
fi
if find . -type f \( -name '.env' -o -name '.env.*' \) ! -name '.env.example' | grep -q .; then
  fail "packed folder contains a .env file after build"
fi
LIMITS=$(node -e '
const fs = require("fs");
const path = require("path");
let bytes = 0;
let files = 0;
const top = new Map();
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { walk(p); continue; }
    if (!entry.isFile()) continue;
    const size = fs.lstatSync(p).size;
    bytes += size;
    files += 1;
    const rel = path.relative(".", p);
    const first = rel.includes(path.sep) ? rel.split(path.sep)[0] : ".";
    top.set(first, (top.get(first) || 0) + size);
  }
}
walk(".");
const biggest = [...top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
  .map(([name, size]) => `${name} ${(size / 1048576).toFixed(1)}MB`).join(", ");
process.stdout.write(`${bytes} ${files} ${biggest}`);
')
SIZE_BYTES=$(printf '%s' "$LIMITS" | awk '{print $1}')
FILE_COUNT=$(printf '%s' "$LIMITS" | awk '{print $2}')
BIGGEST=$(printf '%s' "$LIMITS" | cut -d' ' -f3-)
if [ "$SIZE_BYTES" -gt 26214400 ]; then
  fail "packed folder is over 25 MB: $((SIZE_BYTES / 1048576)) MB, $FILE_COUNT files; biggest folders: $BIGGEST"
fi
if [ "$FILE_COUNT" -gt 2000 ]; then
  fail "packed folder has over 2,000 files: $FILE_COUNT files, $((SIZE_BYTES / 1048576)) MB; biggest folders: $BIGGEST"
fi

echo "$COMMIT"
echo "$FILE_COUNT files, $((SIZE_BYTES / 1048576)) MB (biggest folders: $BIGGEST)"
cat build-version.txt
ls -A | tr '\n' ' '
echo
