# Hand-over to the releaser

- **Runbook:** `golive/RELEASE-ONE-PAGE.md` (commands in order), `golive/RUNBOOK.md` (reasons, lock-out cases, way back), `golive/KEYS.md`.
- Ship from a clean tree of the commit named by whoever hands this over. Relay first with 0.8.1, then site from a packed folder with 0.5.1; back the other way round: site by rollback, relay by shipping the old sound program folder packed before the release.

## How the two parts ship

Forward order is **relay first, then site**; way back is **site first, then
relay**. The owner accepts missed calls during a release: ship only when nobody
is on a call; no work is being done to shorten the switch. The live site
revision to return to at this writing is **site `5298e3b69b5c`**; the live relay
revision **`39c0892ca5fd`** is for reading only (relay returns by shipping the
old sound program, not by revision: relay rollback by revision is rejected
because the relay owns StatefulActor types). Check `$EDGE revisions list`
before the release and do not trust this note. After the ship the first check
is **one real call on the live number by the live team**, then the Answer, Hold
and Resume times.

Between the two ships the old site must work with the new relay: the local
`old-site-between` test proves an old-site call works with the new relay
(old-way shared-password sign-in, incoming Answer, sound both ways, Mute,
Hold/Resume, reload during the call, Hang up, wrap-up, outgoing with Keypad;
command in `golive/RUNBOOK.md`). The relay room-route tests
(`relay/tests/relay-v1.test.mjs`, `relay/tests/room-no-secret.test.mjs`) and
the old-site `/health` check in `check-live.mjs --after relay` also cover that
period; the old site keeps serving on its old revision while the relay ships.

- **Old sound program (way back, before anything ships):** pack the live sound
  program from commit `c564f69` into a fresh folder so the way back is ready:
  ```sh
  bash golive/pack-old-relay.sh c564f69 ../release-backup/relay-old
  ```
  About 10 seconds. The script uses the same refusals as `pack-relay.sh` plus
  a manifest whose `func_id` does not match, keeps `relay/src`, package
  files and `relay/telnyx.toml` (no `lib/`, no `build-version.mjs`, no imports
  outside `relay/`), links `relay/node_modules`, and runs the dry bundle check
  (`esbuild src/index.ts --bundle`; `cursor/identity` count `0`).
- **Relay:** pack the release commit into a fresh relay folder and ship that
  folder with the 0.8.1 CLI:
  ```sh
  bash golive/pack-relay.sh <release-commit> ../release-backup/relay-<release-commit>
  (cd ../release-backup/relay-<release-commit>/relay && $EDGE ship --timeout 20m)
  ```
  About 1.5 minutes plus warm-up (allow 4 minutes). The pack writes the
  release commit into `relay/src/build-version.mjs`; relay `/health` reports
  it as `relayVersion`.
- **Site:** does NOT ship with 0.8.1 from the repo root: it installs all Node
  packages and stops at `166.2 MB, over the 50 MB limit`. Pack the release
  commit and ship the packed folder with `~/bin/telnyx-edge` (0.5.1), as the
  live site always did:
  ```sh
  bash golive/pack-site.sh <release-commit> ../release-backup/site-<release-commit>
  (cd ../release-backup/site-<release-commit> && $SITE_EDGE ship --timeout 20m)
  ```
  The pack script refuses an existing folder, a dirty tree or untracked files
  outside `golive/`, a manifest whose `func_id` does not match, or an env
  file inside. It removes tests, tools,
  test-caller, relay/tests, relay/scripts, relay/telnyx.toml, golive, docs,
  markdown, old build output and `node_modules`, builds, and keeps `relay/src`
  because the build imports it. The packed site is about **10 MB and under
  2,000 files**. On the copy the site took about **7 minutes to build, then
  pages answered 404 for about 1 minute while it switched** (about 8 minutes
  total), not 1–2 minutes; ship when nobody is on a call.
- **Hung ship:** if the log ends with `"Status monitoring timed out after
  20m0s"`, `$EDGE revisions list` says `building` for a long time (seen for 40
  minutes), and a second ship gets **HTTP 409**, do not change the package.
  Run `telnyx-edge deployments <function>` (says build failed, deployed or
  building) and retry the same package every 3 minutes while the answer is
  409. The old version keeps answering in the meantime, so nothing is down;
  the hung build failed by itself and the same package then went through in
  about 7 minutes.
- **Way back:** return the site first by rollback
  (`$EDGE rollback contact-center <previous-site-revision>`; the
  site owns no actor, so no pack is needed for the site); then return the
  relay by shipping the old sound program folder packed before the release:
  ```sh
  (cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)
  ```
  About 1.5 minutes; relay `/health` is 200 and the old program reports no
  `relayVersion`. Relay revisions are only for reading: relay rollback by
  revision is rejected with "Rollback is not available for functions that own a
  StatefulActor type." Live site revision to return to at this note: site
  `5298e3b69b5c`; relay revision `39c0892ca5fd` is for reading only; check
  `$EDGE revisions list` before the release and do not trust this note. After
  the way back, the types `CenterActor` and `SenderActor` keep running their
  new code with their storage and alarms while the old sound program is active,
  and their records survive. Way back runs `changeover-request.mjs clear`
  (exporting to SQL first, then clearing everything except people, passwords,
  roles and access rows and ending sessions) before site rollback and shipping
  the old sound program, so a second release imports cleanly.
