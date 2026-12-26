# Release one page

```sh
EDGE=telnyx-edge
SITE_EDGE=telnyx-edge
export EDGE SITE_EDGE
```

`$EDGE` is 0.8.1 (relay); `$SITE_EDGE` is 0.5.1 (site, from a packed folder).
The site does not ship with 0.8.1 from the repo root: it installs all Node
packages and stops at `166.2 MB, over the 50 MB limit`.

Forward order is **relay first, then site**; way back is **site first, then
relay**. The site keeps one records copy, syncs it through `/changes`, and
builds page answers itself. `pack-site.sh` writes the release commit into
`build-version.txt`; the page and `/health` must report that released commit.
`pack-relay.sh` writes it into `relay/src/build-version.mjs`; relay `/health`
reports it as `relayVersion`. The released commit must be on the private GitHub
before the ship (only Rob's own OK allows a push); run
`node golive/release-match.mjs <release-commit>` after the ship.

Relay is never returned by revision: a relay rollback by revision is rejected
with "Rollback is not available for functions that own a StatefulActor type."
because the relay owns `AudioRelay`, `CenterActor` and `SenderActor`.
The relay way back ships the old sound program folder packed in step 6 with
0.8.1 (about 1.5 minutes; relay `/health` 200; the old program reports no
`relayVersion`). The site owns no actor, so
`$EDGE rollback contact-center <previous-site-revision>` stays for
the site. Relay revisions are only for reading.

**Short gap order:** old sound pack and bundle check, relay pack, relay ship,
its checks with the old site still working, site pack and size check, quiet
check, export, dry run, apply, import, status, cleanup, check, then site ship.
The gap from the export to the new site being up is about **13 minutes**.
**Staff must not use the old site from the export until the new site is up:**
any call, callback, note, draft, setting, route, staff endpoint or runtime
config written on the old site in that time is missing from the new version
(`runtime_calls`, `runtime_legs`, `runtime_callbacks`, `call_drafts`,
`runtime_config`, `telnyx_settings`, `agent_endpoints`, `number_routes`;
recordings and messages are shared and stay). This order is safe: all pack
scripts only write local folders and never ship or touch live data;
`relay/src/index.ts` keeps the old room routes for the old site while Telnyx
webhooks go to the site; the new Center is empty and idle until import
(read-only `changeover_requests` poll in
`lib/center/changeover-requests.mjs`, missing table ignored,
`tests/changeover-requests.test.mjs`); and `old-site-between` passed in this
tree at `7a040c9`. Nothing in code or tests speaks against this order.

The owner accepts missed calls during a release: ship only when nobody is on a
call; no work is being done to shorten the switch. A site ship builds for about
7 minutes, then pages answer 404 for about 1 minute while it switches (about 8 minutes total). Between the two ships the old site runs with the new relay: the local
`old-site-between` test proves an old-site call works with the new relay
(old-way sign-in, incoming controls, reload, outgoing keypad); relay
room-route tests and the old site `/health` check also cover it. The live site
revision to return to at this writing is `5298e3b69b5c`; the live relay revision
`39c0892ca5fd` is for reading only (relay returns by shipping the old sound
program, not by revision). Check `$EDGE revisions list` before the release and
do not trust this note.

## There

1. Releaser: `git status --short && git log --oneline -1`; `git fetch github && git branch --remotes --contains <release-commit> | grep '^ *github/'` — 7 s; good: clean tree at the release commit and a private GitHub branch contains it.
   stop here if the tree is dirty, the commit is wrong, or no private GitHub branch contains it (a push needs the owner's OK).
2. Releaser: `node golive/keys.mjs --check`; `$EDGE secrets list` — 10 s; good: both release secret names are present in the list (both exist since Dec 25; step 3 only applies if one is missing).
   stop here if either release secret name is missing; the owner runs the next step, then recheck.
3. Owner: only if step 2 showed a missing release secret, `node golive/keys.mjs` — 10 s; good: both secret names are created and no secret value is printed (skip this step when both are present).
   stop here if it refuses or prints a secret value.
4. Releaser: `grep -nE '^func_|^\[env_vars\]|APP_PUBLIC_URL|CENTER_URL|CENTER_RELAY_URL|SOFTPHONE_RELAY_URL|CC_PERSON_LOGIN|CC_TRANSFERS|CC_BUSY_LINES|CC_RECORDING_' func.toml`; `grep -nE '^name|^main|^type =|^binding =|^\[\[secrets\]\]|^name =|^\[telnyx\]|^\[env_vars.shared\]|APP_PUBLIC_URL|SOFTPHONE_RELAY_URL|CENTER_RELAY_URL|CC_|CC_RECORDING_|^id =' relay/telnyx.toml` — 2 s; good: both manifests have the same switches, addresses, database id and live recording values, with no `<PLACEHOLDER>`.
   stop here if any required value is missing, blank, or differs from the other manifest.
5. Releaser: relay folder and dry bundle `test -f relay/package.json && node -e 'if (require("./relay/package.json").type !== "module") process.exit(1)' && test -d relay/node_modules/@telnyx/edge-runtime`; `(cd relay && /opt/homebrew/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild src/index.ts --bundle --format=esm --platform=node --outfile=/tmp/cc-relay-dry.mjs --log-level=warning)`; `grep -c 'cursor/identity' /tmp/cc-relay-dry.mjs || true` — 8 s; good: dry bundle exits 0 and the count is `0`.
   stop here if the folder check or dry bundle fails; run `npm ci --prefix relay` if the runtime is missing.
6. Releaser: `bash golive/pack-old-relay.sh c564f69 ../release-backup/relay-old` — 10 s; good: fresh folder keeps `relay/src`, package files and `relay/telnyx.toml`, has no `relay/src/build-version.mjs` (the old sound program reports no `relayVersion`), links `relay/node_modules`, and the script's dry bundle check exits 0 with `cursor/identity` count `0`; pack before anything ships so the way back is ready.
   stop here if it refuses (existing folder, dirty tree, untracked files outside `golive/`, unknown commit, manifest `func_id` mismatch, build-version present, imports outside `relay/`, or an env file inside) or the dry bundle fails.
7. Releaser: `mkdir -p ../release-backup`; `$EDGE revisions list contact-center`; `$EDGE revisions list cc-audio-relay` — 7 s; good: record both previous revisions (at this note site `5298e3b69b5c`, relay `39c0892ca5fd` — relay revisions are only for reading) and confirm they match with `revisions`.
   stop here if the backup folder cannot be made or revisions cannot be read; do not trust the note's revisions without this check.
8. Releaser: `bash golive/pack-relay.sh <release-commit> ../release-backup/relay-<release-commit>` — 5 s; good: fresh relay folder keeps `relay/src`, `lib` and `relay/telnyx.toml`, and `relay/src/build-version.mjs` has the release commit.
   stop here if it refuses (existing folder, dirty tree, untracked files outside `golive/`, unknown commit, or an env file inside).
9. Releaser: `(cd ../release-backup/relay-<release-commit>/relay && $EDGE ship --timeout 20m)` — 1.5 minutes plus warm-up (allow 4 min); good: new relay revision is active.
   stop here if the ship log ends with `Status monitoring timed out after 20m0s`, `list` says `building` for 40 minutes, or a retry gets HTTP 409: do not change the package; run `$EDGE deployments cc-audio-relay` (says build failed, deployed or building); retry the same ship every 3 minutes while the answer is 409; the build failed by itself and the same package then went through in 7 minutes; the old version keeps answering and nothing is down.
10. Releaser: `curl -s -m 20 https://audio-relay.example.com/health`; `$EDGE revisions list cc-audio-relay`; `$EDGE actors list` — 10 s; good: `/health` is 200, every workload is `ok: true` with empty `missing`, `relayVersion` is the release commit (never `dev`), the new revision is active, and `AudioRelay`, `CenterActor` and `SenderActor` exist.
    stop here if health is not 200, any workload is not ok, the version is not the release commit, or an actor is missing.
11. Releaser: `node golive/check-live.mjs --after relay` — 10 s; good: it exits 0; old site `/health` is still 200 (the local old-site-between test proves an old-site call works with the new relay; room-route tests and this health check also cover it).
    stop here if it exits non-zero.
12. Releaser: `bash golive/pack-site.sh <release-commit> ../release-backup/site-<release-commit>`; `du -sh ../release-backup/site-<release-commit>`; `find ../release-backup/site-<release-commit> -type f | wc -l` — 1–2 min; good: pack keeps `relay/src`, writes `build-version.txt`, and the package is about 10 MB and under 2,000 files.
    stop here if it refuses (existing folder, dirty tree, untracked files outside `golive/`, wrong func_id, or env file inside), the build fails, or the package is over about 10 MB or 2,000 files.
13. Releaser: quiet check `node golive/check-live.mjs --after relay`; then `$EDGE storage sqldb export 00000000-0000-4000-8000-000000000003 --remote -o ../release-backup/live-before.sql`; `sqlite3 ../release-backup/live-before.sqlite < ../release-backup/live-before.sql`; `sqlite3 ../release-backup/live-before.sqlite "select name from sqlite_master where type='table' order by name"` — 2 min 30 s; good: quiet check exits 0 (no active calls, old site `/health` 200), export succeeds, sqlite3 exits 0 and expected old tables are listed; the gap starts at this export (about 13 minutes) — staff must not use the old site until step 24.
    stop here if the quiet check is non-zero, the export or sqlite3 fails, or nobody has confirmed the quiet window and nobody is on a call.
14. Releaser: `node scripts/changeover.mjs --db ../release-backup/live-before.sqlite --from <live-commit> --dry-run --json` — 10 s; good: no `LIVE_CALLS_PRESENT` and no corrupt data.
    stop here if it reports `LIVE_CALLS_PRESENT` or corrupt data; the release moves only with no calls ringing/queued/menu/talking/transfer, named by id and state only; for an old >6 h row Telnyx confirms does not exist, name it one by one with `--stale-call ID`.
15. Releaser: `node scripts/changeover.mjs --db ../release-backup/live-before.sqlite --from <live-commit> --apply --json` — 5–25 s; good: `ok` is true, counts match, old tables untouched.
    stop here if `ok` is not true, counts mismatch, or unfinished calls are listed.
16. Releaser: `node scripts/changeover-request.mjs import --db ../release-backup/live-before.sqlite --database-id 00000000-0000-4000-8000-000000000003` — 5 s; good: it prints the patch, request and status files in order.
    stop here if it refuses; an unfinished call (ringing/queued/menu/talking/transfer) refuses before writing anything, named by id and state only; finish calls and rerun; for a call older than 6 h that Telnyx confirms does not exist, adding one `--stale-call ID` per call to import it as ended; never guess.
17. Releaser: `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file changeover-import-patch-<id>-1.sql` (then `-2.sql`, `-3.sql`, ... in printed order; one part keeps `changeover-import-patch-<id>.sql`) — 10–60 s each; good: every printed part succeeds.
    stop here if any part fails; fix it and rerun the printed parts from the first in order; a half-loaded `center_records` is harmless because the Center compares the full count and hash.
18. Releaser: `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file changeover-request-<id>.sql` — 5 s; good: the request row is written.
    stop here if the execute fails; do not write the request row until every patch part succeeded.
19. Releaser: `sleep 15`; then `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file changeover-status-<id>.sql` every 15 s — up to 30 min; good: `state=done` with matching count and hash.
    stop here if `state=failed` (`error` non-empty), `done` is not reached in 30 minutes, or count/hash do not match; make a fresh request after fixing the cause.
20. Releaser: `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file center-records-cleanup.sql` — 10–20 s; good: cleanup succeeds after `state=done` is verified.
    stop here if cleanup fails or you run it before `done` is verified.
21. Releaser: `node golive/check-live.mjs --after import` — 10 s; good: it exits 0.
    stop here if it exits non-zero.
22. Releaser: `(cd ../release-backup/site-<release-commit> && $SITE_EDGE ship --timeout 20m)` — about 7 min build then about 1 min 404 while switching (about 8 min total); good: the new site revision is active and the old version kept answering during the build.
    stop here if the log ends with `Status monitoring timed out after 20m0s`, `list` says `building` for 40 minutes, or a retry gets HTTP 409: do not change the package; run `$SITE_EDGE deployments contact-center` (says build failed, deployed or building); retry the same package every 3 minutes while the answer is 409; the build failed by itself and the same package then went through in 7 minutes; the old version keeps answering and nothing is down.
23. Releaser: `until curl -fsS https://contact-center.example.com/health >/dev/null; do sleep 5; done` — up to about 1 min of 404 while switching; good: `/health` becomes 200 and pages answer.
    stop here if `/health` does not become 200 after the switch or pages stay 404; read logs before continuing.
24. Releaser: `node golive/check-live.mjs --after site` — 15 s; good: page meta, shipped page scripts and `/api/state` all report the released commit (never `dev`).
    stop here if it exits non-zero.
25. Releaser: `$EDGE storage sqldb export 00000000-0000-4000-8000-000000000003 --remote -o ../release-backup/live-after-gap.sql`; `sqlite3 ../release-backup/live-after-gap.sqlite < ../release-backup/live-after-gap.sql`; `node golive/window-check.mjs ../release-backup/live-before.sqlite ../release-backup/live-after-gap.sqlite` — 2 min 30 s plus 5 s; good: second export and sqlite3 succeed and window-check exits 0 (no old-site writes between the exports).
    stop here if the export or sqlite3 fails, or window-check exits 3/other non-zero: exit 3 lists ids and times only for old-site calls, callbacks, drafts and config rows written in the gap (missing from the new version), and for a new callback prints the id a person must call back and look up by id; if no new-site work was done, return site then relay directly (Way back D), otherwise run the full Back steps 2–8, and have a person call back each new callback by its id.
26. Releaser: `node golive/release-match.mjs <release-commit>` — 15 s; good: site `/health` page version, relay `/health` `relayVersion` and the private GitHub remote all match the released commit.
    stop here if it exits non-zero.
27. Owner: `open https://contact-center.example.com/` — 3 min; good: make the first admin, then a second admin.
    stop here if bootstrap still asks for a first admin, a mismatch banner shows, or the second admin cannot be made.
28. Live team: Test call (owner-approved window) — dial `+12028675300` from an approved test phone for the first check, one real call on the live number — 2 min; good: answer in the workspace, hold/resume, mute/unmute, hang up, disposition and wrap-up; note the Answer, Hold and Resume times.
    stop here if the first real call fails any action or is missing from Supervisor and History; use Way back and do not continue.
29. Releaser: `node golive/answer-time.mjs --out ../release-backup/answer-time-new.json --label new` — 1–2 min (ten calls through the full-world harness: fake Telnyx plus real relay); good: at least 10 Answer presses are captured and the exit code is 0.
    stop here if it fails or captures fewer than 10 Answer presses.
30. Releaser: `node golive/answer-time.mjs --compare golive/evidence/answer-time-full-world.json ../release-backup/answer-time-new.json --labels baseline,new` — 2 s; good: compare exits 0 against the baseline limits.
    stop here if the compare exits non-zero (exit 2 means fewer than 10 presses on a side or new outside baseline limits); the release is not done.

## Back

1. Releaser: `(cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)` — about 1.5 minutes (only if the site has not shipped yet: covers every stop after the relay ship, site pack, quiet check, export, dry run, apply, import, status, cleanup or check before the site ship); good: the old sound program is active, relay `/health` is 200 and reports no `relayVersion`, and old site still uses its old tables (relay revisions are only for reading; never return the relay by revision).
   stop here if relay `/health` is not 200 after warm-up; check `$EDGE deployments cc-audio-relay` and retry the same old sound folder.
2. Releaser: `node scripts/changeover-request.mjs clear --database-id 00000000-0000-4000-8000-000000000003` — 5 s; good: it prints the request and status files (exports every live record to SQL first, then clears the Center while keeping people, passwords, roles and access rows and ending sessions so everybody signs in again).
   stop here if it refuses; `--database-id` must be named.
3. Releaser: `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file changeover-request-<id>.sql`; `sleep 15`; then `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file changeover-status-<id>.sql` every 15 s — 30 s; good: request written and `state=done` with kept `count`, `removed` and `hash`.
   stop here if the execute fails, `state=failed` (`LIVE_CALLS_PRESENT` names unfinished calls by id and state only, `UNSENT_COMMANDS_PRESENT` or `CENTER_CHANGED`), or `done` is not reached.
4. Releaser: `$EDGE storage sqldb export 00000000-0000-4000-8000-000000000003 --remote -o ../release-backup/live-after.sql`; `sqlite3 ../release-backup/live-after.sqlite < ../release-backup/live-after.sql` — 2 min 30 s; good: export and sqlite3 succeed after `state=done`.
   stop here if the export fails, sqlite3 exits non-zero, or it was run before the export row was `done`.
5. Releaser: `node scripts/changeover-back.mjs --db ../release-backup/live-after.sqlite --apply --patch ../release-backup/old-tables-patch.sql --json` — 5 s; good: `ok` is true and `patch.verified` is true.
   stop here if `ok` is not true or `patch.verified` is not true (`PATCH_VERIFY_FAILED`).
6. Releaser: `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000003 --remote --file ../release-backup/old-tables-patch-1.sql` (then `../release-backup/old-tables-patch-2.sql`, ... in printed order; one part keeps `../release-backup/old-tables-patch.sql`); `grep '^-- rows' ../release-backup/old-tables-patch*.sql` — 15–30 s each; good: every part succeeds and row counts match the remote old tables.
   stop here if a part fails; fix the cause, rerun that same part, then continue; each part can run twice safely; never edit or cut a part.
7. Releaser: `$EDGE rollback contact-center <previous-site-revision>` — 1–2 min; good: site `/health` is 200 (the live site revision to return to at this note is `5298e3b69b5c`; confirm with `$EDGE revisions list` before the release, do not trust the note; the site owns no actor, so rollback stays for the site).
   stop here if site `/health` is not 200; wait out the cold start before returning the relay; no pack is needed for the site way back (the relay uses the old sound folder packed in step 6).
8. Releaser: `(cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)` — about 1.5 minutes; good: relay `/health` is 200 (the old program reports no `relayVersion`), `CenterActor` and `SenderActor` keep running their new code with their storage and alarms while the old sound program is active (their records survive; running `clear` first empties the Center so it does nothing beside the old site and allows a second release import), and `$EDGE revisions list` shows both functions (relay revisions are only for reading).
   stop here if relay `/health` is not 200 after warm-up; check `$EDGE deployments cc-audio-relay` and `$EDGE revisions list` for both functions.
9. Releaser: Verify old site login (shared password), workspace, and one approved test call; `open https://contact-center.example.com/` — 2 min; good: login, workspace and the test call succeed.
   stop here if login or the test call fails; keep the old revision and read the logs.

Hosted result: way back and forward again both worked on the copy at 9:25 to 9:37 PM ET; site rollback about 30 s, old sound program 80 s, new again 110 s; people, settings, routes and call backs still there; the record count falls by itself because double-check rows expire.
