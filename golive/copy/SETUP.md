# Test copy setup (site and relay)

This copy is for testing the new version next to the live one. It uses its own
function names, its own empty SQL database, its own voice application, its own
phone number, and its own settings under new names. Nothing here changes the
live functions, the live database, or any existing secret.

Set the tested 0.8.1 CLI at the top of your shell for the commands below
(`~/bin` is 0.5.1):

```sh
EDGE=telnyx-edge
export EDGE
```

## Copy facts

- Copy site function name: `contact-center-test`
- Copy site function id: `00000000-0000-4000-8000-000000000011`
- Copy site address: `https://contact-center-staging.example.com`
- Copy relay function name: `contact-center-test-sound`
- Copy relay function id: `00000000-0000-4000-8000-000000000012`
- Copy relay address: `https://audio-relay-staging.example.com`
- Copy database name: `contact-center-test`
- Copy database id: `00000000-0000-4000-8000-000000000013` (same id in both
  manifests; the new, empty database registered for the copy)
- Copy actor types: `CopyAudioRelay`, `CopyCenterActor`, `CopySenderActor`
  (declared in `golive/copy/relay/telnyx.toml`, shipped from the separate
  `golive/copy/relay/main.ts`; they extend the live classes without renaming
  the live actor types)
- Copy voice application: `contact-center-test`, created by
  `golive/setup-copy.mjs`; its id is saved in `golive/copy/voice-app.json` and
  filled into the site manifest by `golive/copy/prepare.mjs`
- Copy phone number: `+12028675303` (attached to the copy voice application)
- Copy first-admin password: new secret `COPY_SETUP_PASSWORD`, made random by
  `golive/setup-copy.mjs` and saved to `../copy-setup/test-login.json` (mode
  600) for the test browser. On a copy the first-admin screen takes this
  password and not the shared site password.
- Only allowed numbers (`COPY_ALLOWED_NUMBERS`): `+12028675303,+12028675302`.
  `+12028675303` is the copy's own line; `+12028675302` is the fictional test
  caller. Every other number is refused for calls in and out, transfers,
  callbacks, messages and faxes. The live line is refused everywhere in copy
  code and tests (its digits are not written in any copy file; see
  `lib/copy-guard.mjs` `LIVE_LINE`).
- Limits per copy version (`COPY_VERSION`): at most 30 calls, 12 dollars,
  4 calls at once, 5 minutes per call. The next call is refused when a limit is
  reached; the copy also sends the 5 minute cap to Telnyx as the dial time
  limit. Raise the version label to start a fresh budget.
- Recording is OFF on the copy: no `CC_RECORDING_*`, no
  `CC_FEATURE_RECORDING`. Recording is refused unless the copy is given its
  own bucket in `COPY_RECORDING_BUCKET` (never a secret, never the live
  bucket).

## Secrets rule

Never add or change a secret that already exists. In particular, leave the
organization values for `SOFTPHONE_RELAY_URL`, `SOFTPHONE_APP_URL`,
`SOFTPHONE_RELAY_SECRET`, `CENTER_SECRET`, `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`
and `CC_*` alone. `setup-copy.mjs` only creates the three copy/release secrets
when they are missing (`CENTER_SECRET`, `CC_SESSION_SECRET`,
`COPY_SETUP_PASSWORD`); existing ones are left unchanged. The copy reads its own
addresses from `[env_vars]` under new names:

- `CENTER_RELAY_URL` is preferred for the relay address; the program falls
  back to `SOFTPHONE_RELAY_URL` only when `CENTER_RELAY_URL` is absent. Because
  organization injection of a same-name secret into `[env_vars]` is not
  documented, the copy never relies on that; it sets `CENTER_RELAY_URL`, and
  `COPY_OF_LIVE=1` refuses to start if the effective site or relay address is
  a live one.
- `[env_vars]` also holds `COPY_OF_LIVE=1`, `COPY_ALLOWED_NUMBERS`, the
  `COPY_MAX_*` limits, `COPY_VERSION`, `APP_PUBLIC_URL`, `CENTER_URL`,
  `TELNYX_CONNECTION_ID`, `TELNYX_FROM_NUMBER`, `CC_PERSON_LOGIN=1`,
  `CC_TRANSFERS`, `CC_BUSY_LINES`. The copy manifests do not declare
  `SOFTPHONE_RELAY_URL` or `SOFTPHONE_APP_URL`.

## Steps for the releaser

