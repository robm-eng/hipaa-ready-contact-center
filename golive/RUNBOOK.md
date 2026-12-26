# Release runbook: the contact center go-live

## Command path

Put these at the top of the shell. Version 0.8.1 ships the relay and the old
sound program; relay and site ship from packed folders (`bash
golive/pack-relay.sh`, `bash golive/pack-old-relay.sh`,
`bash golive/pack-site.sh`). The site uses the 0.5.1 CLI at `~/bin`
(`SITE_EDGE`) and does not ship with 0.8.1 from the repo root: it installs all
Node packages and stops at "166.2 MB, over the 50 MB limit".

```sh
EDGE=telnyx-edge
SITE_EDGE=telnyx-edge
export EDGE SITE_EDGE
```

Relay ship commands and the site rollback command below use `$EDGE`. Site
pack/ship commands use `$SITE_EDGE` from the packed folder.
`golive/check-live.mjs` takes the same `EDGE` path (`EDGE` env, else this
one). Relay revisions are only for reading: a relay rollback by revision is
rejected ("Rollback is not available for functions that own a StatefulActor
type.") because the relay owns `AudioRelay`, `CenterActor` and `SenderActor`.
The relay way back ships the old sound program folder packed before the
release (commit `c564f69`) with 0.8.1; the site owns no actor, so `$EDGE
rollback contact-center <previous-site-revision>` stays for the
site.

Forward order is **relay first, then site**; way back is **site first, then
relay**. The owner accepts missed calls during a release: ship only when nobody
is on a call; no work is being done to shorten the switch. A site ship builds
for about 7 minutes, then pages answer 404 for about 1 minute while it switches
(about 8 minutes total).

**Short gap: everything that can move before the export moves before it.** The
gap between the database export and the new site being up is about **13
minutes**: export (2 min 30 s), dry run and apply, import/status/cleanup/check
(about 1 minute), and the site ship (about 8 minutes). Old sound program pack
and bundle check, relay pack, relay ship, its checks with the old site still
working, the site pack and size check, then the quiet check all run before the
export. **Staff must not use the old site
from the export until the new site is up:** any call, callback, note, draft,
setting, route, staff endpoint or runtime config written on the old site in
that time is missing from the new version (the old tables `runtime_calls`,
`runtime_legs`, `runtime_callbacks`, `call_drafts`, `runtime_config`,
`telnyx_settings`, `agent_endpoints` and `number_routes` are copied only by
the export; recordings and messages live in shared storage and stay). After
the export the order is: dry run, apply, import, status, cleanup, check, then
site ship.

Why relay first and the early pack are safe (code and tests, nothing speaks
against this order):

- `golive/pack-old-relay.sh`, `golive/pack-relay.sh` and `golive/pack-site.sh`
  only write local folders under `../release-backup`; they never ship, never
  push and never touch live data. Packing the old sound program and the site
  before the export leaves the old relay and old site serving on their old
  revisions.
- The old site uses only the relay room routes. `relay/src/index.ts` sends
  `/submit`, `/press`, `/ask` and `/changes` to the hosted Center
  (`CenterActor`) and every other route to the old room actor, and Telnyx
  webhooks go to `APP_PUBLIC_URL` (the site), not the relay. The new Center is
  empty and idle until the import: its only background work is a read-only
  poll of `changeover_requests` (`lib/center/changeover-requests.mjs`, every 15
  seconds, then 5 minutes after 1 hour); a missing table is ignored with no
  writes (`tests/changeover-requests.test.mjs`: "requests older than 30
  minutes are refused, two open rows run in order, and missing tables poll
  quietly"; `TARGET_NOT_EMPTY` in "import refusals" refuses a populated
  unmarked Center). Work on the old site between the relay ship and the export
  still writes the old tables and is still copied by the export.
- The old site keeps working with the new relay meanwhile: the local
  between-ships test `old-site-between` proves an old-site call works with the
  new relay (old-way shared-password sign-in, incoming Answer, sound both
  ways, Mute, Hold/Resume, reload during the call, Hang up, wrap-up, outgoing
  with Keypad). It passed in this tree at commit `7a040c9` (160.3 s; old site
  `aa60d6d`, fake Telnyx, real new relay) and only release papers changed at
  this commit. The relay room-route tests (`relay/tests/relay-v1.test.mjs`,
  `relay/tests/room-no-secret.test.mjs`) and the old-site `/health` check in
  `check-live.mjs --after relay` also cover that period; the run command is in
  Step 3. The old version keeps answering while a new ship builds, so nothing
  is down.

## Who does what

The **releaser** is the assistant in the live-site thread. The releaser runs
every step and every command below, including the Telnyx CLI account commands
(ship, rollback, sqldb execute/export, revisions, deployments, logs, secrets
list) and the checks. The **owner** runs only `node golive/keys.mjs` (when a
secret is missing), approves the quiet window and any push, and makes the first
admin in Step 8. The **live team** makes the first real call on the live number
in the owner-approved window after the ship (Step 9). The owner accepts missed
calls during a release: ship only when nobody is on a call. Work through this
in a quiet window with no live calls or wrap-ups. Never put a secret value in
this file, a command history, a log, or chat.

## Names in this release

| Part | Name / id | Address |
| --- | --- | --- |
| Site function | `contact-center` / `00000000-0000-4000-8000-000000000001` | `https://contact-center.example.com` |
| Relay function | `cc-audio-relay` / `00000000-0000-4000-8000-000000000002` | `https://audio-relay.example.com` |
| SQL database | `00000000-0000-4000-8000-000000000003` | same id in `func.toml` and `relay/telnyx.toml` |
| Live line | `+12028675300` | never put it in a copy |
| Recording bucket | `cc-recordings-example`, `us-central-1`, `https://us-central-1.telnyxcloudstorage.com` | plain values, never secrets |

Release baseline at the time this runbook was last checked (2026-12-25):
live site commit `aa60d6d`, site revision `5298e3b69b5c` (one step back
`41dfff14ef54`), live relay code commit `c564f69` on relay revision
`39c0892ca5fd` (one step back `1005f47414fe`; the older `5a24b79f5ca2` is
the beep build with the same secret-read fault). The live site revision to
return to is **site `5298e3b69b5c`**; the live relay revision `39c0892ca5fd`
is for reading only — the relay way back ships the old sound program folder
(commit `c564f69`) packed before the release, not a revision. Always read the
live values again with `$EDGE revisions list contact-center` and
`$EDGE revisions list cc-audio-relay` before the release; do not trust this
note as later live releases move them.

The new release adds `CenterActor` and `SenderActor` to the relay function
(`relay/telnyx.toml` actors `ROOMS`=`AudioRelay`, `CENTER`=`CenterActor`,
`SENDER`=`SenderActor`). The new site talks to that hosted Center through
`CENTER_URL` and `CENTER_SECRET`. Forward ships **relay first, then site**.
Way back goes **site first, then relay** (site by rollback, relay by shipping
the packed old sound program folder).

### How pages read and change records (reads design)

The hosted Center is the one owner and writer of every record. Every action
from a page (Answer, hold, note, disposition, sign-in, settings and so on)
goes to the Center as a `press` or `submit`; the Center decides the change,
saves it in one turn, and replies with sound rows and a sync delta. The site
never edits records itself.

The site keeps one copy of the latest Center records in memory for building
pages. Before each page read it asks the Center `/changes` for changes since
its copy's version and epoch, applies the full or incremental sync (a stale
reply with a lower version is ignored; a different epoch asks for full
records), and then answers the page request (`state`, `callbacks`, history and
the rest) from that copy plus the history store. A page read therefore costs
one `/changes` sync rather than a Center read turn for each question. The
relay front door forwards `/submit`, `/press`, `/ask` and `/changes` to
`CenterActor`; the new site uses `/changes`, `/press` and `/submit`.

