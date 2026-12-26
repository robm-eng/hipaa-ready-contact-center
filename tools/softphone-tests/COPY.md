# Copy-call tests (contact-center TEST COPY only)

Everything here runs only in copy mode (`COPY_TEST=1`). Fixed targets, and nothing else is accepted:
site `https://contact-center-staging.example.com`, relay
`https://audio-relay-staging.example.com`, caller `+12028675302`, number
called `+12028675303`. Any other URL, number, or app name is refused (exit 2, `REFUSED: ...`).
Hard limits: 30 calls, $12, 4 at once, 5 min/call, counted across all runs in
`../copy-setup/calls/ledger.json`. Evidence goes to `../copy-setup/calls/evidence/`.

## Files and gate (create once)

- `../copy-setup/test-login.json` — owner-only setup password file (read by the script, never printed).
- `../copy-setup/calls/gate.json` — own copy gate. Must say `open: true`, expire within 48 h, list
  both copy numbers, and stay within the caps, for example:
  `{"open":true,"expiry":"<ISO time within 48h>","approvedNumbers":["+12028675303","+12028675302"],"maxCalls":30,"maxDollars":12,"maxConcurrent":4,"maxCallMinutes":5}`
  (`SOFTPHONE_GATE` may point at another gate path; caps above are the hard maxima and aliases
  `spendingCap`, `maxConcurrentCalls`, `maxMinutesPerCall` are accepted).
- `../copy-setup/calls/people.json` — created mode 600 by `copy-people.cjs` (Maya, Luis, Priya, Owen
  logins: `cc_maya`, `cc_luis`, `cc_priya`, `cc_owen`; first admin `cc_admin`). Never printed.
- `../QUIET` blocks calls while it is newer than `../.quiet-over`; before each call no active call may
  exist on the copy's voice app.

Shell setup (keep `TELNYX_API_KEY` in the environment only — never read `.env` into these tools):
`export COPY_TEST=1`, `export TELNYX_API_KEY=...`, optionally
`SOFTPHONE_COPY_CALLER_ASSISTANT_ID` (or `SOFTPHONE_CALLER_ASSISTANT_ID`), `SOFTPHONE_COPY_APP_ID`
(or `golive/copy/voice-app.json`), and `SOFTPHONE_COPY_RELAY_SECRET_FILE` (default
`SOFTPHONE_RELAY_SECRET_FILE`, then `~/.config/cc-swarm/softphone-relay-secret`).

## Commands in order

1. Read-only preflight (no calls):
   `node golive/copy-check.mjs --site https://contact-center-staging.example.com --relay https://audio-relay-staging.example.com`
   Prints health of the copy site and relay plus what is missing, busy, or quiet (`--json` for JSON).
2. Create copy logins once: `COPY_TEST=1 node tools/softphone-tests/live/copy-people.cjs`
   First run prints `Created first admin and 4 staff logins on the copy site.`, `Saved: ... (mode 600)`,
   `Logins: maya=..., luis=..., priya=..., owen=...`. Second run prints
   `People file already exists: ...` and `Nothing changed. Saved logins: ...`. Options: `--app-url`,
   `--people-file`, `--test-login`. Refuses to take over an existing admin missing people.json.
3. Optional dry run / wrapper: `COPY_TEST=1 node tools/softphone-tests/runner.cjs`
   Checks gate, lines clear, QUIET, prints planned tests and `Dry run only: no calls placed.` Add
   `--execute` to run copy tests sequentially (`--only=id1,id2`, `--app-url=`, `--evidence-dir=`);
   it starts/stops the app test-run gate and writes `copy-v1-<stamp>.json` evidence. Each test below
   also runs on its own and enforces the same session, ledger, gate, quiet, active-call, and evidence.
4. Run copy tests in three stages (16 calls total across all 11 tests; fewest calls per check;
   callbacks remain off `CC_CALLBACKS=0` in every stage):

### Stage A — Base release switches (`CC_TRANSFERS=0`, `CC_BUSY_LINES=0`, 10 calls)

| Order | Command (`COPY_TEST=1 node tools/softphone-tests/tests/...`) | Calls | Longest time | What it checks |
| --- | --- | --- | --- | --- |
| 1 | `t-incoming-answer.cjs` | 1 | 110 s | Incoming, Answer, sound both ways by transcript, hang up, wrap-up |
| 2 | `t-times.cjs` | 2 | 240 s | Answer→Connected, first caller sound, first staff sound (same meaning as live: Answer→Connected 118–162 ms, first caller sound 401–571 ms) |
| 3 | `t-incoming-caller-hangup.cjs` | 1 | 100 s | Caller hangs up first, wrap-up |
| 4 | `t-incoming-decline.cjs` | 1 | 120 s | Decline, caller not dropped, offered to next ready person |
| 5 | `t-copy-outgoing-keypad.cjs` | 1 | 120 s | Outgoing call with Keypad tones, hang up, wrap-up |
| 6 | `t-copy-hold-mute-reload.cjs` | 1 | 260 s | Hold with music, Mute, page reload during the call |
| 7 | `t-copy-five-minute.cjs` | 1 | 340 s | Call stays connected near 5 min (restarts caller assistant every ~105 s), sound both ways at start/half/near end, longest incoming frame gap ≤ 3 s, hang up, wrap-up |
| 8 | `t-copy-two-calls.cjs` | 2 | 170 s | Two calls at once, both answered, sound both ways, wrap-up |