The **releaser** is the assistant in the live-site thread and runs steps 1–4
and 6 (all copy commands and account checks). The **owner** runs only
`node golive/keys.mjs` and makes the first admin (step 5; on the copy the
made-up `COPY_SETUP_PASSWORD` is used at the first-admin screen).

1. **Preflight (before anything else). Who: releaser.** Check nobody else is calling and no
   other job is running, then run the copy check against the copy addresses:

   ```sh
   node golive/copy-check.mjs --site https://contact-center-staging.example.com --relay https://audio-relay-staging.example.com
   ```

   The check also reads the copy relay `/health` `activeCalls` field and refuses
   to pass while any call is active (and refuses while `../QUIET` exists, which
   stays in the tools). Do not start setup or calls while `activeCalls` is
   above zero.
2. **Run the copy setup (one line, checked first, repeatable). Who: releaser.** From the repo
   root in a terminal:

   ```sh
   node golive/setup-copy.mjs
   ```

   It reads the Telnyx key the same way the live setup does and never prints or
   writes it. It refuses when `../QUIET` exists and stops at the first problem.
   Each step is checked first and safe to repeat:
   - confirms `CENTER_SECRET` and `CC_SESSION_SECRET` exist (creates them if
     missing; if already there, leaves them alone and goes on);
   - creates the new secret `COPY_SETUP_PASSWORD` (random) and writes it to
     `../copy-setup/test-login.json` with mode 600;
   - creates the voice application `contact-center-test` with its voice webhook
     pointing at `https://contact-center-staging.example.com/api/telnyx/voice/webhook`,
     and saves its id to `golive/copy/voice-app.json`;
   - writes down where `+12028675303` is attached now into
     `../copy-setup/number-before.json` (only if that file does not exist),
     then attaches `+12028675303` to the new voice application. Any other
     number is refused, above all the live line.

   Use `node golive/setup-copy.mjs --check` to read only and report what is
   missing or wrong. Use `node golive/setup-copy.mjs --undo` to put
   `+12028675303` back where it was, then remove the copy voice application
   and `COPY_SETUP_PASSWORD`.