### Build version file

`golive/pack-site.sh <release-commit> <dir>` writes the release commit's
12-character short hash into `build-version.txt` inside the packed folder.
`npm run build` reads that file (or `CC_BUILD_VERSION` if set; otherwise it
uses `dev`) and embeds the same version in the page bundle and the server. A
page sends its version on reads; when page and server differ it reloads once
if no call, draft or dialog is open, otherwise it shows a reload banner and
continues with the server version after one reload. `/health` reports the site
page version, and `golive/check-live.mjs --after site` and
`golive/copy-check.mjs` compare the page meta tag, the shipped page scripts
and `/api/state`'s `x-cc-page-version` header. A missing or mismatched version
(with `dev` on the live site included) stops the release: rebuild and ship the
site with `pack-site.sh`; never hand-edit `build-version.txt`.

The relay carries its commit the same way: `bash golive/pack-relay.sh
<release-commit> <dir>` writes the same 12-character short hash into
`relay/src/build-version.mjs` in the packed relay folder (`golive/copy/prepare.mjs`
does so for the copy relay). Relay `/health` reports it as `relayVersion` —
the commit string only, never on a screen people see. `node
golive/release-match.mjs <release-commit>` reads the site `/health`
`pageVersion`, the relay `/health` `relayVersion`, and checks with `git fetch`
(no push) and `git branch --remotes --contains` that the commit is on the
private GitHub remote; it prints one line for each and exits 1 on any
difference. The old sound program folder (`bash golive/pack-old-relay.sh
c564f69 <dir>`) has no `relay/src/build-version.mjs` on purpose: it reports no
`relayVersion`, and its `/health` 200 is the way-back check.

## Before you start: checks with commands

Run from the release repo root unless a command says otherwise. Each step
names who runs it: the **releaser** (assistant in the live-site thread) or the
**owner** (only `node golive/keys.mjs` and the first admin in Step 8).

1. **Quiet window and clean tree. Who: releaser checks; owner approved the window.**
   - Owner has approved the quiet window and accepts missed calls during the
     release; ship only when nobody is on a call. No live calls and no wrap-ups
     are open; all staff are free and their pages are idle. No work is being
     done to shorten the switch.
   - Wait about 60 seconds after the last call ends so late webhooks land.
   - The released commit must be on the private GitHub repository before the
     ship; only the owner's OK allows a push (`git fetch github && git branch
     --remotes --contains <release-commit>`).
   - `git status --short` is empty and `git log --oneline -1` is the release
     commit.
   - The release was tested green at that commit (full battery: suite with
     switches off and on, `test:off`, relay tests and typecheck, build, storm
     200 with the release switches and with all on, rehearsal from `aa60d6d`,
     Answer press check with one trip and one save, golive tests, and the real
     packed-site run). If you rebuilt, `npm run build`
     must finish with `post-build: standalone output ready in build/standalone`.
   - The released commit is on the private GitHub repository. Check without
     pushing: `git fetch github && git branch --remotes --contains
     <release-commit> | grep '^ *github/'` must print a `github/...` branch.
     If it prints nothing, stop here: a push needs Rob's own OK, and this
     check only fetches.

2. **Secrets (names only). Who: owner runs `node golive/keys.mjs` only if one is missing; releaser runs `$EDGE secrets list`.**
   ```sh
   node golive/keys.mjs --check
   $EDGE secrets list
   ```
   `--check` prints `present` or `missing` for `CENTER_SECRET` and
   `CC_SESSION_SECRET`. Both already exist since Dec 25, so this check should
   show both present and no key creation is needed; the key step only applies
   if one is missing. If either is missing, the **owner** runs
   `node golive/keys.mjs` once (it creates both 48-character secrets and prints
   only the names; it refuses to replace an existing name). The releaser never
   asks for or prints a secret value. Do not remove or rotate the existing
   `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `SOFTPHONE_RELAY_SECRET` and
   `CC_OPERATOR_PASSWORD` — the owner knows the shared site password
   (`CC_OPERATOR_PASSWORD`). New secrets reach functions only at the next
   ship; they do not change the running revision.

3. **Site manifest (`func.toml`) must carry the live environment. Who: releaser.**
   Check the merged release tree, not just an older branch:
   ```sh
   grep -nE '^func_|^\[env_vars\]|APP_PUBLIC_URL|CENTER_URL|CENTER_RELAY_URL|SOFTPHONE_RELAY_URL|CC_PERSON_LOGIN|CC_TRANSFERS|CC_BUSY_LINES|CC_RECORDING_' func.toml
   ```
   The `[env_vars]` section (add one if the merged `func.toml` has none yet)
   must have:
   - `APP_PUBLIC_URL = "https://contact-center.example.com"`
   - `CENTER_URL = "https://audio-relay.example.com"`
   - `CENTER_RELAY_URL = "https://audio-relay.example.com"`
     (`SOFTPHONE_RELAY_URL` is an account secret from the old version and must
     not be in either manifest; the new version uses `CENTER_RELAY_URL`)
   - `CC_PERSON_LOGIN`, `CC_TRANSFERS`, `CC_BUSY_LINES` with the same values
     as the relay manifest: `CC_PERSON_LOGIN = "1"` (sign-in ON in this
     release), `CC_TRANSFERS = "0"` and `CC_BUSY_LINES = "0"` (OFF)
   - the three live recording values unchanged:
     `CC_RECORDING_BUCKET = "cc-recordings-example"`,
     `CC_RECORDING_REGION = "us-central-1"`,
     `CC_RECORDING_ENDPOINT = "https://us-central-1.telnyxcloudstorage.com"`
   No `<PLACEHOLDER>` value may remain in either manifest.

4. **Relay manifest (`relay/telnyx.toml`) and its folder. Who: releaser.**
   ```sh
   grep -nE '^name|^main|^type =|^binding =|^\[\[secrets\]\]|^name =|^\[telnyx\]|^\[env_vars.shared\]|APP_PUBLIC_URL|SOFTPHONE_RELAY_URL|CENTER_RELAY_URL|CC_|CC_RECORDING_|^id =' relay/telnyx.toml
   ```
   Must have actors `ROOMS`=`AudioRelay`, `CENTER`=`CenterActor`,
   `SENDER`=`SenderActor`; secrets `SOFTPHONE_RELAY_SECRET`,
   `TELNYX_PUBLIC_KEY`, `CENTER_SECRET`, `TELNYX_API_KEY`; `[telnyx]` with
   `binding = "TELNYX"`; `[storage.sqldb.DB]` with the same database id as the
   site; and `[env_vars.shared]` (add any missing keys there) with:
   - `APP_PUBLIC_URL` = the site URL, `CENTER_RELAY_URL` = the relay URL
   - the same three `CC_*` switch values as the site
   - `CC_RECORDING_BUCKET`, `CC_RECORDING_REGION`, `CC_RECORDING_ENDPOINT`
     filled with the same three live values as the site. Missing or blank
     values block the hosted `SenderActor` from storing recordings even though
     the live site has them. Keep all three in both manifests before shipping.

   **Relay folder check and dry bundle.** The ship bundler loads
   `@telnyx/edge-runtime` from a `node_modules` folder beside the relay entry
   and needs `package.json` with `"type": "module"`. Before the start:
   ```sh
   test -f relay/package.json
   node -e 'if (require("./relay/package.json").type !== "module") process.exit(1)'
   test -d relay/node_modules/@telnyx/edge-runtime
   (cd relay && /opt/homebrew/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild \
     src/index.ts --bundle --format=esm --platform=node \
     --outfile=/tmp/cc-relay-dry.mjs --log-level=warning)
   grep -c 'cursor/identity' /tmp/cc-relay-dry.mjs || true
   ```
   The dry bundle must exit 0 and the last count must be `0`. If
   `relay/node_modules/@telnyx/edge-runtime` is missing, install it in the relay
   folder (`npm ci --prefix relay`) before shipping. If the release ships from
   an assembled relay folder outside the repo, that folder must contain the same
   `node_modules` link (or copy) and root `package.json` (`"type": "module"`);
   `node golive/copy/prepare.mjs` does this for the copy folder. The site ships
   from a packed folder made by `bash golive/pack-site.sh <release-commit>
   <dir>` (see Step 4): it keeps `relay/src` because the build imports it and
   leaves out tests, tools, test-caller, relay/tests, relay/scripts,
   relay/telnyx.toml, golive, docs, markdown, old build output, node_modules
   and any env file. It ships `func.toml`, the standalone build and
   `migrations/` (copied by `post-build`).