### Stage B — Transfers switched on (`COPY_TRANSFERS=1` / `CC_TRANSFERS=1`, 3 calls)

Prepare and ship the copy with `COPY_TRANSFERS=1` (live manifests stay `0`), then run:

| Order | Command (`COPY_TEST=1 node tools/softphone-tests/tests/...`) | Calls | Longest time | What it checks |
| --- | --- | --- | --- | --- |
| 9 | `t-copy-talk-then-all.cjs` | 1 | 300 s | Maya answers, Talk first to Luis, caller hears hold music and neither staff, Maya presses Bring ... in, all three hear each other, Maya leaves, Luis + caller continue, Luis hangs up, History, recording off, wrap-up, press times |
| 10 | `t-copy-transfer-edges.cjs` | 2 | 300 s | Call 1: Go back from private talk then declined Talk first; Call 2: Send from private talk and caller hangs up while Luis has it; History, recording off, wrap-up, press times |

### Stage C — Busy lines switched on (`COPY_BUSY_LINES=1` / `CC_BUSY_LINES=1`, `CC_CALLBACKS=0`, 3 calls)

Prepare and ship the copy with `COPY_BUSY_LINES=1` (live manifests stay `0`), then run:

| Order | Command (`COPY_TEST=1 node tools/softphone-tests/tests/...`) | Calls | Longest time | What it checks |
| --- | --- | --- | --- | --- |
| 11 | `t-copy-busy-lines.cjs` | 3 | 260 s | Line limit reached (`max_waiting=1`, restored at end and on failure); waiting caller hears live hold music at once with no press-1 callback offer; line full message; Maya becomes free and gets waiting caller (both hear each other); waiting caller hangs up and leaves the line; History, recording off, wrap-up, press times; no caller waits or talks over 110 s |

After Stage C, re-prepare the copy with default switches (`COPY_TRANSFERS=0`, `COPY_BUSY_LINES=0`)
before any default-switch re-checks.

## What it prints

- `copy evidence: ../copy-setup/calls/evidence/<id>-<stamp>.json`
- `[<id>] PASS in N.Ns (copy)` or `[<id>] FAIL ...`; failed checks as `NOT OK: ...` (all checks with
  `SOFTPHONE_VERBOSE=1`), a `delay: ...` summary when measured, then one
  `SOFTPHONE_RESULT {...}` JSON line with `ok`, checks, details, and `copyLedger`.
- `t-times.cjs`, `t-copy-talk-then-all.cjs`, `t-copy-transfer-edges.cjs`, and `t-copy-busy-lines.cjs`
  also print a press-times table and save timing JSON in the evidence folder. First staff sound
  uses the call record's `first_staff_frame_at` (the relay posts a `first_staff_frame` event with the
  first staff frame sent to the caller leg); the copy relay and site must be built and shipped from
  this branch or that check fails by design. No relay secret is needed for this timing.
- Runner adds `Gate open until ...`, `Lines clear: ...`, per-test lines, `Cleanup: ...`,
  `Evidence: ...`, and `Live summary: ...`.

## How to stop

- Press Ctrl-C in the test or runner. Tests release their ledger reservation, hang up, run registered
  cleanups (including restoring line settings), and still write evidence; the runner handles
  SIGINT/SIGTERM by hanging up active calls and stopping the app test-run, then writes evidence and
  exits 130/143. If a process is killed hard, the ledger may keep a stale `reserved` entry — check
  `../copy-setup/calls/ledger.json` before rerunning (active reservations count against the
  4-at-once cap).
- Other refusals (exit 1/2) print exactly why (closed/expired gate, QUIET, cap reached, active call,
  wrong target/number/app) and place no call.

## Local rehearsal (fakes only, never real)

Copy rules and limits still apply, but loopback and fake numbers are allowed locally
(`SOFTPHONE_LOCAL=1` / fake Telnyx URL); state defaults to a temp copy root, not `../copy-setup`.
- Fixture app (runs the 4 tests without real-app screens): `COPY_TEST=1 node tools/softphone-tests/local/run-all.cjs`
- Real app + real relay code (`--only=` picks tests, `--skip-build` reuses the build):
  `COPY_TEST=1 node tools/softphone-tests/local/run-all.cjs --app-dir=. --relay=real --skip-build --only=incoming-answer,times`
- Transfers local rehearsal:
  `COPY_TRANSFERS=1 node tools/softphone-tests/local/run-all.cjs --copy --app-dir=. --relay=real --skip-build --only=talk-then-all,transfer-edges`
- Busy-lines local rehearsal:
  `COPY_BUSY_LINES=1 node tools/softphone-tests/local/run-all.cjs --copy --app-dir=. --relay=real --skip-build --only=busy-lines`
- Shorten only the local 5-minute test: add `SOFTPHONE_COPY_FIVE_MINUTE_SECONDS=25`.
- Unit checks: `node --test tools/softphone-tests/copy.unit.test.mjs tools/softphone-tests/copy-people.unit.test.mjs`
  and `node --test relay/tests/relay-v1.test.mjs`.