3. **Write the two ready-to-ship folders. Who: releaser.** From the repo root:

   ```sh
   node golive/copy/prepare.mjs
   ```

   It makes the relay folder at `../copy-setup/relay` and the site folder at
   `../copy-setup/site` independently and prints plainly which was made; if
   one fails, the other is still written and the command exits non-zero. The
   site folder is packed by the same `golive/pack-site.sh` script as the live
   site (at `HEAD`, with the copy manifest and the repo's `node_modules`).
   For the copy, only tracked files must be clean: untracked files such as
   the git-ignored `golive/copy/voice-app.json` do not block it (the live
   site's pack still refuses untracked files outside `golive/`). If
   `golive/copy/voice-app.json` exists, its voice application id is filled
   into the site manifest; otherwise the site manifest keeps the
   `<COPY_VOICE_APP_ID>` placeholder. It never ships and
   never copies `.env`, `.git`, `.build` or `node_modules`; the packed site
   keeps `relay/src` because the build imports it and leaves out tests, tools,
   test-caller, relay/tests, relay/scripts, relay/telnyx.toml, golive, docs,
   markdown, old build output and node_modules. The relay folder gets `package.json`
   (`"type": "module"`) at its root and a `node_modules` link to the repo's
   `relay/node_modules` so the ship bundler finds `@telnyx/edge-runtime`; its
   `relay/src/build-version.mjs` carries the copy commit, so relay `/health`
   shows it as `relayVersion`; the relay's module graph no longer reaches
   `cursor/`. Ship each folder from
   outside the repo with the signed-in Telnyx CLI (the releaser):
   - `../copy-setup/site` uses `func.toml` (`contact-center-test`) and the
     standalone build in `build/standalone`;
   - `../copy-setup/relay` uses `telnyx.toml` and `main.ts`
     (`contact-center-test-sound`).
   Do not add `CC_RECORDING_*`.
4. **Start the copy and check health. Who: releaser.** Run the preflight check again:

   ```sh
   node golive/copy-check.mjs --site https://contact-center-staging.example.com --relay https://audio-relay-staging.example.com
   ```

   It asks `/health` on both functions and prints in plain words what is
   missing (names only, no secret values), whether the saved voice app is the
   copy voice application, whether the copy switches agree between site and
   relay, whether copy guard rails report problems (live address, live
   database rows, missing allowed numbers, recording on), and whether anyone
   else is calling. Every problem must be cleared before calls.
5. **Person login first. Who: owner makes the first admin.** `CC_PERSON_LOGIN=1` is set; no admin exists yet,
   and the old user list is imported. On the copy the first-admin screen takes
   `COPY_SETUP_PASSWORD` from `../copy-setup/test-login.json` (the made-up
   login for the copy only), not the shared site password, and then the owner
   creates the first admin. Check in Setup that the copy shows its own number
   and voice application, and that both switches (`CC_TRANSFERS`,
   `CC_BUSY_LINES`) match the relay manifest. If you ran an import, set the
   voice application in Setup again as described under "Trying import and
   export on the copy without a secret".
6. **When testing ends, put things back. Who: releaser.** Run
   `node golive/setup-copy.mjs --undo` to put `+12028675303` back to the voice
   application recorded in `../copy-setup/number-before.json`, remove the copy
   voice application, and remove `COPY_SETUP_PASSWORD`. Restore that
   application's webhook URL if it was changed. Leave the copy functions
   stopped or unchanged; do not delete or alter live resources.

## Trying import and export on the copy without a secret

The copy carries the same `changeover_requests` table (`031_changeover_requests.sql`
is copied into the copy build by `golive/copy/prepare.mjs`). Every command
below uses `--database-id 00000000-0000-4000-8000-000000000013` (the copy
database) and needs no `CENTER_SECRET`. Run them from the repo root while the
copy revision with Center due work is running on that database; the Center
checks for an open row at most every 15 seconds.

1. **Import into the copy Center.** Generate the copy record patch and request
   files from a local changeover sqlite:

   ```sh
   node scripts/changeover-request.mjs import --db ../release-backup/live-before.sqlite --database-id 00000000-0000-4000-8000-000000000013
   ```

   Run the printed `$EDGE storage sqldb execute 00000000-0000-4000-8000-000000000013 --remote --file ...`
   commands in order: patch, request row, wait, then status. Expect
   `state=done`, `count` and `hash` equal to the local changeover, and empty
   `error`. Only after the row is done and verified, run the printed cleanup
   command to remove the staged customer rows from `center_records`.

   **After an import, set the voice app again.** An import brings the old
   `connectionId` from the imported settings record. Open Setup on the copy,
   set the voice application to the copy's own `connectionId` from
   `golive/copy/voice-app.json` (for example
   `jq -r .id golive/copy/voice-app.json`), and save. Then run
   `node golive/copy-check.mjs ...`; it reports the voice app mismatch until
   the copy voice application is saved.
2. **Export from the copy Center.** Ask the copy Center to write its records
   into the copy `center_records`:

   ```sh
   node scripts/changeover-request.mjs export --database-id 00000000-0000-4000-8000-000000000013
   ```

   Run the printed request and status commands. Expect `state=done` with the
   copy Center's `count` and `hash`, or `state=failed` with
   `LIVE_CALLS_PRESENT` if a copy call is open. Then export the copy database
   as before if testing the way back:

   ```sh
   $EDGE storage sqldb export 00000000-0000-4000-8000-000000000013 \
     --remote -o ../release-backup/copy-after.sql
   sqlite3 ../release-backup/copy-after.sqlite < ../release-backup/copy-after.sql
   ```
3. **Check count and hash only** (writes no `center_records` rows):

   ```sh
   node scripts/changeover-request.mjs check --database-id 00000000-0000-4000-8000-000000000013
   ```

   Run the printed request and status commands; expect `state=done` with
   `count` and `hash`. Add `--json` to any of these commands for machine
   output. A request row older than 30 minutes fails with `REQUEST_EXPIRED`;
   make a new request. Open rows are done in order and each row is done once.

## Runtime guard rails (what the copy refuses)

- Start is refused when `COPY_OF_LIVE=1` and the effective site/relay address
  is a live one, or when the Center store or history/audit database holds
  live-site rows (`lib/copy-guard.mjs` `copyStartProblems`,
  `copyDatabaseProblems`; called from `instrumentation.js`,
  `lib/center/app.mjs` and `lib/center/edge/core.mjs`).
- Every outbound dial, transfer to a number, callback dial, message and fax is
  checked at the command exit (`lib/center/execute.mjs` and
  `lib/telnyx-client.mjs` via `copyRequestRefusal`). The destination and the
  from number must be in `COPY_ALLOWED_NUMBERS`; the live line is always
  refused.
- Inbound calls are refused unless both from and to are in
  `COPY_ALLOWED_NUMBERS` and the copy is under its per-version limits
  (`lib/center/webhooks.mjs`).
- Automatic account actions that are not constrained by the copy settings are
  off; see `golive/copy/ACCOUNT_ACTIONS.md`.