5. **Backups folder and old-version revisions. Who: releaser.** Make a
   directory outside the repo (for example `../release-backup`) and record the
   current function revisions:
   ```sh
   mkdir -p ../release-backup
   $EDGE revisions list contact-center
   $EDGE revisions list cc-audio-relay
   ```
   Record both previous revisions (at this note site `5298e3b69b5c`, relay
   `39c0892ca5fd`) and confirm they match with `revisions`; do not trust the
   note's revisions without this check. Relay revisions are only for reading:
   the site way back returns to the site revision, and the relay way back ships
   the old sound program folder packed in Step 2, not a revision. The export
   happens later, in Step 5, after the relay is shipped and the site is packed. The old
   tables (`runtime_config`, `runtime_calls`, `runtime_legs`,
   `runtime_callbacks`, `call_drafts`, `telnyx_settings`, `agent_endpoints`,
   `number_routes`, `softphone_presence`, `branding_settings`) are read only by
   the changeover; it never rewrites them.

## The switch: step by step

### Step 1 — Hold the quiet gate (about 1 minute)

**Who: releaser (assistant in the live-site thread).**

- Stop new outbound work; let every call and wrap-up finish; staff stay off the
  workspace. Wait about 60 seconds after the last call. No call may be ringing,
  queued, in the menu, talking or in transfer when the backup export, changeover
  or import runs: the import request refuses before changing anything while an
  unfinished call record exists.
- Keep the gate closed through Steps 2–6 (old sound pack, relay ship and checks,
  site pack, quiet check, export, dry run, apply, import, status, cleanup and
  check). Do not let anyone press anything on the old site from the export in
  Step 5 until the new site is up in Step 7: work written to the old site in that gap
  (`runtime_calls`, `runtime_legs`, `runtime_callbacks`, `call_drafts`,
  `runtime_config`, `telnyx_settings`, `agent_endpoints`, `number_routes`) is
  missing from the new version; recordings and messages are shared and stay.
- **What good looks like:** no calls in flight, staff off the workspace and the
  old site idle. **If not:** wait until the calls finish and staff are idle;
  stop before shipping anything (Way back A). Nothing changed on the account.

### Step 2 — Pack the old sound program before anything ships (about 10 s)

**Who: releaser (assistant in the live-site thread).**

Before anything ships, pack the sound program that is live before this
release (commit `c564f69`) into a fresh folder outside the repo. The relay way
back ships this folder with `$EDGE` 0.8.1; a relay rollback by revision is
rejected because the relay owns a StatefulActor type. Packing only writes a
local folder and never ships or touches live data, so the old relay and old
site keep serving while it runs. From the repo root:
```sh
bash golive/pack-old-relay.sh c564f69 ../release-backup/relay-old
```
The script archives only `relay/` from `c564f69` (never `lib/`), keeps
`relay/src`, package files, `tsconfig.json` and `relay/telnyx.toml`, leaves
out `relay/tests` and `relay/scripts`, and links `relay/node_modules` the same
way `pack-relay.sh` does. That commit has no `relay/src/build-version.mjs` and
imports nothing outside `relay/` (only `./...`, `node:crypto` and
`@telnyx/edge-runtime`); the script refuses a commit that has a build-version
file or imports outside `relay/`. It uses the same refusals as
`pack-relay.sh` (existing folder, dirty tree or untracked files outside
`golive/`, unknown commit, any env file inside) plus a manifest whose
`func_id` is not your live relay function id, and it runs the same dry bundle check as the
release relay (`esbuild src/index.ts --bundle ...` must exit 0 and
`grep -c 'cursor/identity'` must be `0`).

**What must be seen:** a fresh folder `../release-backup/relay-old/relay` with
`relay/src`, package files and `relay/telnyx.toml`, no
`relay/src/build-version.mjs` (the old program reports no `relayVersion`), a
`relay/node_modules` link, and script exit 0 (dry bundle ok, `cursor/identity`
count `0`). **If not:** stop before anything ships (Way back A); fix the cause
and repack.

### Step 3 — Ship the relay and test the old site with the new relay (about 1.5 minutes plus warm-up; allow 4 minutes)

**Who: releaser (assistant in the live-site thread).**

From the repo root, pack the release commit into a fresh relay folder and
ship that folder with `$EDGE` (0.8.1):
```sh
bash golive/pack-relay.sh <release-commit> ../release-backup/relay-<release-commit>
(cd ../release-backup/relay-<release-commit>/relay && $EDGE ship --timeout 20m)
```
The pack script refuses an existing folder, a dirty tree or untracked files
outside `golive/`, an unknown commit, or any env file inside; it keeps
`relay/src`, `lib`, `relay/package.json` (`"type": "module"`),
`relay/package-lock.json`, `relay/telnyx.toml` and a link to
`relay/node_modules`, leaves out `relay/tests` and `relay/scripts`, and writes
the release commit into `relay/src/build-version.mjs`.

The relay ship takes about 1.5 minutes plus warm-up (allow 4 minutes). If the
ship log ends with `Status monitoring timed out after 20m0s`, or
`$EDGE revisions list cc-audio-relay` says `building` for a long time (seen for
40 minutes on a site ship), or a second ship gets **HTTP 409**, do not change
the package: run `$EDGE deployments cc-audio-relay` (it says build failed,
deployed or building) and retry the same package every 3 minutes while the
answer is 409. The old version keeps answering in the meantime, so nothing is
down. The hung build failed by itself and the same package then went through
in about 7 minutes. Wait for the new revision to become active, then check:
```sh
curl -s -m 20 https://audio-relay.example.com/health
$EDGE revisions list cc-audio-relay
$EDGE actors list
node golive/check-live.mjs --after relay
```
**What must be seen:** relay `/health` is HTTP 200 with
`workloads.function`, `workloads.center`, `workloads.sender` all `ok: true` and
empty `missing` lists, and `relayVersion` equal to the release commit's
12-character short hash (not `dev`). A 503 lists the missing names per
workload (for example `CENTER_SECRET`, `TELNYX_API_KEY`, `APP_PUBLIC_URL`,
`SOFTPHONE_RELAY_URL`); fix the manifest/secret and ship the relay again
before touching the site. The
relay keeps `AudioRelay` (room routes for the old site) and adds
`CenterActor`/`SenderActor`; actor types are account-wide and each has one
owner — the live relay remains the owner of `AudioRelay`. Old site is still
serving on its old revision with `/health` 200 (the `--after relay` check
confirms it and that there are no active calls); no calls are in flight. The
quiet gate is still closed; the old site still writes its old tables, and
anything written there before the Step 5 export is copied by that export.
**If not:** fix the manifest or secret and ship the relay again before
touching the site; to abandon, roll back the relay as in Way back B.