- **Reads:** the hosted Center decides and saves every change. The site keeps
  one copy of the Center records in memory, syncs it through `/changes` before
  each read, and builds page answers itself from that copy.
- **Version file:** `pack-site.sh` writes the release commit into
  `build-version.txt` in the packed folder; the build embeds that one version
  in the page bundle and the server. The page version and `/health` version
  must be the released commit. `check-live.mjs --after site` checks the
  page meta tag, shipped page scripts and `/api/state` all report it (never
  `dev`). A page from an older build reloads once when no call, note or dialog
  is open, otherwise it shows a reload banner. `pack-relay.sh` writes the same
  commit into `relay/src/build-version.mjs`; relay `/health` reports it as
  `relayVersion` (commit only, never on a screen). Before shipping, check
  without pushing that the commit is on the private GitHub repository
  (`git fetch github && git branch --remotes --contains <release-commit>`); a
  push needs Rob's own OK. After shipping both, run
  `node golive/release-match.mjs <release-commit>`; it exits 1 if the site,
  relay or GitHub differ from the release commit.

## What is new for staff

1. Everyone signs in with their own username and password. The shared site password is used once, to make the first admin.
2. Admins add staff in Setup: name, role and the lines they answer. They can reset a password or remove access.
3. The screen locks when nobody uses it and opens again with the person's password. A call in progress goes on.
4. One program owns each call, so two windows or two people can no longer end up with different ideas of the same call. A double click on Answer counts once.
5. A new dial box with a keypad, which reads numbers the way people write them and says what is wrong before dialing.
6. Callbacks are a list that staff work through. A caller's number stays hidden until somebody takes the callback.
7. Hold music, call recording, transcripts and Pause recording work as they do now, and play back in History.
8. Supervisors see how many staff are free for each line by the same rule that hands out calls.
9. Staff still talk in the browser with their headset, as now. No desk phone is needed.
10. After an update a page reloads itself when no call or note is open; otherwise it shows a banner.

## Recording stays as it is

The switch in the live `recording_settings` row is carried over. If recording is on before the release, it is on after it. Check it in Setup after the first sign-in and with the first test call.

## What is off

Transfers (`CC_TRANSFERS`) and line limits (`CC_BUSY_LINES`). They are switched on later in both manifests, relay first, after their own test calls.

## Copy results (test copy, Dec 25)

These facts come from the test copy hand-over (`../copy-setup/HANDOVER-EARLY.md`):

- **Secrets:** `CENTER_SECRET` and `CC_SESSION_SECRET` are both present (made Dec 25 for the test copy). Do not run `golive/keys.mjs` or make them again; removing the copy leaves both.
- **Speed bar (owner, Dec 25, 9:01 PM):** Answer about 0.20 s and Hold about 0.27 s is good enough.
- **Switches:** `CC_PERSON_LOGIN=1`, `CC_TRANSFERS=0`, `CC_BUSY_LINES=0`. Recording stays as it is.
- **Missed calls:** missed calls during the release are fine; ship when nobody is on a call.
- **CLIs checked:** relay `telnyx-edge` 0.8.1 and site `~/bin/telnyx-edge` 0.5.1.
- **Shared test line:** `+12028675302` is still used by test calls to the copy (`+12028675303`); the copy thread says when it is free. Never call the owner's phone from a test.
- **Before the final commit:** read the one-page, read both manifests in Step 4, note the site revision for Step 7 (relay revisions are for reading only), and (read-only) do the backup export and dry run of the move to learn of unfinished calls early; both must be done again right before the release. Plan the first real call and who stands by.
- **Wait for the final commit:** Steps 1, 5 and 10 onward wait until the final commit is on the private GitHub, which needs the owner's OK.

Hosted way back: way back and forward again both worked on the copy at 9:25 to 9:37 PM ET; site rollback about 30 s, old sound program 80 s, new again 110 s; people, settings, routes and call backs still there; the record count falls by itself because double-check rows expire.

## Known limits

- Real sound and Answer timing have not been measured with this version unless the note that comes with the hand-over says so. Compare the first live calls with the numbers from the version before.
- The live database keeps the row `013_recording.sql`; this release has the same file as `016_recording.sql`. The checks go by "missing 0".

## Tested at the release commit

The full battery passed through `.build/quiet.sh` on the release commit: suite
with switches off and on, `test:off`, relay tests and typecheck, build, storm
200 with the release switches and with all on, rehearsal from `aa60d6d`,
Answer press check with one trip and one save, golive tests, and the real
packed-site run. The per-run table is in `.build/PROGRESS.md`.
