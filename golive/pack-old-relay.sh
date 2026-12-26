#!/bin/bash
# Packs the old sound-program relay folder for Edge shipping from a clean tree:
#   bash golive/pack-old-relay.sh OLD_COMMIT DIR
# Used before a release so the way back can ship the old relay sound program
# with telnyx-edge 0.8.1. Relay rollback by revision is refused because the
# relay owns StatefulActor types. Never ships, never pushes, never copies .env.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: golive/pack-old-relay.sh OLD_COMMIT DIR" >&2
  exit 2
fi
COMMIT=$1
DIR=$2
HERE=$(cd "$(dirname "$0")" && pwd)
SCRIPT_ROOT=$(cd "$HERE/.." && pwd)
REPO=${PACK_REPO:-$SCRIPT_ROOT}
EXPECT=${PACK_EXPECT_FUNC_ID:-00000000-0000-4000-8000-000000000002}
if [ -z "${ESBUILD:-}" ]; then
  if [ -n "${ESBUILD_BIN:-}" ] && [ -x "${ESBUILD_BIN}" ]; then
    ESBUILD=$ESBUILD_BIN
  elif command -v esbuild >/dev/null 2>&1; then
    ESBUILD=$(command -v esbuild)
  elif [ -x "$REPO/node_modules/.bin/esbuild" ]; then
    ESBUILD="$REPO/node_modules/.bin/esbuild"
  elif [ -x "$SCRIPT_ROOT/node_modules/.bin/esbuild" ]; then
    ESBUILD="$SCRIPT_ROOT/node_modules/.bin/esbuild"
  elif [ -x "$REPO/relay/node_modules/.bin/esbuild" ]; then
    ESBUILD="$REPO/relay/node_modules/.bin/esbuild"
  elif [ -x /opt/homebrew/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild ]; then
    ESBUILD=/opt/homebrew/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild
  elif [ -x /usr/local/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild ]; then
    ESBUILD=/usr/local/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild
  else
    ESBUILD=""
  fi
fi
TMP_MANIFEST=""
TMP_BUNDLE=""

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
STATUS=$(git -C "$REPO" status --porcelain)
if [ -n "$STATUS" ]; then
  OUTSIDE=$(printf '%s\n' "$STATUS" | grep -vE '^\?\? golive/' || true)
  if [ -n "$OUTSIDE" ]; then
    printf '%s\n' "$OUTSIDE" | head -5 >&2
    fail "working tree is dirty or has untracked files outside golive/; commit or remove them first"
  fi
fi
if ! git -C "$REPO" rev-parse --verify --quiet "$COMMIT^{commit}" >/dev/null; then
  fail "unknown commit $COMMIT"
fi
BAD_ENV=$(git -C "$REPO" ls-tree -r --name-only "$COMMIT" relay \
  | grep -E '(^|/)\.env($|\.)' | grep -vE '(^|/)\.env\.example$' || true)
if [ -n "$BAD_ENV" ]; then
  fail "commit contains an env file"
fi
TMP_MANIFEST=$(mktemp)
if ! git -C "$REPO" show "$COMMIT:relay/telnyx.toml" > "$TMP_MANIFEST" 2>/dev/null; then
  rm -f "$TMP_MANIFEST"
  fail "commit has no relay/telnyx.toml"
fi
if ! grep -q "func_id = \"$EXPECT" "$TMP_MANIFEST"; then
  rm -f "$TMP_MANIFEST"
  fail "relay/telnyx.toml does not name func_id $EXPECT"
fi
if git -C "$REPO" ls-tree -r --name-only "$COMMIT" relay/src/build-version.mjs | grep -q .; then
  fail "commit already has relay/src/build-version.mjs; pack-old-relay is only for the old sound program"
fi
if [ ! -d "$REPO/relay/node_modules" ]; then
  fail "missing relay/node_modules in $REPO"
fi
if [ ! -d "$REPO/relay/node_modules/@telnyx/edge-runtime" ]; then
  fail "missing relay/node_modules/@telnyx/edge-runtime in $REPO"
fi

cleanup() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    rm -rf "$DIR" || true
  fi
  rm -f "$TMP_MANIFEST"
  if [ -n "$TMP_BUNDLE" ]; then
    rm -f "$TMP_BUNDLE"
  fi
}
trap cleanup EXIT

mkdir -p "$DIR"
git -C "$REPO" archive "$COMMIT" relay | tar -x -C "$DIR"
rm -rf "$DIR/relay/tests" "$DIR/relay/scripts"
if [ -e "$DIR/relay/src/build-version.mjs" ]; then
  fail "packed old relay has relay/src/build-version.mjs; the old program reports no relayVersion"
fi
if find "$DIR" -type f \( -name '.env' -o -name '.env.*' \) ! -name '.env.example' | grep -q .; then
  fail "packed relay contains a .env file"
fi
OUTSIDE_IMPORT=$(grep -rnE "(from|import\(|require\()\s*['\"](\.\./){2}|(from|import\(|require\()\s*['\"]lib/" \
  "$DIR/relay/src" "$DIR/relay/package.json" 2>/dev/null || true)
if [ -n "$OUTSIDE_IMPORT" ]; then
  fail "old relay imports something outside relay/"
fi

ln -s "$REPO/relay/node_modules" "$DIR/relay/node_modules"
[ -f "$DIR/relay/package.json" ] || fail "packed old relay has no relay/package.json"
node -e 'if (require(process.argv[1]).type !== "module") process.exit(1)' "$DIR/relay/package.json" \
  || fail "packed old relay package.json is not type module"
[ -d "$DIR/relay/node_modules/@telnyx/edge-runtime" ] \
  || fail "packed old relay has no @telnyx/edge-runtime"
[ -x "$ESBUILD" ] || fail "esbuild not found at $ESBUILD"
TMP_BUNDLE=$(mktemp)
(cd "$DIR/relay" && "$ESBUILD" src/index.ts --bundle --format=esm --platform=node \
  --outfile="$TMP_BUNDLE" --log-level=warning) \
  || fail "old relay dry bundle failed"
COUNT=$(grep -c 'cursor/identity' "$TMP_BUNDLE" || true)
if [ "$COUNT" != "0" ]; then
  fail "old relay dry bundle mentions cursor/identity $COUNT times"
fi

SHORT=$(git -C "$REPO" rev-parse --short=12 "$COMMIT^{commit}")
echo "$SHORT"
echo "$DIR/relay"