**Old site with the new relay (before the export and site ship).** It must
work. The local between-ships test `old-site-between` in
`tools/softphone-tests/local/t-old-site-between.cjs` proves an old-site call
works with the new relay: old site `aa60d6d` with fake Telnyx, old-way
shared-password sign-in at `/__login`, incoming Answer, sound both ways, Mute,
Hold/Resume, reload during the call, Hang up, wrap-up, and outgoing with
Keypad. It passed in this tree at commit `7a040c9` (160.3 s; only release
papers changed at this commit). From the repo root, against the built old-site
worktree at `../save-oldsite`:
```sh
node tools/softphone-tests/local/run-all.cjs --app-dir=../save-oldsite \
  --app-port=3171 --relay=real --skip-build --only=old-site-between
```
The relay room-route tests (`relay/tests/relay-v1.test.mjs`,
`relay/tests/room-no-secret.test.mjs`) and the old-site `/health` check inside
`node golive/check-live.mjs --after relay` also cover this period. The first
real call after the site ships (Step 9) remains the first live proof of the
release.

### Step 4 — Pack the site before the export (about 1–2 minutes)

**Who: releaser (assistant in the live-site thread).**

The site does not ship with 0.8.1 from the repo root: that installs all Node
packages and stops at "166.2 MB, over the 50 MB limit". Pack the release
commit into a fresh folder outside the repo now, before the export, and ship
that folder later in Step 7 with the 0.5.1 CLI (`$SITE_EDGE`, `~/bin`), as the
live site always did. The relay in Step 3 still ships with 0.8.1. The pack
script refuses an existing folder, a dirty tree or untracked files outside
`golive/`, a manifest whose `func_id` is not your live site function id, or any env file
inside; it keeps `relay/src` because the build imports it. It only writes the
local folder and never ships or touches live data, so the old site keeps
serving on its old revision while it runs. From the repo root:
```sh
bash golive/pack-site.sh <release-commit> ../release-backup/site-<release-commit>
du -sh ../release-backup/site-<release-commit>
find ../release-backup/site-<release-commit> -type f | wc -l
```
Packing runs `npm run build` in the packed folder and removes `node_modules`
again. **What must be seen after packing:** the package is about **10 MB and
under 2,000 files**, `build-version.txt` holds the released commit, and
`relay/src` is in the folder. **If not:** stop; fix the pack or build; the
relay is already shipped, old site still works on its old revision and no data
moved, so abandon with Way back B or fix and pack again into a fresh folder.
The old site is still serving on its old revision; the site is not shipped yet.

### Step 5 — Quiet check, export, dry run and apply (about 2 min 30 s plus about 30 s)

**Who: releaser (assistant in the live-site thread).**

Re-confirm the quiet window and nobody is on a call, then export the database
and do the forward changeover on the local copy. This is where the gap starts:
the export is the last copy of the old tables. **Staff must not use the old
site from the export until the new site is up in Step 7** (about **13
minutes**): any call, callback, note, draft, setting, route, staff endpoint or
runtime config written on the old site in that time is missing from the new
version; recordings and messages are shared and stay. No shared secret is
needed; the releaser is already signed in to the Telnyx CLI.
```sh
node golive/check-live.mjs --after relay
$EDGE storage sqldb export 00000000-0000-4000-8000-000000000003 \
  --remote -o ../release-backup/live-before.sql
sqlite3 ../release-backup/live-before.sqlite < ../release-backup/live-before.sql
sqlite3 ../release-backup/live-before.sqlite "select name from sqlite_master where type='table' order by name"
node scripts/changeover.mjs --db ../release-backup/live-before.sqlite \
  --from <live-commit, e.g. aa60d6d> --dry-run --json
node scripts/changeover.mjs --db ../release-backup/live-before.sqlite \
  --from <live-commit> --apply --json
```
**What must be seen:** the quiet check exits 0 (no active calls; old site
`/health` still 200); the export succeeds (it takes about 2 minutes 30
seconds); `sqlite3` exits 0 and lists the expected old tables (`runtime_config`,
`runtime_calls`, `runtime_legs`, `runtime_callbacks`, `call_drafts`,
`telnyx_settings`, `agent_endpoints`, `number_routes`, `softphone_presence`,
`branding_settings`); the dry run reports no `LIVE_CALLS_PRESENT` and no
corrupt data; `apply` reports `ok` true, counts match and old tables untouched,
and the local sqlite now has `center_records` and `center_version` with the
imported records. The export is not a point-in-time snapshot: run it with no
calls and no page activity. The release moves at a moment with no calls in
flight: no call may be ringing, queued, in the menu, talking or in transfer.
If a row looks unfinished only because the old system left it open, Telnyx
confirms no such call exists, and the row is older than 6 hours, it is listed
under "Older than 6 hours": name each such call one by one with `--stale-call
<id>` on the dry-run and apply commands so it is imported as ended. Never
guess or auto-end a call; a recent or unknown id is refused before anything is
written. Add one `--stale-call <id>` per confirmed old call to the apply
command when the dry run listed them. Expected on apply: the pending
migrations (new center-store/history/audit migrations absent from the backup;
recording migrations already applied stay kept) apply to the local copy; all
old records become center records; counts match and 10 sample records are
verified field by field; existing `call_recordings` and `recording_settings`
rows stay untouched (changeover never drops or rewrites them). A second
`--apply` changes nothing. Typical time on synthetic volume: under a second
for 1,000 finished calls, about 25 seconds for 10,000; a real few-hundred-call
copy takes seconds.
**If not:** stop; do not import or ship. The relay is shipped but old site
still serves its old tables and no data moved (Way back B). For
`LIVE_CALLS_PRESENT`, wait until calls finish and rerun from the quiet check
and a fresh export.

### Step 6 — Import the old records into the hosted Center (seconds to a minute)

**Who: releaser (assistant in the live-site thread).**

The Center actor is now live and empty. It has been idle since the relay
shipped in Step 3: the old site never calls its `/submit`, `/press`, `/ask` or
`/changes` routes, so no Center records exist yet (its `changeover_requests`
poll is read-only and ignores a missing table). No shared secret is needed:
the releaser is already signed in to the Telnyx CLI, writes the records and one
request row to the shared SQLDB, and the Center picks the open row up in its
due work (at most every 15 seconds, one cheap read, never on the press or
webhook path). From the repo root:
```sh
node scripts/changeover-request.mjs import --db ../release-backup/live-before.sqlite \
  --database-id 00000000-0000-4000-8000-000000000003
```
`--database-id` is required on every command; there is no default database.
The import runs at the same quiet moment with no calls in flight: if any call
record is still ringing, queued, in the menu, talking or in transfer, the
import request refuses before creating any file or changing any Center record
and names each call by id and state only (never caller or staff details).
Finish the call and run the command again. If an old row looks unfinished only
because the old system left it open, Telnyx confirms no such call exists, and
the row is older than 6 hours, it is listed as a stale candidate instead of
blocking forever: add one `--stale-call <id>` per confirmed old call to the
same import command to import only those named rows as ended; never guess.
```sh
node scripts/changeover-request.mjs import --db ../release-backup/live-before.sqlite \
  --stale-call <id> --database-id 00000000-0000-4000-8000-000000000003
```
A recent or unknown id is refused before anything is written, and every
unnamed unfinished call stays blocked. When stale calls are ended, the command
prints "Named stale calls imported as ended" with their ids and states. The
command prints the commands in order; run them from the repo root:
1. Apply the record patch (replaces `center_records`, creates the
   `changeover_requests` table if absent) with the printed
   `$EDGE storage sqldb execute ... --remote --file ...` commands **in the
   printed order**. A patch up to 2 MB is one `changeover-import-patch-<id>.sql`
   file; a larger patch is split at 2 MB into numbered files
   (`changeover-import-patch-<id>-1.sql`, `-2.sql`, ...), never inside a
   statement, and every file's execute command is printed in order. If any part
   fails, fix the cause and run the printed parts again from the first in
   order. A half-loaded `center_records` is harmless: the Center compares the
   full count and hash before it accepts the request row.
2. Write the request row with the printed execute command. The row is `open`
   with the expected `count` and `hash` from the local changeover.
3. Wait for the Center to process the row in parts that fit one actor turn
   (at most 15 seconds between checks), then run the printed status command.
   **What must be seen:** `state = done`, `count` equal to the changeover
   record count, the same `hash`, and `error` empty. A failed row shows the
   reason in `error`: a non-empty unmarked Center (`TARGET_NOT_EMPTY`),
   unfinished call records (`LIVE_CALLS_PRESENT`, named by id and state only),
   a count or hash mismatch
   (`IMPORT_COUNT_MISMATCH`, `IMPORT_HASH_MISMATCH`), or a row older than 30
   minutes (`REQUEST_EXPIRED`, make a fresh request). Open rows are handled one
   at a time in order; a row is done once; if the Center restarts half-way it
   continues or begins again without doubles. Do not ship the site until the
   row is `done` and verified.
4. **After the import row is `done` and verified**, remove the staged customer
   rows with the printed cleanup command (`DELETE FROM center_records;`).
   Leaving customer data in `center_records` makes the database larger and
   slows saves; this cleanup is a required step. The old site still does not
   read the Center, so it remains on its old tables.
5. Run `node golive/check-live.mjs --after import`; it must exit 0.

The old secret-based `scripts/changeover-hosted.mjs` stays for local tests only.
**If not:** stop before Step 7; fix the cause, make a fresh request if needed,
or abandon with Way back C. Stopping at any point in this step (after the
import request, after any patch part, after the request row, after status
`done`, after cleanup or after the check) is Way back C: the old site still
reads the old tables until the site ships.

### Step 7 — Ship the packed site, wait for health, check and window check (about 11 minutes)

**Who: releaser (assistant in the live-site thread).**

Ship the folder packed in Step 4 with the 0.5.1 CLI (`$SITE_EDGE`, `~/bin`),
as the live site always did. On the copy the site took about **7 minutes to
build, then pages answered 404 for about 1 minute while it switched** (about
8 minutes total), not 1–2 minutes. The owner accepts missed calls during a
release: ship only when nobody is on a call; no work is being done to shorten
it. The old site kept serving on its old revision until this ship; the packed
folder must be the one from Step 4 with `build-version.txt` holding the
released commit.

From the repo root:
```sh
(cd ../release-backup/site-<release-commit> && $SITE_EDGE ship --timeout 20m)
```
**If the ship hangs:** one ship's log ended with `"Status monitoring timed
out after 20m0s"`, `$EDGE revisions list contact-center` said
`building` for 40 minutes, a second ship got **HTTP 409**, then the build
failed by itself and the same package went through in 7 minutes. **Do not
change the package.** Run `$SITE_EDGE deployments contact-center`
(it says build failed, deployed or building); while the answer is 409 retry
the same package every 3 minutes. The old version keeps answering in the
meantime, so nothing is down. The switch may return 404 for about 1 minute
while pages switch; retry health until 200. Then check:
```sh
curl -s -m 20 https://contact-center.example.com/health
curl -s -m 20 'https://contact-center.example.com/health/readiness'
curl -s -m 20 'https://contact-center.example.com/health/readiness?deep=1'
curl -s -m 20 https://contact-center.example.com/health/liveness
curl -s -o /dev/null -w '%{http_code}\n' https://contact-center.example.com/api/state
$EDGE revisions list contact-center
```
**What must be seen:**
- `/health` 200 with `ok: true` and `config.ok: true`, `config.missing: []`;
  `config.switches` shows `personLogin`, `transfers`, `busyLines` matching the
  relay manifest; `config.copy.ofLive` is `false`.
- `/health/readiness` 200 `ready`; the deep check returns 200 with
  `storage` `edge-sqldb` writable, `migrations` ok with `missing: []` and
  `missingCount: 0` (the readiness check compares this release's own
  migration file names, not a row total: an older renamed row such as
  `013_recording.sql` may already exist in `schema_migrations` and is
  harmless), and `config` `mode: "live"`, `signatureEnforced: true`. New
  migrations apply on first SQLDB use; if any file is listed as missing,
  call the deep readiness check once more and read
  `$EDGE logs contact-center --since 10m --last 200` for migration errors.
- Unauthenticated `/api/state` is `401`; webhook routes stay public and signed.
- `/health` reports the packed release commit as `pageVersion` (not `dev`), and
  `node golive/check-live.mjs --after site` confirms the page meta tag, the
  shipped page scripts and `/api/state`'s `x-cc-page-version` header all match
  that one version from `build-version.txt` — the page version and `/health`
  version must be the released commit.
- **Second export and window check (after the site is up):** export the
  database again to a different file and compare the old tables with the
  pre-export backup:
  ```sh
  $EDGE storage sqldb export 00000000-0000-4000-8000-000000000003 \
    --remote -o ../release-backup/live-after-gap.sql
  sqlite3 ../release-backup/live-after-gap.sqlite < ../release-backup/live-after-gap.sql
  node golive/window-check.mjs ../release-backup/live-before.sqlite ../release-backup/live-after-gap.sqlite
  ```
  The export takes about 2 minutes 30 seconds. `window-check.mjs` reads the old
  tables in both sqlite files and prints counts of new, changed and removed
  calls, legs, callbacks, drafts, config, settings, staff endpoints and number
  routes as ids and times only (never phone numbers, names, notes or config
  values), exits 0 when nothing changed in the gap, 3 when old-site writes
  happened between the two exports, and 2 on a usage or read error. For a
  callback asked in the gap it prints the callback id with a line that a person
  must call back the caller and look the callback up by that id. **Exit 0 is
  good; exit 3 means staff used the old site between the export and the new
  site: those rows are missing from the new version.** If no new-site call,
  callback, note or draft was made yet, roll back the site then the relay
  directly as in Way back D (the old tables still hold the gap rows); if there
  was new-site work, use the full Way back D and have a person call back each
  new callback by its printed id.
- `node golive/release-match.mjs <release-commit>` prints one line each for
  the running site commit, the running sound program commit and the private
  GitHub remote, and exits 0. Any difference (including `dev` or no `github/...`
  branch containing the commit) exits 1: stop and use the way back.
- Old pages on `contact-center` now get the new page build: a page
  checks the build version and either reloads itself when safe (no call, draft
  or open dialog) or shows a reload banner. **Every person reloads or closes
  pre-change tabs once calls/wrap-ups are done; never reload mid-call.**
- **If not:** stop and use Way back (roll back site first, then relay); the
  relay is already new, so do not leave the new site with the old relay.

### Step 8 — First owner login (about 3 minutes)

**Who: owner makes the first admin (and a second admin) in the browser; the
releaser only verifies health and does not create accounts.**

**What good looks like:** the workspace opens and no mismatch banner shows; a
second admin exists. **If not:** use Way back and read the logs.

**Person sign-in is ON in this release (`CC_PERSON_LOGIN="1"` in both
`func.toml` `[env_vars]` and `relay/telnyx.toml` `[env_vars.shared]`, with
`CC_SESSION_SECRET` present).** A mismatch makes the new page pause pressing
with the plain message that the page and call service differ. The old `users`
table rows are counted by the changeover but are **not** imported into the new
people store, and no admin exists yet. Open
`https://contact-center.example.com/`; what the
owner sees:

1. Opening the site shows the **Sign in** screen. It says no admin exists yet
   and offers the link **“No admin exists yet. Set up the first admin”**.
2. Choose that link. The first-admin screen asks for the shared site password
   (the gate password; on the copy only, `COPY_SETUP_PASSWORD`), a username, a
   display name, and a new password (at least 8 characters). Nothing is
   pre-made. Wrong shared password: 401 `Wrong shared password.`; after five
   wrong tries the same screen locks with 429 `LOGIN_THROTTLED` and “Try again
   in N minutes.” (wait about 15 minutes). No person is created by a failed
   attempt.
3. Submit once: 200 with `next: "workspace"`, a session cookie
   `cc_access_session` is set, and the workspace opens as the first admin.
   `GET /api/auth/bootstrap` then answers
   `{"ok":true,"needs_first_admin":false}`. A second first-admin attempt is
   refused 409 `ADMIN_EXISTS` “An admin already exists. Sign in instead.”
4. **Create a second admin on day one** in **People** before you need it. The
   only admin cannot remove or demote themselves (`SELF_CHANGE_FORBIDDEN`).
5. Check that no mismatch banner is shown; if it is, the site and relay switch
   values are not identical — fix both manifests and ship again.
6. Old signed-in cookies: adding `CC_SESSION_SECRET` changes the key for old
   `u1` person-session cookies at the next ship, so anyone in that old state
   signs in once again; the shared operator cookie is not affected.

**Shared-password fallback only if the owner turns sign-in off.** Set
`CC_PERSON_LOGIN="0"` in both manifests (with `CC_BUSY_LINES` and
`CC_TRANSFERS` unchanged) and ship the relay, then the site, in a quiet
window. The old shared-password gate is shown: `GET /__login` 200; `POST /__login`
with the shared site password (`CC_OPERATOR_PASSWORD`) returns 303 and sets
`cc_operator_session`; a wrong password returns 401 `Wrong password. Try again.`
The workspace opens with the legacy operator/admin view.

### Step 9 — After the switch: first real call, timing, and checks (about 10 minutes)

**Who: releaser (assistant in the live-site thread) runs the checks, timing
harness and logs; the live team makes the first real call on the live number in
the owner-approved window.** **What good looks like:** the first real call and
the Answer, Hold and Resume times pass, then the Answer timing compare exits 0
with no bad log lines. **If not:** stop and use the way back (site first, then
relay).

Only in the owner-approved test window and only with approved/fictional test
numbers; the release itself does not authorize calls.

- **First check after the ship:** the live team makes **one real call on the
  live number** (`+12028675300`), then Answer, Hold and Resume times are noted.
  Watch `$EDGE logs contact-center --since 10m --last 200`
  and `$EDGE logs cc-audio-relay --since 10m --last 200` for
  `center_config_missing`, `webhook_signature_rejected`, failed persistence, or
  actor errors.
- Place a test inbound call to the live line: menu/IVR plays, offer rings,
  answer, bridge, hold/resume, mute/unmute, hangup, required disposition,
  finish wrap-up; Supervisor and History show the call and disposition. Note
  the Answer, Hold and Resume times from this call. If it fails, stop and use
  the way back (site first, then relay).
- Place an outbound test call (click-to-call) and a callback flow if in the
  release: dial, bridge, hangup, disposition, callback marked complete.
- Check Answer timing (ten calls through the full-world harness: fake Telnyx
  plus the real relay), then compare it with the recorded baseline:
  ```sh
  node golive/answer-time.mjs --out ../release-backup/answer-time-new.json --label new
  node golive/answer-time.mjs --compare golive/evidence/answer-time-full-world.json \
    ../release-backup/answer-time-new.json --labels baseline,new
  ```
  Both sides need at least 10 Answer presses; the compare exits non-zero if the
  new side is outside the baseline limits. If it fails, stop and use the way
  back below.
- If recording is in this release, confirm the site `func.toml` and relay
  `[env_vars.shared]` still carry all three live recording values and that a
  test call leaves a recording row; recording stays off unless the owner has
  turned on the recording feature/settings. Never enable recording without the
  encrypted bucket values.
- Check webhooks: voice/fax/messaging/softphone webhook routes are public and
  signature-checked even with person login on; no stuck pending webhook rows.
- Expected times: relay warm-up and site cold start as in steps 2 and 6;
  health checks immediate; first admin setup immediate; a test call normal
  call timing. If any test fails, stop and use the way back below.

## Webhooks while the site is off, migrations, old tables

- While the site is being shipped it builds for about 7 minutes, then pages
  answer 404 for about 1 minute while it switches. The owner accepts missed
  calls during a release: ship when nobody is on a call; no work is being done
  to shorten it.
  Telnyx webhook rules (from the docs): 2xx means delivered; 3xx is followed
  up to 3 redirects; 408, 429 and 5xx are retried; other 4xx are not retried;
  a failover URL is used after two consecutive failed attempts only if one is
  configured (none is configured here). The product-specific retry schedule is
  not published; `/v2/webhook_deliveries` shows attempts. The app returns 500
  when handling fails and deduplicates event ids, so a Telnyx retry runs the
  event once. Keep the quiet window free of calls; never ship mid-call.
- Migrations live in `migrations/` and are copied into the standalone build by
  `scripts/post-build.mjs`. The new version applies pending migrations to the
  shared SQLDB on first database use (`lib/db.mjs`); the deep readiness check
  lists any release migration file names still missing (it must show
  `missing: []`, `missingCount: 0`; it does not compare a row count to a file
  count, because renamed files from older deploys may still have rows). New
  migrations are additive: `013_center_store.sql`
  (center records), `014_call_history.sql`, `015_audit_history.sql` and
  `031_changeover_requests.sql`, plus any later merged files;
  `013_recording.sql` and the recording tables (`call_recordings`,
  `recording_settings`) are already in live and are kept in both directions.
  Old version ignores new tables/columns; do not drop them.
- Old wide tables stay untouched by the forward changeover, so going back does
  not depend on undoing a migration.

## Env and switches after the first release

**Who: releaser** runs the ship and checks; owner approval is needed for a
quiet window.

The site and the hosted Center compare three switches:
`CC_PERSON_LOGIN`, `CC_TRANSFERS`, `CC_BUSY_LINES` (exact `"1"` is on,
anything else off; off is the default). To change any switch:

1. Edit the same value in `func.toml` `[env_vars]` and
   `relay/telnyx.toml` `[env_vars.shared]`.
2. In a quiet window ship the relay, then the site (at most a minute apart).
   During the gap the page shows the mismatch message and pauses pressing;
   reload the page after both are up.
3. Check `/health` on both sides shows the same `switches` and the workspace
   shows no mismatch banner.

Turning a switch off never discards data: open transfers finish normally;
saved callbacks stay callable; people and sessions stay stored when person
login is switched off and back on. Recording values `CC_RECORDING_*` are plain
settings, not secrets; keep the three values equal on site and relay.

## Lock-out cases: what the owner does

**Who: owner** does these browser actions; the releaser may run the ship if a
manifest switch must change.

The lock-out route tests are in `golive/lockout.test.mjs`.

1. **First admin made.** On the person sign-in screen choose “No admin exists
   yet. Set up the first admin”, give the shared site password, username,
   display name and a password of at least 8 characters. Success opens the
   workspace and sets `cc_access_session`. Afterwards bootstrap says no first
   admin is needed and another first-admin attempt is 409 `ADMIN_EXISTS`. Make
   a second admin immediately.
2. **Wrong shared password.** First-admin setup returns 401
   `INVALID_SETUP_PASSWORD` “Wrong shared password.” and creates nothing. Five
   tries in a row throttle the attempt: 429 `LOGIN_THROTTLED` with “Try again
   in N minutes.” and a `retry-after` header; wait about 15 minutes
   (`LOCK_MS = 15 * 60 * 1000`). If you are simply signing in, the same five-try
   throttle applies to a person username: wait about 15 minutes or have
   another admin reset that person.
3. **An admin forgets their password (another admin exists).** The other admin
   signs in, opens **People**, chooses **Reset** for that person, and reads the
   one-time temporary password (`word-word-1234` shape). The reset revokes
   that person's old sessions (`SESSION_REVOKED`), makes the old password fail
   `INVALID_CREDENTIALS`, clears the failed-try lock, and sets
   `must_change_password: true`. The person signs in with the temporary
   password (next step is change password), chooses a new password, and is
   back in the workspace. There is no self-service password reset; resets are
   done by another admin.
4. **The only admin tries to remove themselves or change their own role.**
   Refused with 409 `SELF_CHANGE_FORBIDDEN`, “Ask another admin to change your
   own access.” The person and role stay unchanged. Another admin must do it,
   or create a second admin first.
5. **The only admin forgets their password (no other admin).** There is no
   self-service reset. Turn `CC_PERSON_LOGIN` off in both manifests and
   re-ship both (relay then site) in a quiet window: the shared-password gate
   works again with `CC_OPERATOR_PASSWORD`, the workspace opens for the
   operator, person routes are closed while it is off, and the people data is
   kept for when person login is turned back on. This is why you create two
   admins on day one.
6. **Person login switched off again.** Set `CC_PERSON_LOGIN="0"` in both
   manifests and re-ship both. The legacy shared-password gate opens the
   workspace (`/__login` works, legacy `/api/auth/login`/`logout` work, person
   API routes and `/api/people` are refused). Switching it back on restores
   the same people. With person login on, `/__login`, `/__logout`,
   `/api/auth/login` and `/api/auth/logout` are closed (`legacy-disabled`, 404);
   webhooks, `/health` and `/health/liveness` stay public.

## Way back: from each step, including half done

**Who: releaser (assistant in the live-site thread) runs every step in this
section.** Way back never deletes Center actor storage or new SQL tables;
durable actor state and SQL rows survive revision changes. Never roll back
mid-call.

**What stays behind after the way back:** the types `CenterActor` and `SenderActor` keep running their new code with their storage and alarms while the old sound program is active, and their records survive. That is why the way back runs `changeover-request.mjs clear` (exporting to SQL first, then emptying the Center while keeping people, passwords, roles and access rows and ending sessions so everybody signs in again) before returning the site and sound program. `AudioRelay` is owned by the old sound program again.

Hosted result: way back and forward again both worked on the copy at 9:25 to 9:37 PM ET; site rollback about 30 s, old sound program 80 s, new again 110 s; people, settings, routes and call backs still there; the record count falls by itself because double-check rows expire.

### A. Before anything shipped

**Who: releaser.** Nothing changed on the account. Stop; old site and relay
keep serving on the old revision. This covers stops in Step 1, Step 2 (old
sound pack) and Step 3 before the relay ship (and a refused relay pack or a
failed dry bundle).

### B. Relay shipped, site not shipped yet (half done)

**Who: releaser.** Old site still runs on its old revision and old tables. To
return, ship the old sound program folder packed in Step 2 with `$EDGE` 0.8.1:
```sh
(cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)
```
This takes about 1.5 minutes plus warm-up; wait for relay `/health` 200 (the
old sound program reports no `relayVersion`; room routes back). Relay
revisions are only for reading: a relay rollback by revision is rejected with
"Rollback is not available for functions that own a StatefulActor type." At
this writing the live relay revision is `39c0892ca5fd` and the live site
revision is `5298e3b69b5c`; check `$EDGE revisions list` before the release
and do not trust this note. After the old sound program is active,
`CenterActor` and `SenderActor` keep running their new code with their storage and alarms. No data was moved. This covers every stop after the relay ship before
the import request is written in Step 6: a failed relay check, the site pack
and size check in Step 4, the quiet check, the export, the dry run or the apply
in Step 5. Stopping after the export, dry run or apply is still B: the forward
changeover never rewrites the old tables, nothing was imported into the
Center, and the old site still reads the old tables (delete the local backup
copy if abandoning). Or leave the new relay in place: the old site uses only
the room routes, and the local `old-site-between` test proves an old-site call
works with the new relay while relay room-route tests and the old site
`/health` check also cover it. The way back with the old relay still running
uses the same test with the old proof host:
```sh
node tools/softphone-tests/local/run-all.cjs --app-dir=../save-oldsite \
  --app-port=3171 --relay=real --relay-script=../save-oldsite/tools/softphone-proof/relay.mjs \
  --skip-build --only=old-site-between
```

### C. Relay shipped and records imported into the hosted Center, site not shipped

**Who: releaser.** The old site still uses the old SQL tables; the hosted
Center import is unused until the new site ships. This covers every stop in
Step 6 before the site ship in Step 7: after the import request command, after
any import patch part, after the request row, while status is not `done`, after
status `done`, after cleanup, or after `check-live.mjs --after import`. To
abandon the release, return the relay to the old sound program as in B. The
imported Center records remain in durable actor storage (harmless; a later new
relay revision can still see them). To continue, go to Step 7.

### D. Site shipped (full switch) — go back to the old version

**Who: releaser (assistant in the live-site thread).**

Do this in a quiet window: no live calls, no wrap-ups; wait about 60 seconds.
**If the way back is urgent and somebody is on a call or in wrap-up:** stop;
never roll back mid-call. The export request and `changeover-back` both refuse
with `LIVE_CALLS_PRESENT` and name each open call by id and state only. Ask that staff member to
hang up and finish the disposition (the refusal disappears only when no
`call:` record remains), then start at step 1 again. If the new site is too
broken to finish wrap-up, keep site and relay on the new revision, end the
call from the phone or Telnyx Call Control, re-check with a fresh export
request until it no longer lists an open call, and then continue at step 1.
Never delete the call record or bypass the guard by hand.
1. Check zero live calls, then ask the Center to write its records into the
   shared database. No secret is needed; work from the repo root:
   ```sh
   node scripts/changeover-request.mjs clear \
     --database-id 00000000-0000-4000-8000-000000000003
   ```
   It prints the request-row and status-row
   `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file ...`
   commands. Run them in order. **What must be seen:** `state = done`, the
   current `count` and `hash`, and `error` empty. If calls are open, the row
   shows `state = failed` with `LIVE_CALLS_PRESENT` and the open call ids, and
   nothing was written; finish them and make a fresh export request. The
   Center writes its live records to remote `center_records` with count and hash,
   verifies them, and then clears everything except people, passwords, roles and
   access rows (ending all sessions so everybody signs in again), recording kept
   `count`, `removed` and `hash` in the row.
2. Export the current database and unpack it locally:
   ```sh
   $EDGE storage sqldb export 00000000-0000-4000-8000-000000000003 \
     --remote -o ../release-backup/live-after.sql
   sqlite3 ../release-backup/live-after.sqlite < ../release-backup/live-after.sql
   ```
   The database export takes about 2 minutes 30 seconds.
   The sqlite now has `center_records`/`center_version` synced with the live
   Center (count/hash equal to the export row) plus the remaining rows from
   SQLDB (including recording rows written since the switch).
3. Copy the new-version callbacks, drafts, finished calls, settings, staff
   endpoints, number routes and runtime config back into the old tables **in
   the local sqlite**, and have the program write the way-back SQL patch
   file(s) for the remote old copy:
   ```sh
   node scripts/changeover-back.mjs --db ../release-backup/live-after.sqlite \
     --apply --patch ../release-backup/old-tables-patch.sql --json
   ```
   Expected: `ok: true`; the report lists upserted callbacks, drafts, finished
   calls and legs plus the config changes (`changes.config`: runtimeConfig,
   telnyxSettings, agentEndpoints, numberRoutes), and `patch.verified: true`.
   `scripts/changeover-back.mjs` writes `old-tables-patch.sql` covering every
   old table that differs (`runtime_callbacks`, `call_drafts`, `runtime_calls`,
   `runtime_legs`, `runtime_config`, `telnyx_settings`, `agent_endpoints`,
   `number_routes`) with no hand-made table list, then applies the written
   file(s) to a copy of the old rows and reads all eight tables back; a
   mismatch stops with `PATCH_VERIFY_FAILED`. A patch up to 2 MB stays one
   `old-tables-patch.sql`; a larger patch is split at 2 MB into numbered files
   (`old-tables-patch-1.sql`, `old-tables-patch-2.sql`, ...), never inside a
   statement, and the program prints their paths in order. It never includes
   new-version tables, so recording rows written since the switch stay. It
   refuses before a changeover if no marker exists and is idempotent if run
   twice.
4. Put those old tables back into the remote SQLDB with the printed file(s)
   in order (they replace only the old tables; new tables and recording rows
   stay). For a single file:
   ```sh
   $EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 \
     --remote --file ../release-backup/old-tables-patch.sql
   ```
   For split files, execute `../release-backup/old-tables-patch-1.sql`,
   `-2.sql`, ... in the printed order with the same command. Each part can run
   twice safely (every row is deleted then inserted, and stale rows are
   deleted, so the result is the same). **If a stop or failure happens between
   parts, fix the cause and run that same part again, then continue with the
   next part** (or run the printed parts from the first again); never edit or
   cut a part. Check the expected row counts at the end of the last patch file
   (`grep '^-- rows' ../release-backup/old-tables-patch*.sql`) match the remote
   tables before going on.
5. Return **site first**, then **relay** (never the reverse while the new
   site runs). The site owns no actor, so rollback stays for the site; no pack is needed
   for the site way back: the old site revision stays on the function and rollback restores it directly. The relay owns StatefulActor
   types, so a relay rollback by revision is rejected; return the relay by
   shipping the old sound program folder packed in Step 2 with `$EDGE` 0.8.1
   (about 1.5 minutes; `/health` 200; the old program reports no
   `relayVersion`). Relay revisions are only for reading. At this writing the
   live site revision to return to is **site `5298e3b69b5c`** (relay revision
   `39c0892ca5fd` is for reading only); check
   `$EDGE revisions list contact-center` and
   `$EDGE revisions list cc-audio-relay` before the release and do not trust
   this note.
   ```sh
   $EDGE rollback contact-center <previous-site-revision>
   ```
   Wait until site `/health` is 200 (the switch can answer 404 for about 1
   minute), then:
   ```sh
   (cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)
   ```
   Wait until relay `/health` is 200; check `$EDGE revisions list` for both
   (relay revisions are only for reading). The types `CenterActor` and
   `SenderActor` keep running their new code with their storage and alarms while
   the old sound program is active; because step 1 cleared the Center, it holds
   no calls, queues, routes or timers and sends nothing to Telnyx. Old
   site reads the old tables in SQLDB (now including way-back rows).
6. Verify old site login (shared password), workspace, one approved test call,
   logs. Old and new tabs reload once; close tabs opened before the change.

If the switch happened but no one made a new-version call, callback, note or
draft after it, the old tables still match the pre-switch backup; you may roll
back the site then the relay directly (site rollback, then ship the old sound
program folder), but checking zero calls and the backup is still required. If
the window check (`node golive/window-check.mjs`) exited 3, old-site work in
the gap is in the old tables and was not carried into the new version: if no
one made a new-site call, callback, note, draft or setting change after the
site came up, roll back the site then the relay directly (the old tables still
hold the gap rows, so that work is not lost); if there was new-site work, use
the full way back (steps 1–6) so the new-site rows are copied back first. In
both cases a person must call back each new callback named by its id in the
window-check output, looking the callback up by that id.

### E. Half-done way back

**Who: releaser.**

- Return **site first** when the new site is live: the old site against the
  new relay still only calls room routes, and the local `old-site-between`
  test proves an old-site call works with the new relay; then finish returning
  the relay to the old sound program folder.
- If the relay was returned to the old sound program first while the new site
  is still live, the new site loses its Center routes (`/submit`, `/press`,
  `/changes`) and the workspace stops working. Immediately roll back the site
  to the old revision (old site works against the old relay), or ship the new
  relay revision again if you meant to keep the new version. Never leave new
  site + old relay running.
- Returning the relay alone while the new site runs is not a way back; it
  breaks the new site.
- After the old sound program is active, the types `CenterActor` and
  `SenderActor` keep running their new code with their storage and alarms, and
  durable actor state survives; new-site calls to the Center fail with 404.

### F. Going forward again after a rollback

**Who: releaser.**

Do not just re-ship the site. Any calls, notes, callback changes or settings
made by the old version after rollback are only in the old SQL tables, and the
hosted Center still holds the older records (an import request refuses a
non-empty Center with `TARGET_NOT_EMPTY` or `TARGET_DIFFERS`). Because the way back ran `changeover-request.mjs clear`, the Center is ready
for a second release: run a fresh quiet-window switch from a new SQLDB export
through `changeover.mjs`, `changeover-request.mjs import`, and the cleanup
step. People, passwords, roles and access rows are kept across `clear` and the
second import while old sessions end so everybody signs in again (a kept person
whose agent is no longer in the import keeps signing in without an agent). Get
owner approval for a new release window before shipping either side again.

### G. Env/secret/switch rollback

**Who: releaser.**

- Secrets added with `golive/keys.mjs` affect only revisions shipped after they
  were added; rolling back to an old revision leaves it running on its old
  environment. Do not delete org secrets during rollback.
- To undo a switch change, edit both manifests back and ship relay then site in
  a quiet window; data and people are kept.
- New SQL tables/columns and migrations stay in place and are ignored by the
  old version; never drop them during a rollback.
